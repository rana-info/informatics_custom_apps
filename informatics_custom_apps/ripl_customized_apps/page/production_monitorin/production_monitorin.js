/* Production Monitoring Dashboard
 * Speed: local Chart.js (no CDN), no blocking overlay (skeletons), summary + trends fetched in parallel,
 *        per-plant trend cache on the client, stale-response guard, debounced filters, no chart animation.
 */
const PMD_API = "informatics_custom_apps.ripl_customized_apps.page.production_monitorin.production_monitorin.";
const CHART_LOCAL = "/assets/informatics_custom_apps/js/vendor/chart.umd.min.js";
const CHART_CDN = "https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js"; // fallback only
const TASK_ROUTE = ["List", "Task"];   // target of the "Task Status" button - change to your own page/list
const SUGAR_API = PMD_API + "get_sugar_dashboard";
const AUTO_REFRESH_MS = 5 * 60 * 1000;

const G = "#10b981", R = "#ef4444", A = "#f59e0b", MUTE = "#a8b3c4";
const TGT = "#64748b", NT = "#3b82f6";   // target outline / legend, and "produced but no target"
const EDGE = { [G]: "#059669", [R]: "#dc2626", [A]: "#d97706", [NT]: "#2563eb" };
const barCol = (p) => (p == null ? NT : pctCol(p));
const RT = "#f43f5e", tc = (c) => (c === R ? RT : c);   // softer red for KPI text
const esc = frappe.utils.escape_html;
// Short names for the plant-wise chart (key = Branch name); other plants show their Branch name
const SHORT = { "superior biofuels": "Superior", "rsl distilleries": "RSL Karnal", "rsld karnal": "RSL Karnal", "rsl louhka": "RSL Loukha", "karimganj biofuels": "Karimganj", "eth biofuels": "ETH", "buttar biofuels": "Buttar" };
const short_name = (p) => SHORT[String(p).toLowerCase()] || p;
const pad = (n) => String(n).padStart(2, "0");
const n0 = (v, d = 0) => (v == null || v === "" || isNaN(v) ? "—" : Number(v).toLocaleString("en-IN", { minimumFractionDigits: d, maximumFractionDigits: d }));
const compact = (v) => (v == null || isNaN(v) ? "—" : Math.abs(v) >= 1e7 ? (v / 1e7).toFixed(2) + " Cr" : Math.abs(v) >= 1e5 ? (v / 1e5).toFixed(2) + " Lakh" : n0(v));
const fmtD = (s) => new Date(s + "T00:00:00").toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
const addDays = (s, n) => { const t = new Date(s + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const MON = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const mStart = (s) => s.slice(0, 7) + "-01";
const mEnd = (s) => { const x = new Date(+s.slice(0, 4), +s.slice(5, 7), 0); return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`; };
const pctCol = (p) => (p == null ? MUTE : p >= 95 ? G : p >= 90 ? A : R);
const status = (p) => (p == null ? ["No target", "nt"] : p >= 95 ? ["On track", "ok"] : p >= 90 ? ["Watch", "wa"] : ["Behind", "bd"]);
const cmpUp = (a, t) => { const d = +(a - t).toFixed(2); return d > 0 ? R : d < 0 ? G : A; };     // above target = bad
const cmpDown = (a, t) => { const d = +(a - t).toFixed(2); return d < 0 ? R : d > 0 ? G : A; };   // below target = bad
const axisK = (v) => (v === 0 ? "0" : v >= 1e7 ? +(v / 1e7).toFixed(1) + " Cr" : v / 1000 + "k");
const fmtK = (v) => (v == null ? "" : v === 0 ? "0" : Math.abs(v) >= 1000 ? Math.round(v / 1000) + "K" : String(Math.round(v)));
const CLS = (p) => (p >= 95 ? ["Good", "Green"] : p >= 90 ? ["Moderate", "Amber"] : ["Low", "Red"]);
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const store = { get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } } };

const ICON = {
	factory: '<path d="M3 20V9l6 4V9l6 4V5h4v15z"/>', clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
	refresh: '<path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 4v5h-5"/>', task: '<rect x="6" y="4" width="12" height="17" rx="2"/><path d="M9 4h6v3H9zM9 14l2 2 4-4"/>',
	leaf: '<path d="M5 19c0-9 6-14 15-14 0 9-5 15-14 15"/><path d="M5 19l8-8"/>', sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
	moon: '<path d="M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10z"/>', target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5"/>',
	check: '<circle cx="12" cy="12" r="9"/><path d="M8 12l3 3 5-6"/>', minus: '<circle cx="12" cy="12" r="9"/><path d="M8 12h8"/>',
	trend: '<path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/>', flame: '<path d="M12 3c1 4 5 5 5 10a5 5 0 0 1-10 0c0-2 1-3 2-4 0 2 1 3 2 3 0-3-1-5 1-9z"/>',
	waves: '<path d="M3 8c3 0 3-2 6-2s3 2 6 2 3-2 6-2M3 14c3 0 3-2 6-2s3 2 6 2 3-2 6-2M3 20c3 0 3-2 6-2s3 2 6 2 3-2 6-2"/>',
	gauge: '<path d="M4 18a8 8 0 1 1 16 0"/><path d="M12 18l4-5"/>', bars: '<path d="M5 20V10M12 20V4M19 20v-7"/>',
	cal: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/>', build: '<rect x="5" y="3" width="14" height="18" rx="1"/><path d="M9 7h2M13 7h2M9 11h2M13 11h2M9 15h6"/>',
	flask: '<path d="M10 3h4M11 3v6l-5 9a2 2 0 0 0 2 3h8a2 2 0 0 0 2-3l-5-9V3"/>', down: '<path d="M12 4v12M7 11l5 5 5-5M5 20h14"/>',
	play: '<circle cx="12" cy="12" r="9"/><path d="M10 8l6 4-6 4z"/>', chev: '<path d="M6 9l6 6 6-6"/>', rank: '<path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0zM7 6H4v1a3 3 0 0 0 3 3M17 6h3v1a3 3 0 0 1-3 3"/>',
	box: '<path d="M3 7l9-4 9 4-9 4zM3 7v10l9 4 9-4V7M12 11v10"/>', warn: '<path d="M12 3l10 18H2zM12 10v5M12 18v.5"/>',
};
const ico = (n, c = "") => `<svg class="ic ${c}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICON[n]}</svg>`;
const spark = (arr, col) => {
	const v = arr.map((x) => (x == null ? null : +x)), pts = v.filter((x) => x != null);
	if (pts.length < 2) return "";
	const mx = Math.max(...pts), mn = Math.min(...pts), rg = mx - mn || 1, w = 100, h = 26, st = w / (v.length - 1);
	const p = v.map((x, i) => (x == null ? null : `${(i * st).toFixed(1)},${(h - 2 - ((x - mn) / rg) * (h - 4)).toFixed(1)}`)).filter(Boolean).join(" ");
	return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><polyline points="${p}" fill="none" stroke="${col}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/></svg>`;
};

function loadChartJs() {
	return new Promise((resolve, reject) => {
		if (window.Chart) return resolve();
		const add = (src, fail) => { const s = document.createElement("script"); s.src = src; s.onload = resolve; s.onerror = fail; document.head.appendChild(s); };
		add(CHART_LOCAL, () => add(CHART_CDN, () => reject(new Error("Chart.js could not be loaded"))));
	});
}

frappe.pages["production-monitorin"].on_page_load = function (wrapper) { new PMD(wrapper); };

class PMD {
	constructor(wrapper) {
		this.page = frappe.ui.make_app_page({ parent: wrapper, title: __("Production Monitoring"), single_column: true });
		$(wrapper).addClass("pmd-host");
		const y = addDays(frappe.datetime.get_today(), -1);
		this.st = { from: y, to: y, month: mStart(y), plant: "", product: "all", preset: "yest" };
		this.charts = {}; this.dark = store.get("pmd_dark") === "1"; this.tplant = store.get("pmd_plant") || null;
		this.tcache = new Map(); this.rid = 0; this.tid = 0; this.auto = false; this.timer = null;
		this.$ = $('<div class="pmd"></div>').appendTo(this.page.main).toggleClass("dark", this.dark);
		this.css(); this.shell(); this.bind(); this.skeleton();
		loadChartJs().then(() => this.load(false)).catch((e) => this.$.find("#kpis").html(
			`<section class="card err">${ico("warn")} <b>${esc(e.message)}.</b> Copy <code>public/js/vendor/chart.umd.min.js</code> into the app and run <code>bench build</code>.</section>`));
	}

	// ------------------------------------------------------------ shell + events
	shell() {
		const months = Array.from({ length: 12 }, (_, i) => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - i);
			return [`${d.getFullYear()}-${pad(d.getMonth() + 1)}-01`, d.toLocaleString("en-GB", { month: "long", year: "numeric" })]; });
		this.$.html(`
		<header class="hd"><div class="brand"><span class="logo">${ico("factory")}</span><div>
			<div class="ttl">Production Monitoring Dashboard <span class="live" id="live">● Live Sync</span></div><div class="stl">Biofuels Production Analytics</div></div></div>
			<div class="acts"><span class="sync">${ico("clock")} <span id="syncl">Last Synced:</span> <b id="sync">—</b></span>
				<button class="b b-teal" id="task">${ico("task")} Task Status</button><button class="b b-green" id="sugar">${ico("leaf")} Sugar</button>
				<button class="b b-out" id="auto" title="Reload every 5 minutes">${ico("play")} Auto-refresh: Off</button>
				<button class="b b-out" id="reload" title="Bypass cache and reload everything">${ico("refresh")} Reload Data</button><button class="b b-blue" id="syncm">${ico("refresh")} Sync Active Month</button>
				<button class="b b-out" id="theme">${ico(this.dark ? "moon" : "sun")} <span>${this.dark ? "Dark" : "Light"}</span></button></div></header>
		<div class="bd">
		<section class="card flt"><div class="fgrid">
			<label class="fld am"><span class="fl amber">${ico("cal")} ACTIVE MONTH</span><select id="m">${months.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select></label>
			<label class="fld"><span class="fl">${ico("build")} PLANT / UNIT</span><select id="p"><option value="">All Plants (Consolidated)</option></select></label>
			<label class="fld"><span class="fl">${ico("flask")} PARAMETER / PRODUCT</span><select id="pr"><option value="all">All Products (Ethanol + ENA)</option><option value="ethanol">Ethanol</option><option value="ena">ENA</option><option value="rs">Rectified Spirit</option></select></label>
			<label class="fld"><span class="fl">${ico("cal")} FROM DATE</span><input type="date" id="f"></label>
			<label class="fld"><span class="fl">${ico("cal")} TO DATE</span><input type="date" id="t"></label>
			<div class="pres"><div class="fl">DATE PRESETS:</div><div class="prb">
				<button data-pre="yest">Yesterday (Default)</button><button data-pre="7">Last 7 Days</button><button data-pre="mtd">MTD Range</button><button data-pre="full">Full Month</button></div>
				<div class="cut">Cutoff: <i style="color:${G}">●</i> ≥95% (Green) <i style="color:${A}">●</i> 90-94% (Yellow) <i style="color:${R}">●</i> &lt;90% (Red)</div></div></div></section>
		<div class="sec"><span class="sh">${ico("gauge")} KEY PERFORMANCE INDICATORS</span><span class="rng" id="rng"></span><span class="uom">UOM: Litre / Whole Numbers</span></div>
		<div class="kpis" id="kpis"></div><section class="card cum" id="cum"></section>
		<div class="duo"><section class="card"><div class="ch"><div><h4>${ico("trend", "vio")} Daily Production vs Target</h4><div class="sub" id="dailysub"></div></div>
				<div class="lg"><span><i style="background:${G}"></i>Selected range</span><span><i style="background:${MUTE}"></i>Other days</span><span id="lgdt"><i class="ln"></i>Daily target</span></div></div>
				<div style="height:300px"><canvas id="pmd-daily"></canvas></div></section>
			<section class="card"><div class="ch"><div><h4>${ico("rank", "amb")} Plant Leaderboard</h4><div class="sub">Click a plant to drive all panels below</div></div>
				<button class="b b-out sm" id="csv">${ico("down")} CSV</button></div><div id="board"></div></section></div>
		<section class="card"><div class="ch"><div><h4>${ico("bars", "blu")} Total Plant-wise Target vs Achievement</h4><div class="sub" id="barsub"></div></div>
			<div class="lg"><span id="lgt"><i style="background:${TGT}"></i>Target (Ltr)</span><span><i style="background:${G}"></i>Actual &amp; Ach %</span></div></div>
			<div style="height:330px"><canvas id="pmd-bar"></canvas></div>
			<div class="psel"><div><h5>PLANT SELECTION FOR ALL CHARTS BELOW</h5><div class="sub">Select one plant to update Boiler, Recovery, Steam and Fermenter panels. This selection is independent of the top Plant / Unit filter.</div></div>
				<span class="sub">One selection · All lower panels</span></div><div id="pbtn" class="pbtn"></div></section>
		<div id="tr"></div></div>`);
		this.$.find("#m").val(this.st.month);
	}

	skeleton() {
		this.$.find("#kpis").html(Array(4).fill('<div class="card kc"><div class="sk" style="width:40%;height:11px"></div><div class="sk" style="width:70%;height:28px;margin:14px 0"></div><div class="sk" style="width:90%;height:10px"></div></div>').join(""));
		this.$.find("#cum").html('<div class="sk" style="width:100%;height:46px"></div>');
		this.$.find("#board").html('<div class="sk" style="height:200px"></div>');
	}
	tskeleton() { this.$.find("#tr").html(Array(3).fill('<section class="card"><div class="sk" style="width:35%;height:16px;margin-bottom:14px"></div><div class="sk" style="height:240px"></div></section>').join("")); }

	bind() {
		const root = this.$, st = this.st, go = () => this.load(false), goD = debounce(go, 350);
		root.on("change", "#m", (e) => { st.month = e.target.value; st.from = st.month; st.to = mEnd(st.month); st.preset = null; this.sync_inputs(); go(); });
		root.on("change", "#p", (e) => { st.plant = e.target.value; go(); });
		root.on("change", "#pr", (e) => { st.product = e.target.value; go(); });
		root.on("change", "#f,#t", () => {
			st.from = root.find("#f").val(); st.to = root.find("#t").val(); if (!st.from || !st.to) return;
			if (st.to < st.from) [st.from, st.to] = [st.to, st.from];
			st.month = mStart(st.to); st.preset = null; this.sync_inputs(); goD(); });
		root.on("click", "[data-pre]", (e) => this.preset($(e.currentTarget).data("pre")));
		root.on("click", ".dr", (e) => { e.stopPropagation(); this.drill($(e.currentTarget).data("p")); });
		root.on("click", ".pp,.lbrow", (e) => this.pick($(e.currentTarget).data("p")));
		root.on("click", "#reload", () => this.load(true));
		root.on("click", "#syncm", () => this.load_trends(true));
		root.on("click", "#sugar", () => this.open_sugar());
		root.on("click", "#task", () => frappe.set_route(...TASK_ROUTE));
		root.on("click", "#csv", () => this.csv());
		root.on("click", "#auto", () => this.toggle_auto());
		root.on("click", ".card.fold > .ch", (e) => { if (!$(e.target).closest("button,a").length) $(e.currentTarget).parent().toggleClass("closed"); });
		root.on("change", "#fe", (e) => { this.showEmpty = e.target.checked; this.t && this.render_trends(); });
		root.on("click", "#theme", () => { this.dark = !this.dark; store.set("pmd_dark", this.dark ? "1" : "0"); root.toggleClass("dark", this.dark);
			root.find("#theme").html(`${ico(this.dark ? "moon" : "sun")} <span>${this.dark ? "Dark" : "Light"}</span>`); this.d && this.render_summary(); this.t && this.render_trends(); });
	}

	open_sugar() {
		if (!this.sg) this.sg = new PMDSugar(this);
		this.$.hide(); this.sg.show();
	}
	close_sugar() {
		this.sg.hide(); this.$.show();
		if (this.sg.dark !== this.dark) { this.dark = this.sg.dark; this.$.toggleClass("dark", this.dark);
			this.$.find("#theme").html(`${ico(this.dark ? "moon" : "sun")} <span>${this.dark ? "Dark" : "Light"}</span>`); this.d && this.render_summary(); this.t && this.render_trends(); }
	}

	pick(p) { if (!p || p === this.tplant) return; this.tplant = p; store.set("pmd_plant", p); this.mark(); this.load_trends(false); }

	preset(k) {
		const st = this.st, y = addDays(frappe.datetime.get_today(), -1);
		const m = { yest: [y, y], 7: [addDays(y, -6), y], mtd: [mStart(y), y], full: [mStart(y), mEnd(y)] }[k];
		Object.assign(st, { from: m[0], to: m[1], month: mStart(m[1]), preset: k }); this.sync_inputs(); this.load(false);
	}

	sync_inputs() {
		const st = this.st, root = this.$;
		root.find("#m").val(st.month); root.find("#f").val(st.from); root.find("#t").val(st.to);
		root.find("[data-pre]").each((_, b) => $(b).toggleClass("on", $(b).data("pre") === st.preset));
	}

	toggle_auto() {
		this.auto = !this.auto; clearInterval(this.timer);
		if (this.auto) this.timer = setInterval(() => { if (this.$.is(":visible")) this.load(true); else this.toggle_auto(); }, AUTO_REFRESH_MS);
		this.$.find("#auto").toggleClass("b-live", this.auto).html(`${ico(this.auto ? "refresh" : "play")} Auto-refresh: ${this.auto ? "On (5 min)" : "Off"}`);
	}

	stamp(d) {
		const when = d && d.generated ? new Date(d.generated.replace(" ", "T")) : new Date();
		this.$.find("#sync").text(when.toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }));
		this.$.find("#syncl").text(d && d.cached ? "Cached (≤5 min) · Data as of:" : "Last Synced:");
		this.$.find("#live").toggleClass("cached", !!(d && d.cached)).text(d && d.cached ? "● Cached" : "● Live Sync");
	}

	// ------------------------------------------------------------ summary
	load(force) {
		if (!window.Chart) return;
		const st = this.st, id = ++this.rid; this.sync_inputs();
		if (force) this.tcache.clear();
		// fire trends immediately (in parallel) when the plant is already known from last visit
		const early = this.tplant && !this.t_inflight_for(this.tplant);
		if (early) this.load_trends(force);
		frappe.call({ method: PMD_API + "get_dashboard", args: { from_date: st.from, to_date: st.to, plant: st.plant || null, product: st.product, month: st.month, refresh: force ? 1 : 0 },
			callback: (r) => {
				if (id !== this.rid || !r.message) return;
				this.d = r.message;
				const sel = this.$.find("#p"); sel.find("option:gt(0)").remove();
				this.d.all_plants.forEach((p) => sel.append(`<option value="${esc(p)}">${esc(p)}</option>`)); sel.val(st.plant);
				const valid = this.d.all_plants.includes(this.tplant);
				if (!valid) this.tplant = this.d.all_plants[0] || null;
				this.render_summary(); this.stamp(this.d);
				if (!early || !valid) this.load_trends(force);
			} });
	}
	t_inflight_for(p) { return this.tcache.has(this.tkey(p)) && this.tcache.get(this.tkey(p)) === "pending"; }
	tkey(p) { return `${p}|${this.st.month}`; }

	defaults() {
		Chart.defaults.font.family = "Inter, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"; Chart.defaults.color = this.dark ? "#cbd5e1" : "#475569";
		Chart.defaults.borderColor = this.dark ? "#22304f" : "#eef1f6"; Chart.defaults.animation = false;
		Chart.defaults.interaction = { mode: "index", intersect: false };
	}

	render_summary() {
		this.defaults();
		const d = this.d, st = this.st, ht = d.has_target && d.target > 0, achT = d.achieved_t ?? d.achieved;
		const pct = ht ? Math.round((achT * 100) / d.target) : null, gap = achT - d.target;
		const pc = tc(pctCol(pct)), neg = gap < 0, dl = d.daily;
		const pLabel = d.products[st.product] || "";
		const kc = (t, icon, tone, big, foot, sp = "") => `<div class="card kc"><div class="kt"><span>${t}</span>${icon ? `<span class="kic ${tone}">${ico(icon)}</span>` : ""}</div>${big}${sp}${foot}</div>`;
		const inr = dl.achieved.filter((_, i) => dl.in_range[i]);
		this.$.find("#rng").text(`Range: ${fmtD(st.from)} to ${fmtD(st.to)}`);
		this.$.find("#kpis").html(
			kc("TARGET", "target", "blu", `<div class="big">${ht ? n0(d.target) : "—"} <small>Ltr</small></div>`,
				`<div class="ft"><span>${ht ? "Selected Date Scope:" : "No allocation for"}</span><b>${ht ? d.days + (d.days === 1 ? " Day" : " Days") : esc(pLabel)}</b></div>`, ht ? spark(dl.target.filter((_, i) => dl.in_range[i]), "#2563eb") : "") +
			kc("ACHIEVED", "check", "grn", `<div class="big">${n0(d.achieved)} <small>Ltr</small></div>`,
				`<div class="ft"><span>Daily Average:</span><b>${n0(d.achieved / d.days)} Ltr/day</b></div>`, spark(inr, G)) +
			`<div class="card kc"><div class="kt"><span>ACHIEVEMENT %</span><span class="pill" style="color:${pc};background:${pc}22;border-color:${pc}55">${pct == null ? "—" : pct + "%"}</span></div>
				<div class="big" style="color:${pc}">${pct ?? "—"}${pct == null ? "" : "%"}</div><div class="bar"><i style="width:${Math.min(pct || 0, 100)}%;background:${pc}"></i></div></div>` +
			kc("VARIANCE / GAP", "minus", !ht ? "blu" : neg ? "red" : "grn", `<div class="big" style="color:${!ht ? "inherit" : neg ? RT : G}">${ht ? n0(gap) : "—"} <small>Ltr</small></div>`,
				`<div class="ft"><span>Status:</span><b style="color:${!ht ? "inherit" : neg ? RT : G}">${!ht ? "Target not planned" : neg ? "Deficit (- Behind)" : "Surplus"}</b></div>`));

		const c = d.cum, cAch = c.achieved_t ?? c.achieved, cp = ht && c.target ? Math.round((cAch * 100) / c.target) : null;
		const proj = c.projected, projT = c.projected_t ?? proj, pp = ht && c.month_target && projT != null ? Math.round((projT * 100) / c.month_target) : null;
		const mini = (l, v, s = "", sub = "") => `<div class="mini"><span>${l}</span><b style="${s}">${v}</b>${sub ? `<em>${sub}</em>` : ""}</div>`;
		this.$.find("#cum").html(`<div class="cl"><span class="kic vio">${ico("trend")}</span><div><b>Cumulative Performance</b> <span class="tg">${c.label}</span>
			<div class="sub">MTD through ${c.end} (${c.days} completed days; independent of date-range filter)</div></div></div>
			${mini("CUM. TARGET", ht ? n0(c.target) : "—")}${mini("CUM. ACHIEVEMENT", n0(c.achieved))}
			${mini("CUM. ACH %", cp == null ? "—" : cp + "%", `color:${tc(pctCol(cp))}`)}${mini("CUM. VARIANCE", ht ? n0(cAch - c.target) : "—", ht ? `color:${cAch < c.target ? RT : G}` : "")}
			${mini("PROJECTED MONTH-END", proj == null ? "—" : compact(proj), pp == null ? "" : `color:${pctCol(pp)}`, pp == null ? `${c.days}-day run-rate` : `${pp}% of ${compact(c.month_target)} plan`)}
			${mini("REQUIRED / DAY", c.required_daily == null ? "—" : n0(c.required_daily), "", c.required_daily == null ? "" : `to hit plan · ${c.month_days - c.days} days left`)}`);

		// daily chart (active month)
		this.kill("pmd-daily");
		const lab = dl.labels.map((x) => +x.slice(8)), nd = dl.achieved.length;
		const dcol = dl.achieved.map((v, i) => (!dl.in_range[i] ? (this.dark ? "#3b4a6b" : MUTE) : v == null ? MUTE : ht && dl.target[i] ? pctCol((((dl.achieved_t || dl.achieved)[i]) * 100) / dl.target[i]) : NT));
		this.$.find("#lgdt,#lgt").toggle(!!ht); this.$.find("#dailysub").text(`${c.label} · all selected plants · ${pLabel}`);
		this.charts["pmd-daily"] = new Chart(document.getElementById("pmd-daily"), { data: { labels: lab, datasets: [
			{ type: "bar", label: "Achieved (Ltr)", data: dl.achieved, backgroundColor: dcol, borderRadius: 3, order: 2 },
			...(ht ? [{ type: "line", label: "Daily target", data: dl.target, borderColor: "#64748b", borderDash: [6, 4], borderWidth: 1.6, pointRadius: 0, order: 1 }] : [])] },
			options: { maintainAspectRatio: false, plugins: { legend: { display: false }, tooltip: { callbacks: { title: (i) => fmtD(dl.labels[i[0].dataIndex]), label: (x) => `${x.dataset.label}: ${n0(x.parsed.y)}` } } },
				scales: { y: { beginAtZero: true, ticks: { callback: axisK } }, x: { grid: { display: false }, ticks: { font: { size: 9 }, maxRotation: 0 } } } } });
		if (nd < 2) this.kill("pmd-daily");

		this.render_board(); this.render_bar();
	}

	render_board() {
		const d = this.d, rows = d.rows.slice().sort((a, b) => (b.pct ?? -1) - (a.pct ?? -1) || b.achieved - a.achieved), ht = d.has_target;
		const tr = rows.map((r, i) => { const [sl, sc] = status(r.pct), col = pctCol(r.pct);
			return `<tr class="lbrow ${r.plant === this.tplant ? "on" : ""}" data-p="${esc(r.plant)}"><td class="rk">${i + 1}</td><td class="pn">${esc(r.plant)}</td><td>${compact(r.achieved)}</td>
				<td class="pc"><div class="mb"><i style="width:${Math.min(r.pct || 0, 100)}%;background:${col}"></i></div><b style="color:${col}">${r.pct == null ? "—" : r.pct + "%"}</b></td><td><span class="chip ${sc}">${sl}</span></td><td><button class="dr" data-p="${esc(r.plant)}" title="Daily drill-down">${ico("trend")}</button></td></tr>`; }).join("");
		this.$.find("#board").html(`<table class="lb"><thead><tr><th>#</th><th>Plant</th><th>Achieved</th><th>Ach %</th><th>Status</th><th></th></tr></thead><tbody>${tr || '<tr><td colspan="6" class="sub">No plants</td></tr>'}</tbody>
			${rows.length > 1 ? `<tfoot><tr><td></td><td>Total</td><td>${compact(d.achieved)}</td><td>${ht && d.target ? Math.round(((d.achieved_t ?? d.achieved) * 100) / d.target) + "%" : "—"}</td><td></td><td></td></tr></tfoot>` : ""}</table>`);
	}

	render_bar() {
		const d = this.d, rows = d.rows, k = (v) => Math.round(v / 1000) + "k";
		this.$.find("#barsub").text(d.has_target ? "Target baseline vs Actual production volume for all plants in selected date range" : "Actual production volume per plant (no allocation target exists for this product)");
		this.kill("pmd-bar");
		const shape = { borderWidth: 1, borderRadius: 6, categoryPercentage: 0.85, barPercentage: 0.74, maxBarThickness: 66 };
		this.charts["pmd-bar"] = new Chart(document.getElementById("pmd-bar"), { type: "bar",
			data: { labels: rows.map((r) => short_name(r.plant)), datasets: [
				...(d.has_target ? [{ data: rows.map((r) => r.target), label: "Target", backgroundColor: MUTE, borderColor: TGT, ...shape, labelFn: (v) => (v ? k(v) : ""), labelColor: () => (this.dark ? "#cbd5e1" : "#475569") }] : []),
				{ data: rows.map((r) => r.achieved), label: "Achieved", backgroundColor: rows.map((r) => barCol(r.pct)), borderColor: rows.map((r) => EDGE[barCol(r.pct)]), ...shape, labelFn: (v, i) => `${k(v)}${rows[i].pct == null ? "" : ` (${rows[i].pct}%)`}`, labelColor: () => (this.dark ? "#e5e7eb" : "#111827") }] },
			options: { maintainAspectRatio: false, layout: { padding: { top: 22 } }, plugins: { legend: { display: false }, tooltip: { callbacks: { label: (x) => `${x.dataset.label}: ${n0(x.parsed.y)} Ltr`, footer: () => "Click for daily drill-down" } } },
				onClick: (_e, els) => { if (els.length) this.drill(rows[els[0].index].plant); }, onHover: (e, els) => { e.native.target.style.cursor = els.length ? "pointer" : "default"; },
				scales: { y: { ticks: { callback: axisK } }, x: { grid: { display: false } } } }, plugins: [this.labels()] });
		this.$.find("#pbtn").html(d.all_plants.map((p) => `<button class="pp" data-p="${esc(p)}">${esc(p)}</button>`).join("")); this.mark();
	}
	mark() { this.$.find(".pp").each((_, b) => $(b).toggleClass("on", $(b).data("p") === this.tplant)); this.$.find(".lbrow").each((_, b) => $(b).toggleClass("on", $(b).data("p") === this.tplant)); }

	csv() {
		if (!this.d) return; const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
		const lines = [["Plant", "Target (Ltr)", "Achieved (Ltr)", "Ach %", "Gap (Ltr)"].join(",")].concat(this.d.rows.map((r) => [q(r.plant), Math.round(r.target), Math.round(r.achieved), r.pct ?? "", r.target ? Math.round(r.achieved - r.target) : ""].join(",")));
		const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
		a.download = `plant_performance_${this.st.from}_to_${this.st.to}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
	}

	// ------------------------------------------------------------ drill-down modal (plant, active month)
	drill(plant) {
		if (!plant) return; this.close_drill();
		this.dx = "date"; this.dy = "prod"; this.dr = null;
		this.$.append(`<div class="mo" id="mo"><div class="md"><div class="mh"><span class="mic">${ico("trend")}</span>
			<div><div class="mt">${esc(plant).toUpperCase()}</div><div class="ms" id="mst">Daily Target vs Actual Production Trend</div></div><button class="mx" id="mx" aria-label="Close">&times;</button></div>
			<div class="mbody" id="mbody"><div class="sk" style="height:70px;margin-bottom:14px"></div><div class="sk" style="height:380px"></div></div>
			<div class="mf"><button class="b b-teal" id="mclose">Close</button></div></div></div>`);
		const $mo = this.$.find("#mo"); $("body").css("overflow", "hidden");
		$mo.on("click", (e) => { if (e.target === $mo[0]) this.close_drill(); }); $mo.find("#mx,#mclose").on("click", () => this.close_drill());
		$(document).on("keydown.pmd", (e) => { if (e.key === "Escape") this.close_drill(); });
		$mo.on("change", "#dx", (e) => { this.dx = e.target.value; this.draw_drill(); }); $mo.on("change", "#dy", (e) => { this.dy = e.target.value; this.draw_drill(); });
		frappe.call({ method: PMD_API + "get_plant_drill", args: { plant, month: this.st.month, refresh: 0 },
			callback: (r) => { if (!r.message || !this.$.find("#mo").length) return; this.dr = r.message; this.render_drill(); }, error: () => this.close_drill() });
	}

	close_drill() { this.kill("pmd-drill"); this.$.find("#mo").remove(); $(document).off("keydown.pmd"); $("body").css("overflow", ""); }

	render_drill() {
		this.defaults();
		const m = this.dr, tgt = m.target_to_date, act = m.actual_to_date, pct = tgt ? (act * 100) / tgt : null, col = pctCol(pct), cls = pct == null ? ["—", "—"] : CLS(pct);
		const kc = (l, v, c = "") => `<div class="ds"><span>${l}</span><b style="${c ? "color:" + c : ""}">${v}</b></div>`;
		this.$.find("#mst").text(`Daily Target vs Actual Production Trend • ${m.label}`);
		this.$.find("#mbody").html(`<div class="dgrid">${kc("TARGET TO DATE", n0(tgt) + " L")}${kc("ACTUAL TO DATE", n0(act) + " L", col)}
			${kc("ACHIEVEMENT TO DATE", pct == null ? "—" : `${Math.round(pct)}% (${cls[0]})`, col)}
			<div class="ds"><span>ETHANOL / ENA</span><b><i style="color:#0ea5e9;font-style:normal">${Math.round(m.ethanol / 1000)}k</i> / <i style="color:#6366f1;font-style:normal">${Math.round(m.ena / 1000)}k</i></b></div></div>
			<div class="dcard"><div class="ch"><div><h4>${ico("trend", "blu")} Target vs Actual – Daily Trend</h4><div class="sub">Plant-wise daily performance • MTD / full closed month</div></div>
				<div class="axes"><label><span>X-AXIS</span><select id="dx"><option value="date">Date</option><option value="week">Week</option></select></label>
				<label><span>Y-AXIS</span><select id="dy"><option value="prod">Production (Ltr)</option><option value="pct">Achievement (%)</option><option value="cum">Cumulative (Ltr)</option></select></label></div></div>
				<div class="dtop"><span class="ptag">${esc(m.plant).toUpperCase()}</span>
					<span class="ov" style="color:${col};background:${col}1f;border-color:${col}66">Overall Achievement: ${pct == null ? "—" : pct.toFixed(1) + "%"} • ${cls[1]}</span>
					<span class="dl dlg"><span><i class="lnn" style="border-top-style:dashed;border-color:#64748b"></i>Daily Target</span><b>Actual:</b>
					<span><i style="background:${G}"></i>≥95% Green</span><span><i style="background:${A}"></i>90%-&lt;95% Amber</span><span><i style="background:${R}"></i>&lt;90% Red</span></span></div>
				<div style="height:380px"><canvas id="pmd-drill"></canvas></div></div>`);
		this.$.find("#dx").val(this.dx); this.$.find("#dy").val(this.dy); this.draw_drill();
	}

	draw_drill() {
		const m = this.dr, D = m.daily, mon = MON[+D.labels[0].slice(5, 7) - 1];
		let L = D.labels.map((x) => `${x.slice(8)} ${mon}`), A = D.achieved.slice(), T = D.target.slice();
		if (this.dx === "week") {                                       // 7-day buckets
			const nL = [], nA = [], nT = [];
			for (let i = 0; i < L.length; i += 7) { const a = A.slice(i, i + 7), t = T.slice(i, i + 7), last = Math.min(i + 7, L.length);
				nL.push(`${L[i].slice(0, 2)}-${pad(last)} ${mon}`); nA.push(a.some((x) => x != null) ? a.reduce((x, y) => x + (y || 0), 0) : null); nT.push(t.reduce((x, y) => x + (y || 0), 0)); }
			L = nL; A = nA; T = nT;
		}
		let pc = A.map((a, i) => (a != null && T[i] ? (a * 100) / T[i] : null));       // colour basis = achievement % of that point
		if (this.dy === "cum") { let ca = 0, ct = 0; const cA = [], cT = []; A.forEach((a, i) => { ct += T[i] || 0; cT.push(ct); if (a == null) cA.push(null); else { ca += a; cA.push(ca); } }); A = cA; T = cT; pc = A.map((a, i) => (a != null && T[i] ? (a * 100) / T[i] : null)); }
		if (this.dy === "pct") { A = pc.map((v) => (v == null ? null : +v.toFixed(1))); T = T.map(() => 100); }
		const isP = this.dy === "pct", fmt = isP ? (v) => Math.round(v) + "%" : fmtK, cols = pc.map((p) => (p == null ? "#94a3b8" : pctCol(p)));
		const up = (i) => (A[i] != null && A[i] >= T[i] ? "top" : "bottom");
		this.kill("pmd-drill");
		this.charts["pmd-drill"] = new Chart(document.getElementById("pmd-drill"), { type: "line", data: { labels: L, datasets: [
			{ label: "Daily Target", data: T, borderColor: "#64748b", borderDash: [6, 4], borderWidth: 1.6, pointRadius: 3.5, pointBackgroundColor: this.dark ? "#111a2e" : "#fff", pointBorderColor: "#64748b", pointBorderWidth: 1.5,
				labelFn: (v) => fmt(v), labelColor: () => "#64748b", labelPos: (i) => (up(i) === "top" ? "bottom" : "top") },
			{ label: "Actual", data: A, borderColor: G, borderWidth: 2.5, tension: 0.3, pointRadius: 4.5, pointBackgroundColor: cols, pointBorderColor: cols, spanGaps: false, fill: "origin", backgroundColor: "rgba(16,185,129,.10)",
				segment: { borderColor: (c) => cols[c.p1DataIndex] }, labelFn: (v) => fmt(v), labelColor: (i) => cols[i], labelPos: up }] },
			options: { maintainAspectRatio: false, layout: { padding: { top: 16, right: 12 } }, plugins: { legend: { display: false }, tooltip: { callbacks: { label: (x) => `${x.dataset.label}: ${isP ? x.parsed.y + "%" : n0(x.parsed.y) + " Ltr"}` } } },
				scales: { y: { beginAtZero: true, grace: "12%", title: { display: true, text: { prod: "Production (Ltr)", pct: "Achievement (%)", cum: "Cumulative Production (Ltr)" }[this.dy], font: { size: 10 } }, ticks: { font: { size: 10 }, callback: (v) => (isP ? v + "%" : fmtK(v)) } },
					x: { grid: { display: false }, ticks: { font: { size: 10 }, maxRotation: 0, autoSkip: true, maxTicksLimit: this.dx === "week" ? 6 : 15 } } } }, plugins: [this.labels()] });
	}

	// ------------------------------------------------------------ trends
	load_trends(force) {
		if (!this.tplant) return this.$.find("#tr").html('<section class="card sub">No plants found.</section>');
		const plant = this.tplant, key = this.tkey(plant), id = ++this.tid, hit = this.tcache.get(key);
		if (hit && hit !== "pending" && !force) { this.t = hit; return this.rendered === key ? null : this.render_trends(); }
		this.tcache.set(key, "pending"); if (!this.t) this.tskeleton(); else this.$.find("#tr").addClass("busy");
		frappe.call({ method: PMD_API + "get_trends", args: { plant, month: this.st.month, refresh: force ? 1 : 0 },
			callback: (r) => { this.$.find("#tr").removeClass("busy"); if (!r.message) return this.tcache.delete(key);
				this.tcache.set(key, r.message); if (id !== this.tid) return; this.t = r.message; this.render_trends(); },
			error: () => { this.tcache.delete(key); this.$.find("#tr").removeClass("busy"); } });
	}

	// summary chip: month average, target, days on/off target
	stat(a, tg, cmp) {
		const v = a.filter((x) => x != null); if (!v.length || !tg) return "";
		const avg = v.reduce((x, y) => x + y, 0) / v.length, good = v.filter((x) => cmp(x, tg) !== R).length;
		return `<span class="stat"><b style="color:${cmp(avg, tg)}">Avg ${n0(avg, 2)}</b> vs ${n0(tg, 2)} · ${good}/${v.length} days OK</span>`;
	}

	render_trends() {
		this.defaults(); this.mark(); this.rendered = `${this.t.plant}|${this.t.start}`;
		Object.keys(this.charts).filter((k) => k !== "pmd-bar" && k !== "pmd-daily").forEach((k) => this.kill(k));
		const t = this.t, s = t.series, T = t.targets, P = esc(t.plant).toUpperCase(), tag = `<span class="ptag">${P}</span>`;
		const mon = MON[+t.start.slice(5, 7) - 1];
		const lab = Array.from({ length: t.days }, (_, i) => `${pad(i + 1)} ${mon}`), num = Array.from({ length: t.days }, (_, i) => i + 1);
		const vals = s.boiler.filter((x) => x != null), avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
		const bp = avg && T.rated_boiler_tph ? Math.round((avg * 100) / T.rated_boiler_tph) : null, short = esc(t.plant).split(" ")[0];
		const pv = s.prod.filter((x) => x != null), pavg = pv.length ? pv.reduce((a, b) => a + b, 0) / pv.length : null;
		const cv = (id, h = 260) => `<div style="height:${h}px"><canvas id="${id}"></canvas></div>`;
		const sub = (cls, dot, title, sb, extra, id, foot, st = "") => `<div class="sc ${cls}"><div class="ch"><div><h4><i class="dot" style="background:${dot}"></i>${title}</h4><div class="sub">${sb}</div>${extra}</div><div class="rt">${st}${tag}</div></div>${cv(id)}<div class="foot">${foot}</div></div>`;
		const dots = '<div class="dl"><span><i style="background:#ef4444"></i>Above Target</span><span><i style="background:#10b981"></i>Below Target</span><span><i style="background:#f59e0b"></i>Equal to Target</span></div>';
		const fold = `<span class="fc">${ico("chev")}</span>`, lgd = (c) => `<span class="dl lgm"><span><i class="lnn" style="border-color:${c}"></i>Actual</span><span><i class="lnn" style="border-color:#94a3b8"></i>Target</span></span>`;
		this.$.find("#tr").html(`
		<section class="card fold"><div class="ch"><div><h4>${ico("box", "blu")} Daily Production - Full Month (BL)</h4><div class="sub">All finished goods produced by the selected plant per DMR day (06:00 - 06:00)</div></div>
			<div class="rt">${tag}<span class="stat"><b>Avg ${n0(pavg)} BL/day</b> · ${pv.length} days recorded</span>${fold}</div></div><div class="cb">${cv("pmd-prod", 240)}</div></section>
		<section class="card fold"><div class="ch"><div><h4>${ico("flame", "amb")} Average Boiler Load (TPH) - Full Month Target Vs Actual</h4><div class="sub">Selected plant steam generation &amp; hourly load analysis</div></div>
			<div class="rt">${tag}<span class="ybox">${ico("gauge")} <b class="${bp != null && bp > 100 ? "r" : ""}">${short}: Avg ${n0(avg, 1)} TPH | Rated Target: ${n0(T.rated_boiler_tph, 1)} TPH | ${bp ?? "—"}%</b></span>
			<span class="lg"><span><i style="background:#64748b"></i>Rated Target</span><span><i style="background:${G}"></i>≤100% (Green)</span><span><i style="background:${R}"></i>&gt;100% (Red)</span></span>${fold}</div></div><div class="cb">${cv("pmd-boiler", 300)}</div></section>
		<section class="card fold"><div class="ch"><div><h4>${ico("waves", "vio")} Recoveries - Month Wise Trend</h4><div class="sub">Recovery - FCI, DFG and Maize trends for the plant selected in the common buttons above</div></div><div class="rt">${fold}</div></div>
			<div class="cb"><div class="note"><i class="dot" style="background:#0ea5e9"></i><b>Trend expands automatically as new dates are recorded</b>${tag}</div>
			${sub("", "#3b82f6", "Recovery - FCI", "Actual vs Target", "", "pmd-fci", "", lgd("#3b82f6") + this.stat(s.fci, T.recovery_target_fci, cmpDown))}${sub("", "#8b5cf6", "Recovery - DFG", "Actual vs Target", "", "pmd-dfg", "", lgd("#8b5cf6") + this.stat(s.dfg, T.recovery_target_dfg, cmpDown))}
			${sub("pink", "#ec4899", "Recovery - Maize", "Actual vs Target", "", "pmd-maize", "", lgd("#ec4899") + this.stat(s.maize, T.recovery_target_maize, cmpDown))}
			<div class="foot">The chart always shows the complete calendar month. Actual readings appear only on recorded dates, while the target baseline continues across the full month.</div></div></section>
		<section class="card fold"><div class="ch"><div><h4>${ico("flame", "amb")} Steam Metrics - Month Wise Trend</h4><div class="sub">Follows the common plant buttons above • Full calendar month • Actual vs explicit source target</div></div><div class="rt">${fold}</div></div>
			<div class="cb">${sub("org", "#f59e0b", "Steam Cost per Litre", "Daily trend • Fuel issued (value) per BL produced", dots, "pmd-scost", `Target: ${n0(T.steam_cost_target, 2)} (edit DEFAULT_CFG / PLANT_CFG in the .py file).`, this.stat(s.steam_cost, T.steam_cost_target, cmpUp))}
			${sub("cyn", "#06b6d4", "Steam Consumption per Litre", "Daily trend • Section steam (KG) per BL produced", dots, "pmd-scons", `Target: ${n0(T.steam_consumption_target, 2)} (edit DEFAULT_CFG / PLANT_CFG in the .py file).`, this.stat(s.steam_cons, T.steam_consumption_target, cmpUp))}
			<div class="foot">Actual readings come from the DMR rows; boiler capacity/rating is never used as a Steam target.</div></div></section>
		<section class="card fold"><div class="ch"><div><h4>${ico("gauge", "cyn")} Fermenter RS / RST Analysis Table</h4><div class="sub">Date columns scroll horizontally; first column stays pinned.</div></div><div class="rt">${fold}</div></div>
			<div class="cb"><div class="dl big"><span><i style="background:${A}"></i>Target = Actual</span><span><i style="background:${G}"></i>Actual below Target</span><span><i style="background:${R}"></i>Actual above Target</span>
				<label class="tog"><input type="checkbox" id="fe" ${this.showEmpty ? "checked" : ""}> Show empty fermenter rows</label><span class="ptag" style="margin-left:auto">${P} · ${mon} ${t.start.slice(0, 4)}</span></div>
			<div class="sub" style="margin:8px 0">${t.days} date columns · fermenters displayed as rows</div>
			${this.ferm("RS", "Fermenter RS + RS-NF", "#2563eb", s.rs, T.fermenter_rs_std, t, mon)}${this.ferm("RST", "Fermenter RST + RST-NF", "#7c3aed", s.rst, T.fermenter_rst_std, t, mon)}
			<div class="foot">Only fermenter 1 has a data source (the plant-average RS / RST). Edit FERMENTERS in the .py file when per-fermenter fields exist.</div></div></section>`);

		this.bars("pmd-prod", lab, s.prod, pavg);
		this.line("pmd-boiler", lab, s.boiler, T.rated_boiler_tph, { cmp: cmpUp, color: "#dc2626", fillc: "rgba(239,68,68,.16)", fill: true, y: "Boiler Load (TPH / MT)", unit: " TPH", names: ["Rated Target (TPH)", "Actual Boiler Load (TPH)"], leg: "top" });
		const rec = (id, n, a, tg, col) => this.line(id, num, a, tg, { cmp: cmpDown, color: col, y: "Recovery Value (%)", names: [`${n} - Target`, `${n} - Actual`], leg: null });
		rec("pmd-fci", "FCI", s.fci, T.recovery_target_fci, "#3b82f6"); rec("pmd-dfg", "DFG", s.dfg, T.recovery_target_dfg, "#8b5cf6"); rec("pmd-maize", "Maize", s.maize, T.recovery_target_maize, "#ec4899");
		this.line("pmd-scost", num, s.steam_cost, T.steam_cost_target, { cmp: cmpUp, seg: true, y: "", dp: 2, names: ["Steam Cost per Litre - Target", "Steam Cost per Litre - Actual"], leg: "bottom" });
		this.line("pmd-scons", num, s.steam_cons, T.steam_consumption_target, { cmp: cmpUp, seg: true, y: "", dp: 2, names: ["Steam Consumption per Litre - Target", "Steam Consumption per Litre - Actual"], leg: "bottom" });
	}

	ferm(code, title, col, f1, std, t, mon) {
		const head = Array.from({ length: t.days }, (_, i) => `<th>${pad(i + 1)}-${mon}</th>`).join("");
		const cls = (v) => { const c = cmpUp(v, std); return c === G ? "g" : c === R ? "r" : "y"; };
		const rows = [1, 2, 3, 4].filter((n) => n === 1 || this.showEmpty).map((n) => `<tr><th class="rl">${code} - F${n}</th><th class="sd">&lt;${std}</th>${Array.from({ length: t.days }, (_, i) => {
			const v = n === 1 ? f1[i] : null; return v == null ? '<td class="nil">—</td>' : `<td class="${cls(v)}">${n0(v, 2)}</td>`; }).join("")}</tr>`).join("");
		return `<div class="fg"><div class="ft2" style="color:${col}">${title}</div><div class="fs"><table><thead><tr><th class="rl dk">Fermenter</th><th class="dk">STD</th>${head}</tr></thead><tbody>${rows}</tbody></table></div></div>`;
	}

	// ------------------------------------------------------------ charts
	kill(id) { if (this.charts[id]) { this.charts[id].destroy(); delete this.charts[id]; } }

	labels() {
		return { id: "pmdLabels", afterDatasetsDraw(ch) {
			const c = ch.ctx; c.save(); c.font = "700 9px system-ui, sans-serif"; c.textAlign = "center";
			ch.data.datasets.forEach((ds, di) => { if (!ds.labelFn) return;
				ch.getDatasetMeta(di).data.forEach((el, i) => { const v = ds.data[i]; if (v == null) return;
					c.fillStyle = ds.labelColor ? ds.labelColor(i) : "#475569"; const below = ds.labelPos && ds.labelPos(i) === "bottom";
					c.fillText(ds.labelFn(v, i), el.x, el.y + (below ? 15 : -8)); }); });
			c.restore(); } };
	}

	bars(id, labels, data, avg) {
		this.charts[id] = new Chart(document.getElementById(id), { data: { labels, datasets: [
			{ type: "bar", label: "BL produced", data, backgroundColor: data.map((v) => (avg && v != null && v < avg * 0.9 ? R : "#3b82f6")), borderRadius: 3, order: 2 },
			...(avg ? [{ type: "line", label: "Month average", data: labels.map(() => avg), borderColor: "#64748b", borderDash: [6, 4], borderWidth: 1.5, pointRadius: 0, order: 1 }] : [])] },
			options: { maintainAspectRatio: false, plugins: { legend: { position: "bottom", labels: { boxWidth: 14, boxHeight: 8, font: { size: 10 } } }, tooltip: { callbacks: { label: (x) => `${x.dataset.label}: ${n0(x.parsed.y)}` } } },
				scales: { y: { beginAtZero: true, ticks: { callback: axisK } }, x: { grid: { display: false }, ticks: { font: { size: 9 }, maxRotation: 0, autoSkip: true } } } } });
	}

	line(id, labels, actual, target, o) {
		const cols = actual.map((a) => (a == null ? "#94a3b8" : o.cmp(a, target))), up = (i) => (actual[i] != null && actual[i] >= target ? "top" : "bottom");
		this.charts[id] = new Chart(document.getElementById(id), { type: "line",
			data: { labels, datasets: [
				{ label: o.names[0], data: labels.map(() => target || null), borderColor: "#64748b", borderDash: [6, 4], borderWidth: 1.6, pointRadius: 3.5, pointBackgroundColor: this.dark ? "#111a2e" : "#fff", pointBorderColor: "#64748b", pointBorderWidth: 1.5,
					labelFn: (v) => n0(v, o.dp ?? 1), labelColor: () => "#64748b", labelPos: (i) => (up(i) === "top" ? "bottom" : "top") },
				{ label: o.names[1], data: actual, borderColor: o.color || R, borderWidth: 2.5, tension: 0.35, pointRadius: 4.5, pointBackgroundColor: cols, pointBorderColor: cols, spanGaps: false,
					fill: o.fill ? "origin" : false, backgroundColor: o.fillc || "rgba(16,185,129,.10)",
					segment: o.seg ? { borderColor: (c) => o.cmp(c.p1.parsed.y, target) } : undefined,
					labelFn: (v) => n0(v, o.dp ?? 1), labelColor: (i) => cols[i], labelPos: up }] },
			options: { maintainAspectRatio: false, layout: { padding: { top: 14, right: 10 } },
				plugins: { legend: o.leg ? { position: o.leg, labels: { boxWidth: 14, boxHeight: 8, font: { size: 10 } } } : { display: false } },
				scales: { y: { grace: "15%", title: { display: !!o.y, text: o.y, font: { size: 10 } }, ticks: { font: { size: 9 }, callback: (v) => v + (o.unit || "") } }, x: { ticks: { font: { size: 9 }, maxRotation: 0 }, grid: { display: false } } } },
			plugins: [this.labels()] });
	}

	css() {
		if ($("#pmd-css").length) return;
		$('<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap">').appendTo("head");
		$(`<style id="pmd-css">
		.pmd-host .page-head{display:none}
		.pmd-host .container,.pmd-host .page-body .container,.pmd-host .page-content,.pmd-host .page-container,.pmd-host .layout-main,.pmd-host .layout-main-section-wrapper,.pmd-host .layout-main-section{max-width:100%!important;width:100%!important;padding:0!important;margin:0!important;border:0!important;box-shadow:none!important;background:transparent!important}
		.pmd-host .layout-main{display:block!important}.pmd-host .page-body{background:#f1f5f9;padding:0!important;margin:0!important}
		.pmd{--bg:#f1f5f9;--card:#fff;--ink:#0f172a;--mut:#64748b;--line:#e5e9f0;--soft:#f8fafc;--blue:#0284c7;--gbg:#d1fae5;--gfg:#047857;--rbg:#fee2e2;--rfg:#b91c1c;--ybg:#fef3c7;--yfg:#b45309;font-family:Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--ink);background:var(--bg);margin:0;width:100%;min-height:100vh;font-size:13px}
		.pmd.dark{--bg:#0b1220;--card:#111a2e;--ink:#e5e7eb;--mut:#94a3b8;--line:#22304f;--soft:#16213a;--gbg:#064e3b;--gfg:#6ee7b7;--rbg:#7f1d1d;--rfg:#fca5a5;--ybg:#78350f;--yfg:#fcd34d}
		.pmd-host:has(.pmd.dark) .page-body{background:#0b1220}
		.pmd *{box-sizing:border-box}.pmd .ic{width:15px;height:15px;vertical-align:-3px}.pmd code{background:var(--soft);padding:1px 5px;border-radius:4px}
		.pmd .hd{position:sticky;top:var(--navbar-height,48px);z-index:20;background:var(--card);border-bottom:1px solid var(--line);padding:14px 28px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;box-shadow:0 1px 6px rgba(15,23,42,.05)}
		.pmd .brand{display:flex;gap:12px;align-items:center}.pmd .logo{width:40px;height:40px;border-radius:11px;background:linear-gradient(225deg,#0d9488,#4f46e5 60%);color:#fff;display:flex;align-items:center;justify-content:center}.pmd .logo .ic{width:22px;height:22px}
		.pmd .ttl{font-size:22px;font-weight:800;letter-spacing:-.4px}.pmd .live{font-size:11px;font-weight:600;color:var(--gfg);background:var(--gbg);border-radius:99px;padding:2px 9px;margin-left:6px}.pmd .live.cached{color:var(--yfg);background:var(--ybg)}
		.pmd .stl{font-size:11px;color:var(--mut);margin-top:1px}.pmd .acts{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
		.pmd .sync{background:var(--soft);border:1px solid var(--line);border-radius:8px;padding:7px 11px;font-size:12px;color:var(--mut)}.pmd .sync b{color:var(--ink)}
		.pmd .b{border:1px solid var(--line);border-radius:8px;padding:7px 13px;font-size:12px;font-weight:700;cursor:pointer;background:var(--card);color:var(--ink);transition:transform .08s,box-shadow .15s}.pmd .b:hover{box-shadow:0 2px 8px rgba(15,23,42,.14)}.pmd .b:active{transform:translateY(1px)}.pmd .b.sm{padding:4px 10px}
		.pmd .b-teal{background:#0284c7;color:#fff;border-color:#0284c7}.pmd .b-green{background:#059669;color:#fff;border-color:#059669}.pmd .b-blue{background:linear-gradient(90deg,#0284c7,#4f46e5);color:#fff;border-color:#4f46e5;box-shadow:0 3px 10px rgba(3,105,224,.3)}.pmd .b-live{background:var(--gbg);color:var(--gfg);border-color:var(--gfg)}
		.pmd .bd{padding:18px 28px 40px}.pmd .card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 20px;margin-bottom:14px;box-shadow:0 1px 3px rgba(15,23,42,.04)}.pmd .card.err{color:var(--rfg);background:var(--rbg)}
		.pmd .fgrid{display:grid;grid-template-columns:1.1fr 1.3fr 1.3fr 1.1fr 1.1fr 1.5fr;gap:14px;align-items:start}
		.pmd .fl{font-size:10px;font-weight:700;letter-spacing:.4px;color:var(--mut);display:block;margin-bottom:6px}.pmd .fl.amber{color:#d97706}
		.pmd select,.pmd input[type=date]{width:100%;height:36px;border:1px solid var(--line);border-radius:8px;padding:0 10px;font-size:13px;font-weight:600;background:var(--card);color:var(--ink)}
		.pmd .am select{border-color:#f59e0b;color:#b45309}.pmd .pres{border-left:1px solid var(--line);padding-left:16px}
		.pmd .prb{display:flex;gap:6px;flex-wrap:wrap}.pmd .prb button{border:1px solid var(--line);background:var(--soft);border-radius:6px;padding:4px 9px;font-size:10px;font-weight:700;cursor:pointer;color:var(--ink)}
		.pmd .prb button.on{background:#bae6fd;border-color:#7dd3fc;color:#0369a1}.pmd .cut{margin-top:8px;font-size:10px;color:var(--mut);border:1px solid var(--line);border-radius:6px;padding:4px 8px;background:var(--soft)}.pmd .cut i{font-style:normal;margin-left:6px}
		.pmd .sec{display:flex;align-items:center;gap:12px;margin:6px 0 10px}.pmd .sh{font-weight:800;letter-spacing:.5px;font-size:12px}.pmd .sh .ic{color:#0ea5e9}
		.pmd .rng{background:var(--card);border:1px solid var(--line);border-radius:5px;padding:3px 9px;font-size:11px;color:var(--mut);font-weight:600}.pmd .uom{margin-left:auto;font-size:11px;color:var(--mut)}
		.pmd .kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin-bottom:14px}.pmd .kc{margin:0}.pmd .kt{display:flex;justify-content:space-between;font-size:11px;font-weight:700;letter-spacing:.5px;color:var(--mut)}
		.pmd .big{font-size:25px;font-weight:800;margin:10px 0 8px;letter-spacing:-.5px}.pmd .big small{font-size:12px;font-weight:500;color:var(--mut)}.pmd .spark{display:block;width:100%;height:26px;margin:0 0 8px}
		.pmd .ft{display:flex;justify-content:space-between;border-top:1px solid var(--line);padding-top:8px;font-size:12px;color:var(--mut)}.pmd .ft b{color:var(--ink)}
		.pmd .kic{width:26px;height:26px;border-radius:99px;display:inline-flex;align-items:center;justify-content:center}.pmd .kic.blu{background:#dbeafe;color:#2563eb}.pmd .kic.grn{background:#d1fae5;color:#059669}.pmd .kic.red{background:#fee2e2;color:#ef4444}.pmd .kic.vio{background:#ede9fe;color:#7c3aed;width:34px;height:34px;border-radius:9px}
		.pmd .pill{border:1px solid;border-radius:99px;padding:2px 9px;font-size:11px}.pmd .bar{height:7px;background:var(--line);border-radius:5px;overflow:hidden;margin-top:6px}.pmd .bar i{display:block;height:100%;transition:width .4s}
		.pmd .cum{display:grid;grid-template-columns:1.3fr repeat(6,1fr);gap:10px;align-items:center}.pmd .cl{display:flex;gap:12px;align-items:center}
		.pmd .tg{background:#e0e7ff;color:#4338ca;border-radius:5px;padding:1px 8px;font-size:10px;font-weight:700;margin-left:6px}.pmd .sub{color:var(--mut);font-size:11px}
		.pmd .mini{border:1px solid var(--line);border-radius:8px;padding:8px 11px}.pmd .mini span{display:block;font-size:9px;font-weight:700;color:var(--mut)}.pmd .mini b{font-size:15px}.pmd .mini em{display:block;font-style:normal;font-size:10px;color:var(--mut);margin-top:2px}
		.pmd .duo{display:grid;grid-template-columns:1.6fr 1fr;gap:14px}.pmd .duo .card{margin-bottom:14px}
		.pmd .ch{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:10px;padding-bottom:10px;border-bottom:1px solid var(--line)}
		.pmd h4{margin:0 0 2px;font-size:15px;font-weight:800}.pmd h4 .ic.blu{color:#0ea5e9}.pmd .ic.amb{color:#f59e0b}.pmd .ic.vio{color:#6366f1}.pmd .ic.cyn{color:#06b6d4}
		.pmd .lg,.pmd .dl{display:flex;gap:12px;font-size:11px;font-weight:600;align-items:center;flex-wrap:wrap}.pmd .lg i,.pmd .dl i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px}.pmd .dl i{border-radius:99px;width:8px;height:8px}.pmd .lg i.ln{width:14px;height:0;border-top:2px dashed #64748b;border-radius:0;vertical-align:3px}
		.pmd .dl.big{font-size:12px}.pmd .rt{display:flex;gap:10px;align-items:center;flex-wrap:wrap;justify-content:flex-end}.pmd .tog{display:inline-flex;gap:5px;align-items:center;cursor:pointer;color:var(--mut)}
		.pmd .ybox{border:1px solid #fcd34d;background:var(--ybg);border-radius:8px;padding:5px 9px}.pmd .ybox b{background:var(--gbg);color:var(--gfg);border-radius:6px;padding:3px 8px;font-size:11px}
		.pmd .ybox b.r{background:var(--rbg);color:var(--rfg)}
		.pmd .stat{font-size:11px;color:var(--mut);background:var(--soft);border:1px solid var(--line);border-radius:6px;padding:4px 9px}
		.pmd .ptag{background:var(--soft);border:1px solid var(--line);border-radius:6px;padding:5px 11px;font-size:10px;font-weight:700;white-space:nowrap}
		.pmd .psel{display:flex;justify-content:space-between;align-items:flex-end;margin-top:14px}.pmd h5{margin:0 0 3px;font-size:13px;font-weight:800}
		.pmd .pbtn{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}.pmd .pp{border:1px solid var(--line);background:var(--soft);border-radius:7px;padding:8px 14px;font-size:11px;font-weight:800;text-transform:uppercase;cursor:pointer;color:var(--ink)}.pmd .pp i{display:inline-block;width:7px;height:7px;border-radius:99px;margin-left:7px}
		.pmd .pp.on{background:#0369e0;border-color:#0369e0;color:#fff}.pmd .note{display:flex;align-items:center;gap:8px;margin:6px 0 12px;font-size:12px}.pmd .note .ptag{margin-left:auto}
		.pmd .dot{display:inline-block;width:9px;height:9px;border-radius:99px;margin-right:8px}
		.pmd .lb{width:100%;border-collapse:collapse;font-size:12px}.pmd .lb th{font-size:10px;color:var(--mut);text-align:left;font-weight:700;padding:4px 6px;border-bottom:1px solid var(--line)}.pmd .lb td{padding:8px 6px;border-bottom:1px solid var(--line)}
		.pmd .lbrow{cursor:pointer}.pmd .lbrow:hover td{background:var(--soft)}.pmd .lbrow.on td{background:rgba(3,105,224,.10)}.pmd .rk{color:var(--mut);width:22px}.pmd .pn{font-weight:700}.pmd .lb tfoot td{font-weight:800;border-bottom:0}
		.pmd .pc{min-width:110px}.pmd .mb{display:inline-block;width:52px;height:6px;background:var(--line);border-radius:4px;overflow:hidden;vertical-align:middle;margin-right:6px}.pmd .mb i{display:block;height:100%}
		.pmd .chip{font-size:10px;font-weight:700;border-radius:99px;padding:2px 8px}.pmd .chip.ok{background:var(--gbg);color:var(--gfg)}.pmd .chip.wa{background:var(--ybg);color:var(--yfg)}.pmd .chip.bd{background:var(--rbg);color:var(--rfg)}.pmd .chip.nt{background:var(--soft);color:var(--mut)}
		.pmd .sc{border:1px solid #bfdbfe;border-radius:12px;padding:14px 16px;margin-bottom:14px}.pmd .sc.pink{border-color:#fbcfe8}.pmd .sc.org{border-color:#fcd34d}.pmd .sc.cyn{border-color:#a5f3fc}
		.pmd .sc .ch{border:0;padding:0}.pmd .sc .dl{margin-top:6px}.pmd .foot{font-size:10.5px;color:var(--mut);margin-top:8px}
		.pmd .fold>.ch{cursor:pointer;user-select:none}.pmd .fold .fc{display:inline-flex;transition:transform .2s;color:var(--mut)}.pmd .fold.closed .fc{transform:rotate(-90deg)}.pmd .fold.closed>.cb{display:none}.pmd .fold.closed>.ch{margin-bottom:0;padding-bottom:0;border-bottom:0}
		.pmd #tr.busy{opacity:.55;pointer-events:none;transition:opacity .15s}
		.pmd .fg{border:1px solid #bfdbfe;border-radius:10px;padding:10px;margin-bottom:12px}.pmd .ft2{font-weight:800;font-size:12px;margin-bottom:6px}
		.pmd .fs{overflow-x:auto}.pmd .fs table{border-collapse:collapse;font-size:11px;white-space:nowrap;width:100%}.pmd .fs th,.pmd .fs td{border:1px solid var(--line);padding:4px 9px;text-align:center}
		.pmd .fs th.dk{background:#111c2e;color:#fff}.pmd .fs th.rl{text-align:left;position:sticky;left:0;background:var(--card);z-index:1;min-width:70px}.pmd .fs th.rl.dk{background:#111c2e}
		.pmd .fs thead th{background:var(--soft)}.pmd .fs th.sd{background:#e0f2fe;color:#2563eb}.pmd .fs td.nil{color:var(--mut)}
		.pmd .fs td.g{background:var(--gbg);color:var(--gfg)}.pmd .fs td.r{background:var(--rbg);color:var(--rfg)}.pmd .fs td.y{background:var(--ybg);color:var(--yfg)}
		.pmd .sk{border-radius:8px;background:linear-gradient(90deg,var(--soft) 25%,var(--line) 37%,var(--soft) 63%);background-size:400% 100%;animation:pmdsk 1.3s ease infinite}@keyframes pmdsk{0%{background-position:100% 50%}100%{background-position:0 50%}}
		@media(max-width:1200px){.pmd .cum{grid-template-columns:repeat(3,1fr)}.pmd .cl{grid-column:1/-1}.pmd .duo{grid-template-columns:1fr}}
		@media(max-width:1000px){.pmd .fgrid,.pmd .kpis{grid-template-columns:1fr 1fr}.pmd .pres{border:0;padding:0}.pmd .hd,.pmd .bd{padding-left:14px;padding-right:14px}}
		@media(max-width:560px){.pmd .kpis,.pmd .fgrid{grid-template-columns:1fr}.pmd .cum{grid-template-columns:1fr 1fr}.pmd .ttl{font-size:17px}}

		.pmd .lgm{margin-top:0;gap:10px}.pmd .dl i.lnn{display:inline-block;width:14px;height:0;border-radius:0;border-top:2px solid;vertical-align:3px;margin-right:5px}
		.pmd .dr{border:1px solid var(--line);background:var(--soft);color:#0284c7;border-radius:6px;padding:3px 6px;cursor:pointer}.pmd .dr:hover{background:#dbeafe}
		.pmd .mo{position:fixed;inset:0;z-index:1100;background:rgba(15,23,42,.55);backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;padding:24px}
		.pmd .md{background:var(--card);border-radius:16px;width:min(1152px,100%);max-height:calc(100vh - 48px);display:flex;flex-direction:column;box-shadow:0 24px 60px rgba(0,0,0,.35);overflow:hidden}
		.pmd .mh{display:flex;align-items:center;gap:14px;padding:20px 24px;border-bottom:1px solid var(--line)}.pmd .mh>div{flex:1}
		.pmd .mic{width:40px;height:40px;border-radius:10px;background:#e0f2fe;color:#0284c7;display:flex;align-items:center;justify-content:center}.pmd .mic .ic{width:20px;height:20px}
		.pmd .mt{font-size:18px;font-weight:800;letter-spacing:-.2px}.pmd .ms{font-size:12px;color:var(--mut);margin-top:2px}
		.pmd .mx{width:34px;height:34px;border:0;border-radius:8px;background:var(--soft);color:var(--mut);font-size:22px;line-height:1;cursor:pointer}.pmd .mx:hover{background:var(--line)}
		.pmd .mbody{padding:20px 24px;overflow-y:auto;background:var(--soft);flex:1}.pmd .mf{padding:14px 24px;border-top:1px solid var(--line);display:flex;justify-content:flex-end}
		.pmd .dgrid{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin-bottom:16px}
		.pmd .ds{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 16px}.pmd .ds span{display:block;font-size:10px;font-weight:700;letter-spacing:.4px;color:var(--mut)}.pmd .ds b{display:block;font-size:17px;font-weight:800;margin-top:6px}
		.pmd .dcard{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px 18px}.pmd .dcard .ch{align-items:center}
		.pmd .axes{display:flex;gap:10px}.pmd .axes label span{display:block;font-size:10px;font-weight:700;color:var(--mut);margin-bottom:4px}.pmd .axes select{height:34px;min-width:130px}
		.pmd .dtop{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin:12px 0 4px}.pmd .dlg{margin-left:auto;font-size:11px}.pmd .ov{border:1px solid;border-radius:8px;padding:5px 11px;font-size:12px;font-weight:800}
		@media(max-width:800px){.pmd .dgrid{grid-template-columns:1fr 1fr}.pmd .mo{padding:8px}}
		@media print{.pmd .hd .acts,.pmd .flt{display:none}}
		</style>`).appendTo("head");
	}
}

// ====================================================================== SUGAR DASHBOARD (opened by the "Sugar" button)
class PMDSugar {
	constructor(pmd) {
		this.pmd = pmd; this.dark = pmd.dark; this.charts = {}; this.rid = 0;
		this.ax = (() => { try { return JSON.parse(store.get("sg_axis") || "{}"); } catch (e) { return {}; } })();
		const t = frappe.datetime.get_today();
		this.st = { from: addDays(t, -6), to: t, month: mStart(t), plant: store.get("sg_plant") || "", preset: "7" };
		this.$ = $('<div class="pmd sg"></div>').appendTo(pmd.page.main).toggleClass("dark", this.dark).hide();
		this.css(); this.shell(); this.bind();
	}
	show() { this.$.show(); window.scrollTo(0, 0); this.load(false); }
	hide() { this.$.hide(); }

	shell() {
		const months = Array.from({ length: 12 }, (_, i) => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - i);
			return [`${d.getFullYear()}-${pad(d.getMonth() + 1)}-01`, d.toLocaleString("en-GB", { month: "long", year: "numeric" })]; });
		this.$.html(`
		<header class="hd"><div class="brand"><span class="logo">${ico("leaf")}</span><div>
			<div class="ttl">Sugar Production Dashboard <span class="live" id="sglive">● Sugar Analytics</span></div><div class="stl">Plant-wise Sugar Process &amp; Production vs Season Target</div></div></div>
			<div class="acts"><span class="sync">${ico("clock")} Last Loaded: <b id="sgsync">—</b></span>
				<button class="b b-out" id="sgback">${ico("build")} Production Dashboard</button>
				<button class="b b-out" id="sgreload">${ico("refresh")} Reload Data</button>
				<button class="b b-green" id="sgmonth">${ico("refresh")} Sync Sugar Month</button>
				<button class="b b-out" id="sgtheme">${ico(this.dark ? "moon" : "sun")} <span>${this.dark ? "Dark" : "Light"}</span></button></div></header>
		<div class="bd">
			<section class="card"><div class="sgf">
				<label class="fld"><span class="fl" style="color:#059669">ACTIVE MONTH</span><select id="sgm">${months.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select></label>
				<label class="fld"><span class="fl">FROM DATE</span><input type="date" id="sgf"></label>
				<label class="fld"><span class="fl">TO DATE</span><input type="date" id="sgt"></label></div>
				<div class="sgp"><span class="fl" style="margin:0">PLANT NAME</span><div class="pbtn" id="sgpl"></div></div></section>
			<div class="sgbar"><div class="sgpre"><button class="b b-out" data-sp="7">Last 7 Days</button><button class="b b-out" data-sp="mtd">Month to Date</button><button class="b b-out" data-sp="full">Full Month</button></div>
				<b class="sub" id="sgrange"></b></div>
			<div id="sgbody"></div></div>`);
	}

	bind() {
		const r = this.$, st = this.st, go = () => this.load(false);
		r.on("click", "#sgback", () => this.pmd.close_sugar());
		r.on("click", "#sgreload", () => this.load(true));
		r.on("click", "#sgmonth", () => { const t = frappe.datetime.get_today(), e = mEnd(st.month); Object.assign(st, { from: st.month, to: e > t ? t : e, preset: "mtd" }); this.load(true); });
		r.on("click", "#sgtheme", () => { this.dark = !this.dark; store.set("pmd_dark", this.dark ? "1" : "0"); r.toggleClass("dark", this.dark);
			r.find("#sgtheme").html(`${ico(this.dark ? "moon" : "sun")} <span>${this.dark ? "Dark" : "Light"}</span>`); this.d && this.render(); });
		r.on("change", "#sgm", (e) => { const t = frappe.datetime.get_today(), m = e.target.value, en = mEnd(m); Object.assign(st, { month: m, from: m, to: en > t ? t : en, preset: null }); go(); });
		r.on("change", "#sgf,#sgt", () => { st.from = r.find("#sgf").val(); st.to = r.find("#sgt").val(); if (!st.from || !st.to) return;
			if (st.to < st.from) [st.from, st.to] = [st.to, st.from]; st.month = mStart(st.to); st.preset = null; go(); });
		r.on("click", "[data-sp]", (e) => { const k = $(e.currentTarget).data("sp") + "", t = frappe.datetime.get_today(), m = mStart(st.to || t);
			const x = { 7: [addDays(t, -6), t], mtd: [mStart(t), t], full: [m, mEnd(m)] }[k]; Object.assign(st, { from: x[0], to: x[1], month: mStart(x[1]), preset: k }); go(); });
		r.on("click", ".sgpb", (e) => { st.plant = $(e.currentTarget).data("p"); store.set("sg_plant", st.plant); go(); });
		r.on("click", ".axm", (e) => { const id = $(e.currentTarget).data("c"), a = this.axis(id); a.mode = a.mode === "auto" ? "manual" : "auto"; this.save_axis(id, a); this.render_card(id); });
		r.on("change", ".axi", (e) => { const $e = $(e.currentTarget), id = $e.data("c"), a = this.axis(id); a[$e.data("k")] = $e.val() === "" ? null : +$e.val(); a.mode = "manual"; this.save_axis(id, a); this.render_card(id); });
	}

	axis(id) {
		if (!this.ax[id]) { const c = this.d.charts.find((x) => x.id === id).axis; this.ax[id] = { mode: c[0], min: c[1], max: c[2], step: c[3] }; }
		return this.ax[id];
	}
	save_axis(id, a) { this.ax[id] = a; store.set("sg_axis", JSON.stringify(this.ax)); }

	load(force) {
		const st = this.st, id = ++this.rid, r = this.$;
		r.find("#sgf").val(st.from); r.find("#sgt").val(st.to); r.find("#sgm").val(st.month);
		r.find("[data-sp]").each((_, b) => $(b).toggleClass("b-green", $(b).data("sp") + "" === st.preset));
		if (!this.d) r.find("#sgbody").html('<div class="sk" style="height:320px"></div>'); else r.find("#sgbody").css("opacity", .55);
		frappe.call({ method: SUGAR_API, args: { from_date: st.from, to_date: st.to, plant: st.plant || null, refresh: force ? 1 : 0 },
			callback: (x) => { if (id !== this.rid || !x.message) return; this.d = x.message; st.plant = this.d.plant || ""; r.find("#sgbody").css("opacity", 1); this.render(); },
			error: () => r.find("#sgbody").css("opacity", 1).html('<section class="card err">Could not load sugar data. Check SUGAR_DMR_FILE in the .py file and the browser console.</section>') });
	}

	defaults() {
		Chart.defaults.font.family = "Inter, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"; Chart.defaults.color = this.dark ? "#cbd5e1" : "#64748b";
		Chart.defaults.borderColor = this.dark ? "#22304f" : "#e8edf3"; Chart.defaults.animation = false; Chart.defaults.interaction = { mode: "index", intersect: false };
	}

	render() {
		const d = this.d, st = this.st, r = this.$;
		Object.keys(this.charts).forEach((k) => this.kill(k));
		r.find("#sgpl").html(d.plants.map((p) => `<button class="pp sgpb ${p === st.plant ? "on" : ""}" data-p="${esc(p)}">${esc(p)}</button>`).join("") || '<span class="sub">No sugar plants found</span>');
		r.find("#sgrange").text(`${st.plant || "—"} · ${st.from} to ${st.to}`);
		const stamp = d.generated ? new Date(d.generated.replace(" ", "T")) : new Date();
		r.find("#sgsync").text(stamp.toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }));
		const grp = (g, title, icon) => `<div class="sec"><span class="sh">${ico(icon)} ${title}</span><span class="uom">${g === "proc" ? "Dashed red line = Season Target" : "Plant-available charts only"}</span></div>
			<div class="sgg">${d.charts.filter((c) => c.group === g).map((c) => `<section class="sgc" id="sgc-${c.id}" style="--c:${c.color}"></section>`).join("")}</div>`;
		r.find("#sgbody").html(grp("proc", "SUGAR PROCESS &amp; UTILITY PARAMETERS", "bars") + grp("prod", "SUGAR PRODUCTION &amp; RECOVERY", "flask"));
		this.defaults(); d.charts.forEach((c) => this.render_card(c.id, true));
	}

	points(c) {   // [labels, values] for one chart: bar "all days" charts keep every day, others only days with a reading
		const v = this.d.series[c.id], L = this.d.labels, all = c.id === "down", lab = [], val = [];
		v.forEach((x, i) => { if (all || x != null) { lab.push(L[i].slice(8) + "-" + L[i].slice(5, 7)); val.push(x); } });
		return [lab, val];
	}

	render_card(id, skip) {
		if (!skip) this.defaults();
		const c = this.d.charts.find((x) => x.id === id), a = this.axis(id), [lab, val] = this.points(c), $c = this.$.find("#sgc-" + id);
		const nums = val.filter((x) => x != null), avg = nums.length ? nums.reduce((p, q) => p + q, 0) / nums.length : null, last = nums.length ? nums[nums.length - 1] : null;
		const f2 = (v) => (v == null ? "—" : Math.abs(v) >= 1000 ? n0(v) : String(+v.toFixed(2)));
		this.kill(id);
		$c.html(`<div class="sgh"><div><h4 style="color:${c.color}">${esc(c.title)}</h4>
			<div class="sub">${nums.length ? `Latest <b>${f2(last)}</b> ${esc(c.unit)}${c.target != null ? ` · Target ${c.target}` : ""}` : "No readings in range"}</div></div>
			<span class="sgavg" style="background:${c.color}">Avg ${f2(avg)} ${nums.length ? esc(c.unit) : ""}</span></div>
			<div class="axs"><b>Axis Settings</b><button class="axm" data-c="${id}">${a.mode === "auto" ? "Auto" : "Manual"}</button>
				<span class="axv">${["min:Y Min", "max:Y Max", "step:Interval"].map((s) => { const [k, l] = s.split(":"); return `<input class="axi" type="number" step="any" placeholder="${l}" title="${l}" data-c="${id}" data-k="${k}" value="${a[k] ?? ""}" ${a.mode === "auto" ? "disabled" : ""}>`; }).join("")}</span></div>
			${nums.length ? `<div class="sgcv"><canvas></canvas></div>` : '<div class="sgno"><b>No readings available</b><span>No values exist in the selected date range.</span></div>'}`);
		if (!nums.length) return;
		const bar = c.kind === "bar", y = { grid: { color: this.dark ? "#22304f" : "#eef1f6" }, ticks: { font: { size: 9 } }, title: { display: true, text: c.unit, font: { size: 9 } } };
		if (a.mode === "manual") { if (a.min != null) y.min = a.min; if (a.max != null) y.max = a.max; if (a.step) y.ticks.stepSize = a.step; } else y.beginAtZero = bar; 
		const ink = this.dark ? "#e5e7eb" : "#111827";
		this.charts[id] = new Chart($c.find("canvas")[0], { type: bar ? "bar" : "line", data: { labels: lab, datasets: [
			{ label: "Actual", data: val, lbl: true, borderColor: c.color, backgroundColor: bar ? c.color + "cc" : c.color, borderWidth: bar ? 0 : 2, borderRadius: 3, pointRadius: 3.5, pointBackgroundColor: c.color, tension: 0, spanGaps: true, maxBarThickness: 60, order: 1 },
			...(c.target != null ? [{ type: "line", label: `Target ${c.target}`, data: lab.map(() => c.target), borderColor: "#dc2626", borderDash: [6, 4], borderWidth: 1.5, pointRadius: 0, order: 0 }] : [])] },
			options: { maintainAspectRatio: false, layout: { padding: { top: 14, right: 8 } }, sgInk: ink,
				plugins: { legend: { position: "bottom", labels: { boxWidth: 12, boxHeight: 10, font: { size: 10 } } }, tooltip: { callbacks: { label: (x) => `${x.dataset.label}: ${f2(x.parsed.y)} ${c.unit}` } } },
				scales: { y, x: { grid: { display: false }, ticks: { font: { size: 9 }, maxRotation: 0, autoSkip: true } } } },
			plugins: [{ id: "sgl", afterDatasetsDraw(ch) { const g = ch.ctx; g.save(); g.font = "600 9px Inter,system-ui,sans-serif"; g.textAlign = "center"; g.fillStyle = ch.options.sgInk;
				ch.data.datasets.forEach((ds, di) => { if (!ds.lbl) return; ch.getDatasetMeta(di).data.forEach((el, i) => { const v = ds.data[i]; if (v != null) g.fillText(f2(v), el.x, el.y - 7); }); }); g.restore(); } }] });
	}

	kill(id) { if (this.charts[id]) { this.charts[id].destroy(); delete this.charts[id]; } }

	css() {
		if ($("#pmd-sg-css").length) return;
		$(`<style id="pmd-sg-css">
		.pmd.sg .logo{background:linear-gradient(135deg,#059669,#0d9488)}
		.pmd.sg .sgf{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}.pmd.sg .sgp{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:12px;padding-top:12px;border-top:1px solid var(--line)}.pmd.sg .sgp .pbtn{margin:0}
		.pmd.sg .pp.on{background:#059669;border-color:#059669}.pmd.sg .pp{text-transform:none;padding:6px 12px}
		.pmd.sg .sgbar{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:6px}.pmd.sg .sgpre{display:flex;gap:8px}
		.pmd.sg .sgg{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:18px}
		.pmd.sg .sgc{background:var(--card);border:1px solid var(--line);border-top:4px solid var(--c);border-radius:14px;padding:16px 18px;box-shadow:0 1px 3px rgba(15,23,42,.04);min-width:0}
		.pmd.sg .sgh{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;padding-bottom:10px;border-bottom:1px solid var(--line)}.pmd.sg .sgh h4{font-size:16px;margin:0 0 3px}
		.pmd.sg .sgavg{color:#fff;font-size:11px;font-weight:700;border-radius:99px;padding:4px 11px;white-space:nowrap}
		.pmd.sg .axs{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:10px 0;padding:8px 10px;background:var(--soft);border:1px solid var(--line);border-radius:8px;font-size:11px}
		.pmd.sg .axm{border:0;background:var(--line);color:var(--ink);border-radius:5px;padding:2px 8px;font-size:10px;font-weight:700;cursor:pointer}
		.pmd.sg .axv{margin-left:auto;display:flex;gap:6px}.pmd.sg .axi{width:78px;height:26px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--ink);font-size:11px;padding:0 6px}.pmd.sg .axi:disabled{opacity:.45}
		.pmd.sg .sgcv{height:260px}.pmd.sg .sgno{height:150px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;color:var(--mut);font-size:12px}.pmd.sg .sgno b{color:var(--ink);font-size:13px}
		@media(max-width:1000px){.pmd.sg .sgg,.pmd.sg .sgf{grid-template-columns:1fr}}
		</style>`).appendTo("head");
	}
}