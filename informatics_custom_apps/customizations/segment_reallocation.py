import traceback

import frappe
from frappe.utils import flt

SEGMENT_FIELDNAME = "segment"  # Journal Entry Account segment field
WAREHOUSE_SEGMENT_FIELD = "custom_segment"
WAREHOUSE_PLANT_FIELD = "custom_branch"  # plant on Warehouse; adjust to your site

APPLICABLE_TYPES = ["Material Transfer"]


def on_stock_entry_submit(doc, method=None):
    """Queue reallocation after a Material Transfer Stock Entry is submitted."""
    if doc.stock_entry_type not in APPLICABLE_TYPES:
        return

    frappe.enqueue(
        process_stock_entry,
        queue="short",
        timeout=300,
        enqueue_after_commit=True,
        stock_entry_name=doc.name,
    )


def on_stock_entry_cancel(doc, method=None):
    """Cancel the reallocation JE(s) linked to this Stock Entry (runs in the same transaction, so a JE failure blocks the cancel)."""
    if doc.stock_entry_type not in APPLICABLE_TYPES:
        return

    # only our own JEs: linked via cheque_no and carrying the reallocation remark
    for name in frappe.get_all(
        "Journal Entry",
        filters={
            "cheque_no": doc.name,
            "docstatus": 1,
            "user_remark": ["like", "Segment/plant reallocation%"],
        },
        pluck="name",
    ):
        je = frappe.get_doc("Journal Entry", name)
        je.flags.ignore_permissions = True
        je.cancel()


@frappe.whitelist()
def process_stock_entry(stock_entry_name):
    try:
        se = frappe.get_doc("Stock Entry", stock_entry_name)

        if se.docstatus != 1 or se.stock_entry_type not in APPLICABLE_TYPES:
            return

        # already processed (JE is linked back through cheque_no)
        if frappe.db.exists("Journal Entry", {"cheque_no": se.name}):
            return

        rows = []

        for row in se.items:
            if not row.s_warehouse or not row.t_warehouse:
                continue

            src = get_warehouse_info(row.s_warehouse)
            tgt = get_warehouse_info(row.t_warehouse)

            src_gl, tgt_gl = src.get("account"), tgt.get("account")
            src_seg = src.get(WAREHOUSE_SEGMENT_FIELD)
            tgt_seg = tgt.get(WAREHOUSE_SEGMENT_FIELD)
            src_plant = src.get(WAREHOUSE_PLANT_FIELD)
            tgt_plant = tgt.get(WAREHOUSE_PLANT_FIELD)

            # both warehouses need a segment and the same GL account
            if not src_seg or not tgt_seg:
                continue
            if not src_gl or src_gl != tgt_gl:
                continue

            # plant moves only if both plants are set, differ and belong to this company
            plants_differ = bool(
                src_plant
                and tgt_plant
                and src_plant != tgt_plant
                and src.get("company") == se.company
                and tgt.get("company") == se.company
            )

            # Case 1: same GL + different segments -> segment moves (branch also moves if plants differ, else row branch)
            if src_seg != tgt_seg:
                case = 1
            # Case 3: same GL + same segment + different plants (same company) -> only branch (plant) moves
            elif plants_differ:
                case = 3
            else:
                continue

            if plants_differ:
                src_branch, tgt_branch = src_plant, tgt_plant
            else:
                src_branch = tgt_branch = row.branch

            rows.append(
                frappe._dict(
                    case=case,
                    amount=flt(row.amount),
                    src_gl=src_gl,
                    tgt_gl=tgt_gl,
                    src_seg=src_seg,
                    tgt_seg=tgt_seg,
                    cost_center=row.cost_center,
                    src_branch=src_branch,
                    tgt_branch=tgt_branch,
                )
            )

        if rows:
            create_reallocation_je(rows, se)

    except Exception:
        error = traceback.format_exc()
        frappe.log_error(
            title=f"Segment Reallocation Failed - {stock_entry_name}",
            message=error,
        )

        try:
            frappe.db.rollback()

            se = frappe.get_doc("Stock Entry", stock_entry_name)
            se.reload()

            if se.docstatus == 1:
                se.flags.ignore_permissions = True
                se.flags.ignore_links = True
                se.cancel()
                se.add_comment(
                    "Comment",
                    text=(
                        "Automatically cancelled because Segment Reallocation "
                        f"Journal Entry creation failed.\n\nReason:\n{error}"
                    ),
                )

        except Exception:
            frappe.db.rollback()
            frappe.log_error(
                title=f"Stock Entry Auto Cancel Failed - {stock_entry_name}",
                message=frappe.get_traceback(),
            )

        raise


def create_reallocation_je(rows, se):
    """One net-zero Journal Entry for all qualifying rows of the Stock Entry (Case 1 and/or Case 3)."""
    currency = frappe.get_cached_value("Company", se.company, "default_currency")

    # stop Segment being re-fetched from the account on insert, so our value is kept
    seg_df = frappe.get_meta("Journal Entry Account").get_field(SEGMENT_FIELDNAME)
    original_fetch = seg_df.fetch_from if seg_df else None

    if seg_df:
        seg_df.fetch_from = None

    try:
        je = frappe.new_doc("Journal Entry")
        je.voucher_type = "Journal Entry"
        je.posting_date = se.posting_date
        je.company = se.company
        je.user_remark = (
            "Segment/plant reallocation (Case "
            + ", ".join(str(c) for c in sorted({r.case for r in rows}))
            + f") for {se.name}"
        )
        je.cheque_no = se.name
        je.cheque_date = se.posting_date

        for r in rows:
            amount = flt(r.amount, 2)

            je.append("accounts", {
                "account": r.tgt_gl,
                "debit_in_account_currency": amount,
                "credit_in_account_currency": 0,
                "account_currency": currency,
                "cost_center": r.cost_center,
                "branch": r.tgt_branch,
                SEGMENT_FIELDNAME: r.tgt_seg,
            })

            je.append("accounts", {
                "account": r.src_gl,
                "debit_in_account_currency": 0,
                "credit_in_account_currency": amount,
                "account_currency": currency,
                "cost_center": r.cost_center,
                "branch": r.src_branch,
                SEGMENT_FIELDNAME: r.src_seg,
            })

        je.flags.ignore_permissions = True
        je.flags.ignore_mandatory = True
        je.insert()
        je.submit()

        return je.name

    finally:
        if seg_df:
            seg_df.fetch_from = original_fetch


def get_warehouse_info(warehouse):
    """GL account, segment, plant and company of a warehouse (frappe's cache, no stale module-level dicts)."""
    return frappe.get_cached_value(
        "Warehouse",
        warehouse,
        ["account", WAREHOUSE_SEGMENT_FIELD, WAREHOUSE_PLANT_FIELD, "company"],
        as_dict=True,
    ) or frappe._dict()