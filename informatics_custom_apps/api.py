import frappe
from frappe import _
import json
from frappe.utils import getdate, today, cint


@frappe.whitelist()
def reopen_loan(loan_name, reason):
    loan = frappe.get_doc("Loan", loan_name)
    ld= frappe.db.exists("Loan Disbursement", {"against_loan": loan_name, "docstatus": 1})
    # Update status
    if ld:
        loan.db_set("status", "Disbursed")
    else:
        loan.db_set("status", "Sanctioned")

    # Add comment with user input
    loan.add_comment(
        "Comment",
        _("{0} reopened this loan, Reason: {1}").format(frappe.session.user, reason)
    )

    frappe.db.commit()
    return {"status": "success"}


@frappe.whitelist()
def make_purchase_receipt_paddy(master, Items):
    try:
        existing = frappe.db.get_value(
            "Purchase Receipt",
            {
                "supplier": master.get("supplier"),
                "bill_no": master.get("bill_no"),
                "company": master.get("company"),
                "docstatus": ["<", 2],
            },
            "name",
        )
        if existing:
            return {
                "status": "success",
                "message": "Purchase Receipt Already Exists",
                "purchase_receipt": existing,
            }

        purchase_receipt = frappe.new_doc("Purchase Receipt")
        purchase_receipt.set_posting_time = 1
        purchase_receipt.posting_date = master.get("posting_date")
        purchase_receipt.company = master.get("company")
        purchase_receipt.vehicle_no = master.get("vehicle_no")
        purchase_receipt.supplier = master.get("supplier")
        purchase_receipt.branch = master.get("plant")
        purchase_receipt.bill_no = master.get("bill_no")
        purchase_receipt.bill_date = master.get("bill_date")
        purchase_receipt.supplier_warehouse = master.get("warehouse")
        purchase_receipt.custom_transport = master.get("custom_transport")
        purchase_receipt.custom_loading_unloading = master.get("custom_loading_unloading")
        purchase_receipt.cost_center = master.get("cost_center")
        purchase_receipt.custom_commission = master.get("custom_commission")

        for item in Items:
            purchase_order_item = frappe.db.get_value(
                "Purchase Order Item",
                {
                    "parent": item.get("purchase_order"),
                    "item_code": item.get("name")
                },
                "name"
            )

            purchase_receipt.append("items", {
                "item_code": item.get("name"),
                "purchase_order": item.get("purchase_order"),
                "purchase_order_item": purchase_order_item,
                "warehouse": master.get("warehouse"),
                "uom": frappe.get_value("Item", {"item_code": item.get("name")}, "stock_uom"),
                "qty": item.get("qty"),
                "custom_cane_type": item.get("cane_type"),
                "rate": item.get("rate")
            })

        purchase_receipt.tax_category = "In-State"
        tax_charge = frappe.get_value(
            "Branch",
            {"name": master.get("plant")},
            "custom_cane_purchase_tax"
        )
        purchase_receipt.taxes_and_charges = tax_charge

        taxes = get_taxes_and_charges(
            "Purchase Taxes and Charges Template",
            purchase_receipt.taxes_and_charges
        )

        tax_sum = 0
        if taxes:
            for tax in taxes:
                tax.cost_center = master.get("cost_center")

                if tax.custom_formula == "custom_insurance_expenses":
                    tax.tax_amount = purchase_receipt.custom_insurance_expenses or 0
                elif tax.custom_formula == "custom_transport":
                    tax.tax_amount = purchase_receipt.custom_transport or 0
                elif tax.custom_formula == "custom_loading_unloading":
                    tax.tax_amount = purchase_receipt.custom_loading_unloading or 0
                elif tax.custom_formula == "custom_packing_handling":
                    tax.tax_amount = purchase_receipt.custom_packing_handling or 0
                elif tax.custom_formula == "custom_short_excess":
                    tax.tax_amount = purchase_receipt.custom_short_excess or 0
                elif tax.custom_formula == "custom_freight_on_bill":
                    tax.tax_amount = purchase_receipt.custom_freight_on_bill or 0
                elif tax.custom_formula == "custom_tcs":
                    tax.tax_amount = purchase_receipt.custom_tcs or 0
                elif tax.custom_formula == "custom_commission":
                    tax.tax_amount = purchase_receipt.custom_commission or 0
                else:
                    tax.tax_amount = 0

                tax_sum += float(tax.get("tax_amount") or 0)
                purchase_receipt.append("taxes", tax)

            purchase_receipt.save(ignore_permissions=True)

            if purchase_receipt.custom_overall_qc_status is None:
                purchase_receipt.db_set("custom_overall_qc_status", "Completed")

            return {
                "status": "success",
                "message": "Purchase Receipt Created",
                "purchase_receipt": purchase_receipt.name
            }

    except Exception:
        frappe.db.rollback()
        frappe.log_error(frappe.get_traceback(), "Purchase Receipt Creation Error")
        raise


@frappe.whitelist()
def get_taxes_and_charges(master_doctype, master_name):
    if not master_name:
        return

    from frappe.model import child_table_fields, default_fields

    tax_master = frappe.get_doc(master_doctype, master_name)
    taxes_and_charges = []

    for _i, tax in enumerate(tax_master.get("taxes")):
        tax = tax.as_dict()

        for fieldname in default_fields + child_table_fields:
            if fieldname in tax:
                del tax[fieldname]

        taxes_and_charges.append(tax)

    return taxes_and_charges

@frappe.whitelist()
def update_attendance_for_half_day(doc, event):

    if not doc.half_day or doc.status != "Approved":
        return

    # Find related attendance record
    attendance = frappe.db.get_value(
        "Attendance",
        {"employee": doc.employee, "attendance_date": doc.from_date},
        "name"
    )

    if attendance:
        att_doc = frappe.get_doc("Attendance", attendance)
        if att_doc.docstatus == 1 and att_doc.status == "Half Day" and att_doc.leave_application and att_doc.half_day_status=="Present" and not att_doc.working_hours:
            att_doc.db_set("half_day_status", "Absent")

@frappe.whitelist()
def add_asset_date(docname, required_date):
    asset = frappe.get_doc("Asset", docname)
    if not asset.available_for_use_date and not asset.purchase_date:
        asset.db_set("available_for_use_date", required_date)
        asset.db_set("purchase_date", required_date)
        
        
from erpnext.buying.doctype.purchase_order.purchase_order import (
    make_purchase_receipt as original_make_purchase_receipt
)


@frappe.whitelist()
def make_purchase_receipt(source_name, target_doc=None):

    po = frappe.get_doc("Purchase Order", source_name)

    blocked_items = []

    for row in po.items:

        item_group = frappe.db.get_value(
            "Item",
            row.item_code,
            "item_group"
        )

        is_weighment_required = frappe.db.get_value(
            "Item Group",
            item_group,
            "custom_is_weighment_required"
        )

        if is_weighment_required == "Yes":

            blocked_items.append(
                f"{row.item_code} - {row.item_name}"
            )

    if blocked_items:

        frappe.throw(_(
            "Purchase Receipt cannot be created because "
            "Weighment is required for the following item(s):"
            "<br><br><br><b>{0}</b>"
        ).format("<br>".join(blocked_items)))

    return original_make_purchase_receipt(
        source_name,
        target_doc
    )
# Code for saving RO Plant Log Book entries through page
@frappe.whitelist()
def get_ro_plant_log(company, plant, log_date):
    """Fetch existing log for this company+plant+date, if any."""
    name = frappe.db.get_value(
        "RO Plant Log Book",
        {"company": company, "plant": plant, "log_date": log_date},
        "name"
    )
    if not name:
        return None
 
    doc = frappe.get_doc("RO Plant Log Book", name)
    return {
        "name": doc.name,
        "rows": [row.as_dict() for row in doc.logs]
    }
 
 
@frappe.whitelist()
def save_ro_plant_log(company, plant, log_date, rows):
    if getdate(log_date) > getdate(today()):
        frappe.throw("Cannot save a log for a future date.")
 
    if isinstance(rows, str):
        rows = json.loads(rows)
 
    existing = frappe.db.get_value(
        "RO Plant Log Book",
        {"company": company, "plant": plant, "log_date": log_date},
        "name"
    )
 
    if existing:
        doc = frappe.get_doc("RO Plant Log Book", existing)
        existing_by_slot = {row.time_slot: row for row in doc.logs}
 
        for row in rows:
            slot = row.get("time_slot")
            if slot in existing_by_slot:
                existing_by_slot[slot].update(row)
            else:
                doc.append("logs", row)
        doc.save()
    else:
        doc = frappe.get_doc({
            "doctype": "RO Plant Log Book",
            "company": company,
            "plant": plant,
            "log_date": log_date,
        })
        for row in rows:
            doc.append("logs", row)
        doc.insert()
 
    frappe.db.commit()
    return doc.name


# Power Plant Log Book Save Logic

BRANCH_SEGMENT_MAP = {
    "Buttar Biofuels": ["Distillery"],
    "RSL Buttar": ["Sugar", "Power", "Beet"],
    "Lakshmiji Sugar": ["Sugar"],
    "Rana Power": ["Power"],
    "RSL Belwara": ["Sugar", "Power", "Distillery"],
    "RSL Louhka": ["Distillery"],
    "RSL Shahbad": ["Sugar", "Power"],
    "RSLD Karnal": ["Distillery"],
    "RSLD Biofuels-Chhattisgarh": ["Distillery"],
    "Karimganj Biofuels": ["Distillery"],
    "Superior Biofuels": ["Distillery"],
    "ETH Louhka": ["Distillery"],
    "Superior Unn": ["Sugar", "Power"],
}
ALL_SEGMENTS = ["Beet", "Sugar", "Distillery", "Power"]


@frappe.whitelist()
def get_power_plant_log(company, plant, segment, log_date):
    """Fetch existing power plant log for this company+plant+segment+date, if any."""
    name = frappe.db.get_value(
        "Power Plant Log Book",
        {"company": company, "plant": plant, "segment": segment, "log_date": log_date},
        "name"
    )
    if not name:
        return None

    doc = frappe.get_doc("Power Plant Log Book", name)
    return {
        "name": doc.name,
        "rows": [row.as_dict() for row in doc.logs]
    }


@frappe.whitelist()
def save_power_plant_log(company, plant, segment, log_date, rows):
    if getdate(log_date) > getdate(today()):
        frappe.throw("Cannot save a log for a future date.")

    allowed = BRANCH_SEGMENT_MAP.get(plant, ALL_SEGMENTS)
    if segment not in allowed:
        frappe.throw(f"Segment {segment} is not allowed for plant {plant}.")

    if isinstance(rows, str):
        rows = json.loads(rows)

    existing = frappe.db.get_value(
        "Power Plant Log Book",
        {"company": company, "plant": plant, "segment": segment, "log_date": log_date},
        "name"
    )

    if existing:
        doc = frappe.get_doc("Power Plant Log Book", existing)
        existing_by_slot = {row.time_slot: row for row in doc.logs}

        for row in rows:
            slot = row.get("time_slot")
            if slot in existing_by_slot:
                existing_by_slot[slot].update(row)
            else:
                doc.append("logs", row)
        doc.save()
    else:
        doc = frappe.get_doc({
            "doctype": "Power Plant Log Book",
            "company": company,
            "plant": plant,
            "segment": segment,
            "log_date": log_date,
        })
        for row in rows:
            doc.append("logs", row)
        doc.insert()

    frappe.db.commit()
    return doc.name


@frappe.whitelist()
@frappe.validate_and_sanitize_search_inputs
def warehouse_query(doctype, txt, searchfield, start, page_len, filters):
    company = filters.get("company")
    branch = filters.get("branch")
    segment = filters.get("custom_segment") or filters.get("segment")
    item_code = filters.get("item_code")
    is_capital = filters.get("custom_is_capital")

    warehouse_filters = {
        "disabled": 0
    }

    if company:
        warehouse_filters["company"] = company

    if branch:
        warehouse_filters["custom_branch"] = branch

    if segment:
        warehouse_filters["custom_segment"] = segment

    if is_capital is not None and is_capital != "":
        if cint(is_capital) == 1:
            warehouse_filters["custom_is_capital"] = 1
        else:
            warehouse_filters["custom_is_capital"] = 0

    if item_code:
        item_group = frappe.db.get_value(
            "Item",
            item_code,
            "item_group"
        )

        mapping_names = frappe.get_all(
            "Item Group Warehouse Mapping",
            filters={
                "company": company,
                "branch": branch
            },
            pluck="name",
        )

        allowed = set()

        if mapping_names:
            matching_maps = frappe.get_all(
                "Item Groups",
                filters={
                    "parent": ["in", mapping_names],
                    "item_group": item_group
                },
                pluck="parent",
            )

            if matching_maps:
                allowed = set(
                    frappe.get_all(
                        "Warehouses",
                        filters={
                            "parent": ["in", matching_maps]
                        },
                        pluck="warehouse",
                    )
                )

        if allowed:
            warehouse_filters["name"] = ["in", list(allowed)]

    return frappe.get_all(
        "Warehouse",
        filters=warehouse_filters,
        or_filters={
            "name": ["like", f"%{txt}%"],
            "warehouse_name": ["like", f"%{txt}%"],
        },
        fields=["name", "warehouse_name"],
        start=start,
        page_length=page_len,
        as_list=True,
    )
    
    
   
@frappe.whitelist()
def make_purchase_invoice(master, Items):
    try:
        invoice = frappe.new_doc("Purchase Invoice")
        invoice.company = master.get("company")
        invoice.set_posting_time = 1
        invoice.supplier = master.get("supplier")
        invoice.bill_no = master.get("bill_no")
        invoice.cost_center = master.get("cost_center")
        invoice.posting_date = master.get("posting_date")
        invoice.branch = master.get("plant")
        invoice.bill_date = master.get("bill_date")
        invoice.custom_transport = master.get("custom_transport")
        invoice.custom_loading_unloading = master.get("custom_loading_unloading")
        invoice.segment = master.get("segment")
        invoice.remarks = master.get("remarks")

        tds_category = frappe.db.get_value("Supplier", invoice.supplier, "tax_withholding_category")
        if tds_category:
            invoice.apply_tds = 1
            invoice.tax_withholding_category = tds_category
            invoice.tax_category = "In-State"
        if invoice.tax_category == "In-State":
            invoice.taxes_and_charges = "In State - Freight On Bill - SFGPL"

        remarks = []
        for item in Items:
            item_code = item.get("name")
            item_name, stock_uom = frappe.db.get_value("Item", {"item_code": item_code}, ["item_name", "stock_uom"]) or (None, None)
            remark = (item.get("custom_remarks") or "").strip()
            remarks.append(remark)
            invoice.append("items", {
                "item_code": item_code,
                "uom": stock_uom,
                "qty": item.get("qty"),
                "rate": item.get("rate"),
                "custom_cane_type": item.get("cane_type"),
                "custom_remarks": remark,
                "warehouse": master.get("warehouse"),
                "segment": master.get("segment"),
                "description": f"{item_name} From  Date: {item.get('from_date')} To Date : {item.get('to_date')}",
            })

        invoice.flags.ignore_permissions = True
        invoice.insert(ignore_permissions=True)

        needs_reload = False
        for row, remark in zip(invoice.items, remarks):
            if remark and row.custom_remarks != remark:
                frappe.db.set_value("Purchase Invoice Item", row.name, "custom_remarks", remark, update_modified=False)
                needs_reload = True
        if needs_reload:
            invoice.reload()

        invoice.submit()

        for row, remark in zip(invoice.items, remarks):
            if remark and frappe.db.get_value("Purchase Invoice Item", row.name, "custom_remarks") != remark:
                frappe.db.set_value("Purchase Invoice Item", row.name, "custom_remarks", remark, update_modified=False)

        frappe.db.commit()
        return {"status": "success", "message": "Purchase Invoice Created", "docname": invoice.name}

    except Exception as e:
        frappe.log_error(frappe.get_traceback(), "Purchase Invoice Creation Error")
        frappe.local.response["Purchase Invoice"] = "Not Created Purchase Invoice"
        return {"status": "error", "message": str(e)}
    
    
    
    
    
    
    
    
    
    