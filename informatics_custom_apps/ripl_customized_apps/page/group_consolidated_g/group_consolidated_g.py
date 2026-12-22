import hashlib
import json
import time
import uuid
from io import BytesIO
from itertools import groupby

import frappe
from frappe import _
from frappe.utils import add_days, flt, getdate

ROOT_ORDER = {"Asset": 1, "Liability": 2, "Equity": 3, "Income": 4, "Expense": 5}
CHUNK = 2000
NONE_LABEL = "(None)"
EXCLUDABLE = {
	"include_head_office": ("head office", "head-office", "headoffice"),
	"include_informatics": ("informatics",),
}
EXCLUDE_MATCH_ON = ("company", "branch", "segment")
DIM_FIELDS = ("branch", "segment", "section", "cost_center")
CACHE_VERSION = "v6"
FIRST_DATA_COL = 2
RESULT_TTL = 30 * 60
HISTORY_TTL = 6 * 60 * 60
STATUS_TTL = 3 * 60 * 60
JOB_TIMEOUT = 2400
QUEUE_WAIT_LIMIT = 10 * 60
BEAT_LIMIT = 20 * 60
LOCK_WAIT = 10 * 60

SNAP = "gcg_balance_snapshot"
SNAP_META = "gcg_balance_snapshot_meta"
_tables_ready = False


class Superseded(Exception):
	pass


def _cache():
	return frappe.cache() if callable(frappe.cache) else frappe.cache


def _hash(obj):
	return hashlib.md5(json.dumps(obj, sort_keys=True, default=str).encode()).hexdigest()


def _data_version():
	return _cache().get_value("gcg_data_version") or 0


def _bump_data_version():
	_cache().set_value("gcg_data_version", int(time.time() * 1000))


def _key(raw):
	return _hash([CACHE_VERSION, frappe.session.user, _data_version(), raw])


def _raw_filters(filters):
	if isinstance(filters, str):
		filters = json.loads(filters or "{}")
	filters = dict(filters or {})
	refresh = int(filters.pop("refresh_cache", 0) or 0)
	return filters, refresh


def _is_active(st):
	if not st:
		return False
	now = time.time()
	state = st.get("state")
	if state == "queued":
		return now - st.get("queued", 0) < QUEUE_WAIT_LIMIT
	if state == "running":
		return now - st.get("beat", st.get("queued", 0)) < BEAT_LIMIT
	return False


def _progress(key, st):
	return {
		"status": "running",
		"key": key,
		"state": st.get("state"),
		"stage": st.get("stage") or "",
		"elapsed": int(time.time() - st.get("queued", time.time())),
	}


@frappe.whitelist()
def start(filters=None):
	frappe.has_permission("GL Entry", "read", throw=True)
	raw, refresh = _raw_filters(filters)
	validate_filters(frappe._dict(raw))
	key = _key(raw)
	c = _cache()
	status_key = f"gcg_status:{key}"

	if not refresh:
		cached = c.get_value(f"gcg_result:{key}")
		if cached:
			return {"status": "done", "key": key, "result": cached, "from_cache": 1}
		st = c.get_value(status_key)
		if _is_active(st):
			return _progress(key, st)

	token = uuid.uuid4().hex
	st = {
		"state": "queued",
		"token": token,
		"queued": time.time(),
		"stage": _("Waiting for a background worker"),
	}
	c.set_value(status_key, st, expires_in_sec=STATUS_TTL)
	try:
		frappe.enqueue(
			f"{__name__}.run_job",
			queue="long",
			timeout=JOB_TIMEOUT,
			cache_key=key,
			raw=raw,
			job_refresh=refresh,
			token=token,
		)
	except Exception:
		c.delete_value(status_key)
		raise
	return _progress(key, st)


def run_job(cache_key, raw, job_refresh=0, token=None):
	c = _cache()
	status_key = f"gcg_status:{cache_key}"

	def owns():
		return (c.get_value(status_key) or {}).get("token") == token

	def beat(stage):
		st = c.get_value(status_key) or {}
		if st.get("token") != token:
			raise Superseded()
		st["state"] = "running"
		st["beat"] = time.time()
		st["stage"] = str(stage)
		c.set_value(status_key, st, expires_in_sec=STATUS_TTL)

	try:
		beat(_("Preparing"))
		filters = _prepare(dict(raw), refresh=job_refresh)
		filters.beat = beat
		result = build_result(filters)
		if not owns():
			return
		c.set_value(f"gcg_result:{cache_key}", result, expires_in_sec=RESULT_TTL)
		c.set_value(status_key, {"state": "done", "token": token}, expires_in_sec=RESULT_TTL)
	except Superseded:
		return
	except Exception as e:
		frappe.db.rollback()
		frappe.log_error(title="Group Consolidated GL")
		if owns():
			c.set_value(
				status_key,
				{"state": "error", "token": token, "error": str(e)},
				expires_in_sec=600,
			)


@frappe.whitelist()
def poll(key):
	frappe.has_permission("GL Entry", "read", throw=True)
	c = _cache()
	res = c.get_value(f"gcg_result:{key}")
	if res:
		return {"status": "done", "key": key, "result": res}
	st = c.get_value(f"gcg_status:{key}")
	if st:
		state = st.get("state")
		if state == "error":
			return {"status": "error", "error": st.get("error") or _("Report failed")}
		if _is_active(st):
			return _progress(key, st)
		if state == "queued":
			return {
				"status": "error",
				"error": _(
					"No background worker picked up the job. Make sure the 'long' queue worker is running, then Run again."
				),
			}
		if state == "running":
			return {
				"status": "error",
				"error": _("The background job stopped responding. Please Run again."),
			}
	return {"status": "error", "error": _("Result expired. Please Run again.")}


@frappe.whitelist()
def dimension_values(fieldname, txt=None, parent_company=None, include_subsidiaries=1):
	if fieldname not in DIM_FIELDS:
		frappe.throw(_("Invalid field"))
	frappe.has_permission("GL Entry", "read", throw=True)
	txt = (txt or "").strip()

	# Restrict Branch to selected parent company (+ subsidiaries if checked)
	if fieldname == "branch" and parent_company:
		companies = get_group_companies(parent_company, include_subsidiaries)
		filters = {"company": ("in", companies)}
		if txt:
			filters["name"] = ("like", f"%{txt}%")
		names = frappe.get_list(
			"Branch",
			filters=filters,
			pluck="name",
			order_by="name asc",
			limit_page_length=200,
		)
		return [{"value": n, "description": ""} for n in names]

	df = frappe.get_meta("GL Entry").get_field(fieldname)
	if not df:
		return []

	if df.fieldtype == "Link" and df.options:
		filters = {"name": ("like", f"%{txt}%")} if txt else {}
		names = frappe.get_list(
			df.options,
			filters=filters,
			pluck="name",
			order_by="name asc",
			limit_page_length=100,
		)
		return [{"value": n, "description": ""} for n in names]

	c = _cache()
	cache_key = f"gcg_dim:{fieldname}"
	values = c.get_value(cache_key)
	if values is None:
		values = [
			r[0]
			for r in frappe.db.sql(
				f"""select distinct `{fieldname}` from `tabGL Entry`
				where ifnull(`{fieldname}`, '') != ''
				order by `{fieldname}` limit 500"""
			)
		]
		c.set_value(cache_key, values, expires_in_sec=HISTORY_TTL)
	t = txt.lower()
	return [{"value": v, "description": ""} for v in values if not t or t in str(v).lower()][:100]


@frappe.whitelist()
def export_excel(filters=None):
	from openpyxl import Workbook
	from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
	from openpyxl.utils import get_column_letter

	frappe.has_permission("GL Entry", "read", throw=True)
	raw, _refresh = _raw_filters(filters)
	res = _cache().get_value(f"gcg_result:{_key(raw)}")
	if not res:
		res = build_result(_prepare(dict(raw)))
	filters = frappe._dict(raw)

	wb = Workbook()
	ws = wb.active
	ws.title = "Consolidated GL"

	thin = Side(style="thin", color="BBBBBB")
	border = Border(left=thin, right=thin, top=thin, bottom=thin)
	head_fill = PatternFill("solid", fgColor="E8EEF7")
	total_fill = PatternFill("solid", fgColor="F3F3F3")

	hr = res["header_rows"]
	for r, col, rs, cs, text, _kind in res["header_cells"]:
		cell = ws.cell(row=r + 1, column=col + 1, value=text)
		cell.font = Font(bold=True)
		cell.fill = head_fill
		cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
		cell.border = border
		if rs > 1 or cs > 1:
			ws.merge_cells(start_row=r + 1, start_column=col + 1, end_row=r + rs, end_column=col + cs)
	for row in ws.iter_rows(min_row=1, max_row=hr, max_col=res["n_cols"]):
		for cell in row:
			cell.border = border
			cell.fill = head_fill

	r = hr + 1
	for row in res["rows"]:
		bold = bool(row.get("is_total"))
		ws.cell(row=r, column=1, value=row["account"])
		ws.cell(row=r, column=2, value=row.get("root_type") or "")
		for i, v in enumerate(row["values"]):
			cell = ws.cell(row=r, column=FIRST_DATA_COL + 1 + i, value=v if v else None)
			cell.number_format = "#,##0.00;[Red]-#,##0.00"
		for col in range(1, res["n_cols"] + 1):
			cell = ws.cell(row=r, column=col)
			cell.border = border
			if bold:
				cell.font = Font(bold=True)
				cell.fill = total_fill
		r += 1

	ws.column_dimensions["A"].width = 45
	ws.column_dimensions["B"].width = 12
	for col in range(FIRST_DATA_COL + 1, res["n_cols"] + 1):
		ws.column_dimensions[get_column_letter(col)].width = 18
	ws.freeze_panes = ws.cell(row=hr + 1, column=FIRST_DATA_COL + 1)
	ws.cell(row=r + 1, column=1, value=res["message"])

	out = BytesIO()
	wb.save(out)
	frappe.response["filename"] = f"Group_Consolidated_GL_{filters.to_date}.xlsx"
	frappe.response["filecontent"] = out.getvalue()
	frappe.response["type"] = "binary"


def get_exclude_keywords(filters):
	words = []
	for flag, kws in EXCLUDABLE.items():
		v = filters.get(flag)
		if v is not None and not int(v or 0):
			words += list(kws)
	return tuple(words)


def matches(name, keywords):
	n = (name or "").lower()
	return any(k in n for k in keywords)


def _prepare(filters, refresh=0):
	frappe.has_permission("GL Entry", "read", throw=True)
	if isinstance(filters, str):
		filters = json.loads(filters or "{}")
	filters = frappe._dict(filters or {})
	filters.refresh = refresh
	validate_filters(filters)
	filters.companies = get_group_companies(filters.parent_company, filters.get("include_subsidiaries"))
	filters.exclude_kw = get_exclude_keywords(filters)
	if filters.exclude_kw and "company" in EXCLUDE_MATCH_ON:
		filters.companies = [c for c in filters.companies if not matches(c, filters.exclude_kw)]
		if not filters.companies:
			frappe.throw(_("All companies are excluded by the Head Office / Informatics checkboxes"))
	filters.fy_start = get_fiscal_year_start(filters.from_date)
	filters.currency = frappe.get_cached_value("Company", filters.parent_company, "default_currency")
	return filters


def _beat(filters):
	return filters.get("beat") or (lambda stage: None)


def build_result(filters):
	_beat(filters)(_("Loading accounts"))
	accounts = get_accounts(filters, filters.companies)
	t0 = time.time()
	records, combos, timing = get_records(filters, accounts, filters.companies)
	timing["total_sec"] = round(time.time() - t0, 2)
	_beat(filters)(_("Building report"))
	v = filters.get("show_company_total")
	show_total = True if v is None else bool(int(v or 0))
	header_cells, col_keys, header_rows = build_header(combos, show_total)
	rows = build_rows(records, col_keys, filters)

	return {
		"currency": filters.currency,
		"companies": filters.companies,
		"header_cells": header_cells,
		"header_rows": header_rows,
		"first_data_col": FIRST_DATA_COL,
		"n_cols": FIRST_DATA_COL + len(col_keys),
		"rows": rows,
		"summary": get_summary(records),
		"timing": timing,
		"message": _("Companies included: {0}. Balance = Dr - Cr in company (base) currency.").format(
			", ".join(filters.companies)
		)
		+ (
			" " + _("Excluded (name contains): {0}.").format(", ".join(filters.exclude_kw))
			if filters.exclude_kw
			else ""
		),
	}


def build_header(combos, show_total=True):
	multi = any(len(list(items)) > 1 for _k, items in groupby(combos, key=lambda c: (c[0], c[1])))
	hr = 3 if multi else 2

	cells = [
		(0, 0, hr, 1, _("Account"), "acc"),
		(0, 1, hr, 1, _("Root Type"), "rt"),
	]
	col_keys = []
	col = FIRST_DATA_COL

	for company, comp_items in groupby(combos, key=lambda c: c[0]):
		comp_items = list(comp_items)
		c_start = col
		for plant, p_items in groupby(comp_items, key=lambda c: c[1]):
			p_items = list(p_items)
			p_start = col
			if len(p_items) == 1:
				combo = p_items[0]
				seg = combo[2]
				label = plant if seg == NONE_LABEL else f"{plant} ({seg})"
				cells.append((1, col, hr - 1, 1, label, "plantseg"))
				col_keys.append(("combo", combo))
				col += 1
			else:
				for combo in p_items:
					cells.append((2, col, 1, 1, combo[2], "segment"))
					col_keys.append(("combo", combo))
					col += 1
				cells.append((1, p_start, 1, col - p_start, plant, "plant"))
		if show_total and len(comp_items) > 1:
			cells.append((1, col, hr - 1, 1, _("Total"), "total"))
			col_keys.append(("company", company))
			col += 1
		cells.append((0, c_start, 1, col - c_start, company, "company"))

	cells.append((0, col, hr, 1, _("Consolidated Balance"), "grand"))
	col_keys.append(("grand", None))
	return cells, col_keys, hr


def build_rows(records, col_keys, filters):
	hide_zero = int(filters.get("hide_zero") or 0)
	show_totals = int(filters.get("show_totals") or 0)
	n = len(col_keys)

	def values_for(vals):
		company_sum, grand = {}, 0.0
		for combo, bal in vals.items():
			company_sum[combo[0]] = company_sum.get(combo[0], 0.0) + bal
			grand += bal
		out = []
		for kind, ref in col_keys:
			if kind == "combo":
				out.append(flt(vals.get(ref, 0.0), 2))
			elif kind == "company":
				out.append(flt(company_sum.get(ref, 0.0), 2))
			else:
				out.append(flt(grand, 2))
		return out

	rows = []
	for r in records:
		values = values_for(r.vals)
		if hide_zero and not any(values):
			continue
		rows.append(
			{
				"account": r.account,
				"root_type": r.root_type,
				"values": values,
				"_sort": (ROOT_ORDER.get(r.root_type, 9), r.account_number, r.account_name),
			}
		)
	rows.sort(key=lambda x: x["_sort"])
	for row in rows:
		del row["_sort"]

	if not show_totals:
		return rows

	def new_total(label):
		return {"account": label, "root_type": "", "values": [0.0] * n, "is_total": 1}

	def add(total, row):
		total["values"] = [flt(a + b, 2) for a, b in zip(total["values"], row["values"])]

	out, subtotal, current = [], None, None
	grand = new_total(_("Grand Total (Net Dr - Cr)"))
	for row in rows:
		if row["root_type"] != current:
			if subtotal:
				out.append(subtotal)
			current = row["root_type"]
			subtotal = new_total(_("Total {0}").format(current))
			subtotal["root_type"] = current
		out.append(row)
		add(subtotal, row)
		add(grand, row)
	if subtotal:
		out.append(subtotal)
	if rows:
		out.append(grand)
	return out


def get_summary(records):
	totals = dict.fromkeys(ROOT_ORDER, 0.0)
	for r in records:
		totals[r.root_type] = totals.get(r.root_type, 0.0) + sum(r.vals.values())
	net_profit = -(totals["Income"] + totals["Expense"])
	return [
		{"label": _("Assets"), "value": flt(totals["Asset"], 2)},
		{"label": _("Liabilities"), "value": flt(-totals["Liability"], 2)},
		{"label": _("Equity"), "value": flt(-totals["Equity"], 2)},
		{"label": _("Income"), "value": flt(-totals["Income"], 2)},
		{"label": _("Expense"), "value": flt(totals["Expense"], 2)},
		{"label": _("Net Profit / (Loss)"), "value": flt(net_profit, 2)},
	]


def validate_filters(filters):
	if not filters.get("parent_company"):
		frappe.throw(_("Please select Parent Company"))
	if not filters.get("from_date") or not filters.get("to_date"):
		frappe.throw(_("From Date and To Date are mandatory"))
	if getdate(filters.from_date) > getdate(filters.to_date):
		frappe.throw(_("From Date cannot be greater than To Date"))


def as_list(value):
	if not value:
		return []
	if isinstance(value, (list, tuple)):
		return [v.get("value") if isinstance(v, dict) else v for v in value]
	if isinstance(value, str):
		try:
			parsed = json.loads(value)
			if isinstance(parsed, list):
				return as_list(parsed)
		except ValueError:
			pass
		return [v.strip() for v in value.split(",") if v.strip()]
	return [value]


def get_group_companies(parent_company, include_subsidiaries=1):
	if not int(include_subsidiaries or 0):
		return [parent_company]
	children_of = {}
	for name, parent in frappe.db.sql(
		"select name, parent_company from `tabCompany` where ifnull(parent_company, '') != ''"
	):
		children_of.setdefault(parent, []).append(name)
	companies, queue = [parent_company], [parent_company]
	while queue:
		for child in children_of.get(queue.pop(0), []):
			if child not in companies:
				companies.append(child)
				queue.append(child)
	return companies


def get_fiscal_year_start(from_date):
	fy = frappe.db.sql(
		"""select year_start_date from `tabFiscal Year`
		where %s between year_start_date and year_end_date
		order by year_start_date desc limit 1""",
		(from_date,),
	)
	if fy:
		return fy[0][0]
	d = getdate(from_date)
	year = d.year if d.month >= 4 else d.year - 1
	return getdate(f"{year}-04-01")


def chunks(seq, size):
	for i in range(0, len(seq), size):
		yield seq[i : i + size]


def get_accounts(filters, companies):
	acc_filters = {"company": ("in", companies)}
	if filters.get("root_type"):
		acc_filters["root_type"] = filters.root_type

	all_accounts = frappe.get_all(
		"Account",
		filters=acc_filters,
		fields=[
			"name",
			"account_number",
			"account_name",
			"root_type",
			"report_type",
			"company",
			"lft",
			"rgt",
			"is_group",
		],
		limit_page_length=0,
	)

	if filters.get("account"):
		sel = frappe.db.get_value(
			"Account", filters.account, ["account_number", "account_name", "lft", "rgt"], as_dict=True
		)
		ranges = []
		if sel:
			ranges.append((sel.lft, sel.rgt))
			for a in all_accounts:
				same = (
					a.account_number == sel.account_number
					if sel.account_number
					else a.account_name == sel.account_name
				)
				if same:
					ranges.append((a.lft, a.rgt))
		all_accounts = [a for a in all_accounts if any(lo <= a.lft and a.rgt <= hi for lo, hi in ranges)]

	consolidate = int(filters.get("consolidate_accounts") or 0)
	result = {}
	for a in all_accounts:
		if a.is_group:
			continue
		if consolidate:
			a.key = a.account_number or a.account_name
			a.display = f"{a.account_number} - {a.account_name}" if a.account_number else a.account_name
		else:
			a.key = a.name
			a.display = a.name
		result[a.name] = a
	return result


def get_records(filters, accounts, companies):
	timing = {}
	if not accounts:
		return [], [], timing

	beat = _beat(filters)
	agg, combos = {}, set()
	kw = filters.get("exclude_kw") or ()
	single_seg = get_single_segment_branches()

	def add(account, branch, segment, balance):
		acc = accounts.get(account)
		if acc is None:
			return
		if not segment and branch in single_seg:
			segment = single_seg[branch]
		if kw and (
			("branch" in EXCLUDE_MATCH_ON and matches(branch, kw))
			or ("segment" in EXCLUDE_MATCH_ON and matches(segment, kw))
		):
			return
		combo = (acc.company, branch or NONE_LABEL, segment or NONE_LABEL)
		combos.add(combo)
		bucket = agg.setdefault((acc.key, acc.root_type), {"acc": acc, "vals": {}})
		bucket["vals"][combo] = bucket["vals"].get(combo, 0.0) + flt(balance)

	fy_start = filters.fy_start
	exclude_pcv = not int(filters.get("include_period_closing") or 0)

	t = time.time()
	bs = [n for n, a in accounts.items() if a.report_type != "Profit and Loss"]
	if bs:
		as_of = add_days(fy_start, -1)
		if as_list(filters.get("cost_center")):
			beat(_("Scanning balance history"))
			rows = fetch_bs_history(filters, bs, as_of)
			timing["history_mode"] = "live scan (cost center filter)"
		else:
			beat(_("Loading balance snapshot"))
			timing["snapshot_built_now"] = ensure_snapshot(as_of, bool(filters.get("refresh")), beat)
			rows = read_snapshot(filters, as_of, companies)
			timing["history_mode"] = "snapshot"
		for account, branch, segment, balance in rows:
			add(account, branch, segment, balance)
	timing["history_sec"] = round(time.time() - t, 2)

	beat(_("Reading current fiscal year"))
	t = time.time()
	for account, branch, segment, is_pcv, fy_bal, period_bal in fetch_live(filters, accounts):
		acc = accounts.get(account)
		if acc is None:
			continue
		if is_pcv and exclude_pcv and acc.report_type == "Profit and Loss":
			continue
		bal = period_bal if acc.report_type == "Profit and Loss" else fy_bal
		if bal:
			add(account, branch, segment, bal)
	timing["current_fy_sec"] = round(time.time() - t, 2)

	records = [
		frappe._dict(
			account=b["acc"].display,
			root_type=root_type,
			account_number=b["acc"].account_number or "",
			account_name=b["acc"].account_name or "",
			vals=b["vals"],
		)
		for (_k, root_type), b in agg.items()
	]
	idx = {c: i for i, c in enumerate(companies)}
	combos = sorted(combos, key=lambda c: (idx.get(c[0], 999), c[1], c[2]))
	return records, combos, timing


def get_single_segment_branches():
	try:
		rows = frappe.get_all(
			"Branch Allowed Segment",
			filters={"parenttype": "Branch", "parentfield": "allowed_segments"},
			fields=["parent", "segment"],
			limit_page_length=0,
		)
	except Exception:
		return {}
	by_branch = {}
	for r in rows:
		by_branch.setdefault(r.parent, set()).add(r.segment)
	return {b: next(iter(segs)) for b, segs in by_branch.items() if len(segs) == 1}


def _dim_filters(filters):
	return {f: as_list(filters.get(f)) for f in DIM_FIELDS}


def fetch_live(filters, accounts):
	use_company = not (filters.get("account") or filters.get("root_type"))
	batches = [None] if use_company else list(chunks(list(accounts), CHUNK))

	rows = []
	for batch in batches:
		conditions = [
			"gle.is_cancelled = 0",
			"gle.posting_date >= %(date_from)s",
			"gle.posting_date <= %(date_to)s",
		]
		values = {
			"date_from": filters.fy_start,
			"period_from": filters.from_date,
			"date_to": filters.to_date,
		}
		if batch is None:
			conditions.append("gle.company in %(companies)s")
			values["companies"] = tuple(filters.companies)
		else:
			conditions.append("gle.account in %(accounts)s")
			values["accounts"] = tuple(batch)

		for fieldname, selected in _dim_filters(filters).items():
			if selected:
				conditions.append(f"gle.{fieldname} in %({fieldname})s")
				values[fieldname] = tuple(selected)

		rows += frappe.db.sql(
			f"""
			select gle.account, ifnull(gle.branch, ''), ifnull(gle.segment, ''),
				(gle.voucher_type = 'Period Closing Voucher') as is_pcv,
				sum(gle.debit - gle.credit) as fy_bal,
				sum(case when gle.posting_date >= %(period_from)s then gle.debit - gle.credit else 0 end) as period_bal
			from `tabGL Entry` gle
			where {" and ".join(conditions)}
			group by gle.account, gle.branch, gle.segment, is_pcv
			""",
			values,
			as_list=True,
		)
	return rows


def fetch_bs_history(filters, names, upto_date):
	c = _cache()
	key = "gcg_hist:" + _hash(
		[CACHE_VERSION, _data_version(), sorted(names), str(upto_date), _dim_filters(filters)]
	)
	if not filters.get("refresh"):
		cached = c.get_value(key)
		if cached is not None:
			return cached
	beat = _beat(filters)
	rows = []
	total = len(names)
	for i, chunk in enumerate(chunks(names, CHUNK)):
		beat(_("Scanning balance history ({0}/{1})").format(min((i + 1) * CHUNK, total), total))
		rows += fetch_gl(filters, chunk, None, upto_date, False)
	c.set_value(key, rows, expires_in_sec=HISTORY_TTL)
	return rows


def fetch_gl(filters, acc_names, date_from, date_to, exclude_pcv):
	conditions = [
		"gle.account in %(accounts)s",
		"gle.is_cancelled = 0",
		"gle.posting_date <= %(date_to)s",
	]
	values = {"accounts": tuple(acc_names), "date_to": date_to}

	if date_from:
		conditions.append("gle.posting_date >= %(date_from)s")
		values["date_from"] = date_from
	if exclude_pcv:
		conditions.append("gle.voucher_type != 'Period Closing Voucher'")

	for fieldname, selected in _dim_filters(filters).items():
		if selected:
			conditions.append(f"gle.{fieldname} in %({fieldname})s")
			values[fieldname] = tuple(selected)

	return frappe.db.sql(
		f"""
		select gle.account,
			ifnull(gle.branch, ''), ifnull(gle.segment, ''),
			sum(gle.debit - gle.credit)
		from `tabGL Entry` gle
		where {" and ".join(conditions)}
		group by gle.account, gle.branch, gle.segment
		""",
		values,
		as_list=True,
	)


def ensure_tables():
	global _tables_ready
	if _tables_ready:
		return
	frappe.db.sql_ddl(
		f"""create table if not exists `{SNAP}` (
			as_of date not null,
			company varchar(140) not null,
			account varchar(140) not null,
			branch varchar(140) not null default '',
			segment varchar(140) not null default '',
			section varchar(140) not null default '',
			balance decimal(21,9) not null default 0,
			primary key (as_of, account, branch, segment, section),
			key company_idx (as_of, company)
		) engine=InnoDB default charset=utf8mb4"""
	)
	frappe.db.sql_ddl(
		f"""create table if not exists `{SNAP_META}` (
			as_of date not null primary key,
			built_on datetime not null
		) engine=InnoDB default charset=utf8mb4"""
	)
	_tables_ready = True


def read_snapshot(filters, as_of, companies):
	conditions = ["as_of = %(as_of)s", "company in %(companies)s"]
	values = {"as_of": as_of, "companies": tuple(companies)}
	for fieldname in ("branch", "segment", "section"):
		selected = as_list(filters.get(fieldname))
		if selected:
			conditions.append(f"{fieldname} in %({fieldname})s")
			values[fieldname] = tuple(selected)
	return frappe.db.sql(
		f"""select account, branch, segment, sum(balance) from `{SNAP}`
		where {" and ".join(conditions)} group by account, branch, segment""",
		values,
		as_list=True,
	)


def snapshot_exists(as_of):
	return bool(frappe.db.sql(f"select 1 from `{SNAP_META}` where as_of = %s", (as_of,)))


def snapshot_steps(as_of, base):
	ends = [
		r[0]
		for r in frappe.db.sql(
			"select distinct year_end_date from `tabFiscal Year` where year_end_date < %s order by year_end_date",
			(as_of,),
		)
	]
	ends = [d for d in ends if base is None or d > base]
	return ends + [as_of]


def build_snapshot_step(as_of, base, names, company_of, beat):
	agg = {}
	if base:
		for account, branch, segment, section, bal in frappe.db.sql(
			f"select account, branch, segment, section, balance from `{SNAP}` where as_of = %s",
			(base,),
			as_list=True,
		):
			agg[(account, branch, segment, section)] = flt(bal)

	total = len(names)
	for i, chunk in enumerate(chunks(names, CHUNK)):
		beat(
			_("Building balance snapshot up to {0} ({1}/{2})").format(
				as_of, min((i + 1) * CHUNK, total), total
			)
		)
		conditions = ["gle.account in %(accounts)s", "gle.is_cancelled = 0", "gle.posting_date <= %(to)s"]
		values = {"accounts": tuple(chunk), "to": as_of}
		if base:
			conditions.append("gle.posting_date > %(base)s")
			values["base"] = base
		for account, branch, segment, section, bal in frappe.db.sql(
			f"""select gle.account, ifnull(gle.branch, ''), ifnull(gle.segment, ''), ifnull(gle.section, ''),
				sum(gle.debit - gle.credit)
			from `tabGL Entry` gle where {" and ".join(conditions)}
			group by gle.account, gle.branch, gle.segment, gle.section""",
			values,
			as_list=True,
		):
			key = (account, branch, segment, section)
			agg[key] = agg.get(key, 0.0) + flt(bal)

	frappe.db.sql(f"delete from `{SNAP}` where as_of = %s", (as_of,))
	items = [(k, v) for k, v in agg.items() if v]
	for batch in chunks(items, 1000):
		flat = []
		for (account, branch, segment, section), bal in batch:
			flat += [as_of, company_of.get(account, ""), account, branch, segment, section, flt(bal, 9)]
		placeholders = ",".join(["(%s,%s,%s,%s,%s,%s,%s)"] * len(batch))
		frappe.db.sql(
			f"""insert into `{SNAP}` (as_of, company, account, branch, segment, section, balance)
			values {placeholders}
			on duplicate key update balance = values(balance)""",
			flat,
		)
	frappe.db.sql(
		f"""insert into `{SNAP_META}` (as_of, built_on) values (%s, now())
		on duplicate key update built_on = now()""",
		(as_of,),
	)
	frappe.db.commit()


def ensure_snapshot(as_of, refresh=False, beat=None):
	ensure_tables()
	beat = beat or (lambda stage: None)
	if not refresh and snapshot_exists(as_of):
		return False

	beat(_("Waiting for snapshot lock"))
	lock_name = "gcg_snap_" + _hash(frappe.local.site)[:20]
	got = frappe.db.sql("select get_lock(%s, %s)", (lock_name, LOCK_WAIT))[0][0]
	if not got:
		frappe.throw(_("Another snapshot build is in progress. Please Run again in a few minutes."))

	try:
		if not refresh and snapshot_exists(as_of):
			return False

		leaf = frappe.get_all(
			"Account",
			filters={"is_group": 0},
			fields=["name", "company", "report_type"],
			limit_page_length=0,
		)
		leaf = [a for a in leaf if a.report_type != "Profit and Loss"]
		company_of = {a.name: a.company for a in leaf}
		names = list(company_of)

		base = None
		if not refresh:
			base = frappe.db.sql(f"select max(as_of) from `{SNAP_META}` where as_of < %s", (as_of,))[0][0]

		for step in snapshot_steps(as_of, base):
			if not refresh and snapshot_exists(step):
				base = step
				continue
			build_snapshot_step(step, base, names, company_of, beat)
			base = step

		_cache().delete_value("gcg_max_asof")
		return True
	finally:
		frappe.db.sql("select release_lock(%s)", (lock_name,))


def invalidate_snapshots(doc, method=None):
	try:
		c = _cache()
		mx = c.get_value("gcg_max_asof")
		if mx is None:
			row = frappe.db.sql(f"select max(as_of) from `{SNAP_META}`")
			mx = str(row[0][0] or "1900-01-01")
			c.set_value("gcg_max_asof", mx)
		if getdate(doc.posting_date) > getdate(mx):
			return
		frappe.db.sql(f"delete from `{SNAP_META}` where as_of >= %s", (doc.posting_date,))
		c.delete_value("gcg_max_asof")
		_bump_data_version()
	except Exception:
		frappe.log_error(title="Group Consolidated GL: snapshot invalidation")


def prebuild_snapshot():
	as_of = add_days(get_fiscal_year_start(frappe.utils.today()), -1)
	print(f"Building snapshot as of {as_of} ...")
	t = time.time()
	built = ensure_snapshot(as_of, False, lambda stage: print(stage))
	print("built" if built else "already exists", f"in {round(time.time() - t, 1)}s")


def add_recommended_indexes():
	frappe.db.add_index(
		"GL Entry",
		["account", "posting_date", "is_cancelled", "branch", "segment", "debit", "credit"],
		"idx_gl_consol_cover",
	)
	frappe.db.commit()