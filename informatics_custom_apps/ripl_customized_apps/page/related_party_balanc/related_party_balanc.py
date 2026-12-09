import hashlib
import json
import time
import uuid
from io import BytesIO
from itertools import groupby

import frappe
from frappe import _
from frappe.utils import flt, getdate

# Standard ERPNext inter-company flags: (party type, "is internal" flag). Both carry `represents_company`.
INTERNAL_FLAGS = (("Customer", "is_internal_customer"), ("Supplier", "is_internal_supplier"))
PARTY_NAME_FIELD = {
	"Supplier": "supplier_name",
	"Customer": "customer_name",
	"Employee": "employee_name",
}
# Custom fields (create them once with ensure_custom_fields) that make a party a persistent related party
RP_FLAG = "is_related_party"
RP_REL_FIELD = "related_party_relationship"
RP_REL_OPTIONS = [
	"Director",
	"Key Management Personnel",
	"Relative of KMP",
	"Entity Controlled by KMP",
	"Other Related Party",
]
FLAGGED_DEFAULT = "Related Party (Flagged)"
ACCOUNT_LABEL = "Account Based (No Party)"

NONE_LABEL = "(None)"
EXCLUDABLE = {
	"include_head_office": ("head office", "head-office", "headoffice"),
	"include_informatics": ("informatics",),
}
DIM_FIELDS = ("branch", "segment")
CACHE_VERSION = "v2"
FIRST_DATA_COL = 2
RESULT_TTL = 10 * 60
STATUS_TTL = 3 * 60 * 60
JOB_TIMEOUT = 1800
QUEUE_WAIT_LIMIT = 10 * 60
BEAT_LIMIT = 20 * 60
CHUNK = 2000
RECON_TOLERANCE = 0.01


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
	"""Plants that allow exactly one segment: a blank segment on a GL Entry is treated as that segment."""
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


def parse_party(value):
	"""'Supplier: ABC Ltd' -> ('Supplier', 'ABC Ltd'); anything else -> None."""
	if value and ": " in value:
		ptype, name = value.split(": ", 1)
		if ptype in PARTY_NAME_FIELD and name:
			return ptype, name
	return None


# --------------------------------------------------------------------------
# one-time setup: persistent related-party flag on Supplier / Customer / Employee
# --------------------------------------------------------------------------
@frappe.whitelist()
def ensure_custom_fields():
	frappe.only_for("System Manager")
	from frappe.custom.doctype.custom_field.custom_field import create_custom_fields

	insert_after = {"Customer": "customer_name", "Supplier": "supplier_name", "Employee": "employee_name"}
	fields = {}
	for dt, after in insert_after.items():
		fields[dt] = [
			{
				"fieldname": RP_FLAG,
				"label": "Is Related Party",
				"fieldtype": "Check",
				"insert_after": after,
				"in_standard_filter": 1,
			},
			{
				"fieldname": RP_REL_FIELD,
				"label": "Related Party Relationship",
				"fieldtype": "Select",
				"options": "\n" + "\n".join(RP_REL_OPTIONS),
				"insert_after": RP_FLAG,
				"depends_on": f"eval:doc.{RP_FLAG}",
			},
		]
	create_custom_fields(fields, update=True)
	frappe.clear_cache()
	return _("Custom fields '{0}' and '{1}' are ready on Customer, Supplier and Employee.").format(
		RP_FLAG, RP_REL_FIELD
	)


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
	status_key = f"rpb_status:{key}"

	if not refresh:
		cached = c.get_value(f"rpb_result:{key}")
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
			user=frappe.session.user,
		)
	except Exception:
		c.delete_value(status_key)
		raise
	return _progress(key, st)


def run_job(cache_key, raw, token=None, user=None):
	c = _cache()
	status_key = f"rpb_status:{cache_key}"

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
		# make sure the background job runs with the permissions of the user who clicked Run
		if user and frappe.session.user != user:
			frappe.set_user(user)
		beat(_("Preparing"))
		filters = _prepare(dict(raw))
		filters.beat = beat
		result = build_result(filters)
		if not owns():
			return
		c.set_value(f"rpb_result:{cache_key}", result, expires_in_sec=RESULT_TTL)
		c.set_value(status_key, {"state": "done", "token": token}, expires_in_sec=RESULT_TTL)
	except Superseded:
		return
	except Exception as e:
		frappe.db.rollback()
		frappe.log_error(title="Related Party Balance")
		if owns():
			c.set_value(status_key, {"state": "error", "token": token, "error": str(e)}, expires_in_sec=600)


@frappe.whitelist()
def poll(key):
	frappe.has_permission("GL Entry", "read", throw=True)
	c = _cache()
	res = c.get_value(f"rpb_result:{key}")
	if res:
		return {"status": "done", "key": key, "result": res}
	st = c.get_value(f"rpb_status:{key}")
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
def party_values(txt=None, party_type=None):
	"""Search helper for 'Additional Parties'. Searches Supplier, Customer and Employee together.
	Values look like 'Supplier: ABC Ltd' so one filter can hold all three party types."""
	frappe.has_permission("GL Entry", "read", throw=True)
	txt = (txt or "").strip()
	types = [party_type] if party_type in PARTY_NAME_FIELD else list(PARTY_NAME_FIELD)
	out = []
	for ptype in types:
		name_field = PARTY_NAME_FIELD[ptype]
		or_filters = None
		if txt:
			or_filters = {"name": ("like", f"%{txt}%"), name_field: ("like", f"%{txt}%")}
		rows = frappe.get_list(
			ptype,
			or_filters=or_filters,
			fields=["name", name_field],
			order_by=f"{name_field} asc",
			limit_page_length=20,
		)
		for r in rows:
			out.append({"value": f"{ptype}: {r.name}", "description": r.get(name_field) or ""})
	return out


@frappe.whitelist()
def account_values(txt=None, parent_company=None, include_subsidiaries=1):
	"""Search helper for the account-based source (ledger accounts that are posted without a party)."""
	frappe.has_permission("GL Entry", "read", throw=True)
	txt = (txt or "").strip()
	filters = {"is_group": 0}
	if parent_company:
		filters["company"] = ("in", get_group_companies(parent_company, include_subsidiaries))
	if txt:
		filters["name"] = ("like", f"%{txt}%")
	rows = frappe.get_list(
		"Account",
		filters=filters,
		fields=["name", "company"],
		order_by="name asc",
		limit_page_length=100,
	)
	return [{"value": r.name, "description": r.company or ""} for r in rows]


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
		# the selected parent company is never dropped, even if its name contains an excluded word
		companies = [c for c in companies if c == filters.parent_company or not matches(c, filters.exclude_kw)]
	if not companies:
		frappe.throw(_("No permitted companies left after the Head Office / Informatics / permission filters"))

	# Respect User Permissions on Branch (None = no restriction)
	permitted_branches = frappe.get_list("Branch", pluck="name", limit_page_length=0)
	filters.branch_scope = None if len(permitted_branches) >= frappe.db.count("Branch") else tuple(permitted_branches)

	filters.companies = companies
	filters.currency = frappe.get_cached_value("Company", filters.parent_company, "default_currency")
	return filters


def _beat(filters):
	return filters.get("beat") or (lambda stage: None)


def get_related_entities(filters):
	"""Related parties, in this order of precedence (a party is never listed twice):

	1. Internal Customers / Suppliers (is_internal_customer / is_internal_supplier), grouped by the
	   Company they represent. Relationship comes from the Company tree under the selected parent:
	   the parent itself = "Parent", any descendant = "Subsidiary", any other company = "Other Group Entity".
	2. Parties flagged with the custom check 'is_related_party' (Supplier / Customer / Employee), with the
	   optional 'related_party_relationship' select as relationship (directors, KMP, relatives, ...).
	3. Parties picked manually in 'Additional Parties' ("Supplier: X", "Employee: Y", ...).
	4. Ledger accounts picked in 'Accounts (no party)': balances posted without any party.
	"""
	for ptype, flag in INTERNAL_FLAGS:
		meta = frappe.get_meta(ptype)
		if not meta.has_field(flag) or not meta.has_field("represents_company"):
			frappe.throw(_("{0} has no '{1}' / 'represents_company' field").format(ptype, flag))

	parent = filters.parent_company
	group_all = set(get_group_companies(parent, 1))
	rep_sel = set(as_list(filters.get("represented_company")))
	rel_sel = set(as_list(filters.get("relationship_type")))

	entities = {}
	seen = set()

	def add(key, label, relationship, link_doctype, link_name, ptype, party):
		if (ptype, party) in seen:
			return
		seen.add((ptype, party))
		e = entities.setdefault(
			key,
			{
				"key": key,
				"name": label,
				"relationship_type": relationship,
				"link_doctype": link_doctype,
				"link_name": link_name,
				"parties": [],
			},
		)
		e["parties"].append((ptype, party))

	# 1. internal customers / suppliers
	for ptype, flag in INTERNAL_FLAGS:
		for p in frappe.get_list(
			ptype,
			filters={flag: 1},
			fields=["name", "represents_company"],
			limit_page_length=0,
		):
			rep = p.represents_company
			if rep:
				if rep_sel and rep not in rep_sel:
					continue
				if rep == parent:
					relationship = "Parent"
				elif rep in group_all:
					relationship = "Subsidiary"
				else:
					relationship = "Other Group Entity"
				add(f"C:{rep}", rep, relationship, "Company", rep, ptype, p.name)
			else:
				if rep_sel:
					continue
				add(f"{ptype}:{p.name}", p.name, "Internal (Company Not Set)", ptype, p.name, ptype, p.name)

	# 2. persistent related-party flag
	if not rep_sel:
		for ptype, name_field in PARTY_NAME_FIELD.items():
			meta = frappe.get_meta(ptype)
			if not meta.has_field(RP_FLAG):
				continue
			fields = ["name", name_field]
			has_rel = meta.has_field(RP_REL_FIELD)
			if has_rel:
				fields.append(RP_REL_FIELD)
			for p in frappe.get_list(ptype, filters={RP_FLAG: 1}, fields=fields, limit_page_length=0):
				relationship = (p.get(RP_REL_FIELD) if has_rel else None) or FLAGGED_DEFAULT
				add(f"{ptype}:{p.name}", p.get(name_field) or p.name, relationship, ptype, p.name, ptype, p.name)

		# 3. manually added parties (any mix of Supplier / Customer / Employee)
		for value in as_list(filters.get("extra_parties")):
			parsed = parse_party(value)
			if not parsed:
				continue
			ptype, party = parsed
			add(f"{ptype}:{party}", party, "Manually Added", ptype, party, ptype, party)

		# 4. party-less ledger accounts
		accounts = as_list(filters.get("accounts"))
		if accounts:
			valid = frappe.get_list(
				"Account",
				filters={"name": ("in", accounts), "company": ("in", filters.companies)},
				pluck="name",
				limit_page_length=0,
			)
			for acc in sorted(valid):
				add(f"A:{acc}", acc, ACCOUNT_LABEL, "Account", acc, "Account", acc)

	out = list(entities.values())
	if rel_sel:
		out = [e for e in out if e["relationship_type"] in rel_sel]
	for e in out:
		e["linked"] = "; ".join(f"{pt}: {pn}" for pt, pn in e["parties"])
	out.sort(key=lambda e: (e["name"] or "").lower())
	return out


def _dimension_conditions(filters, values):
	"""Plant / Segment filters plus the user's Branch permissions."""
	conditions = []
	for fieldname in DIM_FIELDS:
		selected = as_list(filters.get(fieldname))
		if selected:
			conditions.append(f"gle.{fieldname} in %({fieldname})s")
			values[fieldname] = tuple(selected)
	scope = filters.get("branch_scope")
	if scope is not None:
		conditions.append("(ifnull(gle.branch, '') = '' or gle.branch in %(branch_scope)s)")
		values["branch_scope"] = tuple(scope) or ("",)
	return conditions


def fetch_balances(filters, ledger_map):
	"""ledger_map: {party_type: {party: [related party keys]}}
	-> rows (ptype, party, company, branch, segment, bal).
	For ptype 'Account' the 'party' is the ledger account and only entries without a party are read."""
	out = []
	as_on = getdate(filters.as_on_date)
	for ptype, party_map in ledger_map.items():
		is_account = ptype == "Account"
		column = "gle.account" if is_account else "gle.party"
		for chunk in chunks(list(party_map), CHUNK):
			conditions = [
				"gle.is_cancelled = 0",
				f"{column} in %(parties)s",
				"gle.posting_date <= %(as_on_date)s",
				"gle.company in %(companies)s",
			]
			values = {
				"parties": tuple(chunk),
				"as_on_date": as_on,
				"companies": tuple(filters.companies),
			}
			if is_account:
				conditions.append("ifnull(gle.party, '') = ''")
			else:
				conditions.append("gle.party_type = %(party_type)s")
				values["party_type"] = ptype
			conditions += _dimension_conditions(filters, values)

			for company, branch, segment, party, bal in frappe.db.sql(
				f"""
				select gle.company, ifnull(gle.branch, ''), ifnull(gle.segment, ''), {column},
					sum(gle.debit - gle.credit) as bal
				from `tabGL Entry` gle
				where {" and ".join(conditions)}
				group by gle.company, gle.branch, gle.segment, {column}
				having abs(bal) >= 0.005
				""",
				values,
				as_list=True,
			):
				out.append((ptype, party, company, branch, segment, bal))
	return out


def build_reconciliation(by_rp):
	"""Inter-company check. For every pair of group companies X and Y:

	  X's books (party representing Y)  +  Y's books (party representing X)  should net to zero.

	Dr is positive, so a receivable in X (+100) must be matched by a payable in Y (-100).
	Only entities representing a Company (internal customer / supplier) take part.
	"""
	bal = {}  # (books of, about) -> balance
	for key, cell in by_rp.items():
		if not key.startswith("C:"):
			continue
		about = key[2:]
		for combo, amount in cell.items():
			books = combo[0]
			if books == about:
				continue
			bal[(books, about)] = bal.get((books, about), 0.0) + amount

	pairs = set()
	for books, about in bal:
		pairs.add(tuple(sorted((books, about))))

	rows = []
	for x, y in sorted(pairs):
		a = flt(bal.get((x, y), 0.0), 2)  # in X's books, about Y
		b = flt(bal.get((y, x), 0.0), 2)  # in Y's books, about X
		diff = flt(a + b, 2)
		rows.append(
			{
				"company_a": x,
				"company_b": y,
				"a_books": a,
				"b_books": b,
				"difference": diff,
				"status": "Matched" if abs(diff) < RECON_TOLERANCE else "Mismatch",
			}
		)
	return rows


def build_result(filters):
	beat = _beat(filters)
	beat(_("Identifying related parties"))
	entities = get_related_entities(filters)

	ledger_map = {}
	for e in entities:
		for ptype, party in e["parties"]:
			ledger_map.setdefault(ptype, {}).setdefault(party, []).append(e["key"])

	beat(_("Reading outstanding balances"))
	raw_rows = fetch_balances(filters, ledger_map) if ledger_map else []

	by_dims = bool(int(filters.get("by_dims") or 0))
	single_seg = get_single_segment_branches()
	kw = filters.get("exclude_kw") or ()
	by_rp, party_net, combos = {}, {}, set()
	for ptype, party, company, branch, segment, bal in raw_rows:
		if not segment and branch in single_seg:
			segment = single_seg[branch]
		if kw and (matches(branch, kw) or matches(segment, kw)):
			continue
		if by_dims:
			combo = (company, branch or NONE_LABEL, segment or NONE_LABEL)
		else:
			combo = (company, "", "")
		combos.add(combo)
		for rp_key in ledger_map[ptype][party]:
			cell = by_rp.setdefault(rp_key, {})
			cell[combo] = cell.get(combo, 0.0) + flt(bal)
			pn = party_net.setdefault(rp_key, {})
			pk = (company, ptype, party)
			pn[pk] = pn.get(pk, 0.0) + flt(bal)

	order = {c: i for i, c in enumerate(filters.companies)}
	combos = sorted(combos, key=lambda c: (order.get(c[0], 999), c[1], c[2]))

	beat(_("Building report"))
	v = filters.get("show_company_total")
	show_company_total = True if v is None else bool(int(v or 0))
	header_cells, col_keys, header_rows = build_header(combos, by_dims, show_company_total)

	hide_zero = int(filters.get("hide_zero") or 0)
	gross = bool(int(filters.get("gross_by_party") or 0))
	rows = []
	for e in entities:
		vals = by_rp.get(e["key"], {})
		values = values_for(vals, col_keys, party_net.get(e["key"]) if gross else None)
		if hide_zero and not any(values):
			continue
		rows.append(
			{
				"key": e["key"],
				"name": e["name"],
				"relationship_type": e["relationship_type"],
				"linked": e["linked"],
				"link_doctype": e["link_doctype"],
				"link_name": e["link_name"],
				"values": values,
			}
		)
	rows.sort(key=lambda r: (r["name"] or "").lower())

	n_vals = len(col_keys)
	recv = sum(r["values"][n_vals - 3] for r in rows)
	pay = -sum(r["values"][n_vals - 2] for r in rows)
	net = sum(r["values"][n_vals - 1] for r in rows)

	reconciliation = build_reconciliation(by_rp)

	currencies = {frappe.get_cached_value("Company", c, "default_currency") for c in filters.companies}
	message = _("Companies included: {0}. Balance = Dr - Cr in company (base) currency, as on {1}.").format(
		", ".join(filters.companies), frappe.utils.formatdate(filters.as_on_date)
	)
	if filters.exclude_kw:
		message += " " + _("Excluded (name contains): {0}.").format(", ".join(filters.exclude_kw))
	if len(currencies) > 1:
		message += " " + _(
			"Companies have different currencies ({0}); totals are plain sums, not currency-converted."
		).format(", ".join(sorted(c for c in currencies if c)))
	message += " " + _(
		"Related parties = internal Customers/Suppliers grouped by the Company they represent (relationship from the Company tree under {0}), parties flagged as related party, parties added manually and party-less ledger accounts."
	).format(filters.parent_company)
	if gross:
		message += " " + _(
			"Receivable / Payable are gross: each party is netted per company only, then positives and negatives are shown separately."
		)
	else:
		message += " " + _(
			"Receivable / Payable are netted per company across all parties of the same related party."
		)
	if any(r["status"] == "Mismatch" for r in reconciliation):
		message += " " + _("Some inter-company balances do not match; see the reconciliation below the table.")

	return {
		"as_on_date": str(getdate(filters.as_on_date)),
		"currency": filters.currency,
		"companies": filters.companies,
		"header_cells": header_cells,
		"header_rows": header_rows,
		"first_data_col": FIRST_DATA_COL,
		"n_cols": FIRST_DATA_COL + n_vals,
		"rows": rows,
		"reconciliation": reconciliation,
		"summary": [
			{"label": _("Related Parties"), "value": len(rows), "type": "count"},
			{"label": _("Receivable (Dr)"), "value": flt(recv, 2), "tone": "good"},
			{"label": _("Payable (Cr)"), "value": flt(pay, 2), "tone": "bad"},
			{"label": _("Net Balance (Dr - Cr)"), "value": flt(net, 2)},
			{"label": _("Companies"), "value": len(filters.companies), "type": "count"},
		],
		"message": message,
	}


def values_for(vals, col_keys, party_net=None):
	"""party_net given -> gross mode: Receivable / Payable come from each party's per-company net."""
	company_sum = {}
	for combo, bal in vals.items():
		company_sum[combo[0]] = company_sum.get(combo[0], 0.0) + bal
	net = sum(company_sum.values())
	if party_net is not None:
		recv = sum(v for v in party_net.values() if v > 0)
		pay = sum(v for v in party_net.values() if v < 0)
	else:
		recv = sum(v for v in company_sum.values() if v > 0)
		pay = sum(v for v in company_sum.values() if v < 0)

	out = []
	for kind, ref in col_keys:
		if kind == "combo":
			out.append(flt(vals.get(ref, 0.0), 2))
		elif kind == "company":
			out.append(flt(company_sum.get(ref, 0.0), 2))
		elif kind == "recv":
			out.append(flt(recv, 2))
		elif kind == "pay":
			out.append(flt(pay, 2))
		else:
			out.append(flt(net, 2))
	return out


def build_header(combos, by_dims, show_company_total=True):
	"""Cell = (row, col, rowspan, colspan, text, kind).

	Without breakup: Company columns only. With breakup: Company > Plant > Segment.
	The last three columns are always Receivable (Dr), Payable (Cr) and Net Balance.
	"""
	if by_dims:
		multi = any(len(list(items)) > 1 for _k, items in groupby(combos, key=lambda c: (c[0], c[1])))
		hr = 3 if multi else 2
	else:
		hr = 1

	cells = [
		(0, 0, hr, 1, _("Related Party"), "acc"),
		(0, 1, hr, 1, _("Relationship"), "rt"),
	]
	col_keys = []
	col = FIRST_DATA_COL

	if not by_dims:
		for combo in combos:
			cells.append((0, col, 1, 1, combo[0], "company"))
			col_keys.append(("combo", combo))
			col += 1
	else:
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

	for kind, label in (
		("recv", _("Receivable (Dr)")),
		("pay", _("Payable (Cr)")),
		("net", _("Net Balance")),
	):
		cells.append((0, col, hr, 1, label, kind))
		col_keys.append((kind, None))
		col += 1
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
	res = _cache().get_value(f"rpb_result:{_key(raw)}")
	if not res:
		res = build_result(_prepare(dict(raw)))

	wb = Workbook()
	ws = wb.active
	ws.title = "Related Party Balance"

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
		ws.cell(row=r, column=1, value=row["name"])
		ws.cell(row=r, column=2, value=row["relationship_type"])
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
	ws.column_dimensions["B"].width = 26
	for col in range(FIRST_DATA_COL + 1, res["n_cols"] + 1):
		ws.column_dimensions[get_column_letter(col)].width = 18
	ws.freeze_panes = ws.cell(row=hr + 1, column=FIRST_DATA_COL + 1)
	ws.cell(row=r + 2, column=1, value=res["message"])

	# second sheet: inter-company reconciliation
	recon = res.get("reconciliation") or []
	if recon:
		ws2 = wb.create_sheet("Inter-company Reconciliation")
		heads = [
			_("Company A"),
			_("Company B"),
			_("A's books (party = B)"),
			_("B's books (party = A)"),
			_("Difference (should be 0)"),
			_("Status"),
		]
		for i, h in enumerate(heads, start=1):
			cell = ws2.cell(row=1, column=i, value=h)
			cell.font = Font(bold=True)
			cell.fill = head_fill
			cell.border = border
			cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
		for n, row in enumerate(recon, start=2):
			vals = [
				row["company_a"],
				row["company_b"],
				row["a_books"],
				row["b_books"],
				row["difference"],
				row["status"],
			]
			for i, v in enumerate(vals, start=1):
				cell = ws2.cell(row=n, column=i, value=v)
				cell.border = border
				if 3 <= i <= 5:
					cell.number_format = num_fmt
		ws2.column_dimensions["A"].width = 38
		ws2.column_dimensions["B"].width = 38
		for letter in "CDE":
			ws2.column_dimensions[letter].width = 24
		ws2.column_dimensions["F"].width = 14
		ws2.freeze_panes = "A2"

	out = BytesIO()
	wb.save(out)
	frappe.response["filename"] = f"Related_Party_Balance_{res['as_on_date']}.xlsx"
	frappe.response["filecontent"] = out.getvalue()
	frappe.response["type"] = "binary"