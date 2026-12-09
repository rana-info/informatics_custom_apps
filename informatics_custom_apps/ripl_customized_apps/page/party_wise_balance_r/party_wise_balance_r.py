import hashlib
import json
import time
import uuid
from io import BytesIO
from itertools import groupby

import frappe
from frappe import _
from frappe.utils import flt, getdate

PARTY_NAME_FIELD = {
	"Supplier": "supplier_name",
	"Customer": "customer_name",
	"Employee": "employee_name",
}
NONE_LABEL = "(None)"
EXCLUDABLE = {
	"include_head_office": ("head office", "head-office", "headoffice"),
	"include_informatics": ("informatics",),
}
DIM_FIELDS = ("branch", "segment")
CACHE_VERSION = "v1"
FIRST_DATA_COL = 2
RESULT_TTL = 10 * 60
STATUS_TTL = 3 * 60 * 60
JOB_TIMEOUT = 1800
QUEUE_WAIT_LIMIT = 10 * 60
BEAT_LIMIT = 20 * 60
CHUNK = 2000


class Superseded(Exception):
	pass


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------
def _cache():
	return frappe.cache() if callable(frappe.cache) else frappe.cache


def _hash(obj):
	return hashlib.md5(json.dumps(obj, sort_keys=True, default=str).encode()).hexdigest()


def _key(raw):
	return _hash([CACHE_VERSION, frappe.session.user, raw])


def _raw_filters(filters):
	if isinstance(filters, str):
		filters = json.loads(filters or "{}")
	filters = dict(filters or {})
	refresh = int(filters.pop("refresh_cache", 0) or 0)
	return filters, refresh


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


def chunks(seq, size):
	for i in range(0, len(seq), size):
		yield seq[i : i + size]


def matches(name, keywords):
	n = (name or "").lower()
	return any(k in n for k in keywords)


def get_exclude_keywords(filters):
	words = []
	for flag, kws in EXCLUDABLE.items():
		v = filters.get(flag)
		if v is not None and not int(v or 0):
			words += list(kws)
	return tuple(words)


def validate_filters(filters):
	if not filters.get("parent_company"):
		frappe.throw(_("Please select Parent Company"))
	if not filters.get("as_on_date"):
		frappe.throw(_("As on Date is mandatory"))
	if filters.get("party_type") not in PARTY_NAME_FIELD:
		frappe.throw(_("Unsupported Party Type: {0}").format(filters.get("party_type")))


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


def get_single_segment_branches():
	"""Plants that allow exactly one segment: blank segment on a GL Entry is treated as that segment."""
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


# --------------------------------------------------------------------------
# async job: start / run / poll
# --------------------------------------------------------------------------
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
	status_key = f"pwb_status:{key}"

	if not refresh:
		cached = c.get_value(f"pwb_result:{key}")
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
			token=token,
		)
	except Exception:
		c.delete_value(status_key)
		raise
	return _progress(key, st)


def run_job(cache_key, raw, token=None):
	c = _cache()
	status_key = f"pwb_status:{cache_key}"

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
		filters = _prepare(dict(raw))
		filters.beat = beat
		result = build_result(filters)
		if not owns():
			return
		c.set_value(f"pwb_result:{cache_key}", result, expires_in_sec=RESULT_TTL)
		c.set_value(status_key, {"state": "done", "token": token}, expires_in_sec=RESULT_TTL)
	except Superseded:
		return
	except Exception as e:
		frappe.db.rollback()
		frappe.log_error(title="Party-wise Balance")
		if owns():
			c.set_value(status_key, {"state": "error", "token": token, "error": str(e)}, expires_in_sec=600)


@frappe.whitelist()
def poll(key):
	frappe.has_permission("GL Entry", "read", throw=True)
	c = _cache()
	res = c.get_value(f"pwb_result:{key}")
	if res:
		return {"status": "done", "key": key, "result": res}
	st = c.get_value(f"pwb_status:{key}")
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
			return {"status": "error", "error": _("The background job stopped responding. Please Run again.")}
	return {"status": "error", "error": _("Result expired. Please Run again.")}


# --------------------------------------------------------------------------
# filter value lookups
# --------------------------------------------------------------------------
@frappe.whitelist()
def dimension_values(fieldname, txt=None, parent_company=None, include_subsidiaries=1):
	if fieldname not in DIM_FIELDS:
		frappe.throw(_("Invalid field"))
	frappe.has_permission("GL Entry", "read", throw=True)
	txt = (txt or "").strip()

	# Plants are limited to the selected parent company (+ subsidiaries)
	if fieldname == "branch" and parent_company:
		companies = get_group_companies(parent_company, include_subsidiaries)
		filters = {"company": ("in", companies)}
		if txt:
			filters["name"] = ("like", f"%{txt}%")
		names = frappe.get_list(
			"Branch", filters=filters, pluck="name", order_by="name asc", limit_page_length=200
		)
		return [{"value": n, "description": ""} for n in names]

	df = frappe.get_meta("GL Entry").get_field(fieldname)
	if not df or df.fieldtype != "Link" or not df.options:
		return []
	filters = {"name": ("like", f"%{txt}%")} if txt else {}
	names = frappe.get_list(
		df.options, filters=filters, pluck="name", order_by="name asc", limit_page_length=100
	)
	return [{"value": n, "description": ""} for n in names]


@frappe.whitelist()
def party_values(party_type, txt=None):
	frappe.has_permission("GL Entry", "read", throw=True)
	if party_type not in PARTY_NAME_FIELD:
		return []
	name_field = PARTY_NAME_FIELD[party_type]
	txt = (txt or "").strip()
	or_filters = None
	if txt:
		or_filters = {"name": ("like", f"%{txt}%"), name_field: ("like", f"%{txt}%")}
	rows = frappe.get_list(
		party_type,
		or_filters=or_filters,
		fields=["name", name_field],
		order_by=f"{name_field} asc",
		limit_page_length=50,
	)
	return [{"value": r.name, "description": r.get(name_field) or ""} for r in rows]


# --------------------------------------------------------------------------
# report
# --------------------------------------------------------------------------
def _prepare(filters):
	frappe.has_permission("GL Entry", "read", throw=True)
	filters = frappe._dict(filters or {})
	validate_filters(filters)

	# Respect User Permissions on Company
	permitted = set(frappe.get_list("Company", pluck="name", limit_page_length=0))
	companies = get_group_companies(filters.parent_company, filters.get("include_subsidiaries"))
	companies = [c for c in companies if c in permitted]

	filters.exclude_kw = get_exclude_keywords(filters)
	if filters.exclude_kw:
		companies = [c for c in companies if not matches(c, filters.exclude_kw)]
	if not companies:
		frappe.throw(_("No permitted companies left after the Head Office / Informatics / permission filters"))

	filters.companies = companies
	filters.currency = frappe.get_cached_value("Company", filters.parent_company, "default_currency")
	return filters


def _beat(filters):
	return filters.get("beat") or (lambda stage: None)


def get_filter_accounts(filters):
	"""None = no account restriction, otherwise the list of ledger accounts to include."""
	if not (filters.get("account") or filters.get("account_type")):
		return None

	accs = frappe.get_all(
		"Account",
		filters={"company": ("in", filters.companies)},
		fields=["name", "account_number", "account_name", "account_type", "lft", "rgt", "is_group"],
		limit_page_length=0,
	)
	if filters.get("account"):
		sel = frappe.db.get_value(
			"Account", filters.account, ["account_number", "account_name", "lft", "rgt"], as_dict=True
		)
		ranges = []
		if sel:
			ranges.append((sel.lft, sel.rgt))
			for a in accs:
				same = (
					a.account_number == sel.account_number
					if sel.account_number
					else a.account_name == sel.account_name
				)
				if same:
					ranges.append((a.lft, a.rgt))
		accs = [a for a in accs if any(lo <= a.lft and a.rgt <= hi for lo, hi in ranges)]
	if filters.get("account_type"):
		accs = [a for a in accs if a.account_type == filters.account_type]
	return [a.name for a in accs if not a.is_group]


def fetch_balances(filters):
	conditions = [
		"gle.is_cancelled = 0",
		"gle.party_type = %(party_type)s",
		"ifnull(gle.party, '') != ''",
		"gle.posting_date <= %(as_on_date)s",
		"gle.company in %(companies)s",
	]
	values = {
		"party_type": filters.party_type,
		"as_on_date": getdate(filters.as_on_date),
		"companies": tuple(filters.companies),
	}

	parties = as_list(filters.get("party"))
	if parties:
		conditions.append("gle.party in %(parties)s")
		values["parties"] = tuple(parties)
	for fieldname in DIM_FIELDS:
		selected = as_list(filters.get(fieldname))
		if selected:
			conditions.append(f"gle.{fieldname} in %({fieldname})s")
			values[fieldname] = tuple(selected)

	accounts = get_filter_accounts(filters)
	if accounts is not None:
		if not accounts:
			return []
		conditions.append("gle.account in %(accounts)s")
		values["accounts"] = tuple(accounts)

	return frappe.db.sql(
		f"""
		select gle.company, ifnull(gle.branch, ''), ifnull(gle.segment, ''), gle.party,
			sum(gle.debit - gle.credit) as bal
		from `tabGL Entry` gle
		where {" and ".join(conditions)}
		group by gle.company, gle.branch, gle.segment, gle.party
		having abs(bal) >= 0.005
		""",
		values,
		as_list=True,
	)


def build_result(filters):
	beat = _beat(filters)
	beat(_("Reading party balances"))
	raw_rows = fetch_balances(filters)

	single_seg = get_single_segment_branches()
	kw = filters.get("exclude_kw") or ()
	by_party, combos = {}, set()
	for company, branch, segment, party, bal in raw_rows:
		if not segment and branch in single_seg:
			segment = single_seg[branch]
		if kw and (matches(branch, kw) or matches(segment, kw)):
			continue
		combo = (company, branch or NONE_LABEL, segment or NONE_LABEL)
		combos.add(combo)
		cell = by_party.setdefault(party, {})
		cell[combo] = cell.get(combo, 0.0) + flt(bal)

	order = {c: i for i, c in enumerate(filters.companies)}
	combos = sorted(combos, key=lambda c: (order.get(c[0], 999), c[1], c[2]))

	beat(_("Building report"))
	v = filters.get("show_company_total")
	show_company_total = True if v is None else bool(int(v or 0))
	header_cells, col_keys, header_rows = build_header(combos, show_company_total)

	name_field = PARTY_NAME_FIELD[filters.party_type]
	names = {}
	plist = list(by_party)
	for chunk in chunks(plist, CHUNK):
		for d in frappe.get_all(
			filters.party_type, filters={"name": ("in", chunk)}, fields=["name", name_field]
		):
			names[d.name] = d.get(name_field)

	hide_zero = int(filters.get("hide_zero") or 0)
	rows = []
	for party, vals in by_party.items():
		values = values_for(vals, col_keys)
		total = flt(sum(vals.values()), 2)
		if hide_zero and not total and not any(values):
			continue
		rows.append(
			{
				"party": party,
				"party_name": names.get(party) or party,
				"values": values,
				"total": total,
			}
		)
	rows.sort(key=lambda r: (r["party_name"] or "").lower())

	debit = sum(r["total"] for r in rows if r["total"] > 0)
	credit = -sum(r["total"] for r in rows if r["total"] < 0)
	currencies = {frappe.get_cached_value("Company", c[0], "default_currency") for c in combos}

	message = _("Companies included: {0}. Balance = Dr - Cr in company (base) currency, as on {1}.").format(
		", ".join(filters.companies), frappe.utils.formatdate(filters.as_on_date)
	)
	if filters.exclude_kw:
		message += " " + _("Excluded (name contains): {0}.").format(", ".join(filters.exclude_kw))
	if len(currencies) > 1:
		message += " " + _(
			"Companies have different currencies ({0}); totals are plain sums, not currency-converted."
		).format(", ".join(sorted(c for c in currencies if c)))

	return {
		"party_type": filters.party_type,
		"as_on_date": str(getdate(filters.as_on_date)),
		"currency": filters.currency,
		"companies": filters.companies,
		"header_cells": header_cells,
		"header_rows": header_rows,
		"first_data_col": FIRST_DATA_COL,
		"n_cols": FIRST_DATA_COL + len(col_keys),
		"rows": rows,
		"summary": [
			{"label": _("Parties"), "value": len(rows), "type": "count"},
			{"label": _("Debit Balances (Dr)"), "value": flt(debit, 2), "tone": "good"},
			{"label": _("Credit Balances (Cr)"), "value": flt(credit, 2), "tone": "bad"},
			{"label": _("Net Balance (Dr - Cr)"), "value": flt(debit - credit, 2)},
			{"label": _("Companies"), "value": len(filters.companies), "type": "count"},
		],
		"message": message,
	}


def values_for(vals, col_keys):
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


def build_header(combos, show_company_total=True):
	"""Company > Plant > Segment header. Cell = (row, col, rowspan, colspan, text, kind)."""
	multi = any(len(list(items)) > 1 for _k, items in groupby(combos, key=lambda c: (c[0], c[1])))
	hr = 3 if multi else 2

	cells = [
		(0, 0, hr, 1, _("Party"), "acc"),
		(0, 1, hr, 1, _("Code"), "rt"),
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
		if show_company_total and len(comp_items) > 1:
			cells.append((1, col, hr - 1, 1, _("Total"), "total"))
			col_keys.append(("company", company))
			col += 1
		cells.append((0, c_start, 1, col - c_start, company, "company"))

	cells.append((0, col, hr, 1, _("Consolidated Balance"), "grand"))
	col_keys.append(("grand", None))
	return cells, col_keys, hr


# --------------------------------------------------------------------------
# Excel export
# --------------------------------------------------------------------------
@frappe.whitelist()
def export_excel(filters=None):
	from openpyxl import Workbook
	from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
	from openpyxl.utils import get_column_letter

	frappe.has_permission("GL Entry", "read", throw=True)
	raw, _refresh = _raw_filters(filters)
	res = _cache().get_value(f"pwb_result:{_key(raw)}")
	if not res:
		res = build_result(_prepare(dict(raw)))

	wb = Workbook()
	ws = wb.active
	ws.title = "Party Balance"

	thin = Side(style="thin", color="BBBBBB")
	border = Border(left=thin, right=thin, top=thin, bottom=thin)
	head_fill = PatternFill("solid", fgColor="E8EEF7")
	total_fill = PatternFill("solid", fgColor="F3F3F3")
	num_fmt = "#,##0.00;[Red]-#,##0.00"

	hr = res["header_rows"]
	for r, col, rs, cs, text, _kind in res["header_cells"]:
		cell = ws.cell(row=r + 1, column=col + 1, value=text)
		cell.font = Font(bold=True)
		cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
		if rs > 1 or cs > 1:
			ws.merge_cells(start_row=r + 1, start_column=col + 1, end_row=r + rs, end_column=col + cs)
	for row in ws.iter_rows(min_row=1, max_row=hr, max_col=res["n_cols"]):
		for cell in row:
			cell.border = border
			cell.fill = head_fill

	r = hr + 1
	n_vals = res["n_cols"] - FIRST_DATA_COL
	col_totals = [0.0] * n_vals
	for row in res["rows"]:
		ws.cell(row=r, column=1, value=row["party_name"])
		ws.cell(row=r, column=2, value=row["party"])
		for i, v in enumerate(row["values"]):
			col_totals[i] += v
			cell = ws.cell(row=r, column=FIRST_DATA_COL + 1 + i, value=v if v else None)
			cell.number_format = num_fmt
		for col in range(1, res["n_cols"] + 1):
			ws.cell(row=r, column=col).border = border
		r += 1

	ws.cell(row=r, column=1, value=_("Total"))
	for i, v in enumerate(col_totals):
		cell = ws.cell(row=r, column=FIRST_DATA_COL + 1 + i, value=flt(v, 2))
		cell.number_format = num_fmt
	for col in range(1, res["n_cols"] + 1):
		cell = ws.cell(row=r, column=col)
		cell.border = border
		cell.font = Font(bold=True)
		cell.fill = total_fill

	ws.column_dimensions["A"].width = 45
	ws.column_dimensions["B"].width = 16
	for col in range(FIRST_DATA_COL + 1, res["n_cols"] + 1):
		ws.column_dimensions[get_column_letter(col)].width = 18
	ws.freeze_panes = ws.cell(row=hr + 1, column=FIRST_DATA_COL + 1)
	ws.cell(row=r + 2, column=1, value=res["message"])

	out = BytesIO()
	wb.save(out)
	frappe.response["filename"] = f"Party_Balance_{res['party_type']}_{res['as_on_date']}.xlsx"
	frappe.response["filecontent"] = out.getvalue()
	frappe.response["type"] = "binary"


def add_recommended_indexes():
	"""Optional: run once via `bench execute` to speed up party balance queries."""
	frappe.db.add_index(
		"GL Entry",
		["party_type", "posting_date", "is_cancelled", "company", "party", "branch", "segment", "debit", "credit"],
		"idx_gl_party_balance",
	)
	frappe.db.commit()