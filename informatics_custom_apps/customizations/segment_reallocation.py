import frappe
from frappe.utils import flt
import traceback


SEGMENT_FIELDNAME = "segment"
WAREHOUSE_SEGMENT_FIELD = "custom_segment"

# Field on Warehouse that holds the plant (used for the inter-plant case). Adjust to your site.
WAREHOUSE_PLANT_FIELD = "custom_branch"

APPLICABLE_TYPES = ["Material Transfer"]

warehouse_cache = {}
warehouse_plant_cache = {}


def on_stock_entry_submit(doc, method=None):
    """
    Queue processing after Stock Entry submit.
    """

    if doc.stock_entry_type not in APPLICABLE_TYPES:
        return

    frappe.enqueue(
        process_stock_entry,
        queue="short",
        timeout=300,
        enqueue_after_commit=True,
        stock_entry_name=doc.name
    )


@frappe.whitelist()
def process_stock_entry(stock_entry_name):

    try:

        se = frappe.get_doc(
            "Stock Entry",
            stock_entry_name
        )

        if se.docstatus != 1:
            return

        if se.stock_entry_type not in APPLICABLE_TYPES:
            return

        if frappe.db.exists(
            "Journal Entry",
            {
                "cheque_no": se.name
            }
        ):
            return

        case1_rows = []

        for row in se.items:

            if not row.s_warehouse or not row.t_warehouse:
                continue

            src_gl, src_seg = get_warehouse_gl_and_segment(
                row.s_warehouse,
                se.company
            )

            tgt_gl, tgt_seg = get_warehouse_gl_and_segment(
                row.t_warehouse,
                se.company
            )

            if not src_seg or not tgt_seg:
                continue

            # both warehouses must resolve to a GL account, and it must be the same one
            if not src_gl or src_gl != tgt_gl:
                continue

            if src_seg != tgt_seg:
                # Case 1: same GL, different segments -> branch stays the row's branch
                case = 1
                src_branch = row.branch
                tgt_branch = row.branch

            else:
                # Case 3: same GL, same segment, different plants of the same company
                src_plant, src_company = get_warehouse_plant_and_company(row.s_warehouse)
                tgt_plant, tgt_company = get_warehouse_plant_and_company(row.t_warehouse)

                if src_company != se.company or tgt_company != se.company:
                    continue

                if not src_plant or not tgt_plant or src_plant == tgt_plant:
                    continue

                case = 3
                src_branch = src_plant
                tgt_branch = tgt_plant

            case1_rows.append(
                frappe._dict({
                    "case": case,
                    "item_code": row.item_code,
                    "qty": row.qty,
                    "amount": flt(row.amount),
                    "s_warehouse": row.s_warehouse,
                    "t_warehouse": row.t_warehouse,
                    "src_gl": src_gl,
                    "tgt_gl": tgt_gl,
                    "src_seg": src_seg,
                    "tgt_seg": tgt_seg,
                    "cost_center": row.cost_center,
                    "branch": row.branch,
                    "src_branch": src_branch,
                    "tgt_branch": tgt_branch,
                })
            )

        if not case1_rows:
            return

        handle_case1(
            case1_rows,
            se
        )

    except Exception:

        error = traceback.format_exc()

        frappe.log_error(
            title=f"Segment Reallocation Failed - {stock_entry_name}",
            message=error
        )

        try:

            frappe.db.rollback()

            se = frappe.get_doc(
                "Stock Entry",
                stock_entry_name
            )

            se.reload()

            if se.docstatus == 1:

                se.flags.ignore_permissions = True
                se.flags.ignore_links = True

                se.cancel()

                se.add_comment(
                    "Comment",
                    text=(
                        "Automatically cancelled because "
                        "Segment Reallocation Journal Entry "
                        "creation failed.\n\n"
                        f"Reason:\n{error}"
                    )
                )

        except Exception:

            frappe.db.rollback()

            frappe.log_error(
                title=f"Stock Entry Auto Cancel Failed - {stock_entry_name}",
                message=frappe.get_traceback()
            )

        raise



def handle_case1(rows, se):
    """
    Builds ONE Journal Entry for all qualifying rows of the Stock Entry:
      Case 1 (same GL, different segments)           -> segment moves, branch = row branch
      Case 3 (same GL, same segment, different plant) -> branch (plant) moves, segment unchanged
    """

    currency = frappe.get_cached_value(
        "Company",
        se.company,
        "default_currency"
    )

    meta = frappe.get_meta("Journal Entry Account")
    seg_df = meta.get_field(SEGMENT_FIELDNAME)

    original_fetch = None

    if seg_df:
        original_fetch = seg_df.fetch_from
        seg_df.fetch_from = None

    try:

        je = frappe.new_doc("Journal Entry")

        je.voucher_type = "Journal Entry"
        je.posting_date = se.posting_date
        je.company = se.company

        cases = sorted({row.case for row in rows})
        je.user_remark = (
            "Segment/plant reallocation (Case "
            + ", ".join(str(c) for c in cases)
            + f") for {se.name}"
        )

        je.cheque_no = se.name
        je.cheque_date = se.posting_date

        for row in rows:

            je.append(
                "accounts",
                {
                    "account": row.tgt_gl,
                    "debit_in_account_currency": flt(row.amount, 2),
                    "credit_in_account_currency": 0,
                    "account_currency": currency,
                    "cost_center": row.cost_center,
                    "branch": row.tgt_branch,

                    SEGMENT_FIELDNAME: row.tgt_seg
                }
            )

            je.append(
                "accounts",
                {
                    "account": row.src_gl,
                    "debit_in_account_currency": 0,
                    "credit_in_account_currency": flt(row.amount, 2),
                    "account_currency": currency,
                    "cost_center": row.cost_center,
                    "branch": row.src_branch,

                    SEGMENT_FIELDNAME: row.src_seg
                }
            )

        if not je.accounts:
            return

        je.flags.ignore_permissions = True
        je.flags.ignore_mandatory = True

        je.insert()
        je.submit()

        return je.name

    finally:
        if seg_df:
            seg_df.fetch_from = original_fetch


def get_warehouse_gl_and_segment(
    warehouse,
    company
):

    if warehouse in warehouse_cache:
        return warehouse_cache[
            warehouse
        ]

    wh = frappe.get_cached_value(
        "Warehouse",
        warehouse,
        [
            "account",
            WAREHOUSE_SEGMENT_FIELD
        ],
        as_dict=True
    )

    if not wh:
        return (
            None,
            None
        )

    gl = wh.get("account")

    seg = wh.get(
        WAREHOUSE_SEGMENT_FIELD
    )

    warehouse_cache[
        warehouse
    ] = (
        gl,
        seg
    )

    return (
        gl,
        seg
    )


def get_warehouse_plant_and_company(warehouse):

    if warehouse in warehouse_plant_cache:
        return warehouse_plant_cache[warehouse]

    wh = frappe.get_cached_value(
        "Warehouse",
        warehouse,
        [
            WAREHOUSE_PLANT_FIELD,
            "company"
        ],
        as_dict=True
    )

    result = (
        (wh.get(WAREHOUSE_PLANT_FIELD), wh.get("company"))
        if wh
        else (None, None)
    )

    warehouse_plant_cache[warehouse] = result

    return result