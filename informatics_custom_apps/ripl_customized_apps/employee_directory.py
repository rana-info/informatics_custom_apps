import re

import frappe
from frappe import _
from frappe.core.doctype.user.user import get_enabled_users
from frappe.utils import cint
from frappe.utils.xlsxutils import make_xlsx


EMAIL_PATTERN = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
DIRECTORY_FIELDS = (
    "name",
    "employee_name",
    "employee_number",
    "company",
    "branch",
    "worklocation",
    "department",
    "custom_section",
    "designation",
    "status",
    "company_email",
    "personal_email",
    "prefered_email",
    "user_id.email as user_email",
    "user_id.enabled as user_enabled",
)


def normalize_email(value):
    value = (value or "").strip().lower()
    return value if EMAIL_PATTERN.fullmatch(value) else ""


def setup_employee_directory():
    for role_name in ("Employee Directory User", "Employee Directory Manager"):
        if frappe.db.exists("Role", role_name):
            role = frappe.get_doc("Role", role_name)
            role.remove_roles()
            frappe.delete_doc(
                "Role",
                role_name,
                force=True,
                ignore_permissions=True,
                delete_permanently=True,
            )

    page_name = "employee-email-directory"
    if frappe.db.exists("Page", page_name):
        page = frappe.get_doc("Page", page_name)
        allowed_roles = ["HR Manager", "HR User"]
        if [row.role for row in page.roles] != allowed_roles:
            page.set("roles", [{"role": role_name} for role_name in allowed_roles])
            page.save(ignore_permissions=True)

    custom_field = frappe.db.get_value(
        "Custom Field",
        {"dt": "Employee", "fieldname": "email_aliases"},
    )
    if custom_field:
        frappe.delete_doc(
            "Custom Field",
            custom_field,
            force=True,
            ignore_permissions=True,
            delete_permanently=True,
        )

    if frappe.db.exists("DocType", "Employee Email Alias"):
        if frappe.db.table_exists("Employee Email Alias") and frappe.db.count("Employee Email Alias"):
            frappe.throw(
                _("Employee Email Alias contains data; export or remove those rows before migration.")
            )
        frappe.delete_doc(
            "DocType",
            "Employee Email Alias",
            force=True,
            ignore_permissions=True,
            delete_permanently=True,
        )

    frappe.clear_cache(doctype="Employee")


def validate_employee_directory_emails(doc, method=None):
    email_fields = ("company_email", "personal_email", "prefered_email")
    previous = doc.get_doc_before_save()
    previous_emails = {
        email
        for fieldname in email_fields
        if previous
        if (email := normalize_email(previous.get(fieldname)))
    }
    emails = set()
    for fieldname in email_fields:
        raw_email = (doc.get(fieldname) or "").strip()
        email = normalize_email(raw_email)
        if raw_email and not email:
            frappe.throw(_("Enter a valid email address in {0}.").format(_(fieldname)))
        doc.set(fieldname, email)
        if email:
            emails.add(email)

    for email in emails - previous_emails:
        duplicates = frappe.get_all(
            "Employee",
            filters={"name": ["!=", doc.name]},
            or_filters=[
                [fieldname, "=", email]
                for fieldname in email_fields
            ],
            fields=["name"],
            limit_page_length=2,
        )
        if duplicates:
            frappe.throw(
                _("Email address {0} is already assigned to another employee.").format(email),
                frappe.DuplicateEntryError,
            )


def _require_directory_access():
    if frappe.session.user == "Administrator":
        return
    has_hr_role = frappe.has_role("HR User") or frappe.has_role("HR Manager")
    if not has_hr_role or not frappe.has_permission("Employee", "read"):
        frappe.throw(_("You do not have permission to view the Employee Directory."), frappe.PermissionError)


def _plant_value(row):
    if isinstance(row, dict):
        return row.get("branch") or row.get("worklocation") or ""
    return getattr(row, "branch", None) or getattr(row, "worklocation", None) or ""


def _matches_plant(row, plant):
    if isinstance(row, dict):
        return plant in (row.get("branch"), row.get("worklocation"))
    return plant in (row.branch, row.worklocation)


def _serialize_employee(row):
    if not frappe.has_permission("Employee", "read", row.name):
        return None
    user_email = normalize_email(row.user_email) if row.user_enabled else ""
    emails = []
    for value in (
        row.prefered_email,
        row.company_email,
        row.personal_email,
        user_email,
    ):
        normalized = normalize_email(value)
        if normalized and normalized not in emails:
            emails.append(normalized)
    return {
        "name": row.name,
        "employee_id": row.employee_number or row.name,
        "employee_name": row.employee_name,
        "company": row.company or "",
        "plant": _plant_value(row),
        "department": row.department or "",
        "section": row.custom_section or "",
        "designation": row.designation or "",
        "status": row.status or "",
        "company_email": normalize_email(row.company_email),
        "personal_email": normalize_email(row.personal_email),
        "preferred_email": normalize_email(row.prefered_email),
        "user_email": user_email,
        "email": normalize_email(row.prefered_email)
        or normalize_email(row.company_email)
        or normalize_email(row.personal_email)
        or user_email,
        "emails": emails,
    }


def _email_matches(email):
    enabled_user_names = frappe.get_all(
        "User",
        filters={"email": email, "enabled": 1},
        pluck="name",
        limit_page_length=10,
    )
    or_filters = [
        [fieldname, "=", email]
        for fieldname in ("company_email", "personal_email", "prefered_email")
    ]
    if enabled_user_names:
        or_filters.append(["user_id", "in", enabled_user_names])
    return frappe.get_all(
        "Employee",
        filters=_active_employee_filters(),
        or_filters=or_filters,
        fields=list(DIRECTORY_FIELDS),
        limit_page_length=10,
    )


def _active_employee_filters():
    enabled_users = get_enabled_users()
    if not enabled_users:
        return None
    return {
        "status": "Active",
        "user_id": ["in", enabled_users],
    }


def _all_active_employee_filters():
    return {"status": "Active"}


@frappe.whitelist()
def get_filter_options(filters=None):
    _require_directory_access()
    filters = frappe.parse_json(filters) if isinstance(filters, str) else (filters or {})
    filters = frappe._dict(filters)
    base_employee_filters = _all_active_employee_filters()

    company_rows = frappe.get_list(
        "Employee",
        filters=base_employee_filters,
        fields=["company"],
        distinct=True,
        order_by="company asc",
        limit_page_length=5000,
    )
    employee_filters = dict(base_employee_filters)
    if filters.get("company"):
        employee_filters["company"] = filters.company
    employees = frappe.get_list(
        "Employee",
        filters=employee_filters,
        fields=[
            "company",
            "branch",
            "worklocation",
            "department",
            "custom_section",
            "designation",
        ],
        distinct=True,
        order_by="employee_name asc",
        limit_page_length=5000,
    )

    company_names = sorted({row.company for row in company_rows if row.company})
    branch_filters = {"company": filters.company} if filters.get("company") else {}
    plants = set(
        frappe.get_all(
            "Branch",
            filters=branch_filters,
            pluck="name",
            order_by="name asc",
            limit_page_length=5000,
        )
    )
    plants.update(row.worklocation for row in employees if row.worklocation)

    scoped_employees = [
        row
        for row in employees
        if not filters.get("plant") or _matches_plant(row, filters.plant)
    ]
    department_filters = {
        "disabled": 0,
        "is_group": 0,
    }
    if filters.get("company"):
        department_filters["company"] = filters.company
    department_rows = frappe.get_all(
        "Department",
        filters=department_filters,
        fields=["name"],
        order_by="name asc",
        limit_page_length=5000,
    )
    if filters.get("plant"):
        plant_department_names = {
            row.department for row in scoped_employees if row.department
        }
        department_rows = [
            row for row in department_rows if row.name in plant_department_names
        ]
    departments = [row.name for row in department_rows]
    scoped_employees = [
        row
        for row in scoped_employees
        if not filters.get("department") or row.department == filters.department
    ]
    sections = sorted(
        {row.custom_section for row in scoped_employees if row.custom_section}
    )
    if filters.get("section"):
        scoped_employees = [
            row for row in scoped_employees if row.custom_section == filters.section
        ]
    designations = sorted(
        {row.designation for row in scoped_employees if row.designation}
    )

    return {
        "company": company_names,
        "plant": sorted(plants),
        "department": departments,
        "section": sections,
        "designation": designations,
    }


@frappe.whitelist()
def get_employees(
    filters=None,
    search=None,
    start=0,
    page_length=50,
    enabled_users_only=False,
):
    _require_directory_access()
    filters = frappe.parse_json(filters) if isinstance(filters, str) else (filters or {})
    filters = frappe._dict(filters)
    start = max(cint(start), 0)
    page_length = min(max(cint(page_length), 1), 5000)

    employee_filters = {}
    if filters.get("status") and filters.status != "Active":
        return {"data": [], "start": start, "page_length": page_length}
    base_employee_filters = (
        _active_employee_filters()
        if cint(enabled_users_only)
        else _all_active_employee_filters()
    )
    if not base_employee_filters:
        return {"data": [], "start": start, "page_length": page_length}
    employee_filters.update(base_employee_filters)
    for field, filter_field in (
        ("company", "company"),
        ("department", "department"),
        ("section", "custom_section"),
        ("designation", "designation"),
    ):
        if filters.get(field):
            employee_filters[filter_field] = filters[field]
    if filters.get("plant"):
        plant = filters["plant"]

    search_text = (search or "").strip()
    if not search_text and not any(
        filters.get(field)
        for field in ("company", "plant", "department", "section", "designation")
    ):
        return {"data": [], "start": start, "page_length": page_length}

    or_filters = []
    if search_text:
        like = f"%{search_text}%"
        or_filters = [
            ["Employee", "employee_name", "like", like],
            ["Employee", "employee_number", "like", like],
            ["Employee", "name", "like", like],
            ["Employee", "company_email", "like", like],
            ["Employee", "personal_email", "like", like],
            ["Employee", "prefered_email", "like", like],
            ["Employee", "user_id", "like", like],
            ["Employee", "designation", "like", like],
            ["Employee", "branch", "like", like],
            ["Employee", "worklocation", "like", like],
        ]
    if filters.get("plant") and not search_text:
        or_filters.extend(
            [
                ["Employee", "branch", "=", plant],
                ["Employee", "worklocation", "=", plant],
            ]
        )

    query_limit = page_length if not (filters.get("plant") and search_text) else 5000
    query_start = start if not (filters.get("plant") and search_text) else 0
    rows = frappe.get_list(
        "Employee",
        filters=employee_filters,
        or_filters=or_filters,
        fields=list(DIRECTORY_FIELDS),
        limit_start=query_start,
        limit_page_length=query_limit,
        order_by="employee_name asc",
    )
    if filters.get("plant") and search_text:
        rows = [
            row for row in rows
            if _plant_value(row) == filters["plant"]
        ]
        rows = rows[start:start + page_length]
    data = []
    for row in rows:
        employee = _serialize_employee(row)
        if employee:
            data.append(employee)
    return {"data": data, "start": start, "page_length": page_length}


@frappe.whitelist()
def search_employee(search=None, filters=None, start=0, page_length=50):
    return get_employees(filters=filters, search=search, start=start, page_length=page_length)


@frappe.whitelist()
def identify_sender(email):
    _require_directory_access()
    email = normalize_email(email)
    if not email:
        return {"success": False, "message": _("Enter a valid email address.")}

    if not _active_employee_filters():
        return {"success": False, "message": _("No Matching Employee Found")}

    matches = _email_matches(email)

    allowed = []
    for row in matches:
        employee = _serialize_employee(row)
        if employee:
            allowed.append(employee)
    if len(allowed) != 1:
        return {
            "success": False,
            "message": _("No Matching Employee Found")
            if not allowed
            else _("Duplicate employee mapping found."),
        }
    return {"success": True, "employee": allowed[0]}


@frappe.whitelist()
def export_directory(filters=None, search=None):
    _require_directory_access()
    filters = frappe.parse_json(filters) if isinstance(filters, str) else (filters or {})
    search = (search or "").strip()
    if not search and not any(
        filters.get(field)
        for field in ("company", "plant", "department", "section", "designation")
    ):
        frappe.throw(_("Enter a search term or apply a filter before exporting."))

    data = [[
        "Serial No.",
        "Employee Name",
        "Employee ID",
        "Company",
        "Plant",
        "Department",
        "Section",
        "Designation",
        "Status",
        "Official Email",
        "Personal Email",
        "Preferred Email",
        "User Email",
    ]]
    start = 0
    page_length = 200
    while True:
        employees = get_employees(
            filters=filters,
            search=search,
            start=start,
            page_length=page_length,
        )["data"]
        if not employees:
            break
        data.extend(
            [
                serial_no,
                row["employee_name"],
                row["employee_id"],
                row["company"],
                row["plant"],
                row["department"],
                row["section"],
                row["designation"],
                row["status"],
                row["company_email"],
                row["personal_email"],
                row["preferred_email"],
                row["user_email"],
            ]
            for serial_no, row in enumerate(employees, start=start + 1)
        )
        start += len(employees)
        if len(employees) < page_length:
            break
    content = make_xlsx(data, "Employee Email Directory")
    frappe.response["filename"] = "Employee_Email_Directory.xlsx"
    frappe.response["filecontent"] = content.getvalue()
    frappe.response["type"] = "binary"


def awesomebar_results(txt):
    if len((txt or "").strip()) < 2:
        return []
    _require_directory_access()
    result = identify_sender(txt)
    if not result.get("success"):
        normalized = normalize_email(txt)
        if normalized:
            return []
        matches = get_employees(
            search=txt,
            start=0,
            page_length=5,
            enabled_users_only=True,
        )["data"]
        return [
            {
                "label": row["employee_name"],
                "value": row["employee_name"],
                "description": " | ".join(
                    value for value in (
                        row["company"],
                        row["plant"],
                        row["department"],
                        row["designation"],
                    ) if value
                ),
                "route": ["Form", "Employee", row["name"]],
                "index": 90,
            }
            for row in matches
        ]

    row = result["employee"]
    description = " | ".join(
        value for value in (
            row["company"],
            row["plant"],
            row["department"],
            row["designation"],
            row["email"],
        ) if value
    )
    return [{
        "label": row["employee_name"],
        "value": row["employee_name"],
        "description": description,
        "route": ["Form", "Employee", row["name"]],
        "index": 95,
    }]
