// Party-wise Balance: party rows x Company > Plant > Segment columns

const API = "informatics_custom_apps.ripl_customized_apps.page.party_wise_balance_r.party_wise_balance_r";
const PARTY_TYPES = ["Supplier", "Customer", "Employee"];
const DEFAULT_PARENT_COMPANY = "Rana Group";

const esc = (t) => frappe.utils.escape_html(String(t == null ? "" : t));

function fetch_values(method, args) {
	return new Promise((resolve) => {
		frappe.call({
			method: `${API}.${method}`,
			args,
			callback: (r) => resolve(r.message || []),
			error: () => resolve([]),
		});
	});
}

frappe.pages["party-wise-balance-r"].on_page_load = function (wrapper) {
	new PartyWiseBalance(wrapper);
};

class PartyWiseBalance {
	constructor(wrapper) {
		this.wrapper = wrapper;
		this.page = frappe.ui.make_app_page({
			parent: wrapper,
			title: __("Party-wise Balance"),
			single_column: true,
		});
		this.f = {};
		this.data = null;
		this.state = { side: "All", search: "", compact: true };

		this.inject_css();
		this.build_layout();
		this.build_filters();
		this.page.set_primary_action(__("Run"), () => this.run(), "refresh");
		this.show_empty();

		$(document).off("keydown.pwb").on("keydown.pwb", (e) => {
			if (e.key === "Escape" && this.$root.hasClass("full")) this.toggle_full();
		});
	}

	build_layout() {
		this.$root = $(`
			<div class="pwb">
				<div class="pwb-bar" style="display:none">
					<div class="pwb-bar-text"></div>
					<button type="button" class="btn btn-default btn-xs pwb-edit">${__("Edit Filters")}</button>
				</div>

				<div class="pwb-collapse">
					<div class="pwb-collapse-inner">
						<div class="pwb-panel">
							<div class="pwb-panel-head">
								<div class="pwb-panel-left">
									<span class="pwb-panel-title">${__("Filters")}</span>
									<div class="pwb-presets"></div>
								</div>
								<button type="button" class="btn btn-default btn-xs pwb-reset">${__("Reset")}</button>
							</div>
							<div class="pwb-grid pwb-grid-main"></div>
							<div class="pwb-opts"></div>
						</div>
					</div>
				</div>

				<div class="pwb-out"></div>
			</div>`).appendTo(this.page.main);

		this.$collapse = this.$root.find(".pwb-collapse");
		this.$bar = this.$root.find(".pwb-bar");
		this.$out = this.$root.find(".pwb-out");

		this.$root.find(".pwb-edit").on("click", () => this.set_collapsed(false));
		this.$root.find(".pwb-reset").on("click", () => this.reset_filters());
	}

	set_collapsed(flag) {
		this.$collapse.toggleClass("closed", flag);
		this.$bar.toggle(flag);
	}

	mk(parent, df, value) {
		const $w = $(`<div class="pwb-f pwb-f-${df.fieldtype.toLowerCase()}"></div>`).appendTo(parent);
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
		const main = this.$root.find(".pwb-grid-main");
		const opts = this.$root.find(".pwb-opts");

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

		this.mk(main, { fieldname: "as_on_date", label: __("As on Date"), fieldtype: "Date", reqd: 1 }, frappe.datetime.get_today());

		this.mk(
			main,
			{
				fieldname: "party_type",
				label: __("Party Type"),
				fieldtype: "Select",
				options: PARTY_TYPES.join("\n"),
				reqd: 1,
				onchange: () => this.clear_multiselect(this.f.party),
			},
			"Supplier"
		);

		this.mk(main, {
			fieldname: "party",
			label: __("Party (blank = all)"),
			fieldtype: "MultiSelectList",
			get_data: (txt) => fetch_values("party_values", { party_type: this.f.party_type.get_value(), txt: txt || "" }),
		});

		this.mk(main, {
			fieldname: "branch",
			label: __("Plant"),
			fieldtype: "MultiSelectList",
			get_data: (txt) =>
				fetch_values("dimension_values", {
					fieldname: "branch",
					txt: txt || "",
					parent_company: this.f.parent_company.get_value(),
					include_subsidiaries: this.f.include_subsidiaries ? this.f.include_subsidiaries.get_value() : 1,
				}),
		});

		this.mk(main, {
			fieldname: "segment",
			label: __("Segment"),
			fieldtype: "MultiSelectList",
			get_data: (txt) => fetch_values("dimension_values", { fieldname: "segment", txt: txt || "" }),
		});

		this.mk(main, {
			fieldname: "account_type",
			label: __("Account Type"),
			fieldtype: "Select",
			options: "\nReceivable\nPayable",
			onchange: () => {
				this.clear_multiselect(this.f.account);
			},
		});

		// multi-select: one or more accounts / account groups of the parent company (optionally Receivable / Payable only)
		this.mk(main, {
			fieldname: "account",
			label: __("Account / Group"),
			fieldtype: "MultiSelectList",
			get_data: (txt) => {
				const filters = {};
				const company = this.f.parent_company.get_value();
				const account_type = this.f.account_type.get_value();
				if (company) filters.company = company;
				if (account_type) filters.account_type = account_type;
				return frappe.db.get_link_options("Account", txt || "", filters);
			},
		});

		const checks = [
			["include_head_office", "Head Office", 0],
			["include_informatics", "Informatics", 0],
			["include_subsidiaries", "Subsidiaries", 1],
			["hide_zero", "Hide Zero Parties", 1],
			["show_totals", "Show Totals", 1],
			["show_company_total", "Company Totals", 1],
			["refresh_cache", "Refresh Cache", 0],
		];
		for (const [fieldname, label, def] of checks) {
			this.mk(opts, { fieldname, label: __(label), fieldtype: "Check" }, def);
		}

		const dt = frappe.datetime;
		const fy_start = frappe.defaults.get_user_default("year_start_date") || dt.year_start();
		const presets = [
			[__("Today"), () => dt.get_today()],
			[__("Yesterday"), () => dt.add_days(dt.get_today(), -1)],
			[__("Last Month End"), () => dt.add_days(dt.month_start(), -1)],
			[__("Last FY End"), () => dt.add_days(fy_start, -1)],
		];
		const $p = this.$root.find(".pwb-presets");
		presets.forEach(([label, fn]) => {
			$(`<button type="button" class="pwb-chip">${label}</button>`)
				.appendTo($p)
				.on("click", () => this.f.as_on_date.set_value(fn()));
		});
	}

	reset_filters() {
		this.f.as_on_date.set_value(frappe.datetime.get_today());
		this.f.party_type.set_value("Supplier");
		this.f.account_type.set_value("");
		this.clear_multiselect(this.f.account);
		["party", "branch", "segment"].forEach((k) => this.clear_multiselect(this.f[k]));
		this.f.refresh_cache.set_value(0);
	}

	get_filters() {
		const out = {};
		for (const k in this.f) out[k] = this.f[k].get_value();
		return out;
	}

	run() {
		const filters = this.get_filters();
		if (!filters.parent_company || !filters.as_on_date || !filters.party_type) {
			frappe.msgprint(__("Parent Company, As on Date and Party Type are mandatory"));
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
			this.state.side = "All";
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
			<div class="pwb-state">
				<div class="pwb-state-icon">📒</div>
				<div class="pwb-state-title">${__("Party-wise Balance")}</div>
				<div class="pwb-state-sub">${__("Select filters above and click Run.")}</div>
			</div>`);
	}

	show_loading(sec, stage) {
		this.$out.html(`
			<div class="pwb-state">
				<div class="pwb-progress"><div></div></div>
				<div class="pwb-state-title">${esc(stage || __("Building party balances"))}</div>
				<div class="pwb-state-sub">${__("Elapsed")}: <b>${sec}s</b></div>
			</div>`);
	}

	show_error(msg) {
		this.stop_poll();
		this.$out.html(`
			<div class="pwb-state">
				<div class="pwb-state-icon">⚠️</div>
				<div class="pwb-state-title">${__("Something went wrong")}</div>
				<div class="pwb-state-sub" style="color:var(--red-600,#c0392b)">${esc(msg)}</div>
			</div>`);
	}

	render_result(from_cache) {
		const d = this.data;
		const fl = this.last_filters || {};
		const dim_count = ["party", "branch", "segment", "account"].filter((k) => (fl[k] || []).length).length;

		this.$bar.find(".pwb-bar-text").html(`
			<b>${esc(fl.parent_company)}</b>
			<span class="sep">·</span> ${esc(__(d.party_type))}
			<span class="sep">·</span> ${__("as on")} ${esc(frappe.datetime.str_to_user(fl.as_on_date))}
			<span class="sep">·</span> ${d.companies.length} ${__("companies")}
			${dim_count ? `<span class="pwb-pill">${dim_count} ${__("filter(s)")}</span>` : ""}
			${fl.include_head_office ? "" : `<span class="pwb-pill">${__("No HO")}</span>`}
			${fl.include_informatics ? "" : `<span class="pwb-pill">${__("No Informatics")}</span>`}
			${from_cache ? `<span class="pwb-pill">${__("cached")}</span>` : ""}`);
		this.set_collapsed(true);

		const cards = d.summary
			.map((s, i) => {
				const val = s.type === "count" ? format_number(s.value, null, 0) : format_currency(s.value, d.currency);
				return `<div class="pwb-card ${s.tone || ""}" style="--i:${i}">
					<div class="lbl">${esc(s.label)}</div>
					<div class="val" title="${esc(val)}">${val}</div>
				</div>`;
			})
			.join("");

		const sides = [
			["All", __("All")],
			["Dr", __("Debit (Dr)")],
			["Cr", __("Credit (Cr)")],
		]
			.map(([k, label]) => `<button type="button" class="pwb-chip ${k === "All" ? "active" : ""}" data-side="${k}">${label}</button>`)
			.join("");

		this.$out.html(`
			<div class="pwb-fade">
				<div class="pwb-cards">${cards}</div>
				<div class="pwb-toolbar">
					<div class="pwb-chips">${sides}</div>
					<input type="text" class="form-control input-xs pwb-search" placeholder="${__("Search party...")}">
					<div class="pwb-stat"></div>
					<div class="pwb-spacer"></div>
					<button type="button" class="btn btn-default btn-xs pwb-density">${this.state.compact ? __("Comfortable") : __("Compact")}</button>
					<button type="button" class="btn btn-default btn-xs pwb-full">${__("Full Screen")}</button>
					<button type="button" class="btn btn-default btn-xs pwb-print">${__("Print")}</button>
					<button type="button" class="btn btn-primary btn-xs pwb-export">${__("Export Excel")}</button>
				</div>
				<div class="pwb-wrap"></div>
				<div class="pwb-note">${esc(d.message)} ${__("Dr is positive, Cr is negative.")}</div>
			</div>`);

		this.$wrap = this.$out.find(".pwb-wrap");

		this.$out.find(".pwb-chips .pwb-chip").on("click", (e) => {
			this.state.side = $(e.currentTarget).data("side");
			this.$out.find(".pwb-chips .pwb-chip").removeClass("active");
			$(e.currentTarget).addClass("active");
			this.build_table();
		});

		let t;
		this.$out.find(".pwb-search").on("input", (e) => {
			clearTimeout(t);
			const v = e.target.value;
			t = setTimeout(() => {
				this.state.search = v;
				this.build_table();
			}, 150);
		});

		this.$out.find(".pwb-density").on("click", (e) => {
			this.state.compact = !this.state.compact;
			this.$wrap.toggleClass("compact", this.state.compact);
			$(e.currentTarget).text(this.state.compact ? __("Comfortable") : __("Compact"));
		});

		this.$out.find(".pwb-full").on("click", () => this.toggle_full());
		this.$out.find(".pwb-print").on("click", () => window.print());
		this.$out.find(".pwb-export").on("click", () => this.export_excel());

		this.build_table();
	}

	toggle_full() {
		this.$root.toggleClass("full");
		this.$out.find(".pwb-full").text(this.$root.hasClass("full") ? __("Exit Full Screen") : __("Full Screen"));
	}

	party_link(name) {
		const slug = frappe.router.slug(this.data.party_type);
		return `/app/${slug}/${encodeURIComponent(name)}`;
	}

	build_table() {
		const d = this.data;
		const q = this.state.search.trim().toLowerCase();
		const side = this.state.side;
		const fmt = (v) => format_number(v, null, 2);

		const rows = d.rows.filter((r) => {
			if (side === "Dr" && !(r.total > 0)) return false;
			if (side === "Cr" && !(r.total < 0)) return false;
			return !q || r.party_name.toLowerCase().includes(q) || r.party.toLowerCase().includes(q);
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

		const n_vals = d.n_cols - d.first_data_col;
		const last = n_vals - 1;
		const td_for = (v, i) => {
			const cls = ["num"];
			if (!v) cls.push("z");
			else if (v < 0) cls.push("neg");
			if (i === last) cls.push("gcol");
			else if (ctot_cols.has(i + d.first_data_col)) cls.push("ctot");
			return `<td class="${cls.join(" ")}">${v ? fmt(v) : "–"}</td>`;
		};

		let body = rows
			.map(
				(row) => `<tr>
					<td class="acc" title="${esc(row.party_name)}">${esc(row.party_name)}</td>
					<td class="rt" title="${esc(row.party)}"><a href="${this.party_link(row.party)}" target="_blank" rel="noopener">${esc(row.party)}</a></td>
					${row.values.map(td_for).join("")}
				</tr>`
			)
			.join("");

		const show_totals = this.f.show_totals ? this.f.show_totals.get_value() : 1;
		if (rows.length && show_totals) {
			const totals = new Array(n_vals).fill(0);
			rows.forEach((r) => r.values.forEach((v, i) => (totals[i] += v)));
			body += `<tr class="tot grand">
				<td class="acc">${__("Total")}</td><td class="rt"></td>
				${totals.map((v, i) => td_for(Math.round(v * 100) / 100, i)).join("")}
			</tr>`;
		}

		if (!rows.length) {
			this.$wrap.html(`<div class="pwb-state"><div class="pwb-state-icon">🔍</div>
				<div class="pwb-state-title">${__("No rows to show")}</div>
				<div class="pwb-state-sub">${__("Try clearing the search or changing the Dr/Cr filter.")}</div></div>`);
		} else {
			this.$wrap.html(`<table class="pwb-table"><thead>${thead}</thead><tbody>${body}</tbody></table>`);
		}
		this.$wrap.toggleClass("compact", this.state.compact);
		this.$out.find(".pwb-stat").text(`${rows.length} ${__("parties")} · ${n_vals} ${__("cols")}`);
	}

	inject_css() {
		if ($("#pwb-style").length) return;
		$(`<style id="pwb-style">
		.pwb {
			--pwb-h0:#244370; --pwb-h0t:#fff;
			--pwb-h1:#dce6f5; --pwb-h2:#e8eff9; --pwb-ht:#e3efe7; --pwb-hg:#1f6f5b;
			--pwb-hover:rgba(36,67,112,.07); --pwb-tot:#eef2f8; --pwb-tint:rgba(36,67,112,.05);
			--pwb-line:var(--border-color,#e3e6ea); --pwb-radius:8px;
			padding-bottom:16px;
		}
		[data-theme=dark] .pwb {
			--pwb-h0:#35598c; --pwb-h1:#2a3547; --pwb-h2:#252e3d; --pwb-ht:#233a30; --pwb-hg:#2a8a72;
			--pwb-hover:rgba(120,160,230,.14); --pwb-tot:#273244; --pwb-tint:rgba(120,160,230,.07);
		}
		.pwb.full { position:fixed; inset:0; z-index:1040; background:var(--bg-color); overflow:auto; padding:10px 14px; }

		.pwb-collapse { display:grid; grid-template-rows:1fr; transition:grid-template-rows .24s ease, margin .24s ease; margin-bottom:10px; }
		.pwb-collapse.closed { grid-template-rows:0fr; margin-bottom:0; }
		.pwb-collapse-inner { min-height:0; }
		.pwb-collapse.closed .pwb-collapse-inner { overflow:hidden; }
		.pwb-panel { background:var(--card-bg); border:1px solid var(--pwb-line); border-radius:var(--pwb-radius); padding:10px 14px; }
		.pwb-panel-head { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:8px; flex-wrap:wrap; }
		.pwb-panel-left { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
		.pwb-panel-title { font-weight:600; font-size:13px; margin-right:4px; }
		.pwb-presets { display:flex; gap:5px; flex-wrap:wrap; }

		.pwb-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(185px, 1fr)); gap:4px 12px; }
		.pwb-grid .frappe-control { margin-bottom:4px !important; }
		.pwb-grid .control-label { font-size:11px; margin-bottom:2px; }
		.pwb-grid .input-with-feedback { height:28px; font-size:12px; padding:3px 8px; }

		.pwb-opts { display:flex; flex-wrap:wrap; gap:2px 14px; padding-top:6px; margin-top:4px; border-top:1px dashed var(--pwb-line); }
		.pwb-opts .frappe-control { margin-bottom:0 !important; }
		.pwb-opts .checkbox { margin:2px 0; }
		.pwb-opts .label-area { font-size:11.5px; }

		.pwb-bar { display:flex; align-items:center; justify-content:space-between; gap:10px; background:var(--card-bg); border:1px solid var(--pwb-line); border-radius:var(--pwb-radius); padding:6px 12px; margin-bottom:8px; font-size:12.5px; }
		.pwb-bar-text { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
		.pwb-bar .sep { color:var(--text-muted); margin:0 4px; }
		.pwb-pill { background:var(--pwb-tint); color:var(--text-muted); font-size:11px; padding:1px 7px; border-radius:20px; margin-left:6px; }

		.pwb-chip { border:1px solid var(--pwb-line); background:var(--card-bg); color:var(--text-color); border-radius:16px; padding:2px 10px; font-size:11.5px; cursor:pointer; transition:all .14s; }
		.pwb-chip:hover { background:var(--pwb-tint); }
		.pwb-chip.active { background:var(--pwb-h0); border-color:var(--pwb-h0); color:#fff; }

		.pwb-cards { display:grid; grid-template-columns:repeat(auto-fit, minmax(175px, 1fr)); gap:8px; margin-bottom:8px; }
		.pwb-card { min-width:0; background:var(--card-bg); border:1px solid var(--pwb-line); border-left:3px solid var(--pwb-h0); border-radius:var(--pwb-radius); padding:7px 11px; animation:pwbUp .25s ease both; animation-delay:calc(var(--i) * 30ms); }
		.pwb-card.good { border-left-color:#2e9e5b; } .pwb-card.bad { border-left-color:#d64545; }
		.pwb-card .lbl { font-size:10px; text-transform:uppercase; letter-spacing:.04em; color:var(--text-muted); white-space:nowrap; }
		.pwb-card .val { font-size:clamp(13px, 1.05vw, 15px); font-weight:600; margin-top:2px; font-variant-numeric:tabular-nums; white-space:nowrap; }
		@keyframes pwbUp { from { opacity:0; transform:translateY(4px); } to { opacity:1; transform:none; } }
		.pwb-fade { animation:pwbFade .22s ease both; }
		@keyframes pwbFade { from { opacity:0; } to { opacity:1; } }

		.pwb-toolbar { display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:6px; }
		.pwb-chips { display:flex; gap:4px; flex-wrap:wrap; }
		.pwb-search { width:180px; height:26px !important; font-size:12px !important; }
		.pwb-stat { font-size:11.5px; color:var(--text-muted); }
		.pwb-spacer { flex:1; }
		.pwb-note { font-size:11px; color:var(--text-muted); margin-top:6px; }

		.pwb-wrap { --hh:30px; --rh:32px; --acc-w:290px; --rt-w:170px;
			overflow:auto; max-height:calc(100vh - 255px); min-height:280px;
			border:1px solid var(--pwb-line); border-radius:var(--pwb-radius); background:var(--card-bg); }
		.pwb.full .pwb-wrap { max-height:calc(100vh - 150px); }
		.pwb-wrap.compact { --rh:26px; --hh:28px; }
		.pwb-table { border-collapse:separate; border-spacing:0; font-size:12px; width:max-content; min-width:100%; }
		.pwb-table th, .pwb-table td { box-sizing:border-box; padding:0 10px; white-space:nowrap; border-right:1px solid var(--pwb-line); border-bottom:1px solid var(--pwb-line); }
		.pwb-table tbody td { height:var(--rh); background:var(--rowbg, var(--card-bg)); transition:background .1s; }
		.pwb-table tbody tr:nth-child(even) { --rowbg:color-mix(in srgb, var(--card-bg) 97.5%, #000); }
		.pwb-table tbody tr:hover { --rowbg:var(--pwb-hover); }
		.pwb-table tbody tr.tot { --rowbg:var(--pwb-tot); }
		.pwb-table tbody tr.tot td { font-weight:700; border-top:1px solid var(--pwb-line); }
		.pwb-table tbody tr.grand td { position:sticky; bottom:0; z-index:2; border-top:2px solid var(--pwb-h0); }
		.pwb-table tbody tr.grand td.acc, .pwb-table tbody tr.grand td.rt { z-index:4; }

		.pwb-table thead th { position:sticky; height:var(--hh); text-align:center; font-weight:600; font-size:11.5px; overflow:hidden; text-overflow:ellipsis; max-width:240px; z-index:3; }
		.pwb-table thead tr:nth-child(1) th { top:0; }
		.pwb-table thead tr:nth-child(2) th { top:var(--hh); }
		.pwb-table thead tr:nth-child(3) th { top:calc(var(--hh) * 2); }
		.pwb-table th.h0 { background:var(--pwb-h0); color:var(--pwb-h0t); font-size:12px; }
		.pwb-table th.h1 { background:var(--pwb-h1); }
		.pwb-table th.h2 { background:var(--pwb-h2); }
		.pwb-table th.ht { background:var(--pwb-ht); }
		.pwb-table th.hg { background:var(--pwb-hg); color:#fff; }
		.pwb-table th.acc, .pwb-table th.rt { background:var(--pwb-h0); color:#fff; text-align:left; z-index:6; }

		.pwb-table .acc { position:sticky; left:0; width:var(--acc-w); min-width:var(--acc-w); max-width:var(--acc-w); overflow:hidden; text-overflow:ellipsis; z-index:2; }
		.pwb-table .rt { position:sticky; left:var(--acc-w); width:var(--rt-w); min-width:var(--rt-w); max-width:var(--rt-w); overflow:hidden; text-overflow:ellipsis; color:var(--text-muted); z-index:2; box-shadow:2px 0 4px -2px rgba(0,0,0,.15); }
		.pwb-table th.rt { color:#fff; }
		.pwb-table td.rt a { color:var(--primary, #2490ef); text-decoration:none; }
		.pwb-table td.rt a:hover { text-decoration:underline; }
		.pwb-table td.num { text-align:right; min-width:118px; font-variant-numeric:tabular-nums; }
		.pwb-table td.z { color:var(--text-light, #aaa); }
		.pwb-table td.neg { color:var(--red-600,#c0392b); }
		.pwb-table td.ctot { background-image:linear-gradient(var(--pwb-tint), var(--pwb-tint)); font-weight:600; }
		.pwb-table td.gcol { font-weight:700; border-left:2px solid var(--pwb-hg); background-image:linear-gradient(var(--pwb-tint), var(--pwb-tint)); }

		.pwb-state { text-align:center; padding:48px 20px; background:var(--card-bg); border:1px dashed var(--pwb-line); border-radius:var(--pwb-radius); }
		.pwb-wrap .pwb-state { border:none; }
		.pwb-state-icon { font-size:30px; margin-bottom:4px; }
		.pwb-state-title { font-size:14px; font-weight:600; margin-bottom:4px; }
		.pwb-state-sub { font-size:12px; color:var(--text-muted); line-height:1.5; }
		.pwb-progress { width:240px; height:4px; background:var(--pwb-line); border-radius:4px; margin:0 auto 14px; overflow:hidden; }
		.pwb-progress > div { width:40%; height:100%; background:var(--pwb-h0); border-radius:4px; animation:pwbSlide 1.2s ease-in-out infinite; }
		@keyframes pwbSlide { 0% { margin-left:-40%; } 100% { margin-left:100%; } }

		@media print {
			.pwb-collapse, .pwb-bar, .pwb-toolbar { display:none !important; }
			.pwb-wrap { max-height:none; overflow:visible; border:none; }
			.pwb-table .acc, .pwb-table .rt, .pwb-table thead th { position:static; }
		}
		</style>`).appendTo(document.head);
	}
}