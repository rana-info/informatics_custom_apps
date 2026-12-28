frappe.pages["employee-email-directory"].on_page_load = function (wrapper) {
	frappe.ui.make_app_page({
		parent: wrapper,
		title: __("Employee Email Directory"),
		single_column: true,
	});
	new EmployeeEmailDirectory(wrapper);
};

class EmployeeEmailDirectory {
	constructor(wrapper) {
		this.wrapper = wrapper;
		this.page = wrapper.page;
		this.filters = {};
		this.page_length = 5000;
		this.inject_styles();
		this.build_layout();
		this.load_filter_options();
		this.bind_events();
		this.load_rows();
	}

	inject_styles() {
		if ($("#employee-directory-style").length) return;
		$(`<style id="employee-directory-style">
			:root:not([data-theme="dark"]) #employee-directory-root,
			[data-theme="light"] #employee-directory-root {
				--ed-surface: #ffffff;
				--ed-control: #f5f7fa;
				--ed-heading: #edf2f7;
				--ed-text: #24313d;
				--ed-muted: #5c6b7a;
				--ed-border: #d7dfe7;
				--ed-hover: #edf5fc;
				--ed-accent: #175cd3;
				--ed-shadow: 0 2px 8px rgba(28, 44, 64, .06);
			}
			[data-theme="dark"] #employee-directory-root {
				--ed-surface: #202830;
				--ed-control: #2a323b;
				--ed-heading: #29333d;
				--ed-text: #e5eaf0;
				--ed-muted: #a9b5c2;
				--ed-border: #3b4652;
				--ed-hover: #2d3946;
				--ed-accent: #8ab4f8;
				--ed-shadow: 0 3px 12px rgba(0, 0, 0, .22);
			}
			#employee-directory-root { padding:16px; color:var(--ed-text); }
			.ed-filter-bar {
				display:flex; flex-wrap:wrap; gap:10px; align-items:flex-end;
				background:var(--ed-surface); border:1px solid var(--ed-border);
				border-radius:10px; padding:14px; margin-bottom:14px; box-shadow:var(--ed-shadow);
			}
			.ed-filter { min-width:160px; flex:1 1 160px; }
			.ed-filter label { display:block; font-size:11px; font-weight:600; color:var(--ed-muted); margin-bottom:5px; }
			.ed-filter .form-control {
				background:var(--ed-control) !important; color:var(--ed-text) !important;
				border:1px solid var(--ed-border) !important; border-radius:7px !important;
				box-shadow:none !important;
			}
			.ed-filter .form-control::placeholder { color:var(--ed-muted); opacity:.85; }
			.ed-filter .form-control:focus { border-color:var(--ed-accent) !important; }
			.ed-actions { display:flex; gap:8px; }
			.ed-table-wrap {
				overflow:auto; background:var(--ed-surface); border:1px solid var(--ed-border);
				border-radius:10px; box-shadow:var(--ed-shadow);
			}
			.ed-table { width:100%; border-collapse:collapse; min-width:1000px; color:var(--ed-text); }
			.ed-table th, .ed-table td {
				padding:10px 11px; border-bottom:1px solid var(--ed-border);
				text-align:left; vertical-align:top; color:var(--ed-text);
			}
			.ed-table th { background:var(--ed-heading); color:var(--ed-muted); font-size:12px; font-weight:600; }
			.ed-table tbody tr:last-child td { border-bottom:0; }
			.ed-table tr:hover td { background:var(--ed-hover); }
			.ed-email { color:var(--ed-accent); overflow-wrap:anywhere; }
			.ed-empty { padding:30px; text-align:center; color:var(--ed-muted); }
			.ed-result-count { margin:0 2px 8px; text-align:right; color:var(--ed-muted); font-size:12px; }
			.ed-copy, .ed-view { margin:0 3px 3px 0; }
		</style>`).appendTo("head");
	}

	build_layout() {
		this.page.main.html(`
			<div id="employee-directory-root">
				<div class="ed-filter-bar">
					<div class="ed-filter"><label>${__("Search")}</label><input id="ed-search" class="form-control" placeholder="${__("Name, employee ID, email or designation")}"></div>
					<div class="ed-filter"><label>${__("Company")}</label><select id="ed-company" class="form-control"><option value="">${__("All")}</option></select></div>
					<div class="ed-filter"><label>${__("Plant")}</label><select id="ed-plant" class="form-control"><option value="">${__("All")}</option></select></div>
					<div class="ed-filter"><label>${__("Department")}</label><select id="ed-department" class="form-control"><option value="">${__("All")}</option></select></div>
					<div class="ed-filter"><label>${__("Section")}</label><select id="ed-section" class="form-control"><option value="">${__("All")}</option></select></div>
					<div class="ed-filter"><label>${__("Designation")}</label><select id="ed-designation" class="form-control"><option value="">${__("All")}</option></select></div>
					<div class="ed-actions">
						<button id="ed-search-btn" class="btn btn-primary btn-sm">${__("Search")}</button>
						<button id="ed-clear-btn" class="btn btn-default btn-sm">${__("Clear")}</button>
						<button id="ed-export-btn" class="btn btn-default btn-sm">${__("Export")}</button>
					</div>
				</div>
				<div id="ed-result-count" class="ed-result-count" role="status" aria-live="polite"></div>
				<div class="ed-table-wrap"><table class="ed-table">
					<thead><tr>
						<th>${__("Serial No.")}</th>
						<th>${__("Employee")}</th><th>${__("Employee ID")}</th><th>${__("Company")}</th><th>${__("Plant")}</th>
						<th>${__("Department")}</th><th>${__("Section")}</th><th>${__("Designation")}</th>
						<th>${__("Email")}</th><th>${__("Actions")}</th>
					</tr></thead><tbody id="ed-rows"></tbody>
				</table></div>
			</div>
		`);
		this.page.set_primary_action(__("Refresh"), () => this.load_rows());
		this.page.set_secondary_action(__("Export"), () => this.export());
	}

	load_filter_options() {
		const filters = this.read_filters();
		const request = (this.filter_options_request || 0) + 1;
		this.filter_options_request = request;
		frappe.call({
			method: "informatics_custom_apps.ripl_customized_apps.employee_directory.get_filter_options",
			args: { filters },
			callback: (r) => {
				if (request !== this.filter_options_request) return;
				const options = r.message || {};
				for (const [key, values] of Object.entries(options)) {
					const selector = `#ed-${key}`;
					const select = this.page.main.find(selector);
					const current = select.val();
					select.empty().append($("<option>").attr("value", "").text(__("All")));
					(values || []).forEach((value) => {
						select.append($("<option>").attr("value", value).text(value));
					});
					select.val((values || []).includes(current) ? current : "");
				}
			},
		});
	}

	bind_events() {
		$("#ed-search-btn").on("click", () => this.load_rows());
		$("#ed-clear-btn").on("click", () => this.clear_filters());
		$("#ed-export-btn").on("click", () => this.export());
		$("#ed-search").on("keyup", (event) => {
			if (event.key === "Enter") this.load_rows();
		});
		$("#ed-company").on("change", () => {
			$("#ed-plant, #ed-department, #ed-section, #ed-designation").val("");
			this.load_filter_options();
			this.load_rows();
		});
		$("#ed-plant").on("change", () => {
			$("#ed-department, #ed-section, #ed-designation").val("");
			this.load_filter_options();
			this.load_rows();
		});
		$("#ed-department").on("change", () => {
			$("#ed-section, #ed-designation").val("");
			this.load_filter_options();
			this.load_rows();
		});
		$("#ed-section").on("change", () => {
			$("#ed-designation").val("");
			this.load_filter_options();
			this.load_rows();
		});
	}

	clear_filters() {
		$("#ed-search").val("");
		$("#ed-company, #ed-plant, #ed-department, #ed-section, #ed-designation").val("");
		this.rows_request = (this.rows_request || 0) + 1;
		this.load_filter_options();
		this.render_empty(__("Enter a name, email, employee ID, or apply a filter to search."));
	}

	read_filters() {
		return {
			company: $("#ed-company").val(),
			plant: $("#ed-plant").val(),
			department: $("#ed-department").val(),
			section: $("#ed-section").val(),
			designation: $("#ed-designation").val(),
		};
	}

	load_rows() {
		const request = (this.rows_request || 0) + 1;
		this.rows_request = request;
		const search = ($("#ed-search").val() || "").trim();
		const filters = this.read_filters();
		if (!search && !Object.values(filters).some(Boolean)) {
			this.render_empty(__("Enter a name, email, employee ID, or apply a filter to search."));
			return;
		}

		const $rows = $("#ed-rows");
		$("#ed-result-count").text(__("Loading employees..."));
		$rows.html(`<tr><td colspan="10" class="ed-empty">${__("Loading...")}</td></tr>`);
		frappe.call({
			method: "informatics_custom_apps.ripl_customized_apps.employee_directory.get_employees",
			args: {
				filters,
				search,
				start: 0,
				page_length: this.page_length,
			},
			callback: (r) => {
				if (request === this.rows_request) {
					this.render_rows((r.message || {}).data || []);
				}
			},
		});
	}

	render_empty(message) {
		$("#ed-result-count").text(__("Showing {0} active employees", [0]));
		$("#ed-rows").html(
			`<tr><td colspan="10" class="ed-empty">${frappe.utils.escape_html(message)}</td></tr>`
		);
	}

	render_rows(rows) {
		const $rows = $("#ed-rows");
		if (!rows.length) {
			this.render_empty(__("No employees found"));
			return;
		}
		$("#ed-result-count").text(__("Showing {0} active employees", [rows.length]));
		$rows.html(rows.map((row, index) => `
			<tr>
				<td>${index + 1}</td>
				<td><strong>${frappe.utils.escape_html(row.employee_name || "")}</strong></td>
				<td>${frappe.utils.escape_html(row.employee_id || "")}</td>
				<td>${frappe.utils.escape_html(row.company || "")}</td>
				<td>${frappe.utils.escape_html(row.plant || "")}</td>
				<td>${frappe.utils.escape_html(row.department || "")}</td>
				<td>${frappe.utils.escape_html(row.section || "")}</td>
				<td>${frappe.utils.escape_html(row.designation || "")}</td>
				<td>
					${(row.emails || []).map((email) => `<div class="ed-email">${frappe.utils.escape_html(email)}</div>`).join("")}
				</td>
				<td>
					<button class="btn btn-xs btn-default ed-copy" data-email="${frappe.utils.escape_html(row.email || "")}">${__("Copy")}</button>
					<button class="btn btn-xs btn-default ed-view" data-name="${frappe.utils.escape_html(row.name)}">${__("View")}</button>
				</td>
			</tr>
		`).join(""));
		$rows.find(".ed-copy").on("click", (event) => {
			const email = $(event.currentTarget).attr("data-email");
			this.copy_email(email);
		});
		$rows.find(".ed-view").on("click", (event) => {
			frappe.set_route("Form", "Employee", $(event.currentTarget).attr("data-name"));
		});
	}

	async copy_email(email) {
		if (!email) {
			frappe.msgprint(__("This employee does not have an email address to copy."));
			return;
		}

		try {
			if (navigator.clipboard && window.isSecureContext) {
				await navigator.clipboard.writeText(email);
			} else if (!this.copy_text_fallback(email)) {
				throw new Error("Clipboard copy was not permitted.");
			}
			frappe.show_alert({ message: __("Email copied"), indicator: "green" });
		} catch (error) {
			if (this.copy_text_fallback(email)) {
				frappe.show_alert({ message: __("Email copied"), indicator: "green" });
				return;
			}
			console.error("Could not copy employee email to clipboard.", error);
			frappe.msgprint({
				title: __("Copy failed"),
				message: __("Your browser did not allow this email to be copied."),
			});
		}
	}

	copy_text_fallback(text) {
		const textarea = document.createElement("textarea");
		textarea.value = text;
		textarea.setAttribute("readonly", "");
		textarea.style.position = "fixed";
		textarea.style.opacity = "0";
		document.body.appendChild(textarea);
		textarea.select();
		textarea.setSelectionRange(0, textarea.value.length);
		try {
			return document.execCommand("copy");
		} catch (error) {
			console.warn("Clipboard fallback failed.", error);
			return false;
		} finally {
			textarea.remove();
		}
	}

	export() {
		const search = ($("#ed-search").val() || "").trim();
		const filters = this.read_filters();
		if (!search && !Object.values(filters).some(Boolean)) {
			frappe.msgprint(
				__("Enter a search term or apply a filter before exporting.")
			);
			return;
		}

		open_url_post("/api/method/informatics_custom_apps.ripl_customized_apps.employee_directory.export_directory", {
			filters,
			search,
		});
	}
}
