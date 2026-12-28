# Copyright (c) 2026, Monil Kamboj and Contributors
# See license.txt

from unittest.mock import patch

import frappe
from frappe.tests.utils import FrappeTestCase

from .zzleaves_adjustment_tool import get_employee_leave_data


class TestzzLeavesAdjustmentTool(FrappeTestCase):
    def test_get_employee_leave_data_includes_approved_leaves_taken(self):
        employee = frappe._dict(name="EMP-001", employee_name="Test Employee")
        approved_leave_total = frappe._dict(
            employee="EMP-001",
            leave_type="Earned Leave",
            leaves_taken=2.5
        )
        allocation = frappe._dict(
            name="LA-001",
            employee="EMP-001",
            leave_type="Earned Leave"
        )

        with patch(
            "frappe.get_all",
            side_effect=[[employee], [approved_leave_total], [allocation]]
        ) as get_all:
            with patch(
                "informatics_custom_apps.ripl_customized_apps.doctype.zzleaves_adjustment_tool.zzleaves_adjustment_tool.get_leave_balance_on",
                return_value=5
            ):
                with patch("frappe.db.get_single_value", return_value=2):
                    result = get_employee_leave_data(
                        company="Test Company",
                        branch="Test Plant",
                        from_date="2026-01-01",
                        to_date="2026-12-31"
                    )

        self.assertEqual(result[0]["leaves_taken"], "2.5")
        leave_application_filters = get_all.call_args_list[1].kwargs["filters"]
        self.assertEqual(leave_application_filters["status"], "Approved")
        self.assertEqual(leave_application_filters["docstatus"], 1)
        self.assertEqual(leave_application_filters["from_date"], ["<=", "2026-12-31"])
        self.assertEqual(leave_application_filters["to_date"], [">=", "2026-01-01"])
