"""Production Monitoring Dashboard - backend (optimised).

Why it is fast now
------------------
BEFORE: get_trends() called dmr.build_section_rows() once per day (~31x). Each call ran dozens of queries, including
        a Stock Ledger scan from the beginning of time (stock balance) that the dashboard never even uses, plus
        N+1 UOM look-ups, get_doc() per plant/quarter, etc.  get_dashboard() repeated per-plant queries twice.
NOW:    * every metric is ONE grouped SQL for the whole range/month (group by plant, DMR-day, item)
        * all day-wise maths happens in Python on those few rows
        * Ethanol Allocation / Supply Year / UOM factors are read in 4 queries total and cached
        * both endpoints are cached for a few minutes ("Reload Data" bypasses the cache)

Numbers are identical to dmr.py: DMR day = 06:00 -> next day 06:00, same item codes, same UOM conversion,
same recovery / steam formulas.  (One deliberate change: fuel cost is bucketed by the DMR day too, so it lines up
with the BL produced on that day.)
"""
from collections import defaultdict

import frappe
from frappe.utils import add_days, cint, date_diff, flt, get_first_day, get_last_day, getdate, nowdate, now_datetime

from informatics_custom_apps.eth.page.dmr import dmr  # distillery DMR page (eth/page/dmr/dmr.py)

ALLOC_DT = "Ethanol Allocation"
YEAR_DT = "Ethanol Supply Year"

CACHE_DASH = 300      # seconds
CACHE_TREND = 600
CACHE_PLAN = 600
CACHE_FACTOR = 3600

# Parameter / Product filter  ->  (label, item codes)   (same codes as PRODUCTION_ITEMS in dmr.py)
PRODUCTS = {
    "all": ("All Products (Ethanol + ENA)", ["100114", "100112", "100113", "100122", "100120"]),
    "ethanol": ("Ethanol", ["100114", "100112", "100113"]),
    "ena": ("ENA", ["100122", "100120"]),
    "rs": ("Rectified Spirit", ["100130", "100128"]),
}
# Ethanol Allocation only plans ethanol; the other filters show achieved only.
TARGET_PRODUCTS = ("all", "ethanol")

# Allocation column -> finished-goods item (same mapping as the RM planning report)
FG_ITEM = {"ethanol_from_dfg": "100112", "ethanol_from_maize": "100114", "ethanol_from_fci": "100113"}

# Targets that are NOT in Ethanol Allocation. Edit here; add a plant name key to override the defaults.
DEFAULT_CFG = {
    "rated_boiler_tph": 48.0, "steam_cost_target": 5.72, "steam_consumption_target": 3.84,
    "fermenter_rs_std": 0.2, "fermenter_rst_std": 1.5,
}
PLANT_CFG = {
    # "RSL Loukha": {"rated_boiler_tph": 40.0},
}

# Plants to list even with no allocation and no production (exact Branch names)
EXTRA_PLANTS = []

# Fixed targets in litres per day. They REPLACE Ethanol Allocation for the matching plant.
# (word found in the Branch name, litres per day); list order = chart order. Use [] to go back to Allocation only.
FIXED_TARGETS = [
    ("superior", 300000), ("louhka", 225000), ("karnal", 250000), ("belwara", 105000),
    ("karimganj", 240000), ("eth", 90000), ("buttar", 315000),
]

# Fermenter table rows -> DMR row that feeds it. None = shows a dash (no per-fermenter source yet).
FERMENTERS = {"rs": ["F.2", None, None, None], "rst": ["F.3", None, None, None]}

# ------------------------------------------------------------------ constants derived from dmr.py
_SHIFT = f"DATE(TIMESTAMP(se.posting_date, se.posting_time) - INTERVAL '{dmr.DAY_START_TIME}' HOUR_SECOND)"
PROD_CODES = [c[0] for c in dmr.PRODUCTION_ITEMS]                       # A.1 - A.7 (all BL)
RM = {"maize": "106444", "dfg": "100474", "fci": "106448"}               # Quintal
FUEL_CODES = [c[0] for c in dmr.FUEL_ITEMS] + [str(c) for g in dmr.FUEL_ITEM_GROUPS for c in g[3]]
STEAM_FIELDS = [c[0] for c in dmr.BOILER_STEAM_CONSUMED_ITEMS]


# ------------------------------------------------------------------ small helpers
def _cache():
    return frappe.cache()


def _factors(uom, codes):
    """{item_code: factor to convert stock-UOM qty -> uom}. Cached 1h (UOM conversions rarely change)."""
    store = _cache().get_value("pmd_factors") or {}
    dirty = False
    for c in codes:
        k = f"{uom}:{c}"
        if k not in store:
            store[k] = dmr.get_stock_to_target_factor(c, uom)
            dirty = True
    if dirty:
        _cache().set_value("pmd_factors", store, expires_in_sec=CACHE_FACTOR)
    return {c: store[f"{uom}:{c}"] for c in codes}


def _stock_by_day(entry_type, f, t, codes, plants=None):
    """Material Receipt / Issue grouped by (plant, DMR day, item) for the whole [f, t] in ONE query."""
    if not codes or (plants is not None and not plants):
        return []
    v = {"type": entry_type, "f": f, "t": t, "d0": f, "d1": add_days(t, 1), "codes": list(codes)}
    cond = ""
    if plants is not None:
        cond = " and se.branch in %(plants)s"
        v["plants"] = list(plants)
    rows = frappe.db.sql(f"""
        select se.branch plant, {_SHIFT} d, sed.item_code,
               sum(sed.qty * sed.conversion_factor) qty, sum(sed.basic_amount) amt
        from `tabStock Entry` se
        join `tabStock Entry Detail` sed on sed.parent = se.name
        where se.docstatus = 1 and se.stock_entry_type = %(type)s
          and se.posting_date between %(d0)s and %(d1)s
          and sed.item_code in %(codes)s {cond}
        group by 1, 2, 3
        having d between %(f)s and %(t)s""", v, as_dict=1)
    for r in rows:
        r["d"] = getdate(r["d"])
    return rows


# ------------------------------------------------------------------ plan / targets (5 queries, cached)
def _producing_plants():
    """Branches with a submitted production receipt in the last 12 months."""
    codes = set(PROD_CODES)
    for _label, items in PRODUCTS.values():
        codes.update(items)
    return set(frappe.db.sql_list("""
        select distinct se.branch
        from `tabStock Entry` se
        join `tabStock Entry Detail` sed on sed.parent = se.name
        where se.docstatus = 1 and se.stock_entry_type = 'Material Receipt'
          and se.posting_date >= %(since)s
          and sed.item_code in %(codes)s
          and ifnull(se.branch, '') != ''""",
        {"since": add_days(nowdate(), -365), "codes": tuple(codes)}))


def _load_plan():
    hit = _cache().get_value("pmd_plan")
    if hit:
        return hit

    years = frappe.get_all(YEAR_DT, filters={"disabled": 0}, fields=["name", "year_start_date", "year_end_date"])
    ymap = {y.name: y for y in years}
    allocs = frappe.get_all(ALLOC_DT, fields=["name", "plant", "ethanol_supply_year"], order_by="creation asc")
    alloc_plants = {a.plant for a in allocs if a.plant}
    plants = sorted(alloc_plants | _producing_plants() | set(EXTRA_PLANTS), key=lambda p: (_fixed(p)[0], p))
    latest = {}                       # (plant, year) -> newest allocation (same rule as before: creation desc)
    for a in allocs:
        if a.plant and a.ethanol_supply_year in ymap:
            latest[(a.plant, a.ethanol_supply_year)] = a.name
    names = list(set(latest.values()))

    quarters = frappe.get_all("Ethanol Supply Quarter", filters={"parent": ["in", list(ymap) or [""]], "parenttype": YEAR_DT},
                              parent_doctype=YEAR_DT, fields=["parent", "quarter", "start_date", "end_date"]) if ymap else []
    arows = frappe.get_all("Ethanol Allocation Quarter", filters={"parent": ["in", names], "parenttype": ALLOC_DT},
                           parent_doctype=ALLOC_DT, fields=["parent", "quarter"] + list(FG_ITEM)) if names else []
    recs = frappe.get_all("Recovery", filters={"parent": ["in", names], "parenttype": ALLOC_DT},
                          parent_doctype=ALLOC_DT, fields=["parent", "maize", "dfg", "fci"], order_by="idx asc") if names else []
    fac = {r[0]: flt(r[1]) or 1 for r in frappe.db.sql(
        """select parent, max(conversion_factor) from `tabUOM Conversion Detail`
           where parenttype = 'Item' and parent in %s group by parent""", [tuple(FG_ITEM.values())])}

    per_q = defaultdict(lambda: defaultdict(float))            # alloc name -> quarter -> litres
    for r in arows:
        per_q[r.parent][r.quarter] += sum(flt(r.get(c)) * fac.get(i, 1) for c, i in FG_ITEM.items())
    first_rec = {}
    for r in recs:
        first_rec.setdefault(r.parent, {"maize": flt(r.maize), "dfg": flt(r.dfg), "fci": flt(r.fci)})
    qs_by_year = defaultdict(list)
    for q in quarters:
        qs_by_year[q.parent].append(q)

    segs = defaultdict(list)          # plant -> [(start, end, litres per day)]
    recovery = defaultdict(list)      # plant -> [(year start, year end, {maize,dfg,fci})]
    for (plant, year), name in latest.items():
        y = ymap[year]
        if name in first_rec:
            recovery[plant].append((str(y.year_start_date), str(y.year_end_date), first_rec[name]))
        for q in qs_by_year.get(year, []):
            if not (q.start_date and q.end_date) or q.quarter not in per_q[name]:
                continue
            days = date_diff(q.end_date, q.start_date) + 1
            segs[plant].append((str(q.start_date), str(q.end_date), per_q[name][q.quarter] / days))

    plan = {"plants": plants, "segs": dict(segs), "recovery": dict(recovery)}
    _cache().set_value("pmd_plan", plan, expires_in_sec=CACHE_PLAN)
    return plan


def _plants(plan):
    """Plants for the dropdown / buttons: allocated, producing and EXTRA_PLANTS; else all enabled Branches."""
    if plan["plants"]:
        return plan["plants"]
    filters = {"disabled": 0} if frappe.db.has_column("Branch", "disabled") else {}
    return frappe.get_all("Branch", filters=filters, pluck="name", order_by="name")


def _fixed(plant):
    """(position, litres per day) from FIXED_TARGETS, matched on whole words of the Branch name."""
    words = (plant or "").lower().split()
    for i, (word, per_day) in enumerate(FIXED_TARGETS):
        if word in words:
            return i, per_day
    return len(FIXED_TARGETS), None


def _target(plan, plant, a, b):
    """Allocation (litres) prorated by the days of each quarter that fall inside [a, b]."""
    fixed = _fixed(plant)[1]
    if fixed:
        return fixed * max(date_diff(b, a) + 1, 0)
    total = 0
    for s, e, per_day in plan["segs"].get(plant, []):
        lo, hi = max(getdate(s), a), min(getdate(e), b)
        if hi >= lo:
            total += per_day * (date_diff(hi, lo) + 1)
    return total


def _target_on(plan, plant, d):
    fixed = _fixed(plant)[1]
    if fixed:
        return fixed
    return sum(pd for s, e, pd in plan["segs"].get(plant, []) if getdate(s) <= d <= getdate(e))


def _plant_cfg(plan, plant, on_date):
    cfg = dict(DEFAULT_CFG, **PLANT_CFG.get(plant, {}))
    for ys, ye, r in plan["recovery"].get(plant, []):
        if getdate(ys) <= on_date <= getdate(ye):
            cfg.update({f"recovery_target_{k}": flt(r.get(k)) for k in ("maize", "dfg", "fci")})
    return cfg


def _row(plant, target, achieved):
    return {"plant": plant, "target": target, "achieved": achieved,
            "pct": round(achieved * 100 / target) if target else None}


# ------------------------------------------------------------------ API: summary
@frappe.whitelist()
def get_dashboard(from_date, to_date, plant=None, product="all", month=None, refresh=0):
    frappe.has_permission(ALLOC_DT, "read", throw=True)
    f, t = getdate(from_date), getdate(to_date)
    if t < f:
        f, t = t, f
    product = product if product in PRODUCTS else "all"
    key = f"pmd_dash:{f}:{t}:{plant or '*'}:{product}:{month or ''}"
    if cint(refresh):
        _cache().delete_value("pmd_plan")
    else:
        hit = _cache().get_value(key)
        if hit:
            hit["cached"] = True
            return hit

    plan = _load_plan()
    codes = PRODUCTS[product][1]
    has_t = product in TARGET_PRODUCTS
    all_plants = _plants(plan)
    plants = [plant] if plant else all_plants

    # month window for cumulative: month start -> yesterday (or month end); independent of the date range
    m_start = get_first_day(getdate(month) if month else t)
    m_full_end = getdate(get_last_day(m_start))
    m_end = min(m_full_end, add_days(getdate(nowdate()), -1))
    n_month = date_diff(m_full_end, m_start) + 1

    # ONE query for everything: min(from, month start) .. max(to, month end)
    lo = min(f, m_start)
    hi = max(t, m_end) if m_end >= m_start else t
    fac = _factors("BL", codes)
    by_day = defaultdict(lambda: defaultdict(float))                  # plant -> day -> litres
    for r in _stock_by_day("Material Receipt", lo, hi, codes, plants):
        by_day[r["plant"]][r["d"]] += flt(r["qty"]) * fac[r["item_code"]]

    def ach(p, a, b):
        return sum(v for d, v in by_day[p].items() if a <= d <= b)

    rows = [_row(p, _target(plan, p, f, t) if has_t else 0, ach(p, f, t)) for p in plants]
    target, achieved = sum(r["target"] for r in rows), sum(r["achieved"] for r in rows)
    # Ach % and variance compare only plants that have a target
    achieved_t = sum(r["achieved"] for r in rows if r["target"])

    c_target = c_ach = c_ach_t = 0
    done = max(date_diff(m_end, m_start) + 1, 0)
    if done:
        for p in plants:
            p_target = _target(plan, p, m_start, m_end) if has_t else 0
            c_target += p_target
            c_ach += ach(p, m_start, m_end)
            if p_target:
                c_ach_t += ach(p, m_start, m_end)
    month_target = sum(_target(plan, p, m_start, m_full_end) for p in plants) if has_t else 0
    remaining = n_month - done
    # month-end projection against plan, again only for plants with a target
    month_ach_t = sum(ach(p, m_start, m_end) for p in plants
                      if has_t and _target(plan, p, m_start, m_full_end)) if done else 0
    cum = {"target": c_target, "achieved": c_ach, "achieved_t": c_ach_t, "days": done, "label": m_start.strftime("%B %Y"),
           "end": m_end.strftime("%d %b %Y"), "month_days": n_month, "month_target": month_target,
           "projected": (c_ach / done * n_month) if done else None,
           "projected_t": (month_ach_t / done * n_month) if done else None,
           "required_daily": max((month_target - month_ach_t) / remaining, 0) if (has_t and remaining > 0 and done) else None}

    # day-by-day series of the ACTIVE MONTH (selected plants together); `in_range` marks the selected from/to window
    n = date_diff(t, f) + 1
    cutoff = min(hi, getdate(nowdate()))
    daily = {"labels": [], "achieved": [], "achieved_t": [], "target": [], "in_range": []}
    for i in range(n_month):
        d = add_days(m_start, i)
        daily["labels"].append(str(d))
        daily["achieved"].append(round(sum(by_day[p].get(d, 0) for p in plants)) if d <= cutoff else None)
        daily["target"].append(round(sum(_target_on(plan, p, d) for p in plants)) if has_t else None)
        daily["achieved_t"].append(round(sum(by_day[p].get(d, 0) for p in plants if _target_on(plan, p, d))))
        daily["in_range"].append(1 if f <= d <= t else 0)

    res = {
        "all_plants": all_plants, "rows": rows, "days": n, "target": target, "achieved": achieved, "achieved_t": achieved_t,
        "has_target": has_t,
        "cum": cum, "daily": daily, "products": {k: v[0] for k, v in PRODUCTS.items()},
        "generated": str(now_datetime()), "cached": False,
    }
    _cache().set_value(key, res, expires_in_sec=CACHE_DASH)
    return res


# ------------------------------------------------------------------ API: month trends for one plant
@frappe.whitelist()
def get_trends(plant, month, refresh=0):
    """Full-month daily series for one plant: 4 queries for the whole month (was ~31 x dozens)."""
    frappe.has_permission(ALLOC_DT, "read", throw=True)
    start, end = getdate(get_first_day(month)), getdate(get_last_day(month))
    key = f"pmd_trends:{plant}:{start}"
    if not cint(refresh):
        hit = _cache().get_value(key)
        if hit:
            hit["cached"] = True
            return hit

    plan = _load_plan()
    n = date_diff(end, start) + 1
    last = min(end, getdate(nowdate()))
    names = ("boiler", "maize", "dfg", "fci", "steam_cost", "steam_cons", "rs", "rst", "prod")
    out = {k: [None] * n for k in names}

    bl_f = _factors("BL", PROD_CODES)
    q_f = _factors("Quintal", list(RM.values()))

    prod = defaultdict(lambda: defaultdict(float))        # day -> item -> BL
    for r in _stock_by_day("Material Receipt", start, last, PROD_CODES, [plant]):
        prod[r["d"]][r["item_code"]] += flt(r["qty"]) * bl_f[r["item_code"]]

    issued = defaultdict(lambda: defaultdict(float))      # day -> item -> stock qty
    fuel_cost = defaultdict(float)
    for r in _stock_by_day("Material Issue", start, last, list(RM.values()) + FUEL_CODES, [plant]):
        if r["item_code"] in RM.values():
            issued[r["d"]][r["item_code"]] += flt(r["qty"])
        else:
            fuel_cost[r["d"]] += flt(r["amt"])

    lab = {getdate(r.d): r for r in frappe.db.sql("""
        select `date` d, sum(maize_opening_balance) o_maize, sum(dfg_opening_balance) o_dfg, sum(fci_opening_balance) o_fci,
               sum(maize_closing_balance) c_maize, sum(dfg_closing_balance) c_dfg, sum(fci_closing_balance) c_fci,
               avg(fermenter_rs) rs, avg(fermenter_rst) rst
        from `tabDMR Technical Lab Parameters`
        where plant = %s and `date` between %s and %s group by `date`""", (plant, start, last), as_dict=1)}

    steam_sql = " + ".join(f"ifnull({c}, 0)" for c in STEAM_FIELDS)
    boiler = {getdate(r.d): r for r in frappe.db.sql(f"""
        select `date` d, avg(float_hrth) tph, sum({steam_sql}) steam
        from `tabDMR Boiler And Turbine Parameters`
        where plant = %s and `date` between %s and %s group by `date`""", (plant, start, last), as_dict=1)}

    nz = lambda v: round(v, 2) if flt(v) else None
    for i in range(date_diff(last, start) + 1):
        d = add_days(start, i)
        p, l, b = prod.get(d, {}), lab.get(d), boiler.get(d)
        bl = sum(p.values())
        out["prod"][i] = round(bl) if bl else None
        if b:
            out["boiler"][i] = nz(b.tph)
        if l:
            out["rs"][i], out["rst"][i] = nz(l.rs), nz(l.rst)

        def consumed(code, o, c):                        # net of WIP, in Quintal (same formula as dmr.py)
            fc = q_f[code]
            return (flt(l[o] if l else 0) * fc) + flt(issued[d].get(code)) * fc - (flt(l[c] if l else 0) * fc)

        def rec(num, den):
            return round(num / den, 2) if den else 0

        out["maize"][i] = nz(rec(p.get("100122", 0) + p.get("100114", 0), consumed(RM["maize"], "o_maize", "c_maize")))
        out["dfg"][i] = nz(rec(p.get("100120", 0) + p.get("100112", 0), consumed(RM["dfg"], "o_dfg", "c_dfg")))
        out["fci"][i] = nz(rec(p.get("100113", 0), consumed(RM["fci"], "o_fci", "c_fci")))
        if bl:
            out["steam_cons"][i] = nz(flt(b.steam if b else 0) * 1000 / bl)     # KG per BL
            out["steam_cost"][i] = nz(fuel_cost.get(d, 0) / bl)                  # fuel cost per BL

    cfg = _plant_cfg(plan, plant, start)
    res = {
        "plant": plant, "start": str(start), "days": n, "series": out, "fermenters": FERMENTERS,
        "targets": {k: flt(cfg.get(k)) for k in (
            "rated_boiler_tph", "recovery_target_maize", "recovery_target_dfg", "recovery_target_fci",
            "steam_cost_target", "steam_consumption_target", "fermenter_rs_std", "fermenter_rst_std")},
        "generated": str(now_datetime()), "cached": False,
    }
    _cache().set_value(key, res, expires_in_sec=CACHE_TREND)
    return res


# ------------------------------------------------------------------ API: plant drill-down (modal)
@frappe.whitelist()
def get_plant_drill(plant, month, refresh=0):
    """Daily target vs actual for ONE plant over the active month + MTD totals (1 grouped query)."""
    frappe.has_permission(ALLOC_DT, "read", throw=True)
    start, end = getdate(get_first_day(month)), getdate(get_last_day(month))
    key = f"pmd_drill:{plant}:{start}"
    if not cint(refresh):
        hit = _cache().get_value(key)
        if hit:
            hit["cached"] = True
            return hit

    plan = _load_plan()
    cutoff = min(end, add_days(getdate(nowdate()), -1))          # completed days only (same rule as the cumulative panel)
    codes = PRODUCTS["all"][1]
    fac = _factors("BL", codes)
    ethanol_codes = set(PRODUCTS["ethanol"][1])
    by_day, eth, ena = defaultdict(float), 0, 0
    if cutoff >= start:
        for r in _stock_by_day("Material Receipt", start, cutoff, codes, [plant]):
            v = flt(r["qty"]) * fac[r["item_code"]]
            by_day[r["d"]] += v
            if r["item_code"] in ethanol_codes:
                eth += v
            else:
                ena += v

    daily = {"labels": [], "achieved": [], "target": []}
    t_to = a_to = 0
    for i in range(date_diff(end, start) + 1):
        d = add_days(start, i)
        tgt = _target_on(plan, plant, d)
        daily["labels"].append(str(d))
        daily["target"].append(round(tgt))
        if d <= cutoff:
            v = by_day.get(d, 0)
            daily["achieved"].append(round(v))
            t_to += tgt
            a_to += v
        else:
            daily["achieved"].append(None)

    res = {"plant": plant, "label": start.strftime("%B %Y"), "daily": daily, "target_to_date": t_to,
           "actual_to_date": a_to, "ethanol": eth, "ena": ena, "generated": str(now_datetime()), "cached": False}
    _cache().set_value(key, res, expires_in_sec=CACHE_DASH)
    return res

# ================================================================== SUGAR DASHBOARD (opened by the "Sugar" button)
# Day-level maths is NOT repeated here: it calls calc_day / aggregate / metrics of your Sugar DMR .py, so every
# number equals the DMR report.  Data: Sugar Process Data, zzStoppages, zzSteam And Power.
# Path of your Sugar DMR .py inside the app (folder name has brackets, so it is loaded by file path, not by import)
SUGAR_DMR_FILE = ("eth", "page", "dmr_(sugar)", "sugar_dmr.py")
CACHE_SUGAR = 300

# One entry per chart.  key = metric name used in sugar DMR metrics() (or a derived one, see _sugar_extra).
# target = season target (dashed red line, None = no line).  axis = [mode, y min, y max, interval]
SUGAR_CHARTS = [
    {"id": "down", "group": "proc", "title": "Down Time", "key": "down_time", "unit": "Hrs", "target": 5, "kind": "bar",
     "color": "#ef4444", "axis": ["manual", 0, 8, 2], "all_days": True},
    {"id": "loss", "group": "proc", "title": "Total Losses", "key": "tot_loss", "unit": "% Cane", "target": 1.82, "kind": "line",
     "color": "#dc2626", "axis": ["manual", 1, 3, 0.5]},
    {"id": "bagpol", "group": "proc", "title": "Bagasse Pol", "key": "bag_pol", "unit": "%", "target": 1.8, "kind": "line",
     "color": "#f59e0b", "axis": ["manual", 1, 3, 0.5]},
    {"id": "bagmoist", "group": "proc", "title": "Bagasse Moisture", "key": "bag_moist", "unit": "%", "target": 50, "kind": "line",
     "color": "#06b6d4", "axis": ["manual", 45, 55, 2]},
    {"id": "fcake", "group": "proc", "title": "Filter Cake", "key": "pc_pol", "unit": "%", "target": 1.7, "kind": "line",
     "color": "#8b5cf6", "axis": ["manual", 1, 3, 0.5]},
    {"id": "steam", "group": "proc", "title": "Steam Consumption", "key": "steam_sugar_pc", "unit": "% Cane", "target": 38, "kind": "line",
     "color": "#f97316", "axis": ["manual", 20, 50, 10]},
    {"id": "fuel", "group": "proc", "title": "Steam Fuel Ratio", "key": "fuel_ratio", "unit": "KgS/KgB", "target": 2.5, "kind": "line",
     "color": "#3b82f6", "axis": ["manual", 1, 4, 1]},
    {"id": "sip", "group": "proc", "title": "Sugar in Process", "key": "sugar_proc", "unit": "Qtls", "target": None, "kind": "line",
     "color": "#ec4899", "axis": ["auto", None, None, None]},
    {"id": "fmp", "group": "proc", "title": "Final Molasses Purity", "key": "fm_pty", "unit": "%", "target": 30, "kind": "line",
     "color": "#14b8a6", "axis": ["manual", 20, 40, 5]},
    {"id": "pexp", "group": "proc", "title": "Power Export", "key": "EY", "unit": "Units", "target": None, "kind": "bar",
     "color": "#0369a1", "axis": ["manual", 50000, 600000, 50000]},
    {"id": "sl", "group": "prod", "title": "Sugar Production – L", "key": "l31_pct", "unit": "%", "target": 10, "kind": "line",
     "color": "#eab308", "axis": ["manual", 0, 100, 10]},
    {"id": "sm", "group": "prod", "title": "Sugar Production – M", "key": "m_pct", "unit": "%", "target": 88, "kind": "line",
     "color": "#be123c", "axis": ["manual", 60, 100, 10]},
    {"id": "ss", "group": "prod", "title": "Sugar Production – S", "key": "s31_pct", "unit": "%", "target": 2, "kind": "line",
     "color": "#a855f7", "axis": ["auto", None, None, None]},
    {"id": "bold", "group": "prod", "title": "Sugar Production – Bold Grain Total (L+M)", "key": "bold_pct", "unit": "%", "target": 98,
     "kind": "line", "color": "#6366f1", "axis": ["manual", 20, 110, 10]},
    {"id": "rec", "group": "prod", "title": "Recovery", "key": "rec", "unit": "%", "target": None, "kind": "line",
     "color": "#0ea5e9", "axis": ["manual", 10, 14, 2]},
]


_SUGAR_MOD = None


def _sugar_mod():
    global _SUGAR_MOD
    if _SUGAR_MOD is None:
        import importlib.util
        import os
        path = frappe.get_app_path("informatics_custom_apps", *SUGAR_DMR_FILE)
        if not os.path.exists(path):
            frappe.throw(f"Sugar DMR file not found: {path}. Fix SUGAR_DMR_FILE in production_monitorin.py.")
        spec = importlib.util.spec_from_file_location("pmd_sugar_dmr", path)
        _SUGAR_MOD = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(_SUGAR_MOD)
    return _SUGAR_MOD


def _sugar_extra(x):
    """Metrics that sugar_dmr.metrics() does not return as a single key."""
    x["fm_pty"] = x["fm_pol"] * 100 / x["fm_bx"] if x.get("fm_bx") else 0
    x["m_pct"] = x["m30_pct"] + x["m31_pct"]
    x["bold_pct"] = x["l31_pct"] + x["m30_pct"] + x["m31_pct"]
    return x


def _sugar_plants():
    since = add_days(nowdate(), -400)
    return frappe.db.sql_list("""
        select plant from `tabSugar Process Data`
        where ifnull(plant, '') != '' and `date` >= %s group by plant order by max(`date`) desc, plant""", since)


@frappe.whitelist()
def get_sugar_dashboard(from_date, to_date, plant=None, refresh=0):
    """One call for the whole Sugar page: a value per DMR day for every chart in SUGAR_CHARTS."""
    sg = _sugar_mod()
    frappe.has_permission(sg.SPD, "read", throw=True)
    f, t = getdate(from_date), getdate(to_date)
    if t < f:
        f, t = t, f
    plants = _sugar_plants()
    plant = plant if plant in plants else (plants[0] if plants else None)
    key = f"pmd_sugar:{plant}:{f}:{t}"
    if not cint(refresh):
        hit = _cache().get_value(key)
        if hit:
            hit["cached"] = True
            return hit

    meta = [{k: c[k] for k in ("id", "group", "title", "unit", "target", "kind", "color", "axis")} for c in SUGAR_CHARTS]
    res = {"plants": plants, "plant": plant, "labels": [], "series": {c["id"]: [] for c in SUGAR_CHARTS}, "charts": meta,
           "generated": str(now_datetime()), "cached": False}
    if plant:
        S = {getdate(r.date): r for r in sg._fetch(sg.SPD, "date", None, plant, f, t)}
        P = {getdate(r.posting_date): r for r in sg._fetch(sg.STP, "posting_date", None, plant, f, t)}
        M = {getdate(r.posting_date): r for r in sg._fetch(sg.STM, "posting_date", None, plant, f, t)}
        last = min(t, getdate(nowdate()))
        for i in range(max(date_diff(last, f) + 1, 0)):
            d = add_days(f, i)
            s, p, m = S.get(d), P.get(d), M.get(d)
            day = sg.calc_day(s, p, m)
            day["_date"] = d
            x = _sugar_extra(sg.metrics(sg.aggregate([day]), is_day=True))
            has, any_row = bool(x["D"]), bool(s or p or m)
            res["labels"].append(str(d))
            for c in SUGAR_CHARTS:
                v = flt(x.get(c["key"]))
                if c.get("all_days"):
                    res["series"][c["id"]].append(round(v, 2) if any_row else 0)
                else:
                    res["series"][c["id"]].append(round(v, 2) if has and (v or c["key"] in ("tot_loss", "rec")) else None)
    _cache().set_value(key, res, expires_in_sec=CACHE_SUGAR)
    return res