// Related Party Balance: related parties as rows, Company (> Plant > Segment) as columns, outstanding balances only.
// Sources: internal Customers/Suppliers, parties flagged "Is Related Party", manually added parties, party-less ledger accounts.

const API = "informatics_custom_apps.ripl_customized_apps.page.related_party_balanc.related_party_balanc";
const RELATIONSHIP_TYPES = [
	"Parent",
	"Subsidiary",
	"Other Group Entity",
	"Internal (Company Not Set)",
	"Related Party (Flagged)",
	"Director",
	"Key Management Personnel",
	"Relative of KMP",
	"Entity Controlled by KMP",
	"Other Related Party",
	"Manually Added",
	"Account Based (No Party)",
];
const DEFAULT_PARENT_COMPANY = "Rana Group";
const TAIL_COLS = 3; // Receivable (Dr), Payable (Cr), Net Balance
const MULTI_FILTERS = ["relationship_type", "represented_company", "branch", "segment", "extra_parties", "accounts"];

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

frappe.pages["related-party-balanc"].on_page_load = function (wrapper) {
	new RelatedPartyBalance(wrapper);
};

class RelatedPartyBalance {
	constructor(wrapper) {
		this.wrapper = wrapper;
		this.page = frappe.ui.make_app_page({
			parent: wrapper,
			title: __("Related Party Balance"),
			single_column: true,
		});
		this.f = {};
		this.data = null;
		this.state = { side: "All", rel: "All", search: "", compact: true };

		this.inject_css();
		this.build_layout();
		this.build_filters();
		this.page.set_primary_action(__("Run"), () => this.run(), "refresh");
		if (frappe.user.has_role("System Manager")) {
			this.page.add_menu_item(__("Create Related Party Fields"), () => this.create_custom_fields());
		}
		this.show_empty();

		$(document).off("keydown.rpb").on("keydown.rpb", (e) => {
			if (e.key === "Escape" && this.$root.hasClass("full")) this.toggle_full();
		});
	}

	create_custom_fields() {
		frappe.confirm(
			__("Add 'Is Related Party' and 'Related Party Relationship' fields to Customer, Supplier and Employee?"),
			() =>
				frappe.call({
					method: `${API}.ensure_custom_fields`,
					freeze: true,
					callback: (r) => frappe.msgprint(r.message || __("Done")),
				})
		);
	}

	build_layout() {
		this.$root = $(`
			<div class="rpb">
				<div class="rpb-bar" style="display:none">
					<div class="rpb-bar-text"></div>
					<button type="button" class="btn btn-default btn-xs rpb-edit">${__("Edit Filters")}</button>
				</div>

				<div class="rpb-collapse">
					<div class="rpb-collapse-inner">
						<div class="rpb-panel">
							<div class="rpb-panel-head">
								<div class="rpb-panel-left">
									<span class="rpb-panel-title">${__("Filters")}</span>
									<div class="rpb-presets"></div>
								</div>
								<button type="button" class="btn btn-default btn-xs rpb-reset">${__("Reset")}</button>
							</div>
							<div class="rpb-grid rpb-grid-main"></div>
							<div class="rpb-opts"></div>
						</div>
					</div>
				</div>

				<div class="rpb-out"></div>
			</div>`).appendTo(this.page.main);

		this.$collapse = this.$root.find(".rpb-collapse");
		this.$bar = this.$root.find(".rpb-bar");
		this.$out = this.$root.find(".rpb-out");

		this.$root.find(".rpb-edit").on("click", () => this.set_collapsed(false));
		this.$root.find(".rpb-reset").on("click", () => this.reset_filters());
	}

	set_collapsed(flag) {
		this.$collapse.toggleClass("closed", flag);
		this.$bar.toggle(flag);
	}

	mk(parent, df, value) {
		const $w = $(`<div class="rpb-f rpb-f-${df.fieldtype.toLowerCase()}"></div>`).appendTo(parent);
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
		const main = this.$root.find(".rpb-grid-main");
		const opts = this.$root.find(".rpb-opts");
		const company_args = () => ({
			parent_company: this.f.parent_company.get_value(),
			include_subsidiaries: this.f.include_subsidiaries ? this.f.include_subsidiaries.get_value() : 1,
		});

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
					this.clear_multiselect(this.f.accounts);
				},
			},
			DEFAULT_PARENT_COMPANY
		);

		this.mk(main, { fieldname: "as_on_date", label: __("As on Date"), fieldtype: "Date", reqd: 1 }, frappe.datetime.get_today());

		this.mk(main, {
			fieldname: "relationship_type",
			label: __("Relationship Type"),
			fieldtype: "MultiSelectList",
			get_data: (txt) =>
				Promise.resolve(
					RELATIONSHIP_TYPES.filter((t) => !txt || t.toLowerCase().includes(txt.toLowerCase())).map((t) => ({
						value: t,
						description: "",
					}))
				),
		});

		this.mk(main, {
			fieldname: "represented_company",
			label: __("Represented Company (blank = all)"),
			fieldtype: "MultiSelectList",
			get_data: (txt) => frappe.db.get_link_options("Company", txt),
		});

		this.mk(main, {
			fieldname: "branch",
			label: __("Plant"),
			fieldtype: "MultiSelectList",
			get_data: (txt) => fetch_values("dimension_values", { fieldname: "branch", txt: txt || "", ...company_args() }),
		});

		this.mk(main, {
			fieldname: "segment",
			label: __("Segment"),
			fieldtype: "MultiSelectList",
			get_data: (txt) => fetch_values("dimension_values", { fieldname: "segment", txt: txt || "" }),
		});

		// Supplier / Customer / Employee together, values look like "Supplier: ABC Ltd"
		this.mk(main, {
			fieldname: "extra_parties",
			label: __("Add Parties (Supplier / Customer / Employee)"),
			fieldtype: "MultiSelectList",
			get_data: (txt) => fetch_values("party_values", { txt: txt || "" }),
		});

		// ledger accounts posted without a party (inter-company loans, due from/to, director loans...)
		this.mk(main, {
			fieldname: "accounts",
			label: __("Accounts without Party (loans, due from/to)"),
			fieldtype: "MultiSelectList",
			get_data: (txt) => fetch_values("account_values", { txt: txt || "", ...company_args() }),
		});

		const checks = [
			["by_dims", "Plant / Segment Breakup", 0],
			["include_head_office", "Head Office", 1],
			["include_informatics", "Informatics", 1],
			["include_subsidiaries", "Subsidiaries", 1],
			["hide_zero", "Hide Zero Parties", 1],
			["gross_by_party", "Gross Dr / Cr by Party", 0],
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
		const $p = this.$root.find(".rpb-presets");
		presets.forEach(([label, fn]) => {
			$(`<button type="button" class="rpb-chip">${label}</button>`)
				.appendTo($p)
				.on("click", () => this.f.as_on_date.set_value(fn()));
		});
	}

	reset_filters() {
		this.f.as_on_date.set_value(frappe.datetime.get_today());
		MULTI_FILTERS.forEach((k) => this.clear_multiselect(this.f[k]));
		this.f.refresh_cache.set_value(0);
	}

	get_filters() {
		const out = {};
		for (const k in this.f) out[k] = this.f[k].get_value();
		return out;
	}

	run() {
		const filters = this.get_filters();
		if (!filters.parent_company || !filters.as_on_date) {
			frappe.msgprint(__("Parent Company and As on Date are mandatory"));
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
			this.state.rel = "All";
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
			<div class="rpb-state">
				<div class="rpb-state-icon">🤝</div>
				<div class="rpb-state-title">${__("Related Party Balance")}</div>
				<div class="rpb-state-sub">${__("Select filters above and click Run.")}<br>
				${__("Related parties = internal Customers / Suppliers (grouped by the Company they represent), parties flagged as Related Party, parties added with 'Add Parties', and ledger accounts posted without a party.")}</div>
			</div>`);
	}

	show_loading(sec, stage) {
		this.$out.html(`
			<div class="rpb-state">
				<div class="rpb-progress"><div></div></div>
				<div class="rpb-state-title">${esc(stage || __("Building related party balances"))}</div>
				<div class="rpb-state-sub">${__("Elapsed")}: <b>${sec}s</b></div>
			</div>`);
	}

	show_error(msg) {
		this.stop_poll();
		this.$out.html(`
			<div class="rpb-state">
				<div class="rpb-state-icon">⚠️</div>
				<div class="rpb-state-title">${__("Something went wrong")}</div>
				<div class="rpb-state-sub" style="color:var(--red-600,#c0392b)">${esc(msg)}</div>
			</div>`);
	}

	render_result(from_cache) {
		const d = this.data;
		const fl = this.last_filters || {};
		const filt_count = MULTI_FILTERS.filter((k) => (fl[k] || []).length).length;

		this.$bar.find(".rpb-bar-text").html(`
			<b>${esc(fl.parent_company)}</b>
			<span class="sep">·</span> ${__("as on")} ${esc(frappe.datetime.str_to_user(fl.as_on_date))}
			<span class="sep">·</span> ${d.companies.length} ${__("companies")}
			${filt_count ? `<span class="rpb-pill">${filt_count} ${__("filter(s)")}</span>` : ""}
			${fl.include_head_office ? "" : `<span class="rpb-pill">${__("No HO")}</span>`}
			${fl.include_informatics ? "" : `<span class="rpb-pill">${__("No Informatics")}</span>`}
			${fl.gross_by_party ? `<span class="rpb-pill">${__("Gross")}</span>` : ""}
			${from_cache ? `<span class="rpb-pill">${__("cached")}</span>` : ""}`);
		this.set_collapsed(true);

		const cards = d.summary
			.map((s, i) => {
				const val = s.type === "count" ? format_number(s.value, null, 0) : format_currency(s.value, d.currency);
				return `<div class="rpb-card ${s.tone || ""}" style="--i:${i}">
					<div class="lbl">${esc(s.label)}</div>
					<div class="val" title="${esc(val)}">${val}</div>
				</div>`;
			})
			.join("");

		const chip = (attr, key, label, active) =>
			`<button type="button" class="rpb-chip ${active ? "active" : ""}" data-${attr}="${esc(key)}">${esc(label)}</button>`;
		const rels = [...new Set(d.rows.map((r) => r.relationship_type).filter(Boolean))].sort();
		const rel_chips = ["All", ...rels].map((r) => chip("rel", r, r === "All" ? __("All Relations") : r, r === "All")).join("");
		const side_chips = [["All", __("All")], ["Dr", __("Receivable (Dr)")], ["Cr", __("Payable (Cr)")]]
			.map(([k, l]) => chip("side", k, l, k === "All"))
			.join("");

		this.$out.html(`
			<div class="rpb-fade">
				<div class="rpb-cards">${cards}</div>
				<div class="rpb-toolbar">
					<div class="rpb-chips rpb-chips-rel">${rel_chips}</div>
				</div>
				<div class="rpb-toolbar">
					<div class="rpb-chips rpb-chips-side">${side_chips}</div>
					<input type="text" class="form-control input-xs rpb-search" placeholder="${__("Search related party...")}">
					<div class="rpb-stat"></div>
					<div class="rpb-spacer"></div>
					<button type="button" class="btn btn-default btn-xs rpb-density">${this.state.compact ? __("Comfortable") : __("Compact")}</button>
					<button type="button" class="btn btn-default btn-xs rpb-full">${__("Full Screen")}</button>
					<button type="button" class="btn btn-default btn-xs rpb-print">${__("Print")}</button>
					<button type="button" class="btn btn-primary btn-xs rpb-export">${__("Export Excel")}</button>
				</div>
				<div class="rpb-wrap"></div>
				<div class="rpb-recon"></div>
				<div class="rpb-note">${esc(d.message)} ${__("Dr is positive, Cr is negative.")}</div>
			</div>`);

		this.$wrap = this.$out.find(".rpb-wrap");

		this.$out.find(".rpb-chips-rel .rpb-chip").on("click", (e) => {
			this.state.rel = $(e.currentTarget).attr("data-rel");
			this.$out.find(".rpb-chips-rel .rpb-chip").removeClass("active");
			$(e.currentTarget).addClass("active");
			this.build_table();
		});
		this.$out.find(".rpb-chips-side .rpb-chip").on("click", (e) => {
			this.state.side = $(e.currentTarget).attr("data-side");
			this.$out.find(".rpb-chips-side .rpb-chip").removeClass("active");
			$(e.currentTarget).addClass("active");
			this.build_table();
		});

		let t;
		this.$out.find(".rpb-search").on("input", (e) => {
			clearTimeout(t);
			const v = e.target.value;
			t = setTimeout(() => {
				this.state.search = v;
				this.build_table();
			}, 150);
		});

		this.$out.find(".rpb-density").on("click", (e) => {
			this.state.compact = !this.state.compact;
			this.$wrap.toggleClass("compact", this.state.compact);
			$(e.currentTarget).text(this.state.compact ? __("Comfortable") : __("Compact"));
		});

		this.$out.find(".rpb-full").on("click", () => this.toggle_full());
		this.$out.find(".rpb-print").on("click", () => window.print());
		this.$out.find(".rpb-export").on("click", () => this.export_excel());

		this.build_table();
		this.build_recon();
	}

	toggle_full() {
		this.$root.toggleClass("full");
		this.$out.find(".rpb-full").text(this.$root.hasClass("full") ? __("Exit Full Screen") : __("Full Screen"));
	}

	build_table() {
		const d = this.data;
		const q = this.state.search.trim().toLowerCase();
		const { side, rel } = this.state;
		const fmt = (v) => format_number(v, null, 2);
		const n_vals = d.n_cols - d.first_data_col;
		const net_idx = n_vals - 1;

		const rows = d.rows.filter((r) => {
			const net = r.values[net_idx];
			if (side === "Dr" && !(net > 0)) return false;
			if (side === "Cr" && !(net < 0)) return false;
			if (rel !== "All" && r.relationship_type !== rel) return false;
			return !q || r.name.toLowerCase().includes(q) || (r.relationship_type || "").toLowerCase().includes(q);
		});

		const ctot_cols = new Set(d.header_cells.filter((c) => c[5] === "total").map((c) => c[1]));
		const KIND_CLASS = {
			acc: "acc", rt: "rt", company: "h0", plant: "h1", plantseg: "h1",
			segment: "h2", total: "ht", recv: "hg", pay: "hg", net: "hg",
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

		const grand_start = n_vals - TAIL_COLS;
		const td_for = (v, i) => {
			const cls = ["num"];
			if (!v) cls.push("z");
			else if (v < 0) cls.push("neg");
			if (i >= grand_start) {
				cls.push("gcol");
				if (i === grand_start) cls.push("gstart");
			} else if (ctot_cols.has(i + d.first_data_col)) cls.push("ctot");
			return `<td class="${cls.join(" ")}">${v ? fmt(v) : "–"}</td>`;
		};

		let body = rows
			.map(
				(row) => `<tr>
					<td class="acc" title="${esc(row.linked)}">
						<a href="/app/${frappe.router.slug(row.link_doctype)}/${encodeURIComponent(row.link_name)}" target="_blank" rel="noopener">${esc(row.name)}</a>
					</td>
					<td class="rt" title="${esc(row.relationship_type)}">${esc(row.relationship_type)}</td>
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
			this.$wrap.html(`<div class="rpb-state"><div class="rpb-state-icon">🔍</div>
				<div class="rpb-state-title">${__("No rows to show")}</div>
				<div class="rpb-state-sub">${__("No related party balances found. Check the Represents Company flags, flag parties as Related Party, or add parties / accounts manually.")}</div></div>`);
		} else {
			this.$wrap.html(`<table class="rpb-table"><thead>${thead}</thead><tbody>${body}</tbody></table>`);
		}
		this.$wrap.toggleClass("compact", this.state.compact);
		this.$out.find(".rpb-stat").text(`${rows.length} ${__("related parties")} · ${n_vals} ${__("cols")}`);
	}

	// Inter-company check: A's books (party = B) + B's books (party = A) should net to zero
	build_recon() {
		const rec = (this.data && this.data.reconciliation) || [];
		const $r = this.$out.find(".rpb-recon");
		if (!rec.length) {
			$r.empty();
			return;
		}
		const fmt = (v) => (v ? format_number(v, null, 2) : "–");
		const mism = rec.filter((x) => x.status === "Mismatch").length;
		const body = rec
			.map((x) => {
				const bad = x.status === "Mismatch";
				return `<tr class="${bad ? "bad" : ""}">
					<td class="l">${esc(x.company_a)}</td>
					<td class="l">${esc(x.company_b)}</td>
					<td class="n ${x.a_books < 0 ? "neg" : ""}">${fmt(x.a_books)}</td>
					<td class="n ${x.b_books < 0 ? "neg" : ""}">${fmt(x.b_books)}</td>
					<td class="n ${bad ? "neg" : ""}"><b>${fmt(x.difference)}</b></td>
					<td class="s">${bad ? __("Mismatch") : __("Matched")}</td>
				</tr>`;
			})
			.join("");
		$r.html(`
			<div class="rpb-recon-head">
				<span class="rpb-recon-title">${__("Inter-company Reconciliation")}</span>
				<span class="rpb-pill ${mism ? "warn" : ""}">${mism ? `${mism} ${__("mismatch(es)")}` : __("All matched")}</span>
				<span class="rpb-recon-sub">${__("A's books (party = B) + B's books (party = A) should be zero")}</span>
			</div>
			<div class="rpb-recon-wrap">
				<table class="rpb-recon-table">
					<thead><tr>
						<th class="l">${__("Company A")}</th><th class="l">${__("Company B")}</th>
						<th>${__("A's books (party = B)")}</th><th>${__("B's books (party = A)")}</th>
						<th>${__("Difference")}</th><th>${__("Status")}</th>
					</tr></thead>
					<tbody>${body}</tbody>
				</table>
			</div>`);
	}

	inject_css() {
		if ($("#rpb-style").length) return;
		$(`<style id="rpb-style">
		.rpb {
			--rpb-h0:#244370; --rpb-h0t:#fff;
			--rpb-h1:#dce6f5; --rpb-h2:#e8eff9; --rpb-ht:#e3efe7; --rpb-hg:#1f6f5b;
			--rpb-hover:rgba(36,67,112,.07); --rpb-tot:#eef2f8; --rpb-tint:rgba(36,67,112,.05);
			--rpb-line:var(--border-color,#e3e6ea); --rpb-radius:8px;
			padding-bottom:16px;
		}
		[data-theme=dark] .rpb {
			--rpb-h0:#35598c; --rpb-h1:#2a3547; --rpb-h2:#252e3d; --rpb-ht:#233a30; --rpb-hg:#2a8a72;
			--rpb-hover:rgba(120,160,230,.14); --rpb-tot:#273244; --rpb-tint:rgba(120,160,230,.07);
		}
		.rpb.full { position:fixed; inset:0; z-index:1040; background:var(--bg-color); overflow:auto; padding:10px 14px; }

		.rpb-collapse { display:grid; grid-template-rows:1fr; transition:grid-template-rows .24s ease, margin .24s ease; margin-bottom:10px; }
		.rpb-collapse.closed { grid-template-rows:0fr; margin-bottom:0; }
		.rpb-collapse-inner { min-height:0; }
		.rpb-collapse.closed .rpb-collapse-inner { overflow:hidden; }
		.rpb-panel { background:var(--card-bg); border:1px solid var(--rpb-line); border-radius:var(--rpb-radius); padding:10px 14px; }
		.rpb-panel-head { display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:8px; flex-wrap:wrap; }
		.rpb-panel-left { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
		.rpb-panel-title { font-weight:600; font-size:13px; margin-right:4px; }
		.rpb-presets { display:flex; gap:5px; flex-wrap:wrap; }

		.rpb-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(185px, 1fr)); gap:4px 12px; }
		.rpb-grid .frappe-control { margin-bottom:4px !important; }
		.rpb-grid .control-label { font-size:11px; margin-bottom:2px; }
		.rpb-grid .input-with-feedback { height:28px; font-size:12px; padding:3px 8px; }

		.rpb-opts { display:flex; flex-wrap:wrap; gap:2px 14px; padding-top:6px; margin-top:4px; border-top:1px dashed var(--rpb-line); }
		.rpb-opts .frappe-control { margin-bottom:0 !important; }
		.rpb-opts .checkbox { margin:2px 0; }
		.rpb-opts .label-area { font-size:11.5px; }

		.rpb-bar { display:flex; align-items:center; justify-content:space-between; gap:10px; background:var(--card-bg); border:1px solid var(--rpb-line); border-radius:var(--rpb-radius); padding:6px 12px; margin-bottom:8px; font-size:12.5px; }
		.rpb-bar-text { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
		.rpb-bar .sep { color:var(--text-muted); margin:0 4px; }
		.rpb-pill { background:var(--rpb-tint); color:var(--text-muted); font-size:11px; padding:1px 7px; border-radius:20px; margin-left:6px; }
		.rpb-pill.warn { background:rgba(214,69,69,.14); color:var(--red-600,#c0392b); font-weight:600; }

		.rpb-chip { border:1px solid var(--rpb-line); background:var(--card-bg); color:var(--text-color); border-radius:16px; padding:2px 10px; font-size:11.5px; cursor:pointer; transition:all .14s; }
		.rpb-chip:hover { background:var(--rpb-tint); }
		.rpb-chip.active { background:var(--rpb-h0); border-color:var(--rpb-h0); color:#fff; }

		.rpb-cards { display:grid; grid-template-columns:repeat(auto-fit, minmax(175px, 1fr)); gap:8px; margin-bottom:8px; }
		.rpb-card { min-width:0; background:var(--card-bg); border:1px solid var(--rpb-line); border-left:3px solid var(--rpb-h0); border-radius:var(--rpb-radius); padding:7px 11px; animation:rpbUp .25s ease both; animation-delay:calc(var(--i) * 30ms); }
		.rpb-card.good { border-left-color:#2e9e5b; } .rpb-card.bad { border-left-color:#d64545; }
		.rpb-card .lbl { font-size:10px; text-transform:uppercase; letter-spacing:.04em; color:var(--text-muted); white-space:nowrap; }
		.rpb-card .val { font-size:clamp(13px, 1.05vw, 15px); font-weight:600; margin-top:2px; font-variant-numeric:tabular-nums; white-space:nowrap; }
		@keyframes rpbUp { from { opacity:0; transform:translateY(4px); } to { opacity:1; transform:none; } }
		.rpb-fade { animation:rpbFade .22s ease both; }
		@keyframes rpbFade { from { opacity:0; } to { opacity:1; } }

		.rpb-toolbar { display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-bottom:6px; }
		.rpb-chips { display:flex; gap:4px; flex-wrap:wrap; }
		.rpb-search { width:180px; height:26px !important; font-size:12px !important; }
		.rpb-stat { font-size:11.5px; color:var(--text-muted); }
		.rpb-spacer { flex:1; }
		.rpb-note { font-size:11px; color:var(--text-muted); margin-top:6px; }

		.rpb-wrap { --hh:30px; --rh:32px; --acc-w:290px; --rt-w:190px;
			overflow:auto; max-height:calc(100vh - 255px); min-height:280px;
			border:1px solid var(--rpb-line); border-radius:var(--rpb-radius); background:var(--card-bg); }
		.rpb.full .rpb-wrap { max-height:calc(100vh - 150px); }
		.rpb-wrap.compact { --rh:26px; --hh:28px; }
		.rpb-table { border-collapse:separate; border-spacing:0; font-size:12px; width:max-content; min-width:100%; }
		.rpb-table th, .rpb-table td { box-sizing:border-box; padding:0 10px; white-space:nowrap; border-right:1px solid var(--rpb-line); border-bottom:1px solid var(--rpb-line); }
		.rpb-table tbody td { height:var(--rh); background:var(--rowbg, var(--card-bg)); transition:background .1s; }
		.rpb-table tbody tr:nth-child(even) { --rowbg:color-mix(in srgb, var(--card-bg) 97.5%, #000); }
		.rpb-table tbody tr:hover { --rowbg:var(--rpb-hover); }
		.rpb-table tbody tr.tot { --rowbg:var(--rpb-tot); }
		.rpb-table tbody tr.tot td { font-weight:700; border-top:1px solid var(--rpb-line); }
		.rpb-table tbody tr.grand td { position:sticky; bottom:0; z-index:2; border-top:2px solid var(--rpb-h0); }
		.rpb-table tbody tr.grand td.acc, .rpb-table tbody tr.grand td.rt { z-index:4; }

		.rpb-table thead th { position:sticky; height:var(--hh); text-align:center; font-weight:600; font-size:11.5px; overflow:hidden; text-overflow:ellipsis; max-width:240px; z-index:3; }
		.rpb-table thead tr:nth-child(1) th { top:0; }
		.rpb-table thead tr:nth-child(2) th { top:var(--hh); }
		.rpb-table thead tr:nth-child(3) th { top:calc(var(--hh) * 2); }
		.rpb-table th.h0 { background:var(--rpb-h0); color:var(--rpb-h0t); font-size:12px; }
		.rpb-table th.h1 { background:var(--rpb-h1); }
		.rpb-table th.h2 { background:var(--rpb-h2); }
		.rpb-table th.ht { background:var(--rpb-ht); }
		.rpb-table th.hg { background:var(--rpb-hg); color:#fff; }
		.rpb-table th.acc, .rpb-table th.rt { background:var(--rpb-h0); color:#fff; text-align:left; z-index:6; }

		.rpb-table .acc { position:sticky; left:0; width:var(--acc-w); min-width:var(--acc-w); max-width:var(--acc-w); overflow:hidden; text-overflow:ellipsis; z-index:2; }
		.rpb-table .rt { position:sticky; left:var(--acc-w); width:var(--rt-w); min-width:var(--rt-w); max-width:var(--rt-w); overflow:hidden; text-overflow:ellipsis; color:var(--text-muted); z-index:2; box-shadow:2px 0 4px -2px rgba(0,0,0,.15); }
		.rpb-table th.rt { color:#fff; }
		.rpb-table td.acc a { color:var(--primary, #2490ef); text-decoration:none; }
		.rpb-table td.acc a:hover { text-decoration:underline; }
		.rpb-table td.num { text-align:right; min-width:118px; font-variant-numeric:tabular-nums; }
		.rpb-table td.z { color:var(--text-light, #aaa); }
		.rpb-table td.neg { color:var(--red-600,#c0392b); }
		.rpb-table td.ctot { background-image:linear-gradient(var(--rpb-tint), var(--rpb-tint)); font-weight:600; }
		.rpb-table td.gcol { font-weight:700; background-image:linear-gradient(var(--rpb-tint), var(--rpb-tint)); }
		.rpb-table td.gstart { border-left:2px solid var(--rpb-hg); }

		.rpb-recon { margin-top:14px; }
		.rpb-recon-head { display:flex; align-items:center; flex-wrap:wrap; gap:4px 0; margin-bottom:6px; }
		.rpb-recon-title { font-weight:600; font-size:13px; }
		.rpb-recon-sub { font-size:11px; color:var(--text-muted); margin-left:10px; }
		.rpb-recon-wrap { overflow:auto; max-height:320px; border:1px solid var(--rpb-line); border-radius:var(--rpb-radius); background:var(--card-bg); }
		.rpb-recon-table { border-collapse:separate; border-spacing:0; font-size:12px; width:100%; }
		.rpb-recon-table th { position:sticky; top:0; background:var(--rpb-h0); color:#fff; font-weight:600; font-size:11.5px; padding:6px 10px; text-align:right; white-space:nowrap; }
		.rpb-recon-table th.l, .rpb-recon-table td.l { text-align:left; }
		.rpb-recon-table td { padding:5px 10px; border-bottom:1px solid var(--rpb-line); white-space:nowrap; }
		.rpb-recon-table td.n { text-align:right; font-variant-numeric:tabular-nums; }
		.rpb-recon-table td.s { text-align:right; color:var(--text-muted); }
		.rpb-recon-table td.neg { color:var(--red-600,#c0392b); }
		.rpb-recon-table tr.bad td { background:rgba(214,69,69,.06); }
		.rpb-recon-table tr.bad td.s { color:var(--red-600,#c0392b); font-weight:600; }

		.rpb-state { text-align:center; padding:48px 20px; background:var(--card-bg); border:1px dashed var(--rpb-line); border-radius:var(--rpb-radius); }
		.rpb-wrap .rpb-state { border:none; }
		.rpb-state-icon { font-size:30px; margin-bottom:4px; }
		.rpb-state-title { font-size:14px; font-weight:600; margin-bottom:4px; }
		.rpb-state-sub { font-size:12px; color:var(--text-muted); line-height:1.5; }
		.rpb-progress { width:240px; height:4px; background:var(--rpb-line); border-radius:4px; margin:0 auto 14px; overflow:hidden; }
		.rpb-progress > div { width:40%; height:100%; background:var(--rpb-h0); border-radius:4px; animation:rpbSlide 1.2s ease-in-out infinite; }
		@keyframes rpbSlide { 0% { margin-left:-40%; } 100% { margin-left:100%; } }

		@media print {
			.rpb-collapse, .rpb-bar, .rpb-toolbar { display:none !important; }
			.rpb-wrap { max-height:none; overflow:visible; border:none; }
			.rpb-table .acc, .rpb-table .rt, .rpb-table thead th { position:static; }
			.rpb-recon-wrap { max-height:none; overflow:visible; }
		}
		</style>`).appendTo(document.head);
	}
}