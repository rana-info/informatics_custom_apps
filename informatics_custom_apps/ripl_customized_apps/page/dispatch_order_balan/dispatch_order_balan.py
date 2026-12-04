import frappe
from frappe.utils import flt, getdate, nowdate

LITRE_UOMS = {"litre", "litres", "ltr", "ltrs", "liter", "liters", "l"}

UNASSIGNED = "__unassigned__"

ALLOCATION_ITEM_FIELD_MAP = {
    "Ethanol-SFG-Mfg": "ethanol_from_fci",
}
ALLOCATION_FEEDSTOCK_KEYWORDS = (
    ("dfg", "ethanol_from_dfg"),
    ("maize", "ethanol_from_maize"),
    ("fci", "ethanol_from_fci"),
)


def _chunks(seq, size=2000):
    for i in range(0, len(seq), size):
        yield seq[i : i + size]


# --------------------------------------------------------------------------
# Whitelisted endpoints
# --------------------------------------------------------------------------
@frappe.whitelist()
def get_page_data(filters=None):
    """
    Dispatch data is driven by the Ethanol Supply Year (+ its quarters).
    `date` is NOT used for dispatch data; it only drives the Stock & Dispatch summary.
    """
    filters = frappe._dict(frappe.parse_json(filters) or {})
    as_on = str(getdate(filters.get("date") or nowdate()))

    supply_year = filters.get("supply_year") or _default_supply_year()
    quarters = _get_quarters(supply_year)

    if not quarters:
        return {
            "supply_year": supply_year or "",
            "quarters": [],
            "items": [],
            "rows": [],
            "allocations": {},
            "stock_summary": {"as_on": as_on, "rows": []},
        }

    year_start = min(q["start_date"] for q in quarters)
    year_end = max(q["end_date"] for q in quarters)

    rows, items_map = _get_dispatch_rows(filters, supply_year, year_start, year_end, quarters)

    # rows that fit no quarter (e.g. date falls in a gap between quarters)
    if any(r["quarter_key"] == UNASSIGNED for r in rows):
        quarters.append(
            {
                "supply_year": supply_year,
                "quarter": "Unassigned",
                "key": UNASSIGNED,
                "start_date": "",
                "end_date": "",
            }
        )

    allocations = _get_quarter_allocations(rows, items_map, supply_year, quarters, filters)

    return {
        "supply_year": supply_year,
        "quarters": quarters,
        "items": list(items_map.values()),
        "rows": rows,
        "allocations": allocations,
        "stock_summary": {
            "as_on": as_on,
            "rows": _build_stock_summary(filters, as_on, list(items_map.values())),
        },
    }


@frappe.whitelist()
def get_stock_summary(filters=None, item_codes=None):
    """Light endpoint used when only the stock date changes."""
    filters = frappe._dict(frappe.parse_json(filters) or {})
    as_on = str(getdate(filters.get("date") or nowdate()))
    codes = frappe.parse_json(item_codes) or []
    if not codes:
        return {"as_on": as_on, "rows": []}

    items = frappe.get_all(
        "Item",
        filters={"name": ["in", codes], "disabled": 0},
        fields=["name as item_code", "item_name", "stock_uom"],
    )
    for i in items:
        i["uom"] = i["stock_uom"]
        i["item_name"] = i["item_name"] or i["item_code"]

    return {"as_on": as_on, "rows": _build_stock_summary(filters, as_on, items)}


# --------------------------------------------------------------------------
# Supply year / quarters
# --------------------------------------------------------------------------
def _default_supply_year():
    """Supply year containing today; otherwise the most recent one."""
    today = nowdate()
    res = frappe.db.sql(
        """
        SELECT parent FROM `tabEthanol Supply Quarter`
        WHERE parenttype = 'Ethanol Supply Year'
        GROUP BY parent
        HAVING MIN(start_date) <= %(t)s AND MAX(end_date) >= %(t)s
        ORDER BY MIN(start_date) DESC
        LIMIT 1
        """,
        {"t": today},
    )
    if res:
        return res[0][0]

    res = frappe.db.sql(
        """
        SELECT parent FROM `tabEthanol Supply Quarter`
        WHERE parenttype = 'Ethanol Supply Year'
        GROUP BY parent
        ORDER BY MAX(end_date) DESC
        LIMIT 1
        """
    )
    return res[0][0] if res else ""


def _get_quarters(supply_year):
    if not supply_year:
        return []
    meta = frappe.db.sql(
        """
        SELECT quarter, start_date, end_date
        FROM `tabEthanol Supply Quarter`
        WHERE parenttype = 'Ethanol Supply Year' AND parent = %(sy)s
        ORDER BY start_date ASC
        """,
        {"sy": supply_year},
        as_dict=True,
    )
    return [
        {
            "supply_year": supply_year,
            "quarter": (q.quarter or "").strip(),
            "key": (q.quarter or "").strip(),
            "start_date": str(q.start_date),
            "end_date": str(q.end_date),
        }
        for q in meta
    ]


def _resolve_quarter(fiscal_year, quarter, po_date, quarters):
    """Tagged Fiscal Year + Quarter wins; otherwise bucket by PO date."""
    quarter = (quarter or "").strip().upper()
    if fiscal_year and quarter:
        for q in quarters:
            if q["quarter"].upper() == quarter:
                return q["key"], "tagged"

    d = getdate(po_date) if po_date else None
    if d:
        for q in quarters:
            if getdate(q["start_date"]) <= d <= getdate(q["end_date"]):
                return q["key"], "date"
    return UNASSIGNED, "date"


# --------------------------------------------------------------------------
# Dispatch rows
# --------------------------------------------------------------------------
def _get_dispatch_rows(filters, supply_year, year_start, year_end, quarters):
    """
    One row per (Dispatch Order, Item) for the selected supply year:
      - orders tagged with this supply year, or
      - untagged orders whose PO date falls inside the supply year.

    Orders and deliveries are read in two light queries and merged in Python
    (no global scan of every Delivery Note Item, no joined-row multiplication).
    Supplied qty is NOT capped by any date.
    """
    params = {"sy": supply_year, "ys": year_start, "ye": year_end}
    where = [
        "di.docstatus = 1",
        """(di.custom_ethanol_fiscal_year = %(sy)s
            OR (IFNULL(di.custom_ethanol_fiscal_year, '') = ''
                AND di.po_date BETWEEN %(ys)s AND %(ye)s))""",
    ]
    dn_item_cond = ""

    if filters.get("company"):
        where.append("di.company = %(company)s")
        params["company"] = filters.company
    if filters.get("plant"):
        where.append("di.branch = %(plant)s")
        params["plant"] = filters.plant
    if filters.get("customer"):
        where.append("di.customer_name = %(customer)s")
        params["customer"] = filters.customer
    if filters.get("po_no"):
        where.append("di.po_no LIKE %(po_no)s")
        params["po_no"] = f"%{filters.po_no}%"
    if filters.get("item_code"):
        where.append("dii.item_code = %(item_code)s")
        dn_item_cond = " AND dni.item_code = %(item_code)s"
        params["item_code"] = filters.item_code

    base_rows = frappe.db.sql(
        f"""
        SELECT
            di.company,
            di.branch        AS plant,
            di.customer_name,
            di.po_no,
            di.po_date,
            di.name          AS dispatch_order,
            di.custom_ethanol_fiscal_year AS fiscal_year,
            di.custom_quarter             AS tagged_quarter,
            dii.item_code,
            it.item_name,
            it.disabled      AS item_disabled,
            it.stock_uom     AS stock_uom,
            SUM(dii.qty)     AS order_qty,
            MAX(dii.uom)     AS uom
        FROM `tabDispatch Order` di
        INNER JOIN `tabDispatch Order Item` dii ON dii.parent = di.name
        LEFT JOIN `tabItem` it ON it.name = dii.item_code
        WHERE {" AND ".join(where)}
        GROUP BY di.name, dii.item_code
        ORDER BY it.item_name ASC, di.customer_name ASC, di.po_date DESC
        """,
        params,
        as_dict=True,
    )

    # supplied qty, only for the dispatch orders in scope
    supplied = {}
    orders = list({r.dispatch_order for r in base_rows})
    for chunk in _chunks(orders):
        p = {"orders": tuple(chunk)}
        if filters.get("item_code"):
            p["item_code"] = filters.item_code
        res = frappe.db.sql(
            f"""
            SELECT dni.custom_dispatch_order AS dispatch_order,
                   dni.item_code,
                   SUM(dni.qty) AS qty
            FROM `tabDelivery Note Item` dni
            INNER JOIN `tabDelivery Note` dn ON dn.name = dni.parent
            WHERE dni.custom_dispatch_order IN %(orders)s
              AND dn.docstatus = 1
              AND dn.is_return = 0
              {dn_item_cond}
            GROUP BY dni.custom_dispatch_order, dni.item_code
            """,
            p,
            as_dict=True,
        )
        for s in res:
            supplied[(s.dispatch_order, s.item_code)] = flt(s.qty)

    rows = []
    items_map = {}
    for r in base_rows:
        order_qty = flt(r.order_qty)
        supplied_qty = supplied.get((r.dispatch_order, r.item_code), 0.0)
        pending = order_qty - supplied_qty
        item_name = r.item_name or r.item_code

        quarter_key, quarter_source = _resolve_quarter(
            r.fiscal_year, r.tagged_quarter, r.po_date, quarters
        )

        rows.append(
            {
                "company": r.company or "",
                "plant": r.plant or "",
                "customer_name": r.customer_name or "",
                "po_no": r.po_no or "",
                "po_date": str(r.po_date) if r.po_date else "",
                "dispatch_order": r.dispatch_order,
                "fiscal_year": r.fiscal_year or "",
                "quarter_key": quarter_key,
                "quarter_source": quarter_source,
                "item_code": r.item_code,
                "item_name": item_name,
                "order_qty": order_qty,
                "supplied_qty": supplied_qty,
                "pending_qty": pending,
                "uom": r.uom or "",
            }
        )

        it = items_map.get(r.item_code)
        if not it:
            it = items_map[r.item_code] = {
                "item_code": r.item_code,
                "item_name": item_name,
                "uom": r.uom or "",
                "order_qty": 0.0,
                "supplied_qty": 0.0,
                "pending_qty": 0.0,
                "disabled": bool(r.item_disabled),
                "stock_uom": r.stock_uom or "",
            }
        it["order_qty"] += order_qty
        it["supplied_qty"] += supplied_qty
        it["pending_qty"] += pending

    return rows, items_map


# --------------------------------------------------------------------------
# Stock & Dispatch summary (as-on date only affects this)
# --------------------------------------------------------------------------
def _build_stock_summary(filters, as_on, items):
    """
    closing_qty  = stock as on `as_on` (Stock Ledger Entry up to that date)
    dispatch_qty = Delivery Note qty dispatched ON `as_on`
    stock_qty    = closing_qty + dispatch_qty  (stock before that day's dispatch)
    balance_qty  = closing_qty                 (stock after dispatch)
    """
    items = sorted(
        (i for i in items if not i.get("disabled")),
        key=lambda i: (i.get("item_name") or "").lower(),
    )
    if not items:
        return []

    item_codes = tuple(i["item_code"] for i in items)
    closing = _get_closing_stock(filters, as_on, item_codes)
    dispatched = _get_dispatch_on_date(filters, as_on, item_codes)

    data = []
    totals = {
        "item_code": "TOTAL",
        "item_name": "",
        "uom": "",
        "stock_qty": 0.0,
        "stock_kl": 0.0,
        "dispatch_qty": 0.0,
        "balance_qty": 0.0,
        "balance_kl": 0.0,
        "as_on": as_on,
    }

    for item in items:
        code = item["item_code"]
        bal = flt(closing.get(code))
        disp = flt(dispatched.get(code))
        stock = bal + disp

        is_litre = (item.get("stock_uom") or "").strip().lower() in LITRE_UOMS
        stock_kl = stock / 1000.0 if is_litre else None
        balance_kl = bal / 1000.0 if is_litre else None

        data.append(
            {
                "item_code": code,
                "item_name": item["item_name"],
                "uom": item.get("stock_uom") or item.get("uom"),
                "stock_qty": stock,
                "stock_kl": stock_kl,
                "dispatch_qty": disp,
                "balance_qty": bal,
                "balance_kl": balance_kl,
                "as_on": as_on,
            }
        )
        totals["stock_qty"] += stock
        totals["dispatch_qty"] += disp
        totals["balance_qty"] += bal
        if is_litre:
            totals["stock_kl"] += stock_kl
            totals["balance_kl"] += balance_kl

    data.append(totals)
    return data


def _get_closing_stock(filters, as_on, item_codes):
    params = {"as_on": as_on, "item_codes": item_codes}
    join = ""
    cond = ""

    if filters.get("warehouse"):
        cond += " AND sle.warehouse = %(warehouse)s"
        params["warehouse"] = filters.warehouse
    if filters.get("company"):
        cond += " AND sle.company = %(company)s"
        params["company"] = filters.company
    if filters.get("plant"):
        join = "INNER JOIN `tabWarehouse` wh ON wh.name = sle.warehouse"
        cond += " AND wh.custom_branch = %(plant)s"
        params["plant"] = filters.plant

    res = frappe.db.sql(
        f"""
        SELECT sle.item_code, SUM(sle.actual_qty) AS qty
        FROM `tabStock Ledger Entry` sle
        {join}
        WHERE sle.item_code IN %(item_codes)s
          AND sle.is_cancelled = 0
          AND sle.posting_date <= %(as_on)s
          {cond}
        GROUP BY sle.item_code
        """,
        params,
        as_dict=True,
    )
    return {r.item_code: flt(r.qty) for r in res}


def _get_dispatch_on_date(filters, as_on, item_codes):
    params = {"as_on": as_on, "item_codes": item_codes}
    join = ""
    cond = ""

    if filters.get("warehouse"):
        cond += " AND dni.warehouse = %(warehouse)s"
        params["warehouse"] = filters.warehouse

    if filters.get("company") or filters.get("plant"):
        join = "INNER JOIN `tabDispatch Order` do ON do.name = dni.custom_dispatch_order"
        if filters.get("company"):
            cond += " AND do.company = %(company)s"
            params["company"] = filters.company
        if filters.get("plant"):
            cond += " AND do.branch = %(plant)s"
            params["plant"] = filters.plant

    res = frappe.db.sql(
        f"""
        SELECT dni.item_code, SUM(dni.qty) AS qty
        FROM `tabDelivery Note Item` dni
        INNER JOIN `tabDelivery Note` dn ON dn.name = dni.parent
        {join}
        WHERE dni.item_code IN %(item_codes)s
          AND dn.docstatus = 1
          AND dn.is_return = 0
          AND dn.posting_date = %(as_on)s
          {cond}
        GROUP BY dni.item_code
        """,
        params,
        as_dict=True,
    )
    return {r.item_code: flt(r.qty) for r in res}


# --------------------------------------------------------------------------
# Ethanol allocation (selected supply year only)
# --------------------------------------------------------------------------
def _allocation_field_for(item_code, item_name):
    field = ALLOCATION_ITEM_FIELD_MAP.get(item_code) or ALLOCATION_ITEM_FIELD_MAP.get(item_name)
    if field:
        return field
    text = f"{item_code} {item_name}".lower()
    for keyword, field in ALLOCATION_FEEDSTOCK_KEYWORDS:
        if keyword in text:
            return field
    return None


def _get_quarter_allocations(rows, items_map, supply_year, quarters, filters):
    """Allocation buckets keyed by quarter key, for the selected supply year."""
    plants = {r["plant"] for r in rows if r["plant"]}
    if filters.get("plant"):
        plants.add(filters.plant)
    item_fields = {}
    for code, it in items_map.items():
        field = _allocation_field_for(code, it["item_name"])
        if field:
            item_fields[code] = field
    if not plants or not item_fields:
        return {}

    recs = frappe.db.sql(
        """
        SELECT aq.quarter,
               SUM(aq.ethanol_from_dfg)   AS ethanol_from_dfg,
               SUM(aq.ethanol_from_maize) AS ethanol_from_maize,
               SUM(aq.ethanol_from_fci)   AS ethanol_from_fci
        FROM `tabEthanol Allocation` ea
        INNER JOIN `tabEthanol Allocation Quarter` aq
            ON aq.parent = ea.name
            AND aq.parenttype = 'Ethanol Allocation'
            AND aq.parentfield = 'allocation'
        WHERE ea.docstatus < 2
          AND ea.ethanol_supply_year = %(sy)s
          AND ea.plant IN %(plants)s
        GROUP BY aq.quarter
        """,
        {"sy": supply_year, "plants": tuple(plants)},
        as_dict=True,
    )

    key_by_label = {q["quarter"].upper(): q["key"] for q in quarters}
    allocations = {code: {} for code in item_fields}
    for rec in recs:
        key = key_by_label.get((rec.quarter or "").strip().upper())
        if not key:
            continue
        for code, field in item_fields.items():
            bucket = allocations[code]
            bucket[key] = bucket.get(key, 0.0) + flt(rec.get(field))
    return allocations