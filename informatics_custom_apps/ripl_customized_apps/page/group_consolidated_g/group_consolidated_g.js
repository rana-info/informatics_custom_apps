// Copyright (c) 2025, RSL Distilleries and contributors
// License: MIT

const API = "informatics_custom_apps.ripl_customized_apps.page.group_consolidated_g.group_consolidated_g";
const ROOT_TYPES = ["Asset", "Liability", "Equity", "Income", "Expense"];
const DEFAULT_PARENT_COMPANY = "Rana Group";

const esc = (t) => frappe.utils.escape_html(String(t == null ? "" : t));

function fetch_dim_values(fieldname, txt, extra_args = {}) {
	return new Promise((resolve) => {
		frappe.call({
			method: `${API}.dimension_values`,
			args: { fieldname, txt: txt || "", ...extra_args },
			callback: (r) => resolve(r.message || []),
			error: () => resolve([]),
		});
	});
}

frappe.pages["group-consolidated-g"].on_page_load = function (wrapper) {
	new GroupConsolidatedGL(wrapper);
};

class GroupConsolidatedGL {
	constructor(wrapper) {
		this.wrapper = wrapper;
		this.page = frappe.ui.make_app_page({
			parent: wrapper,
			title: __("Group Consolidated GL"),
			single_column: true,
		});
		this.f = {};
		this.data = null;
		this.state = { root: "All", search: "", compact: true };

		this.inject_css();
		this.build_layout();
		this.build_filters();
		this.page.set_primary_action(__("Run"), () => this.run(), "refresh");
		this.show_empty();

		$(document).off("keydown.gcg").on("keydown.gcg", (e) => {
			if (e.key === "Escape" && this.$root.hasClass("full")) this.toggle_full();
		});
	}

	build_layout() {
		this.$root = $(`
			<div class="gcg">
				<div class="gcg-bar" style="display:none">
					<div class="gcg-bar-text"></div>
					<button type="button" class="btn btn-default btn-xs gcg-edit">${__("Edit Filters")}</button>
				</div>

				<div class="gcg-collapse">
					<div class="gcg-collapse-inner">
						<div class="gcg-panel">
							<div class="gcg-panel-head">
								<div class="gcg-panel-left">
									<span class="gcg-panel-title">${__("Filters")}</span>
									<div class="gcg-presets"></div>
								</div>
								<button type="button" class="btn btn-default btn-xs gcg-reset">${__("Reset")}</button>
							</div>
							<div class="gcg-grid gcg-grid-main"></div>
							<div class="gcg-opts"></div>
						</div>
					</div>
				</div>

				<div class="gcg-out"></div>
			</div>`).appendTo(this.page.main);

		this.$collapse = this.$root.find(".gcg-collapse");
		this.$bar = this.$root.find(".gcg-bar");
		this.$out = this.$root.find(".gcg-out");

		this.$root.find(".gcg-edit").on("click", () => this.set_collapsed(false));
		this.$root.find(".gcg-reset").on("click", () => this.reset_filters());
	}

	set_collapsed(flag) {
		this.$collapse.toggleClass("closed", flag);
		this.$bar.toggle(flag);
	}

	mk(parent, df, value) {
		const $w = $(`<div class="gcg-f gcg-f-${df.fieldtype.toLowerCase()}"></div>`).appendTo(parent);
		const c = frappe.ui.form.make_control({ df, parent: $w, render_input: true });
		c.refresh();
		if (value !== undefined && value !== null && value !== "") c.set_value(value);
		this.f[df.fieldname] = c;
		return c;
	}

	clear_multiselect(ctrl) {
		if (!ctrl) return;
		ctrl.values = [];
		ctrl.set_value([]);
		ctrl.refresh();
	}

	build_filters() {
		const main = this.$root.find(".gcg-grid-main");
		const opts = this.$root.find(".gcg-opts");
		const fy_start = frappe.defaults.get_user_default("year_start_date") || frappe.datetime.year_start();

		this.mk(
			main,
			{
				fieldname: "parent_company",
				label: __("Parent Company"),
				fieldtype: "Link",
				options: "Company",
				reqd: 1,
				onchange: () => {
					this.clear_multiselect(this.f.branch);
					this.clear_multiselect(this.f.account);
				},
			},
			DEFAULT_PARENT_COMPANY
		);

		this.mk(main, { fieldname: "from_date", label: __("From Date"), fieldtype: "Date", reqd: 1 }, fy_start);
		this.mk(main, { fieldname: "to_date", label: __("To Date"), fieldtype: "Date", reqd: 1 }, frappe.datetime.get_today());

		this.mk(main, {
			fieldname: "root_type",
			label: __("Account Type"),
			fieldtype: "Select",
			options: "\n" + ROOT_TYPES.join("\n"),
			onchange: () => {
				this.clear_multiselect(this.f.account);
			},
		});

		// multi-select: one or more accounts / account groups of the parent company (optionally of one account type)
		this.mk(main, {
			fieldname: "account",
			label: __("Account / Group"),
			fieldtype: "MultiSelectList",
			get_data: (txt) => {
				const filters = {};
				const company = this.f.parent_company.get_value();
				const root_type = this.f.root_type.get_value();
				if (company) filters.company = company;
				if (root_type) filters.root_type = root_type;
				return frappe.db.get_link_options("Account", txt || "", filters);
			},
		});

		this.mk(main, {
			fieldname: "branch",
			label: __("Plant"),
			fieldtype: "MultiSelectList",
			get_data: (txt) =>
				fetch_dim_values("branch", txt, {
					parent_company: this.f.parent_company.get_value(),
					include_subsidiaries: this.f.include_subsidiaries ? this.f.include_subsidiaries.get_value() : 1,
				}),
		});

		this.mk(main, {
			fieldname: "segment",
			label: __("Segment"),
			fieldtype: "MultiSelectList",
			get_data: (txt) => fetch_dim_values("segment", txt),
		});

		const checks = [
			["include_head_office", "Head Office", 0],
			["include_informatics", "Informatics", 0],
			["include_subsidiaries", "Subsidiaries", 1],
			["consolidate_accounts", "Merge Accounts", 1],
			["hide_zero", "Hide Zero Rows", 1],
			["show_totals", "Show Totals", 1],
			["show_company_total", "Company Totals", 1],
			["include_period_closing", "Period Closing", 0],
			["refresh_cache", "Refresh Cache", 0],
		];
		for (const [fieldname, label, def] of checks) {
			this.mk(opts, { fieldname, label: __(label), fieldtype: "Check" }, def);
		}

		const dt = frappe.datetime;
		const presets = [
			[__("This FY"), () => [fy_start, dt.get_today()]],
			[__("This Month"), () => [dt.month_start(), dt.get_today()]],
			[__("Last Month"), () => [dt.add_months(dt.month_start(), -1), dt.add_days(dt.month_start(), -1)]],
			[__("Last FY"), () => [dt.add_months(fy_start, -12), dt.add_days(fy_start, -1)]],
		];
		const $p = this.$root.find(".gcg-presets");
		presets.forEach(([label, fn]) => {
			$(`<button type="button" class="gcg-chip">${label}</button>`).appendTo($p).on("click", () => {
				const [a, b] = fn();
				this.f.from_date.set_value(a);
				this.f.to_date.set_value(b);
			});
		});
	}

	reset_filters() {
		const fy_start = frappe.defaults.get_user_default("year_start_date") || frappe.datetime.year_start();
		this.f.from_date.set_value(fy_start);
		this.f.to_date.set_value(frappe.datetime.get_today());
		this.f.root_type.set_value("");
		this.clear_multiselect(this.f.account);
		this.clear_multiselect(this.f.branch);
		this.clear_multiselect(this.f.segment);
		this.f.refresh_cache.set_value(0);
	}

	get_filters() {
		const out = {};
		for (const k in this.f) out[k] = this.f[k].get_value();
		return out;
	}

	run() {
		const filters = this.get_filters();
		if (!filters.parent_company || !filters.from_date || !filters.to_date) {
			frappe.msgprint(__("Parent Company, From Date and To Date are mandatory"));
			return;
		}
		this.stop_poll();
		this.last_filters = filters;
		this.show_loading(0, __("Starting report..."));
		frappe.call({
			method: `${API}.start`,
			args: { filters },
			callback: (r) => this.handle(r.message),
			error: () => this.show_error(__("Could not start the report")),
		});
	}

	handle(m) {
		if (!m) return;
		if (m.key) this.key = m.key;
		if (m.status === "done") {
			this.data = m.result;
			this.state.root = "All";
			this.state.search = "";
			this.render_result(m.from_cache);
		} else if (m.status === "running") {
			this.show_loading(m.elapsed || 0, m.stage || __("Running in background"));
			this.timer = setTimeout(() => this.poll(), 1800);
		} else {
			this.show_error(m.error || __("Failed"));
		}
	}

	poll() {
		frappe.call({
			method: `${API}.poll`,
			args: { key: this.key },
			callback: (r) => this.handle(r.message),
			error: () => this.show_error(__("Lost connection to the report job")),
		});
	}

	stop_poll() {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}

	export_excel() {
		if (!this.last_filters) return;
		window.open(`/api/method/${API}.export_excel?filters=${encodeURIComponent(JSON.stringify(this.last_filters))}`);
	}

	show_empty() {
		this.$out.html(`
			<div class="gcg-state">
				<div class="gcg-state-icon">⚖️</div>
				<div class="gcg-state-title">${__("Group Consolidated Balance")}</div>
				<div class="gcg-state-sub">${__("Select filters above and click Run.")}</div>
			</div>`);
	}

	show_loading(sec, stage) {
		this.$out.html(`
			<div class="gcg-state">
				<div class="gcg-progress"><div></div></div>
				<div class="gcg-state-title">${esc(stage || __("Building consolidated balances"))}</div>
				<div class="gcg-state-sub">
					${__("Elapsed")}: <b>${sec}s</b> · ${__("First run builds a one-time snapshot; later runs are fast.")}
				</div>
			</div>`);
	}

	show_error(msg) {
		this.stop_poll();
		this.$out.html(`
			<div class="gcg-state">
				<div class="gcg-state-icon">⚠️</div>
				<div class="gcg-state-title">${__("Something went wrong")}</div>
				<div class="gcg-state-sub" style="color:var(--red-600,#c0392b)">${esc(msg)}</div>
			</div>`);
	}

	render_result(from_cache) {
		const d = this.data;
		const fmt_date = (x) => frappe.datetime.str_to_user(x);
		const fl = this.last_filters || {};
		const dim_count = ["branch", "segment", "section", "account"].filter((k) => (fl[k] || []).length).length;

		this.$bar.find(".gcg-bar-text").html(`
			<b>${esc(fl.parent_company)}</b>
			<span class="sep">·</span> ${esc(fmt_date(fl.from_date))} – ${esc(fmt_date(fl.to_date))}
			<span class="sep">·</span> ${d.companies.length} ${__("companies")}
			${dim_count ? `<span class="gcg-pill">${dim_count} ${__("dim filter(s)")}</span>` : ""}
			${fl.include_head_office ? "" : `<span class="gcg-pill">${__("No HO")}</span>`}
			${fl.include_informatics ? "" : `<span class="gcg-pill">${__("No Informatics")}</span>`}
			${from_cache ? `<span class="gcg-pill">${__("cached")}</span>` : ""}`);
		this.set_collapsed(true);

		const tm = d.timing || {};
		const cards = d.summary
			.map((s, i) => {
				const neg = s.value < 0;
				const tone = s.label === "Net Profit / (Loss)" ? (neg ? "bad" : "good") : "";
				return `<div class="gcg-card ${tone}" style="--i:${i}">
					<div class="lbl">${esc(s.label)}</div>
					<div class="val" title="${esc(format_currency(s.value, d.currency))}">${format_currency(s.value, d.currency)}</div>
				</div>`;
			})
			.join("");

		const chips = ["All", ...ROOT_TYPES]
			.map((t) => `<button type="button" class="gcg-chip ${t === "All" ? "active" : ""}" data-root="${t}">${t === "All" ? __("All") : __(t)}</button>`)
			.join("");

		this.$out.html(`
			<div class="gcg-fade">
				<div class="gcg-cards">${cards}</div>
				<div class="gcg-toolbar">
					<div class="gcg-chips">${chips}</div>
					<input type="text" class="form-control input-xs gcg-search" placeholder="${__("Search account...")}">
					<div class="gcg-stat"></div>
					<div class="gcg-spacer"></div>
					<button type="button" class="btn btn-default btn-xs gcg-density">${this.state.compact ? __("Comfortable") : __("Compact")}</button>
					<button type="button" class="btn btn-default btn-xs gcg-full">${__("Full Screen")}</button>
					<button type="button" class="btn btn-default btn-xs gcg-print">${__("Print")}</button>
					<button type="button" class="btn btn-primary btn-xs gcg-export">${__("Export Excel")}</button>
				</div>
				<div class="gcg-wrap"></div>
				<div class="gcg-note">${esc(d.message)} ${__("Dr is positive, Cr is negative.")}
					${tm.total_sec != null ? ` · ⏱ ${tm.total_sec}s (${esc(tm.history_mode || "")} ${tm.history_sec}s, FY ${tm.current_fy_sec}s)` : ""}
				</div>
			</div>`);

		this.$wrap = this.$out.find(".gcg-wrap");

		this.$out.find(".gcg-chip").on("click", (e) => {
			this.state.root = $(e.currentTarget).data("root");
			this.$out.find(".gcg-chips .gcg-chip").removeClass("active");
			$(e.currentTarget).addClass("active");
			this.build_table();
		});

		let t;
		this.$out.find(".gcg-search").on("input", (e) => {
			clearTimeout(t);
			const v = e.target.value;
			t = setTimeout(() => {
				this.state.search = v;
				this.build_table();
			}, 150);
		});

		this.$out.find(".gcg-density").on("click", (e) => {
			this.state.compact = !this.state.compact;
			this.$wrap.toggleClass("compact", this.state.compact);
			$(e.currentTarget).text(this.state.compact ? __("Comfortable") : __("Compact"));
		});

		this.$out.find(".gcg-full").on("click", () => this.toggle_full());
		this.$out.find(".gcg-print").on("click", () => window.print());
		this.$out.find(".gcg-export").on("click", () => this.export_excel());

		this.build_table();
	}

	toggle_full() {
		this.$root.toggleClass("full");
		this.$out.find(".gcg-full").text(this.$root.hasClass("full") ? __("Exit Full Screen") : __("Full Screen"));
	}

	build_table() {
		const d = this.data;
		const q = this.state.search.trim().toLowerCase();
		const root = this.state.root;
		const fmt = (v) => format_number(v, null, 2);

		const rows = d.rows.filter((r) => {
			if (r.is_total) {
				if (q) return false;
				return root === "All" || r.root_type === root;
			}
			if (root !== "All" && r.root_type !== root) return false;
			return !q || r.account.toLowerCase().includes(q);
		});

		const ctot_cols = new Set(d.header_cells.filter((c) => c[5] === "total").map((c) => c[1]));
		const KIND_CLASS = {
			acc: "acc", rt: "rt", company: "h0", plant: "h1", plantseg: "h1",
			segment: "h2", total: "ht", grand: "hg",
		};

		let thead = "";
		for (let r = 0; r < d.header_rows; r++) {
			const cells = d.header_cells.filter((c) => c[0] === r).sort((a, b) => a[1] - b[1]);
			thead +=
				"<tr>" +
				cells
					.map(([, , rs, cs, text, kind]) => {
						const cls = KIND_CLASS[kind] || "h" + r;
						return `<th class="${cls}" rowspan="${rs}" colspan="${cs}" title="${esc(text)}">${esc(text)}</th>`;
					})
					.join("") +
				"</tr>";
		}

		const body = rows
			.map((row) => {
				const last = row.values.length - 1;
				const tds = row.values
					.map((v, i) => {
						const col = i + 2;
						const cls = ["num"];
						if (!v) cls.push("z");
						else if (v < 0) cls.push("neg");
						if (i === last) cls.push("gcol");
						else if (ctot_cols.has(col)) cls.push("ctot");
						return `<td class="${cls.join(" ")}">${v ? fmt(v) : "–"}</td>`;
					})
					.join("");

				const is_grand = row.is_total && !row.root_type;
				const rcls = [row.is_total ? "tot" : "", is_grand ? "grand" : ""].join(" ");
				const badge =
					!row.is_total && row.root_type
						? `<span class="rtb rtb-${row.root_type}">${esc(row.root_type)}</span>`
						: "";
				return `<tr class="${rcls}">
					<td class="acc" title="${esc(row.account)}">${esc(row.account)}</td>
					<td class="rt">${badge}</td>${tds}
				</tr>`;
			})
			.join("");

		if (!rows.length) {
			this.$wrap.html(`<div class="gcg-state"><div class="gcg-state-icon">🔍</div>
				<div class="gcg-state-title">${__("No rows to show")}</div>
				<div class="gcg-state-sub">${__("Try clearing the search or changing the account type.")}</div></div>`);
		} else {
			this.$wrap.html(`<table class="gcg-table"><thead>${thead}</thead><tbody>${body}</tbody></table>`);
		}
		this.$wrap.toggleClass("compact", this.state.compact);

		const accounts = rows.filter((r) => !r.is_total).length;
		this.$out.find(".gcg-stat").text(`${accounts} ${__("accounts")} · ${d.n_cols - 2} ${__("cols")}`);
	}

	inject_css() {
		if ($("#gcg-style").length) return;
		$(`<style id="gcg-style">
		.gcg {
			--gcg-h0:#244370; --gcg-h0t:#fff;
			--gcg-h1:#dce6f5; --gcg-h2:#e8eff9; --gcg-h3:#f3f7fc; --gcg-ht:#e3efe7; --gcg-hg:#1f6f5b;
			--gcg-hover:rgba(36,67,112,.07); --gcg-tot:#eef2f8; --gcg-tint:rgba(36,67,112,.05);
			--gcg-line:var(--border-color,#e3e6ea); --gcg-radius:8px;
			padding-bottom:16px;
		}
		[data-theme=dark] .gcg {
			--gcg-h0:#35598c; --gcg-h1:#2a3547; --gcg-h2:#252e3d; --gcg-h3:#202836; --gcg-ht:#233a30; --gcg-hg:#2a8a72;
			--gcg-hover:rgba(120,160,230,.14); --gcg-tot:#273244; --gcg-tint:rgba(120,160,230,.07);
		}
		.gcg.full { position:fixed; inset:0; z-index:1040; background:var(--bg-color); overflow:auto; padding:10px 14px; }

		/* compact filter panel */
		.gcg-collapse { display:grid; grid-template-rows:1fr; transition:grid-template-rows .24s ease, margin .24s ease; margin-bottom:10px; }
		.gcg-collapse.closed { grid-template-rows:0fr; margin-bottom:0; }
		.gcg-collapse-inner { min-height:0; }
		.gcg-collapse.closed .gcg-collapse-inner { overflow:hidden; }
		.gcg-panel { background:var(--card-bg); border:1px solid var(--gcg-line); border-radius:var(--gcg-radius); padding:10px 14px; }
		.gcg-panel-head { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:8px; flex-wrap:wrap; }
		.gcg-panel-left { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
		.gcg-panel-title { font-weight:600; font-size:13px; margin-right:4px; }
		.gcg-presets { display:flex; gap:5px; flex-wrap:wrap; }

		.gcg-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(185px, 1fr)); gap:4px 12px; }
		.gcg-grid .frappe-control { margin-bottom:4px !important; }
		.gcg-grid .control-label { font-size:11px; margin-bottom:2px; }
		.gcg-grid .input-with-feedback { height:28px; font-size:12px; padding:3px 8px; }

		.gcg-opts { display:flex; flex-wrap:wrap; gap:2px 14px; padding-top:6px; margin-top:4px; border-top:1px dashed var(--gcg-line); }
		.gcg-opts .frappe-control { margin-bottom:0 !important; }
		.gcg-opts .checkbox { margin:2px 0; }
		.gcg-opts .label-area { font-size:11.5px; }

		/* collapsed summary bar */
		.gcg-bar { display:flex; align-items:center; justify-content:space-between; gap:10px; background:var(--card-bg); border:1px solid var(--gcg-line); border-radius:var(--gcg-radius); padding:6px 12px; margin-bottom:8px; font-size:12.5px; }
		.gcg-bar-text { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
		.gcg-bar .sep { color:var(--text-muted); margin:0 4px; }
		.gcg-pill { background:var(--gcg-tint); color:var(--text-muted); font-size:11px; padding:1px 7px; border-radius:20px; margin-left:6px; }

		/* chips */
		.gcg-chip { border:1px solid var(--gcg-line); background:var(--card-bg); color:var(--text-color); border-radius:16px; padding:2px 10px; font-size:11.5px; cursor:pointer; transition:all .14s; }
		.gcg-chip:hover { background:var(--gcg-tint); }
		.gcg-chip.active { background:var(--gcg-h0); border-color:var(--gcg-h0); color:#fff; }

		/* responsive summary cards (no horizontal clipping) */
		.gcg-cards { display:grid; grid-template-columns:repeat(auto-fit, minmax(175px, 1fr)); gap:8px; margin-bottom:8px; }
		.gcg-card { min-width:0; background:var(--card-bg); border:1px solid var(--gcg-line); border-left:3px solid var(--gcg-h0); border-radius:var(--gcg-radius); padding:7px 11px; animation:gcgUp .25s ease both; animation-delay:calc(var(--i) * 30ms); }
		.gcg-card.good { border-left-color:#2e9e5b; } .gcg-card.bad { border-left-color:#d64545; }
		.gcg-card .lbl { font-size:10px; text-transform:uppercase; letter-spacing:.04em; color:var(--text-muted); white-space:nowrap; }
		.gcg-card .val { font-size:clamp(13px, 1.05vw, 15px); font-weight:600; margin-top:2px; font-variant-numeric:tabular-nums; white-space:nowrap; }
		@keyframes gcgUp { from { opacity:0; transform:translateY(4px); } to { opacity:1; transform:none; } }
		.gcg-fade { animation:gcgFade .22s ease both; }
		@keyframes gcgFade { from { opacity:0; } to { opacity:1; } }

		/* toolbar */
		.gcg-toolbar { display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:6px; }
		.gcg-chips { display:flex; gap:4px; flex-wrap:wrap; }
		.gcg-search { width:180px; height:26px !important; font-size:12px !important; }
		.gcg-stat { font-size:11.5px; color:var(--text-muted); }
		.gcg-spacer { flex:1; }
		.gcg-note { font-size:11px; color:var(--text-muted); margin-top:6px; }

		/* table */
		.gcg-wrap { --hh:30px; --rh:32px; --acc-w:290px; --rt-w:84px;
			overflow:auto; max-height:calc(100vh - 255px); min-height:280px;
			border:1px solid var(--gcg-line); border-radius:var(--gcg-radius); background:var(--card-bg); }
		.gcg.full .gcg-wrap { max-height:calc(100vh - 150px); }
		.gcg-wrap.compact { --rh:26px; --hh:28px; }
		.gcg-table { border-collapse:separate; border-spacing:0; font-size:12px; width:max-content; min-width:100%; }
		.gcg-table th, .gcg-table td { box-sizing:border-box; padding:0 10px; white-space:nowrap; border-right:1px solid var(--gcg-line); border-bottom:1px solid var(--gcg-line); }
		.gcg-table tbody td { height:var(--rh); background:var(--rowbg, var(--card-bg)); transition:background .1s; }
		.gcg-table tbody tr:nth-child(even) { --rowbg:color-mix(in srgb, var(--card-bg) 97.5%, #000); }
		.gcg-table tbody tr:hover { --rowbg:var(--gcg-hover); }
		.gcg-table tbody tr.tot { --rowbg:var(--gcg-tot); }
		.gcg-table tbody tr.tot td { font-weight:700; border-top:1px solid var(--gcg-line); }
		.gcg-table tbody tr.grand td { position:sticky; bottom:0; z-index:2; border-top:2px solid var(--gcg-h0); }
		.gcg-table tbody tr.grand td.acc, .gcg-table tbody tr.grand td.rt { z-index:4; }

		.gcg-table thead th { position:sticky; height:var(--hh); text-align:center; font-weight:600; font-size:11.5px; overflow:hidden; text-overflow:ellipsis; max-width:240px; z-index:3; }
		.gcg-table thead tr:nth-child(1) th { top:0; }
		.gcg-table thead tr:nth-child(2) th { top:var(--hh); }
		.gcg-table thead tr:nth-child(3) th { top:calc(var(--hh) * 2); }
		.gcg-table th.h0 { background:var(--gcg-h0); color:var(--gcg-h0t); font-size:12px; }
		.gcg-table th.h1 { background:var(--gcg-h1); }
		.gcg-table th.h2 { background:var(--gcg-h2); }
		.gcg-table th.ht { background:var(--gcg-ht); }
		.gcg-table th.hg { background:var(--gcg-hg); color:#fff; }
		.gcg-table th.acc, .gcg-table th.rt { background:var(--gcg-h0); color:#fff; text-align:left; z-index:6; }

		.gcg-table .acc { position:sticky; left:0; width:var(--acc-w); min-width:var(--acc-w); max-width:var(--acc-w); overflow:hidden; text-overflow:ellipsis; z-index:2; }
		.gcg-table .rt { position:sticky; left:var(--acc-w); width:var(--rt-w); min-width:var(--rt-w); max-width:var(--rt-w); z-index:2; box-shadow:2px 0 4px -2px rgba(0,0,0,.15); }
		.gcg-table td.num { text-align:right; min-width:118px; font-variant-numeric:tabular-nums; }
		.gcg-table td.z { color:var(--text-light, #aaa); }
		.gcg-table td.neg { color:var(--red-600,#c0392b); }
		.gcg-table td.ctot { background-image:linear-gradient(var(--gcg-tint), var(--gcg-tint)); font-weight:600; }
		.gcg-table td.gcol { font-weight:700; border-left:2px solid var(--gcg-hg); background-image:linear-gradient(var(--gcg-tint), var(--gcg-tint)); }

		.rtb { font-size:10px; padding:1px 7px; border-radius:16px; font-weight:600; }
		.rtb-Asset { background:#e1f0ff; color:#1b5ea8; } .rtb-Liability { background:#fde8e8; color:#a12b2b; }
		.rtb-Equity { background:#efe6fb; color:#6a3aa3; } .rtb-Income { background:#e1f6e8; color:#1f7a45; }
		.rtb-Expense { background:#fff0d9; color:#9a5d00; }

		/* states */
		.gcg-state { text-align:center; padding:48px 20px; background:var(--card-bg); border:1px dashed var(--gcg-line); border-radius:var(--gcg-radius); }
		.gcg-wrap .gcg-state { border:none; }
		.gcg-state-icon { font-size:30px; margin-bottom:4px; }
		.gcg-state-title { font-size:14px; font-weight:600; margin-bottom:4px; }
		.gcg-state-sub { font-size:12px; color:var(--text-muted); line-height:1.5; }
		.gcg-progress { width:240px; height:4px; background:var(--gcg-line); border-radius:4px; margin:0 auto 14px; overflow:hidden; }
		.gcg-progress > div { width:40%; height:100%; background:var(--gcg-h0); border-radius:4px; animation:gcgSlide 1.2s ease-in-out infinite; }
		@keyframes gcgSlide { 0% { margin-left:-40%; } 100% { margin-left:100%; } }

		@media print {
			.gcg-collapse, .gcg-bar, .gcg-toolbar { display:none !important; }
			.gcg-wrap { max-height:none; overflow:visible; border:none; }
			.gcg-table .acc, .gcg-table .rt, .gcg-table thead th { position:static; }
		}
		</style>`).appendTo(document.head);
	}
}