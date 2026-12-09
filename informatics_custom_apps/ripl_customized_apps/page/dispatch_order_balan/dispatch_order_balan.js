const DOB_API = 'informatics_custom_apps.ripl_customized_apps.page.dispatch_order_balan.dispatch_order_balan';
const DOB_UNASSIGNED = '__unassigned__';

frappe.pages['dispatch-order-balan'].on_page_load = function (wrapper) {
	const page = frappe.ui.make_app_page({
		parent: wrapper,
		title: 'Dispatch Order Balance',
		single_column: true,
	});
	new DispatchOrderBalancePage(page);
};

class DispatchOrderBalancePage {
	constructor(page) {
		this.page       = page;
		this.data       = null;
		this._timer     = null;
		this._stimer    = null;
		this._req       = 0;       // dispatch data request token
		this._sreq      = 0;       // stock summary request token
		this._last_key  = null;    // last filter set sent (dedupes refreshes)
		this.view_mode  = 'quarter';
		this.show_zero  = true;
		this.active_key = null;
		this.selected_quarter  = null;      // quarter KEY (quarter name inside the selected supply year)
		this.expanded_quarters = new Set(); // quarter KEYS
		this.by_q = {};                     // rows grouped by quarter key

		this._inject_styles();
		this._build_layout();
		this._build_filters();
		this._build_menu();
		this.refresh();
	}

	_inject_styles() {
		if ($('#dob3-style').length) return;
		$(`<style id="dob3-style">
		.dob3-wrap * { font-family: 'Inter', system-ui, sans-serif; box-sizing: border-box; }
		.dob3-wrap { padding: 16px 20px 60px; background: #F2F5FA; min-height: 100vh; }

		.dob3-fb {
			background: #fff; border: 1px solid #DDE3EE; border-radius: 10px;
			padding: 14px 18px; margin-bottom: 18px;
			display: flex; flex-wrap: wrap; align-items: flex-end; gap: 10px 14px;
			box-shadow: 0 1px 6px rgba(15,27,60,.05);
		}
		.dob3-fi { display: flex; flex-direction: column; min-width: 130px; max-width: 185px; flex: 1 1 130px; }
		.dob3-fi > label {
			font-size: 10px; font-weight: 700; letter-spacing: .7px;
			text-transform: uppercase; color: #8796A8; margin-bottom: 4px; display: block;
		}
		.dob3-fi .form-control, .dob3-fi .input-with-feedback {
			height: 32px !important; font-size: 13px !important; padding: 3px 9px !important;
			border-radius: 6px !important; border: 1.5px solid #DDE3EE !important; background: #F8FAFD !important;
		}
		.dob3-fi .form-control:focus, .dob3-fi .input-with-feedback:focus {
			border-color: #3B6FE0 !important; box-shadow: 0 0 0 3px rgba(59,111,224,.1) !important;
			background: #fff !important; outline: none !important;
		}
		.dob3-fi .link-btn { display: none !important; }
		.dob3-fi-sy .form-control, .dob3-fi-sy .input-with-feedback { border-color: #3B6FE0 !important; font-weight: 600 !important; }

		.dob3-mode { display: inline-flex; border: 1.5px solid #DDE3EE; border-radius: 7px; overflow: hidden; }
		.dob3-mode button {
			height: 32px; padding: 0 13px; font-size: 12px; font-weight: 600;
			border: none; cursor: pointer; background: #F8FAFD; color: #6B7A8D; white-space: nowrap;
		}
		.dob3-mode button + button { border-left: 1.5px solid #DDE3EE; }
		.dob3-mode button.dob3-active { background: #3B6FE0; color: #fff; }

		.dob3-qpills { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
		.dob3-qpill {
			height: 28px; padding: 0 12px; border-radius: 20px; border: 1.5px solid #C8D4E4;
			background: #F0F4FA; color: #4A6080; font-size: 11.5px; font-weight: 600;
			cursor: pointer; transition: all .12s; white-space: nowrap;
		}
		.dob3-qpill:hover { border-color: #7AAAE0; background: #E6EEFA; color: #2050A0; }
		.dob3-qpill.dob3-active { background: #1B3D6E; border-color: #1B3D6E; color: #C8DEFF; }
		.dob3-qpill-all { background: #3B6FE0; border-color: #3B6FE0; color: #fff; }
		.dob3-qpill-all:hover { background: #2A5FD8; }

		.dob3-toggle { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; user-select: none; }
		.dob3-toggle input { position: absolute; opacity: 0; width: 0; height: 0; }
		.dob3-track {
			position: relative; width: 32px; height: 18px; background: #DDE3EE;
			border-radius: 18px; flex-shrink: 0; transition: background .13s;
		}
		.dob3-thumb {
			position: absolute; top: 2px; left: 2px; width: 14px; height: 14px;
			background: #fff; border-radius: 50%; box-shadow: 0 1px 3px rgba(0,0,0,.2); transition: transform .13s;
		}
		.dob3-toggle input:checked + .dob3-track { background: #3B6FE0; }
		.dob3-toggle input:checked + .dob3-track .dob3-thumb { transform: translateX(14px); }
		.dob3-toggle-lbl { font-size: 10px; font-weight: 700; letter-spacing: .7px; text-transform: uppercase; color: #8796A8; }

		.dob3-btn { height: 32px; padding: 0 16px; font-size: 12.5px; font-weight: 600; border-radius: 6px; border: none; cursor: pointer; transition: all .12s; }
		.dob3-btn-primary { background: #3B6FE0; color: #fff; box-shadow: 0 1px 6px rgba(59,111,224,.3); }
		.dob3-btn-primary:hover { background: #2A5FD8; transform: translateY(-1px); }
		.dob3-btn-default { background: #fff; color: #4A5568; border: 1.5px solid #DDE3EE; }
		.dob3-btn-default:hover { background: #F4F7FB; }

		.dob3-sec {
			font-size: 10.5px; font-weight: 700; letter-spacing: .8px; text-transform: uppercase;
			color: #8796A8; display: flex; align-items: center; gap: 10px; margin: 20px 0 10px;
		}
		.dob3-sec::after { content: ''; flex: 1; height: 1px; background: linear-gradient(90deg, #DDE3EE 0%, transparent 100%); }

		.dob3-card {
			background: #fff; border: 2px solid #d5dde5; border-radius: 14px; padding: 18px;
			box-shadow: 0 3px 10px rgba(31,39,46,.06); margin-bottom: 18px; overflow-x: auto;
		}
		.dob3-card-title {
			font-size: 15px; font-weight: 700; margin-bottom: 12px; color: #24313b;
			display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
		}
		.dob3-badge { font-size: 11px; padding: 3px 10px; border-radius: 30px; font-weight: 600; white-space: nowrap; }
		.dob3-badge-hint { background:#e6f0ff; color:#1d4f9e; border:1px solid #b9d2f5; }
		.dob3-badge-sort { background:#fdf5dc; color:#75621a; border:1px solid #eadfa6; margin-left:auto; }

		.dob3-table-wrap { overflow-x: auto; border-radius: 10px; border: 2px solid #aab8c3; }
		.dob3-sumtbl { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 13.5px; min-width: 460px; }
		.dob3-sumtbl th, .dob3-sumtbl td {
			padding: 9px 14px; border-right: 1px solid #d0dbe4; border-bottom: 1px solid #dde5ec;
			text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums;
		}
		.dob3-sumtbl th:last-child, .dob3-sumtbl td:last-child { border-right: none; }
		.dob3-sumtbl th {
			background: #e8eef4; color: #36474f; font-weight: 700; border-bottom: 2px solid #aab8c3;
			font-size: 10.5px; letter-spacing: .3px; text-transform: uppercase;
		}
		.dob3-rowlabel {
			text-align: left !important; min-width: 220px; font-weight: 700; color: #1f2b34;
			background: #f5f7fa !important; border-right: 3px solid #8fa8bb !important;
			position: sticky; left: 0; z-index: 2;
		}
		.dob3-rowlabel .dob3-sub { font-size: 11px; font-weight: 500; color: #697884; margin-top: 2px; white-space: normal; }
		.dob3-col-ord  { background-color:#f0f7ff; border-left:3px solid #b3d4f0 !important; }
		.dob3-col-supt { background-color:#f0fff5; border-left:3px solid #9ed8b8 !important; }
		.dob3-col-pend { background-color:#fff8f0; border-left:3px solid #e8bb95 !important; }
		th.dob3-col-ord  { background-color:#ddeeff !important; border-left:3px solid #6aace8 !important; }
		th.dob3-col-supt { background-color:#d8f5e4 !important; border-left:3px solid #5dc483 !important; }
		th.dob3-col-pend { background-color:#ffebd9 !important; border-left:3px solid #e09055 !important; }
		.dob3-col-alloc { background-color:#f7f2ff; border-left:3px solid #cdb9ee !important; }
		th.dob3-col-alloc { background-color:#eadcff !important; border-left:3px solid #9b6ae0 !important; }
		.dob3-val-pend-pos  { color:#C0392B; font-weight:700; }
		.dob3-val-pend-neg  { color:#D35400; font-weight:700; }
		.dob3-val-pend-zero { color:#27AE60; }

		.dob3-sumrow { cursor: pointer; transition: background .15s; }
		.dob3-sumrow:hover td:not(.dob3-rowlabel) { filter: brightness(0.96); }
		.dob3-sumrow:hover td.dob3-rowlabel { background: #eef2f6 !important; }
		.dob3-sumrow-active td { border-top: 2px solid #2b7ad4 !important; border-bottom: 2px solid #2b7ad4 !important; }
		.dob3-sumrow-active td.dob3-rowlabel { color:#2367b1; background:#eaf2fc !important; }
		.dob3-chev { float:right; color:#93a4b0; font-weight:800; margin-left:8px; transition: transform .18s; }
		.dob3-sumrow-active .dob3-chev { transform: rotate(90deg); color:#2367b1; }
		.dob3-totalrow td { background: #d8e5ef !important; font-weight: 800 !important; border-top: 3px solid #7a9bb5 !important; }
		.dob3-totalrow td.dob3-rowlabel { background:#cddce8 !important; }

		.dob3-panel { border-left: 6px solid #3B6FE0; }
		.dob3-subrow { cursor: pointer; }
		.dob3-subrow:hover td:not(.dob3-rowlabel) { background-color: rgba(43,122,212,.08) !important; filter:none; }
		.dob3-subrow:hover td.dob3-rowlabel { background-color:#e3edf9 !important; }

		.dob3-qblock {
			background: #fff; border: 2px solid #d5dde5; border-radius: 12px;
			box-shadow: 0 3px 10px rgba(31,39,46,.06); margin-bottom: 18px; overflow: hidden;
		}
		.dob3-qhdr {
			display: flex; align-items: center; gap: 10px;
			background: #1B3D6E; color: #C8DEFF;
			padding: 11px 18px; font-size: 13px; font-weight: 700;
			cursor: pointer; user-select: none;
		}
		.dob3-qhdr:hover { background: #234b85; }
		.dob3-qhdr .dob3-qchev {
			display: inline-block; font-size: 14px; font-weight: 800;
			transition: transform .15s; color:#C8DEFF; flex-shrink:0;
		}
		.dob3-qhdr.dob3-qhdr-open .dob3-qchev { transform: rotate(90deg); }
		.dob3-qhdr .dob3-qhdr-right { margin-left: auto; display:flex; gap:6px; align-items:center; }
		.dob3-qhdr .dob3-badge { font-size:10.5px; }
		.dob3-itemrow { cursor: pointer; transition: background .12s; }
		.dob3-itemrow:hover td:not(.dob3-rowlabel) { filter: brightness(0.95); }
		.dob3-itemrow:hover td.dob3-rowlabel { background:#eef5f0 !important; }
		.dob3-itemrow-active td { border-top: 2px solid #27AE60 !important; border-bottom: 2px solid #27AE60 !important; }
		.dob3-itemrow-active td.dob3-rowlabel { color:#1a7a48; background:#eafaf2 !important; }
		.dob3-custpanel { border-left: 5px solid #27AE60; background:#f8fdf9; }
		.dob3-custpanel .dob3-sumtbl { font-size:13px; }
		.dob3-custrow { cursor: pointer; }
		.dob3-custrow:hover td:not(.dob3-rowlabel) { background-color:rgba(39,174,96,.1) !important; filter:none; }
		.dob3-custrow:hover td.dob3-rowlabel { background-color:#ddf5e8 !important; }
		.dob3-custpanel .dob3-rowlabel { background:#f0faf4 !important; }

		.dob3-tbl { width: 100%; border-collapse: collapse; font-size: 12.5px; min-width: 600px; }
		.dob3-tbl th {
			background: #EEF2FA; color: #3A4A60; font-weight: 700; font-size: 10px;
			letter-spacing: .4px; text-transform: uppercase; padding: 7px 10px;
			border: 1px solid #E0E7F0; text-align: right; white-space: nowrap;
		}
		.dob3-tbl th:first-child, .dob3-tbl th.tl { text-align: left; }
		.dob3-tbl td { padding: 7px 10px; border: 1px solid #EBF0F8; font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; vertical-align: middle; }
		.dob3-tbl td.tl { text-align: left; }
		.dob3-tbl tr:hover td { background: #F2F6FF; }
		.dob3-tbl tr.dob3-total td { background: #EEF2FA; font-weight: 700; border-top: 2px solid #C8D4E4; }
		.cv-pend-pos  { color: #C0392B; font-weight: 700; background: #FFF0F0; }
		.cv-pend-neg  { color: #D35400; font-weight: 700; background: #FFF6EE; }
		.cv-pend-zero { color: #27AE60; }
		.cv-sup       { color: #2055A0; background: #EBF3FF; }

		.dob3-item-dialog .modal-body { padding: 0 !important; max-height: 80vh !important; overflow: auto !important; }
		.dob3-item-dialog .table-responsive { max-height: 78vh !important; overflow: auto !important; }
		.dob3-item-dialog .modal-dialog { width: 96vw !important; max-width: 1200px !important; margin: 10px auto !important; }
		.dob3-item-dialog .dob3-tbl thead th { position: sticky !important; top: 0; z-index: 10; }
		.dob3-item-dialog .dob3-dialog-pad { padding: 16px 18px 18px; }

		.dob3-summary { max-width: 560px; transition: opacity .15s; }
		.dob3-sum-tbl { width: 100%; border-collapse: collapse; font-size: 13px; }
		.dob3-sum-tbl th {
			background: #EEF2FA; color: #3A4A60; font-weight: 700; font-size: 10px;
			letter-spacing: .4px; text-transform: uppercase; padding: 8px 12px; border: 1px solid #E0E7F0; text-align: right;
		}
		.dob3-sum-tbl th:first-child { text-align: left; }
		.dob3-sum-tbl td { padding: 8px 12px; border: 1px solid #EBF0F8; text-align: right; font-variant-numeric: tabular-nums; }
		.dob3-sum-tbl td:first-child { text-align: left; font-weight: 500; }
		.dob3-sum-tbl tr.dob3-total td { background: #EEF2FA; font-weight: 700; border-top: 2px solid #C8D4E4; }
		.cv-bal-neg  { color: #C0392B; font-weight: 700; background: #FFF0F0; }
		.cv-bal-pos  { color: #1E8449; font-weight: 700; background: #EDFAF2; }
		.cv-bal-zero { color: #9AA3AF; }

		.dob3-skel {
			background: linear-gradient(90deg,#EEF2FA 25%,#DDE6F2 50%,#EEF2FA 75%);
			background-size: 200% 100%; animation: dob3-shimmer 1.3s infinite;
			height: 18px; border-radius: 6px; margin: 10px 0;
		}
		@keyframes dob3-shimmer { 0%{background-position:200% 0} 100%{background-position:-200% 0} }
		.dob3-empty { text-align: center; padding: 44px 20px; color: #8796A8; font-size: 15px; }
		.dob3-empty i { font-size: 28px; margin-bottom: 8px; display: block; opacity: .4; }
		</style>`).appendTo('head');
	}

	_build_layout() {
		this.page.body.empty();
		this.$w        = $(`<div class="dob3-wrap"></div>`).appendTo(this.page.body);
		this.$fb       = $(`<div class="dob3-fb"></div>`).appendTo(this.$w);
		this.$sec_main = $(`<div class="dob3-sec">Dispatch Balance — By Quarter</div>`).appendTo(this.$w);
		this.$main     = $(`<div></div>`).appendTo(this.$w);
		this.$sec_sum  = $(`<div class="dob3-sec" style="margin-top:26px;"></div>`).appendTo(this.$w);
		this.$summary  = $(`<div class="dob3-summary"></div>`).appendTo(this.$w);
	}

	_build_filters() {
		const fi = (label, flex_override, extra_cls) => {
			const $d = $(`<div class="dob3-fi ${extra_cls || ''}"></div>`);
			if (flex_override) $d.css(flex_override);
			$(`<label>${label}</label>`).appendTo($d);
			const $inner = $(`<div></div>`).appendTo($d);
			$d.appendTo(this.$fb);
			return $inner;
		};

		// Dispatch data is driven by the Ethanol Supply Year (blank = current / latest year)
		this.f_supply_year = frappe.ui.form.make_control({
			parent: fi('Ethanol Supply Year', { maxWidth: '230px' }, 'dob3-fi-sy')[0],
			df: { fieldname:'dob_sy', fieldtype:'Link', options:'Ethanol Supply Year', only_select:1,
				  onchange: () => { this.selected_quarter = null; this.active_key = null; this._sched(); } },
			render_input: true,
		});

		this.f_company = frappe.ui.form.make_control({
			parent: fi('Company')[0],
			df: { fieldname:'dob_co', fieldtype:'Link', options:'Company', only_select:1,
				  onchange: () => { this.f_plant.set_value(''); this._sched(); } },
			render_input: true,
		});

		this.f_plant = frappe.ui.form.make_control({
			parent: fi('Plant')[0],
			df: { fieldname:'dob_plant', fieldtype:'Link', options:'Branch', only_select:1,
				  get_query: () => { const co = this.f_company.get_value(); return co ? { filters:{ company:co } } : {}; },
				  onchange: () => this._sched() },
			render_input: true,
		});

		this.f_customer = frappe.ui.form.make_control({
			parent: fi('Customer')[0],
			df: { fieldname:'dob_cust', fieldtype:'Link', options:'Customer', onchange: () => this._sched() },
			render_input: true,
		});

		this.f_item = frappe.ui.form.make_control({
			parent: fi('Item')[0],
			df: { fieldname:'dob_item', fieldtype:'Link', options:'Item', onchange: () => this._sched() },
			render_input: true,
		});

		this.f_pono = frappe.ui.form.make_control({
			parent: fi('P.O. No')[0],
			df: { fieldname:'dob_pono', fieldtype:'Data', onchange: () => this._sched() },
			render_input: true,
		});
		this.f_pono.$input.on('input', () => this._sched());

		// "As on date" now only drives the Stock & Dispatch summary
		this.f_date = frappe.ui.form.make_control({
			parent: fi('Stock As on Date')[0],
			df: { fieldname:'dob_date', fieldtype:'Date', onchange: () => this._sched_stock() },
			render_input: true,
		});
		this.f_date.set_value(frappe.datetime.get_today());

		const $mode_wrap = fi('View Mode', { flex:'0 0 auto', minWidth:'auto' });
		const $mode = $(`<div class="dob3-mode"></div>`).appendTo($mode_wrap);
		this.$btn_qtr  = $(`<button class="dob3-active">By Quarter</button>`).appendTo($mode);
		this.$btn_item = $(`<button>By Item</button>`).appendTo($mode);
		this.$btn_qtr.on('click',  () => this._set_mode('quarter'));
		this.$btn_item.on('click', () => this._set_mode('item'));

		const $tog_wrap = fi('Options', { flex:'0 0 auto', minWidth:'auto' });
		$(`<label class="dob3-toggle">
			<input type="checkbox" checked/>
			<span class="dob3-track"><span class="dob3-thumb"></span></span>
			<span class="dob3-toggle-lbl">Show Zero Pending</span>
		</label>`).appendTo($tog_wrap).find('input').on('change', (e) => {
			this.show_zero = $(e.target).is(':checked');
			this._render_main();
		});

		const $acts = $(`<div style="display:flex;gap:8px;"></div>`).appendTo(
			fi('&nbsp;', { flex:'0 0 auto', minWidth:'auto' })
		);
		$(`<button class="dob3-btn dob3-btn-primary"><i class="fa fa-refresh"></i> Refresh</button>`)
			.appendTo($acts).on('click', () => this.refresh());
		$(`<button class="dob3-btn dob3-btn-default">Clear</button>`)
			.appendTo($acts).on('click', () => this._clear());

		this.$qpill_row = $(`
			<div style="width:100%;padding-top:6px;border-top:1px solid #EEF2F7;margin-top:2px;">
				<div style="font-size:10px;font-weight:700;letter-spacing:.6px;text-transform:uppercase;color:#8796A8;margin-bottom:6px;">Filter Quarter</div>
				<div class="dob3-qpills"></div>
			</div>`).appendTo(this.$fb).hide();
		this.$qpills = this.$qpill_row.find('.dob3-qpills');
	}

	_build_quarter_pills(quarters) {
		if (this.selected_quarter && !(quarters || []).some(q => q.key === this.selected_quarter)) {
			this.selected_quarter = null;
		}
		this.$qpills.empty();
		if (!quarters || !quarters.length) { this.$qpill_row.hide(); return; }
		const $all = $(`<button class="dob3-qpill dob3-qpill-all${this.selected_quarter ? '' : ' dob3-active'}">All Quarters</button>`)
			.appendTo(this.$qpills).on('click', () => {
				this.selected_quarter = null;
				this.$qpills.find('.dob3-qpill').removeClass('dob3-active');
				$all.addClass('dob3-active');
				this._render_main();
			});
		for (const q of quarters) {
			const $p = $(`<button class="dob3-qpill${this.selected_quarter === q.key ? ' dob3-active' : ''}">${_esc(q.quarter)}</button>`)
				.appendTo(this.$qpills).on('click', () => {
					this.selected_quarter = q.key;
					this.expanded_quarters.add(q.key);
					this.$qpills.find('.dob3-qpill').removeClass('dob3-active');
					$p.addClass('dob3-active');
					this._render_main();
				});
		}
		this.$qpill_row.show();
	}

	_set_mode(mode) {
		this.view_mode = mode;
		this.active_key = null;
		this.$btn_qtr.toggleClass('dob3-active',  mode === 'quarter');
		this.$btn_item.toggleClass('dob3-active', mode === 'item');
		const sy = this.data && this.data.supply_year ? ` · ${_esc(this.data.supply_year)}` : '';
		this.$sec_main.html(
			(mode === 'quarter' ? 'Dispatch Balance — By Quarter' : 'Dispatch Balance — By Item') +
			`<span style="font-weight:500;font-size:11px;color:#8796A8;text-transform:none;letter-spacing:0;">${sy}</span>`
		);
		this._render_main();
	}

	// ---- filters / scheduling -------------------------------------------------
	// The key covers everything that changes the dispatch data (NOT the stock date),
	// so a stray onchange that does not alter the filters never triggers a reload.
	_dispatch_filters() {
		return {
			supply_year: this.f_supply_year.get_value() || '',
			company:     this.f_company.get_value()     || '',
			plant:       this.f_plant.get_value()       || '',
			customer:    this.f_customer.get_value()    || '',
			item_code:   this.f_item.get_value()        || '',
			po_no:       this.f_pono.get_value()        || '',
		};
	}

	_fkey(f) { return JSON.stringify(f); }

	_get_filters() {
		return Object.assign(this._dispatch_filters(), {
			date: this.f_date.get_value() || frappe.datetime.get_today(),
		});
	}

	_sched() {
		clearTimeout(this._timer);
		this._timer = setTimeout(() => {
			if (this._fkey(this._dispatch_filters()) !== this._last_key) this.refresh();
		}, 400);
	}

	_sched_stock() {
		clearTimeout(this._stimer);
		this._stimer = setTimeout(() => this.refresh_stock(), 300);
	}

	_clear() {
		this.f_date.set_value(frappe.datetime.get_today());
		[this.f_supply_year, this.f_company, this.f_plant, this.f_customer, this.f_item, this.f_pono]
			.forEach(f => f.set_value(''));
		this.show_zero = true;
		this.$fb.find('input[type=checkbox]').prop('checked', true);
		this.selected_quarter = null;
		clearTimeout(this._timer);
		this.refresh();
	}

	_build_menu() {
		this.page.add_menu_item('Export Excel', () => this._export_excel());
		this.page.add_menu_item('Export PDF',   () => this._export_pdf());
	}

	// ---- data loading ---------------------------------------------------------
	refresh() {
		clearTimeout(this._timer);
		this._show_skeleton();
		const req = ++this._req;
		++this._sreq;                       // drop any in-flight stock-only request
		const f = this._get_filters();
		this._last_key = this._fkey(this._dispatch_filters());
		this._loaded  = f;

		frappe.call({
			method: `${DOB_API}.get_page_data`,
			args:   { filters: f },
			callback: (r) => {
				if (req !== this._req) return;
				this.data = r.message || {};
					this._loaded = Object.assign({}, f, { supply_year: f.supply_year || this.data.supply_year || '' });
				this.active_key = null;
				this._index_rows();

				// blank supply year -> server picked the current one; show it and
				// remember it so this does not trigger another reload
				if (this.data.supply_year && !f.supply_year) {
					this._last_key = this._fkey(Object.assign({}, this._dispatch_filters(), {
						supply_year: this.data.supply_year,
					}));
					this.f_supply_year.set_value(this.data.supply_year);
				}

				const quarters = this.data.quarters || [];
				this.expanded_quarters = new Set(this._default_expanded(quarters));

				this._build_quarter_pills(quarters);
				this._set_mode(this.view_mode);
				this._render_summary(this.data.stock_summary);
			},
			error: () => {
				if (req !== this._req) return;
				this.$main.html(`<div class="dob3-empty"><i class="fa fa-exclamation-triangle"></i>Failed to load data.</div>`);
			},
		});
	}

	// Only the stock date changed: reload just the Stock & Dispatch summary
	refresh_stock() {
		if (!this.data) return;
		const codes = (this.data.items || []).filter(i => !i.disabled).map(i => i.item_code);
		const req = ++this._sreq;
		this.$summary.css('opacity', .5);
		frappe.call({
			method: `${DOB_API}.get_stock_summary`,
			args:   { filters: this._get_filters(), item_codes: codes },
			callback: (r) => {
				if (req !== this._sreq) return;
				this.$summary.css('opacity', 1);
				this.data.stock_summary = r.message || { as_on: this.f_date.get_value(), rows: [] };
				this._render_summary(this.data.stock_summary);
			},
			error: () => { if (req === this._sreq) this.$summary.css('opacity', 1); },
		});
	}

	_index_rows() {
		this.by_q = _group(this.data.rows || [], r => r.quarter_key);
	}

	// open the quarter containing today, else the latest quarter that has rows
	_default_expanded(quarters) {
		if (!quarters.length) return [];
		const today = frappe.datetime.get_today();
		const cur = quarters.find(q => q.start_date && q.start_date <= today && today <= q.end_date);
		if (cur) return [cur.key];
		const with_rows = quarters.filter(q => (this.by_q[q.key] || []).length);
		return [(with_rows.length ? with_rows : quarters).slice(-1)[0].key];
	}

	_show_skeleton() {
		const sk = () => `<div class="dob3-skel" style="width:${55+(Math.random()*38|0)}%"></div>`;
		this.$main.html(`<div>${sk()}${sk()}${sk()}</div>`);
		this.$summary.empty(); this.$sec_sum.text('');
	}

	// ---- rendering ------------------------------------------------------------
	_th(first_label, with_alloc) {
		return `<tr>
			<th class="dob3-rowlabel" style="text-align:left;background:#e8eef4 !important;border-right:3px solid #8fa8bb !important;">${first_label}</th>
			${with_alloc ? '<th class="dob3-col-alloc">Allocated (KLR)</th>' : ''}
			<th class="dob3-col-ord">Ordered</th>
			<th class="dob3-col-supt">Supplied</th>
			<th class="dob3-col-pend">Pending</th>
		</tr>`;
	}

	_alloc_for(item_code, keys) {
		const a = (this.data.allocations || {})[item_code];
		if (!a) return null;
		return keys.reduce((sum, k) => sum + (a[k] || 0), 0);
	}

	_render_main() {
		if (!this.data || !this.data.rows) return;
		if (!(this.data.quarters || []).length) {
			this.$main.html(`<div class="dob3-empty"><i class="fa fa-inbox"></i>No quarters configured for the selected Ethanol Supply Year.</div>`);
			return;
		}
		if (!this.data.rows.length) {
			this.$main.html(`<div class="dob3-empty"><i class="fa fa-inbox"></i>No dispatch orders found for this supply year.</div>`);
			return;
		}
		if (this.view_mode === 'quarter') this._render_quarter_mode();
		else this._render_item_mode();
	}

	_visible_quarters() {
		const quarters = this.data.quarters || [];
		return this.selected_quarter
			? quarters.filter(q => q.key === this.selected_quarter)
			: quarters;
	}

	// rows after the quarter pill filter (used by item mode and exports)
	_scoped_rows() {
		const rows = this.data.rows || [];
		return this.selected_quarter ? (this.by_q[this.selected_quarter] || []) : rows;
	}

	_render_quarter_mode() {
		const $wrap = $(`<div></div>`);
		for (const q of this._visible_quarters()) {
			const q_rows = this.by_q[q.key] || [];
			if (!this.show_zero && _agg(q_rows).pending <= 0) continue;
			this._render_quarter_block($wrap, q, q_rows);
		}
		if (!$wrap.children().length) {
			$wrap.html(`<div class="dob3-empty"><i class="fa fa-inbox"></i>No pending balance.</div>`);
		}
		this.$main.empty().append($wrap);
	}

	_render_quarter_block($wrap, q, q_rows) {
		const agg = _agg(q_rows);
		const expanded = this.expanded_quarters.has(q.key);
		const $block = $(`<div class="dob3-qblock"></div>`).appendTo($wrap);
		const dates = q.start_date ? `${q.start_date} → ${q.end_date}` : '';

		const $hdr = $(`<div class="dob3-qhdr${expanded ? ' dob3-qhdr-open' : ''}">
			<span class="dob3-qchev">›</span>
			<i class="fa fa-calendar" style="opacity:.7;"></i>
			<span>${_esc(q.quarter)}${q.supply_year ? ` <span style="font-weight:500;opacity:.7;">· ${_esc(q.supply_year)}</span>` : ''}</span>
			<span style="font-size:11px;opacity:.7;">${dates}</span>
			<div class="dob3-qhdr-right">
				<span class="dob3-badge dob3-badge-hint">Ordered: ${_n(agg.order)}</span>
				<span class="dob3-badge dob3-badge-sort">Supplied: ${_n(agg.supplied)}</span>
				<span class="dob3-badge" style="background:#fff0f0;color:#a02020;border:1px solid #f0b4b4;">Pending: ${_n(agg.pending)}</span>
			</div>
		</div>`).appendTo($block);

		$hdr.on('click', () => {
			if (this.expanded_quarters.has(q.key)) this.expanded_quarters.delete(q.key);
			else this.expanded_quarters.add(q.key);
			this._render_main();
		});

		if (!expanded) return;

		const visible_items = this._items_for_quarter(q, q_rows);

		if (!visible_items.length) {
			$(`<div class="dob3-empty" style="padding:18px;"><i class="fa fa-inbox"></i>No items.</div>`).appendTo($block);
			return;
		}

		const $tbl_wrap = $(`<div class="dob3-table-wrap" style="border-radius:0;border:none;border-top:2px solid #aab8c3;"></div>`).appendTo($block);
		const $tbody = $(`<table class="dob3-sumtbl"><thead>${this._th('Item', true)}</thead><tbody></tbody></table>`).appendTo($tbl_wrap).find('tbody');

		let alloc_total = 0, has_alloc = false;
		visible_items.forEach(e => {
			const a = e.agg;
			const composite_key = q.key + '|||' + e.key;
			const alloc = this._alloc_for(e.key, [q.key]);
			alloc_total += alloc || 0;
			has_alloc = has_alloc || alloc != null;
			const is_active = this.active_key === composite_key;

			const $row = $(`<tr class="dob3-itemrow${is_active ? ' dob3-itemrow-active' : ''}">
				<td class="dob3-rowlabel">
					${_esc(e.label)}
					<div class="dob3-sub">${_esc(e.key)}</div>
					<span class="dob3-chev">›</span>
				</td>
				<td class="dob3-col-alloc">${_kl(alloc)}</td>
				<td class="dob3-col-ord">${_n(a.order)}</td>
				<td class="dob3-col-supt">${_n(a.supplied)}</td>
				<td class="dob3-col-pend ${_pend_cls(a.pending)}">${_n(a.pending)}</td>
			</tr>`).appendTo($tbody);

			if (is_active) {
				const $panel_row = $(`<tr><td colspan="5" style="padding:0;border-top:none;"></td></tr>`).appendTo($tbody);
				this._render_customer_panel($panel_row.find('td'), e.rows, e.label);
			}

			$row.on('click', () => {
				this.active_key = (this.active_key === composite_key) ? null : composite_key;
				this._render_main();
			});
		});

		const ta = _agg(visible_items.flatMap(e => e.rows));
		$(`<tr class="dob3-totalrow">
			<td class="dob3-rowlabel">Total</td>
			<td class="dob3-col-alloc">${has_alloc ? _n(alloc_total) : '—'}</td>
			<td class="dob3-col-ord">${_n(ta.order)}</td>
			<td class="dob3-col-supt">${_n(ta.supplied)}</td>
			<td class="dob3-col-pend ${_pend_cls(ta.pending)}">${_n(ta.pending)}</td>
		</tr>`).appendTo($tbody);
	}

	// items shown inside one quarter block (also used by the exports)
	_items_for_quarter(q, q_rows) {
		const item_entries = Object.entries(_group(q_rows, r => r.item_code)).map(([ic, i_rows]) => ({
			key: ic, label: i_rows[0].item_name || ic, rows: i_rows, agg: _agg(i_rows),
		}));
		const present = new Set(item_entries.map(e => e.key));
		(this.data.items || []).forEach(it => {
			if (present.has(it.item_code)) return;
			if (this._alloc_for(it.item_code, [q.key])) {
				item_entries.push({ key: it.item_code, label: it.item_name || it.item_code, rows: [], agg: _agg([]) });
			}
		});
		return this.show_zero ? item_entries : item_entries.filter(e => e.agg.pending > 0);
	}

	_render_customer_panel($container, item_rows, item_label) {
		const cust_entries = Object.entries(_group(item_rows, r => r.customer_name)).map(([cust, c_rows]) => ({
			key: cust, label: cust, rows: c_rows, agg: _agg(c_rows),
		}));
		const visible = this.show_zero ? cust_entries : cust_entries.filter(e => e.agg.pending > 0);

		const $card = $(`<div class="dob3-card dob3-custpanel" style="margin:0;border-radius:0;box-shadow:none;border-left:5px solid #27AE60;border-right:none;border-bottom:none;"></div>`).appendTo($container);

		if (!visible.length) {
			$card.html(`<div class="dob3-empty" style="padding:14px;"><i class="fa fa-inbox"></i>No customers.</div>`);
			return;
		}

		$(`<div style="padding:12px 16px 4px;">
			<div class="dob3-card-title" style="font-size:13px;margin-bottom:8px;">
				<i class="fa fa-users" style="color:#27AE60;"></i>
				Customer Wise — ${_esc(item_label)}
				<span class="dob3-badge dob3-badge-hint" style="font-size:10px;">Click customer for PO detail</span>
			</div>
		</div>`).appendTo($card);

		const $tbl_wrap = $(`<div class="dob3-table-wrap" style="margin:0 16px 14px;"></div>`).appendTo($card);
		const $tbody = $(`<table class="dob3-sumtbl"><thead>${this._th('Customer')}</thead><tbody></tbody></table>`)
			.appendTo($tbl_wrap).find('tbody');

		visible.forEach(e => {
			const a = e.agg;
			$(`<tr class="dob3-custrow">
				<td class="dob3-rowlabel">${_esc(e.label)}<span class="dob3-chev">›</span></td>
				<td class="dob3-col-ord">${_n(a.order)}</td>
				<td class="dob3-col-supt">${_n(a.supplied)}</td>
				<td class="dob3-col-pend ${_pend_cls(a.pending)}">${_n(a.pending)}</td>
			</tr>`).appendTo($tbody).on('click', () => {
				this._open_customer_po_dialog(item_label, e.label, e.rows);
			});
		});

		const ta = _agg(visible.flatMap(e => e.rows));
		$(`<tr class="dob3-totalrow">
			<td class="dob3-rowlabel">Total</td>
			<td class="dob3-col-ord">${_n(ta.order)}</td>
			<td class="dob3-col-supt">${_n(ta.supplied)}</td>
			<td class="dob3-col-pend ${_pend_cls(ta.pending)}">${_n(ta.pending)}</td>
		</tr>`).appendTo($tbody);
	}

	_render_item_mode() {
		const item_entries = Object.entries(_group(this._scoped_rows(), r => r.item_code)).map(([ic, i_rows]) => ({
			key: ic, label: i_rows[0].item_name || ic, sub: ic, rows: i_rows, agg: _agg(i_rows),
		}));
		const visible = this.show_zero ? item_entries : item_entries.filter(e => e.agg.pending > 0);

		const $wrap = $(`<div></div>`);
		if (!visible.length) {
			$wrap.html(`<div class="dob3-empty"><i class="fa fa-inbox"></i>No pending balance.</div>`);
			this.$main.empty().append($wrap);
			return;
		}

		this._render_item_summary_table($wrap, visible);
		const active = visible.find(e => e.key === this.active_key);
		if (active) this._render_item_customer_panel($wrap, active);
		this.$main.empty().append($wrap);
	}

	_render_item_summary_table($wrap, entries) {
		const totals = { order:0, supplied:0, pending:0 };
		let alloc_total = 0, has_alloc = false;
		const q_keys = this._visible_quarters().map(q => q.key);
		let body = '';

		entries.forEach(e => {
			const a = e.agg;
			totals.order    += a.order;
			totals.supplied += a.supplied;
			totals.pending  += a.pending;
			const alloc = this._alloc_for(e.key, q_keys);
			alloc_total += alloc || 0;
			has_alloc = has_alloc || alloc != null;
			const is_active = this.active_key === e.key;
			body += `<tr class="dob3-sumrow${is_active ? ' dob3-sumrow-active' : ''}" data-key="${_esc(e.key)}">
				<td class="dob3-rowlabel">
					${_esc(e.label)}
					<div class="dob3-sub">${_esc(e.sub)}</div>
					<span class="dob3-chev">›</span>
				</td>
				<td class="dob3-col-alloc">${_kl(alloc)}</td>
				<td class="dob3-col-ord">${_n(a.order)}</td>
				<td class="dob3-col-supt">${_n(a.supplied)}</td>
				<td class="dob3-col-pend ${_pend_cls(a.pending)}">${_n(a.pending)}</td>
			</tr>`;
		});

		body += `<tr class="dob3-totalrow">
			<td class="dob3-rowlabel">Total</td>
			<td class="dob3-col-alloc">${has_alloc ? _n(alloc_total) : '—'}</td>
			<td class="dob3-col-ord">${_n(totals.order)}</td>
			<td class="dob3-col-supt">${_n(totals.supplied)}</td>
			<td class="dob3-col-pend ${_pend_cls(totals.pending)}">${_n(totals.pending)}</td>
		</tr>`;

		const $card = $(`
			<div class="dob3-card">
				<div class="dob3-card-title">
					Item Summary
					<span class="dob3-badge dob3-badge-hint">Click a row for customer detail</span>
					<span class="dob3-badge dob3-badge-sort">Qty in base UOM</span>
				</div>
				<div class="dob3-table-wrap">
					<table class="dob3-sumtbl">
						<thead>${this._th('Item', true)}</thead>
						<tbody>${body}</tbody>
					</table>
				</div>
			</div>`).appendTo($wrap);

		$card.find('tr.dob3-sumrow').on('click', ev => {
			const key = String($(ev.currentTarget).data('key'));
			this.active_key = (this.active_key === key) ? null : key;
			this._render_main();
		});
	}

	_render_item_customer_panel($wrap, active_entry) {
		const cust_entries = Object.entries(_group(active_entry.rows, r => r.customer_name)).map(([cust, c_rows]) => ({
			key: cust, label: cust, rows: c_rows, agg: _agg(c_rows),
		}));
		const visible = this.show_zero ? cust_entries : cust_entries.filter(e => e.agg.pending > 0);

		const $card = $(`<div class="dob3-card dob3-panel"></div>`).appendTo($wrap);
		const title = `${_esc(active_entry.label)} — Customer Wise Detail`;

		if (!visible.length) {
			$card.html(`<div class="dob3-card-title">${title}</div>
				<div class="dob3-empty" style="padding:20px;"><i class="fa fa-inbox"></i>No customers.</div>`);
			return;
		}

		let body = '';
		visible.forEach(e => {
			const a = e.agg;
			body += `<tr class="dob3-subrow" data-key="${_esc(e.key)}">
				<td class="dob3-rowlabel">${_esc(e.label)}<span class="dob3-chev">›</span></td>
				<td class="dob3-col-ord">${_n(a.order)}</td>
				<td class="dob3-col-supt">${_n(a.supplied)}</td>
				<td class="dob3-col-pend ${_pend_cls(a.pending)}">${_n(a.pending)}</td>
			</tr>`;
		});

		$card.html(`
			<div class="dob3-card-title">
				${title}
				<span class="dob3-badge dob3-badge-hint">Click a customer for PO detail</span>
			</div>
			<div class="dob3-table-wrap">
				<table class="dob3-sumtbl">
					<thead>${this._th('Customer')}</thead>
					<tbody>${body}</tbody>
				</table>
			</div>`);

		$card.find('tr.dob3-subrow').on('click', ev => {
			const key = String($(ev.currentTarget).data('key'));
			const sub = visible.find(e => String(e.key) === key);
			if (sub) this._open_customer_po_dialog(active_entry.label, sub.label, sub.rows);
		});
	}

	_open_customer_po_dialog(item_label, customer_name, rows) {
		const dialog = new frappe.ui.Dialog({
			title: `${item_label} — ${customer_name} — PO Wise Detail`,
			size:  'extra-large',
			fields: [{ fieldtype:'HTML', fieldname:'dob3_po_html' }],
		});
		dialog.$wrapper.addClass('dob3-item-dialog');
		dialog.fields_dict.dob3_po_html.$wrapper.html(
			`<div class="dob3-dialog-pad">${this._po_table(rows)}</div>`
		);
		dialog.show();
	}

	_po_table(rows) {
		const po_entries = Object.entries(_group(rows, r => r.po_no || '—')).map(([po_no, po_rows]) => ({
			po_no, rows: po_rows, agg: _agg(po_rows),
			po_date: po_rows[0].po_date,
			plant:   po_rows[0].plant,
		})).sort((a, b) => (b.po_date||'').localeCompare(a.po_date||''));

		let h = `<div class="table-responsive"><table class="dob3-tbl">
		<thead><tr>
			<th class="tl">P.O. No</th>
			<th class="tl">P.O. Date</th>
			<th class="tl">Plant</th>
			<th>Order Qty</th>
			<th>Supplied Qty</th>
			<th>Pending Qty</th>
			<th class="tl">Dispatch Orders</th>
		</tr></thead><tbody>`;

		for (const pe of po_entries) {
			const a = pe.agg;
			const pc = _pend_cls(a.pending).replace('dob3-val-pend-', 'cv-pend-');
			const do_links = pe.rows.map(r =>
				`<a href="/app/dispatch-order/${encodeURIComponent(r.dispatch_order)}" target="_blank">${_esc(r.dispatch_order)}</a>`
			).join(', ');
			h += `<tr>
				<td class="tl"><strong>${_esc(pe.po_no)}</strong></td>
				<td class="tl">${pe.po_date ? frappe.datetime.str_to_user(pe.po_date) : ''}</td>
				<td class="tl">${_esc(pe.plant)}</td>
				<td>${_n(a.order)}</td>
				<td class="cv-sup">${_n(a.supplied)}</td>
				<td class="${pc}">${_n(a.pending)}</td>
				<td class="tl" style="font-size:11px;">${do_links}</td>
			</tr>`;
		}

		const ta = _agg(rows);
		const tc = _pend_cls(ta.pending).replace('dob3-val-pend-', 'cv-pend-');
		h += `<tr class="dob3-total">
			<td colspan="3" class="tl"><strong>Total</strong></td>
			<td>${_n(ta.order)}</td>
			<td class="cv-sup">${_n(ta.supplied)}</td>
			<td class="${tc}">${_n(ta.pending)}</td>
			<td></td>
		</tr>`;
		return h + `</tbody></table></div>`;
	}

	_render_summary(summary) {
		const data  = (summary && summary.rows) || [];
		const as_on = (summary && summary.as_on) || this.f_date.get_value();
		this.$sec_sum.html(`Stock &amp; Dispatch
			<span style="font-weight:500;font-size:11px;color:#8796A8;text-transform:none;letter-spacing:0;">
				— ${frappe.datetime.str_to_user(as_on)}
			</span>`);

		if (!data.length) {
			this.$summary.html(`<div class="dob3-empty" style="padding:16px;">No data.</div>`);
			return;
		}

		const rows_html = data.map(d => {
			const is_t = d.item_code === 'TOTAL';
			const b    = parseFloat(d.balance_qty) || 0;
			const bc   = b < 0 ? 'cv-bal-neg' : b > 0 ? 'cv-bal-pos' : 'cv-bal-zero';
			return `<tr${is_t ? ' class="dob3-total"' : ''}>
				<td>${is_t ? '<strong>Total</strong>' : _esc(d.item_name || d.item_code)}</td>
				<td>${_kl(d.stock_kl)}</td>
				<td>${_n(d.dispatch_qty)}</td>
				<td class="${bc}">${_kl(d.balance_kl)}</td>
			</tr>`;
		}).join('');

		this.$summary.html(`
			<div class="dob3-card" style="max-width:560px;">
				<table class="dob3-sum-tbl">
					<thead><tr>
						<th style="text-align:left">Item</th>
						<th>Stock (KLR)</th><th>Dispatched</th><th>Balance (KLR)</th>
					</tr></thead>
					<tbody>${rows_html}</tbody>
				</table>
			</div>`);
	}

	// ---- exports --------------------------------------------------------------
	// Exports are built from the SAME data and rules as the screen: loaded filters, view mode,
	// quarter pill, "Show Zero Pending", allocation column, customer breakup and the stock summary.
	_export_title() {
		const sy = (this.data && this.data.supply_year) || '';
		const q  = this.selected_quarter ? ` / ${_qlabel(this.selected_quarter)}` : '';
		return `Dispatch Order Balance — Supply Year: ${sy}${q}`;
	}

	_export_rows() {
		return this._scoped_rows().filter(r => this.show_zero || r.pending_qty > 0);
	}

	_fname(ext) {
		const part = (s) => String(s || '').replace(/[^\w-]+/g, '_');
		const bits = [part(this.data.supply_year || 'all')];
		if (this.selected_quarter) bits.push(part(_qlabel(this.selected_quarter)));
		const f = this._loaded || {};
		if (f.plant) bits.push(part(f.plant));
		return `dispatch-order-balance-${bits.join('-')}.${ext}`;
	}

	// PO level rows of one customer: same grouping and order as the PO dialog on screen
	_po_groups(rows) {
		return Object.entries(_group(rows, r => r.po_no || '—')).map(([po_no, po_rows]) => ({
			po_no, agg: _agg(po_rows), po_date: po_rows[0].po_date, plant: po_rows[0].plant,
			dos: [...new Set(po_rows.map(r => r.dispatch_order))].join(', '),
		})).sort((a, b) => (b.po_date || '').localeCompare(a.po_date || ''));
	}

	_export_model() {
		const d = this.data, f = this._loaded || {};
		const q_label = this.selected_quarter ? _qlabel(this.selected_quarter) : 'All Quarters';
		const as_on = (d.stock_summary && d.stock_summary.as_on) || f.date || frappe.datetime.get_today();
		const filters = [
			['Ethanol Supply Year', d.supply_year || 'All'], ['Company', f.company || 'All'],
			['Plant', f.plant || 'All'], ['Customer', f.customer || 'All'],
			['Item', f.item_code || 'All'], ['P.O. No', f.po_no || 'All'],
			['Quarter', q_label], ['View Mode', this.view_mode === 'quarter' ? 'By Quarter' : 'By Item'],
			['Show Zero Pending', this.show_zero ? 'Yes' : 'No'], ['Stock As on Date', frappe.datetime.str_to_user(as_on)],
		];

		const sections = [];
		if (this.view_mode === 'quarter') {
			for (const q of this._visible_quarters()) {
				const q_rows = this.by_q[q.key] || [];
				if (!this.show_zero && _agg(q_rows).pending <= 0) continue;
				const items = this._items_for_quarter(q, q_rows).map(e => Object.assign(e, { alloc: this._alloc_for(e.key, [q.key]) }));
				sections.push({
					title: q.quarter + (q.supply_year ? ` · ${q.supply_year}` : ''),
					sub: q.start_date ? `${frappe.datetime.str_to_user(q.start_date)} → ${frappe.datetime.str_to_user(q.end_date)}` : '',
					agg: _agg(q_rows), items,
				});
			}
		} else {
			const q_keys = this._visible_quarters().map(q => q.key);
			let items = Object.entries(_group(this._scoped_rows(), r => r.item_code)).map(([ic, i_rows]) => ({
				key: ic, label: i_rows[0].item_name || ic, rows: i_rows, agg: _agg(i_rows),
			}));
			if (!this.show_zero) items = items.filter(e => e.agg.pending > 0);
			items.forEach(e => { e.alloc = this._alloc_for(e.key, q_keys); });
			if (items.length) sections.push({ title: 'Item Summary', sub: q_label, agg: _agg(items.flatMap(e => e.rows)), items });
		}

		sections.forEach(s => {
			s.items.forEach(e => {
				e.customers = Object.entries(_group(e.rows, r => r.customer_name))
					.map(([k, c]) => ({ label: k, rows: c, agg: _agg(c), pos: this._po_groups(c) }))
					.filter(c => this.show_zero || c.agg.pending > 0);
			});
			s.total = _agg(s.items.flatMap(e => e.rows));
			s.alloc_total = s.items.reduce((a, e) => a + (e.alloc || 0), 0);
			s.has_alloc = s.items.some(e => e.alloc != null);
		});

		return {
			filters, sections, as_on,
			stock: (d.stock_summary && d.stock_summary.rows) || [],
			generated: new Date().toLocaleString('en-GB'),
			user: frappe.session.user_fullname || frappe.session.user || '',
		};
	}

	async _export_excel() {
		if (!this.data || !this.data.rows) { frappe.msgprint('Load data first.'); return; }
		frappe.show_alert({ message:'Preparing Excel…', indicator:'blue' });
		try { await _load_script('https://cdnjs.cloudflare.com/ajax/libs/exceljs/4.4.0/exceljs.min.js'); }
		catch(e) { frappe.msgprint('Could not load ExcelJS.'); return; }

		const m = this._export_model();
		const wb = new window.ExcelJS.Workbook();
		const NF = '#,##0.000';
		const THIN = { style:'thin', color:{ argb:'FFC8D4E4' } };
		const B = { top:THIN, left:THIN, bottom:THIN, right:THIN };
		const fill = (argb) => ({ type:'pattern', pattern:'solid', fgColor:{ argb } });
		// header colour, body colour  (same palette as the screen)
		const COL = { alloc:['FFEADCFF','FFF7F2FF'], ord:['FFDDEEFF','FFF0F7FF'], supt:['FFD8F5E4','FFF0FFF5'], pend:['FFFFEBD9','FFFFF8F0'] };
		const pendFont = (v) => ({ bold:true, color:{ argb: v > 0 ? 'FFC0392B' : v < 0 ? 'FFD35400' : 'FF27AE60' } });
		const setup = (ws) => { ws.pageSetup = { orientation:'landscape', paperSize:9, fitToPage:true, fitToWidth:1, fitToHeight:0 }; };
		const put = (ws, r, c, v, o = {}) => {
			const x = ws.getCell(r, c); x.value = v;
			if (o.font) x.font = o.font; if (o.fill) x.fill = o.fill; if (o.fmt) x.numFmt = o.fmt;
			if (o.al) x.alignment = o.al; if (o.box) x.border = B; return x;
		};
		const head = (ws, ncols, title) => {
			ws.mergeCells(1, 1, 1, ncols); put(ws, 1, 1, title, { font:{ bold:true, size:14, color:{ argb:'FF1B3D6E' } } });
			ws.mergeCells(2, 1, 2, ncols); put(ws, 2, 1, `Generated: ${m.generated}${m.user ? '  |  By: ' + m.user : ''}`, { font:{ italic:true, size:9, color:{ argb:'FF6B7A8D' } } });
		};
		const num = (ws, r, c, v, o = {}) => put(ws, r, c, v == null ? '—' : v, Object.assign({ fmt:NF, box:true, al:{ horizontal:'right' } }, o));

		// ---------- sheet 1: summary exactly as on screen
		const ws = wb.addWorksheet('Dispatch Balance'); setup(ws);
		ws.columns = [{ width:40 }, { width:22 }, { width:18 }, { width:18 }, { width:18 }, { width:18 }];
		head(ws, 6, this._export_title());
		let r = 4;
		ws.mergeCells(r, 1, r, 6); put(ws, r, 1, 'FILTERS APPLIED', { font:{ bold:true, color:{ argb:'FFC8DEFF' } }, fill:fill('FF1B3D6E') }); r++;
		for (const [k, v] of m.filters) {
			put(ws, r, 1, k, { font:{ bold:true }, fill:fill('FFF5F7FA'), box:true });
			ws.mergeCells(r, 2, r, 6); put(ws, r, 2, v, { box:true, al:{ horizontal:'left' } });
			for (let c = 3; c <= 6; c++) ws.getCell(r, c).border = B;
			r++;
		}
		r++;
		if (!m.sections.length) { put(ws, r, 1, 'No data for the selected filters.', { font:{ italic:true } }); r += 2; }

		for (const s of m.sections) {
			ws.mergeCells(r, 1, r, 6);
			put(ws, r, 1, `${s.title}${s.sub ? '   |   ' + s.sub : ''}   |   Ordered: ${_n(s.agg.order)}   Supplied: ${_n(s.agg.supplied)}   Pending: ${_n(s.agg.pending)}`,
				{ font:{ bold:true, color:{ argb:'FFC8DEFF' } }, fill:fill('FF1B3D6E') }); r++;
			if (!s.items.length) { put(ws, r, 1, 'No items.', { font:{ italic:true, color:{ argb:'FF6B7A8D' } } }); r += 2; continue; }
			[['Item', null], ['Item Code', null], ['Allocated (KLR)', 'alloc'], ['Ordered', 'ord'], ['Supplied', 'supt'], ['Pending', 'pend']].forEach(([h, k], i) =>
				put(ws, r, i + 1, h, { font:{ bold:true, color:{ argb:'FF36474F' } }, fill:fill(k ? COL[k][0] : 'FFE8EEF4'), box:true, al:{ horizontal: i < 2 ? 'left' : 'right' } }));
			r++;
			for (const e of s.items) {
				put(ws, r, 1, e.label, { font:{ bold:true }, fill:fill('FFF5F7FA'), box:true });
				put(ws, r, 2, e.key, { box:true, font:{ color:{ argb:'FF697884' } } });
				num(ws, r, 3, e.alloc, { fill:fill(COL.alloc[1]) });
				num(ws, r, 4, e.agg.order, { fill:fill(COL.ord[1]) });
				num(ws, r, 5, e.agg.supplied, { fill:fill(COL.supt[1]) });
				num(ws, r, 6, e.agg.pending, { fill:fill(COL.pend[1]), font:pendFont(e.agg.pending) });
				r++;
			}
			const T = { font:{ bold:true } }, TF = fill('FFD8E5EF');
			put(ws, r, 1, 'Total', Object.assign({ fill:TF, box:true }, T)); put(ws, r, 2, '', { fill:TF, box:true });
			num(ws, r, 3, s.has_alloc ? s.alloc_total : null, Object.assign({ fill:TF }, T));
			num(ws, r, 4, s.total.order, Object.assign({ fill:TF }, T)); num(ws, r, 5, s.total.supplied, Object.assign({ fill:TF }, T));
			num(ws, r, 6, s.total.pending, { fill:TF, font:pendFont(s.total.pending) });
			r += 2;
		}

		// Stock & Dispatch summary (as on the Stock As on Date)
		ws.mergeCells(r, 1, r, 5);
		put(ws, r, 1, `STOCK & DISPATCH — ${frappe.datetime.str_to_user(m.as_on)}`, { font:{ bold:true, color:{ argb:'FFC8DEFF' } }, fill:fill('FF1B3D6E') }); r++;
		['Item', 'Item Code', 'Stock (KLR)', 'Dispatched', 'Balance (KLR)'].forEach((h, i) =>
			put(ws, r, i + 1, h, { font:{ bold:true, color:{ argb:'FF3A4A60' } }, fill:fill('FFEEF2FA'), box:true, al:{ horizontal: i < 2 ? 'left' : 'right' } }));
		r++;
		if (!m.stock.length) { put(ws, r, 1, 'No data.', { font:{ italic:true } }); r++; }
		for (const d of m.stock) {
			const tot = d.item_code === 'TOTAL', bold = tot ? { bold:true } : {};
			const bal = parseFloat(d.balance_qty) || 0, bf = tot ? FILLT() : null;
			put(ws, r, 1, tot ? 'Total' : (d.item_name || d.item_code), { font:bold, box:true, fill:bf || undefined });
			put(ws, r, 2, tot ? '' : d.item_code, { box:true, font:{ color:{ argb:'FF697884' } }, fill:bf || undefined });
			num(ws, r, 3, d.stock_kl, { font:bold, fill:bf || undefined });
			num(ws, r, 4, parseFloat(d.dispatch_qty) || 0, { font:bold, fill:bf || undefined });
			num(ws, r, 5, d.balance_kl, { font:{ bold:true, color:{ argb: bal < 0 ? 'FFC0392B' : bal > 0 ? 'FF1E8449' : 'FF9AA3AF' } }, fill:bf || undefined });
			r++;
		}
		function FILLT() { return fill('FFD8E5EF'); }

		// ---------- sheet 2: drill-down  Quarter > Item > Customer > P.O.  (the customer and PO dialogs of the screen)
		const wc = wb.addWorksheet('Customer & PO Drilldown'); setup(wc);
		wc.properties.outlineProperties = { summaryBelow:false };
		wc.columns = [{ width:20 }, { width:28 }, { width:32 }, { width:20 }, { width:13 }, { width:20 }, { width:16 }, { width:16 }, { width:16 }, { width:46 }];
		head(wc, 10, this._export_title() + ' — Customer & PO Drilldown');
		wc.mergeCells(3, 1, 3, 10); put(wc, 3, 1, m.filters.map(([k, v]) => `${k}: ${v}`).join('   |   '), { font:{ size:9 }, al:{ wrapText:true, vertical:'top' } }); wc.getRow(3).height = 30;
		let c2 = 5;
		['Quarter / Section', 'Item', 'Customer', 'P.O. No', 'P.O. Date', 'Plant', 'Ordered', 'Supplied', 'Pending', 'Dispatch Orders'].forEach((h, i) =>
			put(wc, c2, i + 1, h, { font:{ bold:true }, fill:fill(i === 6 ? COL.ord[0] : i === 7 ? COL.supt[0] : i === 8 ? COL.pend[0] : 'FFEEF2FA'), box:true, al:{ horizontal: i >= 6 && i <= 8 ? 'right' : 'left' } }));
		wc.views = [{ state:'frozen', ySplit:c2 }]; c2++;
		const CF = fill('FFE8EEF4'), TF2 = fill('FFD8E5EF');
		for (const s of m.sections) for (const e of s.items) {
			if (!e.customers.length) continue;
			for (const cu of e.customers) {
				// customer row (summary)
				[s.title, e.label, cu.label, '', '', '', null, null, null, ''].forEach((v, i) => { if (i < 6 || i === 9) put(wc, c2, i + 1, v, { box:true, fill:CF, font:{ bold:true } }); });
				num(wc, c2, 7, cu.agg.order, { fill:CF, font:{ bold:true } }); num(wc, c2, 8, cu.agg.supplied, { fill:CF, font:{ bold:true } });
				num(wc, c2, 9, cu.agg.pending, { fill:CF, font:pendFont(cu.agg.pending) });
				c2++;
				// PO rows (collapsible under the customer)
				for (const po of cu.pos) {
					[s.title, e.label, cu.label, po.po_no, po.po_date ? frappe.datetime.str_to_user(po.po_date) : '', po.plant].forEach((v, i) =>
						put(wc, c2, i + 1, v, { box:true, font: i < 3 ? { color:{ argb:'FF8796A8' } } : undefined, al:{ indent: i === 3 ? 1 : 0 } }));
					num(wc, c2, 7, po.agg.order, { fill:fill(COL.ord[1]) }); num(wc, c2, 8, po.agg.supplied, { fill:fill(COL.supt[1]) });
					num(wc, c2, 9, po.agg.pending, { fill:fill(COL.pend[1]), font:pendFont(po.agg.pending) });
					put(wc, c2, 10, po.dos, { box:true, font:{ size:9 }, al:{ wrapText:true, vertical:'top' } });
					wc.getRow(c2).outlineLevel = 1; c2++;
				}
			}
			const a = _agg(e.rows.filter(x => e.customers.some(cu => cu.label === x.customer_name)));
			[s.title, e.label, 'Total (customers shown)', '', '', '', null, null, null, ''].forEach((v, i) => { if (i < 6 || i === 9) put(wc, c2, i + 1, v, { box:true, fill:TF2, font:{ bold:true } }); });
			num(wc, c2, 7, a.order, { fill:TF2, font:{ bold:true } }); num(wc, c2, 8, a.supplied, { fill:TF2, font:{ bold:true } }); num(wc, c2, 9, a.pending, { fill:TF2, font:pendFont(a.pending) });
			c2 += 2;
		}
		if (c2 === 6) put(wc, c2, 1, 'No customers for the selected filters.', { font:{ italic:true } });

		// ---------- sheet 3: PO / dispatch-order level rows
		const wp = wb.addWorksheet('PO Detail'); setup(wp);
		const rows = this._export_rows();
		const hdrs = ['Item','Item Code','Plant','Customer','Dispatch Order','P.O. No','P.O. Date','Fiscal Year','Quarter','Order Qty','Supplied Qty','Pending Qty','UOM'];
		head(wp, hdrs.length, this._export_title() + ' — PO Detail');
		wp.mergeCells(3, 1, 3, hdrs.length); put(wp, 3, 1, m.filters.map(([k, v]) => `${k}: ${v}`).join('   |   '), { font:{ size:9 } });
		let p = 5;
		hdrs.forEach((h, i) => put(wp, p, i + 1, h, { font:{ bold:true }, fill:fill('FFEEF2FA'), box:true, al:{ horizontal: i >= 9 && i <= 11 ? 'right' : 'left' } }));
		wp.views = [{ state:'frozen', ySplit:p }]; p++;
		for (const row of rows) {
			[row.item_name, row.item_code, row.plant, row.customer_name, row.dispatch_order, row.po_no,
				row.po_date ? frappe.datetime.str_to_user(row.po_date) : '', row.fiscal_year || '', _qlabel(row.quarter_key)]
				.forEach((v, i) => put(wp, p, i + 1, v, { box:true }));
			num(wp, p, 10, row.order_qty); num(wp, p, 11, row.supplied_qty, { fill:fill('FFEBF3FF') });
			num(wp, p, 12, row.pending_qty, { font:pendFont(row.pending_qty), fill: row.pending_qty > 0 ? fill('FFFFF0F0') : undefined });
			put(wp, p, 13, row.uom, { box:true }); p++;
		}
		wp.columns.forEach((col, i) => { col.width = i < 9 ? 20 : 14; });

		const buf = await wb.xlsx.writeBuffer();
		_download_blob(buf, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', this._fname('xlsx'));
		frappe.show_alert({ message:'Excel downloaded!', indicator:'green' });
	}

	async _export_pdf() {
		if (!this.data || !this.data.rows) { frappe.msgprint('Load data first.'); return; }
		frappe.show_alert({ message:'Preparing PDF…', indicator:'blue' });
		try {
			await _load_script('https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js');
			await _load_script('https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js');
		} catch(e) { frappe.msgprint('Could not load PDF libs.'); return; }

		const m = this._export_model();
		const { jsPDF } = window.jspdf;
		const doc = new jsPDF({ orientation:'landscape', unit:'pt', format:'a4' });
		const PW = doc.internal.pageSize.getWidth(), PH = doc.internal.pageSize.getHeight();
		const M = 26, FH = 22;
		let curY = M;

		const FILL = { alloc:[247,242,255], ord:[240,247,255], supt:[240,255,245], pend:[255,248,240] };
		const HFILL = { alloc:[234,220,255], ord:[221,238,255], supt:[216,245,228], pend:[255,235,217] };
		const pcol = (v) => (v > 0 ? [192,57,43] : v < 0 ? [211,84,0] : [39,174,96]);
		const band = (text, rgb = [27,61,110], h = 16) => {
			if (curY + h + 40 > PH - FH) { doc.addPage(); curY = M; }
			doc.setFillColor(...rgb); doc.rect(M, curY, PW - M * 2, h, 'F');
			doc.setFont('helvetica', 'bold'); doc.setFontSize(8.5); doc.setTextColor(200,222,255);
			doc.text(text, M + 6, curY + h - 5); curY += h + 2;
		};
		const table = (opts) => {
			doc.autoTable(Object.assign({ startY:curY, margin:{ left:M, right:M, bottom:M + FH }, theme:'grid',
				styles:{ fontSize:7.5, cellPadding:3, font:'helvetica', textColor:[30,40,55] },
				headStyles:{ fillColor:[238,242,250], textColor:[35,55,90], fontStyle:'bold', fontSize:7 } }, opts));
			curY = doc.lastAutoTable.finalY + 12;
		};

		doc.setFont('helvetica','bold'); doc.setFontSize(13); doc.setTextColor(15,27,60);
		doc.text(this._export_title(), M, curY + 10); curY += 16;
		doc.setFont('helvetica','italic'); doc.setFontSize(7.5); doc.setTextColor(110,122,141);
		doc.text(`Generated: ${m.generated}${m.user ? '  |  By: ' + m.user : ''}`, M, curY + 8); curY += 16;

		// filters applied
		band('FILTERS APPLIED');
		const fb = [];
		for (let i = 0; i < m.filters.length; i += 2) {
			const a = m.filters[i], b = m.filters[i + 1] || ['', ''];
			fb.push([a[0], a[1], b[0], b[1]]);
		}
		const lblW = 110, valW = (PW - M * 2 - lblW * 2) / 2;
		table({ body:fb, columnStyles:{ 0:{ fontStyle:'bold', fillColor:[245,247,250], cellWidth:lblW }, 1:{ cellWidth:valW },
			2:{ fontStyle:'bold', fillColor:[245,247,250], cellWidth:lblW }, 3:{ cellWidth:valW } } });

		// summary tables, one per quarter (or one item summary)
		if (!m.sections.length) { band('No data for the selected filters.', [120,130,145]); }
		const heads = [['Item', 'Item Code', 'Allocated (KLR)', 'Ordered', 'Supplied', 'Pending']];
		for (const s of m.sections) {
			band(`${s.title}${s.sub ? '   |   ' + s.sub.replace('→', 'to') : ''}   |   Ordered: ${_n(s.agg.order)}   Supplied: ${_n(s.agg.supplied)}   Pending: ${_n(s.agg.pending)}`);
			if (!s.items.length) {
				doc.setFont('helvetica', 'italic'); doc.setFontSize(8); doc.setTextColor(110,122,141);
				doc.text('No items.', M + 6, curY + 8); curY += 22; continue;
			}
			const body = s.items.map(e => [e.label, e.key, _kl(e.alloc), _n(e.agg.order), _n(e.agg.supplied), _n(e.agg.pending)]);
			body.push(['Total', '', s.has_alloc ? _n(s.alloc_total) : '—', _n(s.total.order), _n(s.total.supplied), _n(s.total.pending)]);
			table({ head:heads, body, columnStyles:{ 0:{ fontStyle:'bold', cellWidth:200 }, 1:{ textColor:[105,120,132] } },
				didParseCell:(d) => {
					const ci = d.column.index, key = ['alloc','ord','supt','pend'][ci - 2];
					if (d.section === 'head' && key) { d.cell.styles.fillColor = HFILL[key]; d.cell.styles.halign = 'right'; }
					if (d.section !== 'body') return;
					const is_t = d.row.index === body.length - 1;
					if (key) { d.cell.styles.halign = 'right'; d.cell.styles.fillColor = FILL[key]; }
					if (ci === 5) { const v = parseFloat(d.cell.raw) || 0; d.cell.styles.textColor = pcol(v); d.cell.styles.fontStyle = 'bold'; }
					if (is_t) { d.cell.styles.fontStyle = 'bold'; d.cell.styles.fillColor = [216,229,239]; }
				} });
		}

		// stock & dispatch
		if (m.stock.length) {
			band(`STOCK & DISPATCH — ${frappe.datetime.str_to_user(m.as_on)}`);
			const sb = m.stock.map(d => [d.item_code === 'TOTAL' ? 'Total' : (d.item_name || d.item_code), _kl(d.stock_kl), _n(d.dispatch_qty), _kl(d.balance_kl)]);
			table({ head:[['Item', 'Stock (KLR)', 'Dispatched', 'Balance (KLR)']], body:sb, tableWidth:460,
				didParseCell:(d) => {
					if (d.column.index > 0) d.cell.styles.halign = 'right';
					if (d.section !== 'body') return;
					const src = m.stock[d.row.index];
					if (src.item_code === 'TOTAL') { d.cell.styles.fontStyle = 'bold'; d.cell.styles.fillColor = [238,242,250]; }
					if (d.column.index === 3) { const b = parseFloat(src.balance_qty) || 0; d.cell.styles.fontStyle = 'bold'; d.cell.styles.textColor = b < 0 ? [192,57,43] : b > 0 ? [30,132,73] : [154,163,175]; }
				} });
		}

		// customer + PO drill-down (what the customer panel and the PO dialog show on screen)
		const cust_sections = m.sections.filter(s => s.items.some(e => e.customers.length));
		const dh = [['Customer / P.O. No', 'P.O. Date', 'Plant', 'Ordered', 'Supplied', 'Pending', 'Dispatch Orders']];
		const dk = [null, null, null, 'ord', 'supt', 'pend', null];
		for (const s of cust_sections) {
			band(`CUSTOMER & PO DRILLDOWN — ${s.title}`, [35,75,133]);
			const body = [], meta = [];
			for (const e of s.items) {
				if (!e.customers.length) continue;
				body.push([{ content:`${e.label}  (${e.key})`, colSpan:7 }]); meta.push('item');
				for (const cu of e.customers) {
					body.push([cu.label, '', '', _n(cu.agg.order), _n(cu.agg.supplied), _n(cu.agg.pending), '']); meta.push('cust');
					for (const po of cu.pos) {
						body.push(['     ' + po.po_no, po.po_date ? frappe.datetime.str_to_user(po.po_date) : '', po.plant || '',
							_n(po.agg.order), _n(po.agg.supplied), _n(po.agg.pending), po.dos]); meta.push('po');
					}
				}
				const a = _agg(e.rows.filter(x => e.customers.some(cu => cu.label === x.customer_name)));
				body.push(['Total', '', '', _n(a.order), _n(a.supplied), _n(a.pending), '']); meta.push('tot');
			}
			table({ head:dh, body, columnStyles:{ 0:{ cellWidth:165 }, 1:{ cellWidth:58 }, 2:{ cellWidth:90 }, 3:{ cellWidth:58 }, 4:{ cellWidth:58 }, 5:{ cellWidth:58 }, 6:{ fontSize:6.5 } },
				didParseCell:(d) => {
					const ci = d.column.index;
					if (d.section === 'head') { if (dk[ci]) { d.cell.styles.fillColor = HFILL[dk[ci]]; d.cell.styles.halign = 'right'; } return; }
					const kind = meta[d.row.index];
					if (kind === 'item') { d.cell.styles.fontStyle = 'bold'; d.cell.styles.fillColor = [216,229,239]; return; }
					if (dk[ci]) { d.cell.styles.halign = 'right'; d.cell.styles.fillColor = kind === 'po' ? FILL[dk[ci]] : HFILL[dk[ci]]; }
					if (ci === 5) { d.cell.styles.textColor = pcol(parseFloat(d.cell.raw) || 0); d.cell.styles.fontStyle = 'bold'; }
					if (kind === 'cust') { d.cell.styles.fontStyle = 'bold'; if (!dk[ci]) d.cell.styles.fillColor = [232,238,244]; }
					if (kind === 'tot') { d.cell.styles.fontStyle = 'bold'; if (!dk[ci]) d.cell.styles.fillColor = [238,242,250]; }
				} });
		}

		const tp = doc.internal.getNumberOfPages();
		for (let pg = 1; pg <= tp; pg++) {
			doc.setPage(pg);
			doc.setDrawColor(225,230,238); doc.setLineWidth(0.4);
			doc.line(M, PH - FH + 2, PW - M, PH - FH + 2);
			doc.setFont('helvetica','normal'); doc.setFontSize(7); doc.setTextColor(130,140,155);
			doc.text(this._export_title(), M, PH - FH + 14);
			doc.text(`Page ${pg} of ${tp}`, PW - M, PH - FH + 14, { align:'right' });
		}
		doc.save(this._fname('pdf'));
		frappe.show_alert({ message:'PDF downloaded!', indicator:'green' });
	}
}

function _group(arr, key_fn) {
	const map = {};
	for (const item of arr) {
		const k = key_fn(item);
		(map[k] = map[k] || []).push(item);
	}
	return map;
}

function _agg(rows) {
	let order=0, supplied=0, pending=0;
	for (const r of rows) {
		order    += r.order_qty    || 0;
		supplied += r.supplied_qty || 0;
		pending  += r.pending_qty  || 0;
	}
	return { order, supplied, pending };
}

function _pend_cls(v) {
	return v > 0 ? 'dob3-val-pend-pos' : v < 0 ? 'dob3-val-pend-neg' : 'dob3-val-pend-zero';
}

// quarter key is the quarter name inside the selected supply year
function _qlabel(key) { return key === DOB_UNASSIGNED ? 'Unassigned' : (key || ''); }

function _n(v) { const n = parseFloat(v); return isNaN(n) ? '' : n.toFixed(3); }

function _kl(v) { return v == null ? '—' : _n(v); }

function _esc(v) { return frappe.utils.escape_html(String(v == null ? '' : v)); }

function _load_script(src) {
	return new Promise((res, rej) => {
		if (document.querySelector(`script[src="${src}"]`)) return res();
		const s = document.createElement('script');
		s.src = src; s.onload = res;
		s.onerror = () => rej(new Error(`Failed: ${src}`));
		document.head.appendChild(s);
	});
}

function _download_blob(content, mime, filename) {
	const blob = new Blob([content], {type:mime});
	const url  = URL.createObjectURL(blob);
	const a    = document.createElement('a');
	a.href=url; a.download=filename;
	document.body.appendChild(a); a.click(); document.body.removeChild(a);
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}