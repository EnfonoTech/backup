// backup/epromise_migration/page/epromise_attachment_download/epromise_attachment_download.js
//
// ePromise Attachment Download: browse every file ePromise keeps for its vouchers and download one file
// or a ZIP of a selection, straight from the ePromise SQL Server -- the vouchers do NOT need to exist in
// ERPNext. The Source picks the server/database (DocType "ePromise Attachment Source"; ePromise Settings
// when none exist). Server side: backup/epromise_migration/attachment_download.py
//
// Filters apply live: a date or file-name change re-reads the per-type counts (the chips) and the list;
// a type chip narrows the list; voucher numbers run on Find / Ctrl+Enter / leaving the box.
//
// Everything lives inside this IIFE: desk page scripts share the window's global scope, and a top-level
// const/class here would clash with another page script that happens to use the same name.
(function () {
	const API = "backup.epromise_migration.attachment_download.";
	const POLL_MS = 2000;
	const LIST_LIMIT = 1000; // newest files listed when no voucher numbers are given
	const SOURCE_KEY = "epromise_attachment_download:source";

	const esc = (v) => frappe.utils.escape_html(v == null ? "" : String(v));
	const num = (n) => (Number(n) || 0).toLocaleString();

	function storage_get(key) {
		try {
			return localStorage.getItem(key) || "";
		} catch (e) {
			return "";
		}
	}

	function storage_set(key, value) {
		try {
			localStorage.setItem(key, value || "");
		} catch (e) {
			// private window / blocked storage: just don't remember
		}
	}

	function fmt_bytes(n) {
		n = Number(n) || 0;
		const units = ["B", "KB", "MB", "GB"];
		let i = 0;
		while (n >= 1024 && i < units.length - 1) {
			n /= 1024;
			i++;
		}
		return (i === 0 ? n.toFixed(0) : n.toFixed(1)) + " " + units[i];
	}

	function fmt_date(v) {
		return v ? frappe.datetime.str_to_user(String(v).slice(0, 10)) : "";
	}

	function fmt_amount(v, currency) {
		if (v === null || v === undefined || v === "") return "";
		const n = Number(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 3 });
		return (currency ? `<span class="epad-cur">${esc(currency)}</span> ` : "") + n;
	}

	// colour family per voucher type, by what the voucher is
	function type_family(code) {
		if (["003", "004", "020", "025", "BA", "011"].includes(code)) return "pay";
		if (["350", "006", "111", "IP", "GRN", "GR", "PR", "PO"].includes(code)) return "buy";
		if (["S01", "S06", "R01", "R04", "Q01", "SQ"].includes(code)) return "sell";
		if (["007", "008", "668", "667", "301", "300"].includes(code)) return "jv";
		return "master";
	}

	function file_kind(name) {
		const ext = (String(name || "").split(".").pop() || "").toLowerCase();
		if (ext === "pdf") return ["pdf", "PDF"];
		if (["jpg", "jpeg", "png", "gif", "webp", "jfif", "heic", "bmp", "tif", "tiff"].includes(ext)) return ["img", ext.toUpperCase()];
		if (["xls", "xlsx", "csv"].includes(ext)) return ["xls", ext.toUpperCase()];
		if (["doc", "docx", "rtf", "txt"].includes(ext)) return ["doc", ext.toUpperCase()];
		return ["other", ext ? ext.toUpperCase().slice(0, 4) : "FILE"];
	}

	const STYLE = `
	<style>
	.epad { padding: 6px 0 90px; color: var(--text-color); }
	.epad-card { background: var(--card-bg); border: 1px solid var(--border-color); border-radius: 12px;
		padding: 16px 18px; margin-bottom: 14px; box-shadow: 0 1px 2px rgba(0,0,0,.04); }
	.epad-source { display: flex; gap: 18px; align-items: flex-end; flex-wrap: wrap; }
	.epad-source .epad-ctl-source { min-width: 300px; flex: 0 1 380px; }
	.epad-source .frappe-control { margin-bottom: 0; }
	.epad-meta { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; flex: 1; padding-bottom: 4px; }
	.epad-pill { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px;
		background: var(--subtle-fg); color: var(--text-muted); font-size: 12px; white-space: nowrap; }
	.epad-pill b { color: var(--text-color); font-weight: 600; }
	.epad-pill a { color: var(--text-muted); }
	.epad-filters { display: grid; grid-template-columns: 2fr 1fr 1fr 1.2fr; gap: 4px 16px; align-items: start; }
	.epad-filters textarea { min-height: 84px !important; height: 84px; font-family: var(--font-family-monospace, monospace); font-size: 12.5px; }
	.epad-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 2px; }
	.epad-section-title { font-size: 11px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase;
		color: var(--text-muted); margin: 0 0 8px; display: flex; justify-content: space-between; align-items: baseline; }
	.epad-types { display: flex; gap: 8px; flex-wrap: wrap; }
	.epad-type { display: inline-flex; align-items: center; gap: 8px; padding: 5px 6px 5px 12px; border-radius: 999px;
		border: 1px solid var(--border-color); background: var(--card-bg); cursor: pointer; font-size: 12.5px;
		transition: all .12s ease; user-select: none; }
	.epad-type:hover { border-color: var(--primary); }
	.epad-type .t-code { font-weight: 700; }
	.epad-type .t-name { color: var(--text-muted); }
	.epad-type .t-count { background: var(--subtle-fg); border-radius: 999px; padding: 1px 8px; font-variant-numeric: tabular-nums; font-weight: 600; }
	.epad-type.active { background: var(--primary); border-color: var(--primary); color: #fff; }
	.epad-type.active .t-name { color: rgba(255,255,255,.85); }
	.epad-type.active .t-count { background: rgba(255,255,255,.22); }
	.epad-type.zero { opacity: .45; }
	.epad-hint { margin-top: 10px; font-size: 12.5px; color: var(--text-muted); }
	.epad-hint a { cursor: pointer; }
	.epad-stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 14px; }
	.epad-stat { background: var(--card-bg); border: 1px solid var(--border-color); border-radius: 12px; padding: 12px 16px; }
	.epad-stat .s-label { font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: var(--text-muted); }
	.epad-stat .s-value { font-size: 22px; font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
	.epad-stat .s-sub { font-size: 12px; color: var(--text-muted); }
	.epad-stat.sel .s-value { color: var(--primary); }
	.epad-list-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
	.epad-list-head .btn { margin-left: 4px; }
	.epad-v { border: 1px solid var(--border-color); border-radius: 10px; margin-bottom: 8px; overflow: hidden; background: var(--card-bg); }
	.epad-v.has-sel { border-color: var(--primary); }
	.epad-vh { display: grid; grid-template-columns: 22px 18px minmax(200px, 1.3fr) minmax(160px, 2fr) 95px 130px 78px 74px;
		gap: 10px; align-items: center; padding: 10px 14px; cursor: pointer; }
	.epad-vh:hover { background: var(--subtle-fg); }
	.epad-chev { color: var(--text-muted); transition: transform .12s ease; font-size: 11px; }
	.epad-v.open .epad-chev { transform: rotate(90deg); }
	.epad-badge { display: inline-block; font-size: 11px; font-weight: 700; padding: 2px 7px; border-radius: 6px; margin-right: 6px; }
	.epad-badge.pay { background: rgba(59,130,246,.14); color: #2563eb; }
	.epad-badge.buy { background: rgba(245,158,11,.16); color: #b45309; }
	.epad-badge.sell { background: rgba(16,185,129,.15); color: #047857; }
	.epad-badge.jv { background: rgba(139,92,246,.15); color: #7c3aed; }
	.epad-badge.master { background: rgba(107,114,128,.15); color: var(--text-muted); }
	.epad-vno { font-weight: 600; font-variant-numeric: tabular-nums; }
	.epad-tname { color: var(--text-muted); font-size: 12px; display: block; margin-top: 1px; }
	.epad-party { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.epad-part { color: var(--text-muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.epad-num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
	.epad-cur { color: var(--text-muted); font-size: 11px; }
	.epad-count { justify-self: end; background: var(--subtle-fg); border-radius: 999px; padding: 1px 9px; font-size: 12px; font-weight: 600; }
	.epad-muted { color: var(--text-muted); font-size: 12px; }
	.epad-files { border-top: 1px dashed var(--border-color); display: none; }
	.epad-v.open .epad-files { display: block; }
	.epad-f { display: grid; grid-template-columns: 22px 46px minmax(0, 1fr) 110px 80px; gap: 10px; align-items: center;
		padding: 7px 14px 7px 50px; font-size: 13px; }
	.epad-f:hover { background: var(--subtle-fg); }
	.epad-f a.f-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: block; }
	.epad-f .f-meta { color: var(--text-muted); font-size: 11.5px; }
	.epad-ext { font-size: 10px; font-weight: 700; text-align: center; border-radius: 5px; padding: 3px 0; letter-spacing: .03em; }
	.epad-ext.pdf { background: rgba(239,68,68,.14); color: #dc2626; }
	.epad-ext.img { background: rgba(16,185,129,.15); color: #047857; }
	.epad-ext.xls { background: rgba(34,197,94,.15); color: #15803d; }
	.epad-ext.doc { background: rgba(59,130,246,.14); color: #2563eb; }
	.epad-ext.other { background: rgba(107,114,128,.15); color: var(--text-muted); }
	.epad-alert { border-radius: 10px; padding: 10px 14px; font-size: 13px; margin-bottom: 12px; }
	.epad-alert.warn { background: rgba(245,158,11,.12); color: #92400e; border: 1px solid rgba(245,158,11,.3); }
	.epad-alert.info { background: rgba(59,130,246,.08); color: var(--text-color); border: 1px solid rgba(59,130,246,.25); }
	.epad-alert.err { background: rgba(239,68,68,.08); color: #b91c1c; border: 1px solid rgba(239,68,68,.3); }
	.epad-empty { text-align: center; padding: 48px 16px; color: var(--text-muted); }
	.epad-empty .e-title { font-size: 15px; font-weight: 600; color: var(--text-color); margin: 8px 0 4px; }
	.epad-skel { height: 46px; border-radius: 10px; margin-bottom: 8px;
		background: linear-gradient(90deg, var(--subtle-fg) 25%, var(--card-bg) 37%, var(--subtle-fg) 63%);
		background-size: 400% 100%; animation: epad-shimmer 1.3s ease infinite; }
	@keyframes epad-shimmer { 0% { background-position: 100% 0; } 100% { background-position: 0 0; } }
	.epad-selbar { position: sticky; bottom: 14px; z-index: 6; display: none; align-items: center; justify-content: space-between;
		gap: 12px; padding: 12px 16px; border-radius: 12px; background: var(--card-bg); border: 1px solid var(--primary);
		box-shadow: 0 8px 24px rgba(0,0,0,.12); margin-top: 12px; }
	.epad-selbar.show { display: flex; }
	.epad-selbar .sb-text b { font-variant-numeric: tabular-nums; }
	.epad input[type=checkbox] { margin: 0; cursor: pointer; }
	@media (max-width: 991px) {
		.epad-filters { grid-template-columns: 1fr 1fr; }
		.epad-stats { grid-template-columns: repeat(2, 1fr); }
		.epad-vh { grid-template-columns: 22px 18px 1fr 1fr; }
		.epad-vh .hide-sm { display: none; }
		.epad-f { grid-template-columns: 22px 46px 1fr 70px; padding-left: 24px; }
		.epad-f .hide-sm { display: none; }
	}
	@media (max-width: 575px) { .epad-filters { grid-template-columns: 1fr; } }
	</style>`;

	frappe.pages["epromise-attachment-download"].on_page_load = function (wrapper) {
		const page = frappe.ui.make_app_page({
			parent: wrapper,
			title: __("ePromise Attachment Download"),
			single_column: true,
		});
		wrapper.epromise_attachment_download = new EPromiseAttachmentDownload(page);
	};

	// "Open Attachment Download" on a source form arrives with frappe.route_options.source
	frappe.pages["epromise-attachment-download"].on_page_show = function (wrapper) {
		const ctl = wrapper.epromise_attachment_download;
		const wanted = frappe.route_options && frappe.route_options.source;
		if (ctl && wanted && ctl.sources.length) {
			frappe.route_options = null;
			ctl.use_source(wanted);
		}
	};

	class EPromiseAttachmentDownload {
		constructor(page) {
			this.page = page;
			this.sources = [];
			this.source = null;
			this.trc = ""; // active type chip
			this.overview = null;
			this.result = null;
			this.vouchers = [];
			this.selected = new Set(); // file keys
			this.open = new Set(); // voucher indexes shown expanded
			this.search_seq = 0;
			this.overview_seq = 0;
			this.make();
			this.load_sources();
		}

		// ── layout ──────────────────────────────────────────────────────────────────────────────
		make() {
			this.page.add_button(__("ePromise Migration"), () => frappe.set_route("epromise-migration"));
			this.page.add_button(__("Manage Sources"), () => frappe.set_route("List", "ePromise Attachment Source"));

			this.$root = $(`
				<div class="epad">
					${STYLE}
					<div class="epad-card epad-source">
						<div class="epad-ctl-source"></div>
						<div class="epad-meta"></div>
					</div>
					<div class="epad-card">
						<div class="epad-filters">
							<div class="epad-ctl-voucher_nos"></div>
							<div class="epad-ctl-from_date"></div>
							<div class="epad-ctl-to_date"></div>
							<div>
								<div class="epad-ctl-file_name"></div>
								<div class="epad-actions">
									<button class="btn btn-default btn-sm epad-clear">${__("Clear")}</button>
									<button class="btn btn-primary btn-sm epad-find">${frappe.utils.icon("search", "sm")} ${__("Find")}</button>
								</div>
							</div>
						</div>
					</div>
					<div class="epad-card">
						<div class="epad-section-title"><span>${__("Voucher Types")}</span><span class="epad-types-note"></span></div>
						<div class="epad-types"></div>
						<div class="epad-hint"></div>
					</div>
					<div class="epad-stats"></div>
					<div class="epad-results"></div>
					<div class="epad-selbar">
						<div class="sb-text"></div>
						<div>
							<button class="btn btn-default btn-sm epad-sel-clear">${__("Clear selection")}</button>
							<button class="btn btn-primary btn-sm epad-zip">${frappe.utils.icon("download", "sm")} ${__("Download ZIP")}</button>
						</div>
					</div>
				</div>`).appendTo(this.page.main);

			const me = this;
			const control = (fieldname, df) => {
				const ctl = frappe.ui.form.make_control({
					parent: this.$root.find(".epad-ctl-" + fieldname),
					df: Object.assign({ fieldname }, df),
					render_input: true,
				});
				ctl.refresh();
				return ctl;
			};
			const live = frappe.utils.debounce(() => {
				if (!me.silent) me.filters_changed();
			}, 450);

			this.ctl = {
				source: control("source", {
					fieldtype: "Select",
					label: __("Source"),
					options: [""],
					change: () => {
						const v = me.ctl.source.get_value();
						if (v && v !== me.source) me.use_source(v);
					},
				}),
				voucher_nos: control("voucher_nos", {
					fieldtype: "Small Text",
					label: __("Voucher No(s)"),
					placeholder: __("102606065, 102606064 … or a range 102606000-102606065"),
					description: __("One per line, or comma / space separated. Ctrl+Enter to search."),
				}),
				from_date: control("from_date", { fieldtype: "Date", label: __("Attached From"), change: live }),
				to_date: control("to_date", { fieldtype: "Date", label: __("Attached To"), change: live }),
				file_name: control("file_name", { fieldtype: "Data", label: __("File Name Contains"), placeholder: __("e.g. invoice, .pdf") }),
			};

			this.ctl.file_name.$input.on("input", live);
			this.ctl.voucher_nos.$input.on("keydown", (e) => {
				if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) me.search();
			});
			this.ctl.voucher_nos.$input.on("blur", () => {
				const v = (me.ctl.voucher_nos.get_value() || "").trim();
				if (v !== (me.last_numbers || "")) me.search();
			});

			this.$root.find(".epad-find").on("click", () => this.search());
			this.$root.find(".epad-clear").on("click", () => this.clear_filters());
			this.$root.find(".epad-zip").on("click", () => this.download_zip());
			this.$root.find(".epad-sel-clear").on("click", () => this.select_all(false));
			this.bind_types();
			this.bind_results();
			this.render_stats();
		}

		filter_args() {
			return {
				from_date: this.ctl.from_date.get_value() || null,
				to_date: this.ctl.to_date.get_value() || null,
				file_name: (this.ctl.file_name.get_value() || "").trim() || null,
			};
		}

		// ── sources ─────────────────────────────────────────────────────────────────────────────
		load_sources() {
			this.$root.find(".epad-meta").html(`<span class="epad-muted">${__("Loading sources…")}</span>`);
			frappe.call({
				method: API + "get_sources",
				callback: (r) => {
					this.sources = r.message || [];
					if (!this.sources.length) {
						this.$root.find(".epad-meta").html(
							`<span class="epad-alert warn" style="margin:0;">${__("No ePromise server is set up yet.")}
							<a href="/app/epromise-attachment-source/new">${__("Add an ePromise Attachment Source")}</a></span>`
						);
						return;
					}
					this.ctl.source.df.options = this.sources.map((s) => ({
						value: s.name,
						label: `${s.label} — ${s.attachment_database}`,
					}));
					this.ctl.source.refresh();
					const names = this.sources.map((s) => s.name);
					const wanted =
						this.pending_source || (frappe.route_options && frappe.route_options.source) || storage_get(SOURCE_KEY);
					this.pending_source = null;
					if (frappe.route_options && frappe.route_options.source) frappe.route_options = null;
					this.use_source(names.includes(wanted) ? wanted : names[0]);
				},
			});
		}

		use_source(name) {
			if (!this.sources.some((s) => s.name === name)) {
				// a source added after the page was opened: reload the list first
				this.pending_source = name;
				return this.load_sources();
			}
			this.source = name;
			storage_set(SOURCE_KEY, name);
			if (this.ctl.source.get_value() !== name) this.ctl.source.set_value(name);
			this.trc = "";
			this.selected = new Set();
			this.overview = null;
			this.load_overview();
			this.search();
		}

		filters_changed() {
			if (!this.source) return;
			this.load_overview();
			this.search();
		}

		// set_value on the date fields fires their own change -> live refresh; hold that off and refresh once
		reset_fields(values) {
			this.silent = true;
			return Promise.all(Object.keys(values).map((k) => this.ctl[k].set_value(values[k]))).then(() => {
				setTimeout(() => (this.silent = false), 600);
				this.filters_changed();
			});
		}

		clear_filters() {
			this.trc = "";
			return this.reset_fields({ voucher_nos: "", file_name: "", from_date: "", to_date: "" });
		}

		// ── overview: source pills + type chips (counts follow the date / file-name filter) ─────
		load_overview() {
			const seq = ++this.overview_seq;
			const source = this.source;
			this.$root.find(".epad-types").html(`<span class="epad-muted">${__("Counting files…")}</span>`);
			frappe.call({
				method: API + "get_overview",
				args: Object.assign({ source }, this.filter_args()),
				callback: (r) => {
					if (seq !== this.overview_seq) return; // a newer filter change is on its way
					this.overview = r.message || {};
					this.render_meta();
					this.render_types();
				},
				error: () => {
					if (seq !== this.overview_seq) return;
					this.$root.find(".epad-meta").html(
						`<span class="epad-alert err" style="margin:0;">${__(
							"Could not reach this source. Check its host, login and Attachment Database."
						)} <a href="/app/epromise-attachment-source/${encodeURIComponent(source)}">${__("Open source")}</a></span>`
					);
					this.$root.find(".epad-types").html("");
				},
			});
		}

		render_meta() {
			const o = this.overview;
			const edit =
				o.source === "ePromise Settings"
					? `<a href="/app/epromise-settings">${__("edit")}</a>`
					: `<a href="/app/epromise-attachment-source/${encodeURIComponent(o.source)}">${__("edit")}</a>`;
			const pill = (label, value) => `<span class="epad-pill">${label} <b>${value}</b></span>`;
			this.$root.find(".epad-meta").html(
				pill(__("Server"), esc(o.host)) +
					pill(__("Files from"), esc(o.attachment_db)) +
					(o.transaction_db ? pill(__("Vouchers from"), esc(o.transaction_db)) : "") +
					pill(__("Total"), `${num(o.files)} ${__("files")} · ${num(o.vouchers)} ${__("vouchers")} · ${fmt_bytes(o.bytes)}`) +
					pill(__("Attached"), `${fmt_date(o.first_date)} → ${fmt_date(o.last_date)}`) +
					`<span class="epad-pill">${edit}</span>`
			);
		}

		render_types() {
			const o = this.overview || {};
			const types = (o.types || []).slice().sort((a, b) => b.files - a.files);
			// keep the active chip visible even when the range has none of it
			if (this.trc && !types.some((t) => t.trc_code === this.trc)) {
				types.push({ trc_code: this.trc, trc_name: "", files: 0, vouchers: 0 });
			}
			const chip = (code, name, files, title) =>
				`<span class="epad-type ${this.trc === code ? "active" : ""} ${files ? "" : "zero"}" data-trc="${esc(code)}" title="${esc(title || "")}">
					<span class="t-code">${esc(code || __("All"))}</span>${name ? `<span class="t-name">${esc(name)}</span>` : ""}
					<span class="t-count">${num(files)}</span>
				</span>`;
			const total = o.filtered ? o.range_files : o.files;
			this.$root
				.find(".epad-types")
				.html(
					chip("", "", total, __("All voucher types")) +
						types
							.map((t) =>
								chip(t.trc_code, t.trc_name, t.files, `${num(t.vouchers)} ${__("vouchers")} · ${fmt_bytes(t.bytes)}`)
							)
							.join("")
				);
			this.$root
				.find(".epad-types-note")
				.text(o.filtered ? __("files in the selected range") : __("files, all dates"));

			let hint = "";
			if (o.filtered && !o.range_files) {
				hint = `${__("Nothing was attached in this range.")} ${__("This source has files from {0} to {1}.", [
					fmt_date(o.first_date),
					fmt_date(o.last_date),
				])} <a class="epad-clear-dates">${__("Clear dates")}</a>`;
			}
			this.$root.find(".epad-hint").html(hint);
		}

		bind_types() {
			const me = this;
			this.$root.on("click", ".epad-type", function () {
				const code = $(this).attr("data-trc") || "";
				me.trc = me.trc === code ? "" : code;
				me.render_types();
				me.search();
			});
			this.$root.on("click", ".epad-clear-dates", () => this.reset_fields({ from_date: "", to_date: "" }));
		}

		// ── search + list ───────────────────────────────────────────────────────────────────────
		search() {
			if (!this.source) return;
			const seq = ++this.search_seq;
			const numbers = (this.ctl.voucher_nos.get_value() || "").trim();
			this.last_numbers = numbers;
			this.$root.find(".epad-results").html('<div class="epad-skel"></div>'.repeat(5));
			frappe.call({
				method: API + "search",
				args: Object.assign(
					{ source: this.source, trc_code: this.trc || null, voucher_nos: numbers || null, limit: LIST_LIMIT },
					this.filter_args()
				),
				callback: (r) => {
					if (seq !== this.search_seq) return; // superseded by a newer filter change
					const d = r.message || {};
					this.result = d;
					this.vouchers = d.vouchers || [];
					this.selected = new Set();
					this.open = new Set();
					// asked for specific vouchers: take all their files by default
					if (numbers) this.vouchers.forEach((v) => v.files.forEach((f) => this.selected.add(f.key)));
					if ((d.files || 0) <= 60) this.vouchers.forEach((_, i) => this.open.add(i));
					this.render_results();
				},
				error: () => {
					if (seq === this.search_seq) this.$root.find(".epad-results").html("");
				},
			});
		}

		render_results() {
			const d = this.result || {};
			const parts = [];
			if ((d.not_found || []).length) {
				parts.push(
					`<div class="epad-alert warn">${__("No files in this source for {0} voucher number(s)", [
						d.not_found.length,
					])}: ${esc(d.not_found.slice(0, 40).join(", "))}${d.not_found.length > 40 ? " …" : ""}</div>`
				);
			}
			if (d.truncated) {
				parts.push(
					`<div class="epad-alert info">${__(
						"Showing the newest {0} files. Pick a voucher type, a date range or voucher numbers to narrow it.",
						[num(LIST_LIMIT)]
					)}</div>`
				);
			}
			if (!this.vouchers.length) {
				parts.push(`
					<div class="epad-card epad-empty">
						${frappe.utils.icon("file", "lg")}
						<div class="e-title">${__("No attachments found")}</div>
						<div>${__("Try another voucher type, widen the dates, or check the voucher numbers.")}</div>
					</div>`);
				this.$root.find(".epad-results").html(parts.join(""));
				this.refresh_selection();
				return;
			}
			parts.push(`
				<div class="epad-list-head">
					<label class="epad-muted" style="display:flex; gap:8px; align-items:center; margin:0; cursor:pointer;">
						<input type="checkbox" class="epad-check-all"> ${__("Select all listed")}
					</label>
					<div>
						<button class="btn btn-default btn-xs epad-expand-all">${__("Expand all")}</button>
						<button class="btn btn-default btn-xs epad-collapse-all">${__("Collapse all")}</button>
					</div>
				</div>
				${this.vouchers.map((v, i) => this.voucher_html(v, i)).join("")}`);
			this.$root.find(".epad-results").html(parts.join(""));
			this.refresh_selection();
		}

		voucher_html(v, i) {
			const open = this.open.has(i);
			const detail = [v.particulars, v.bill_no ? __("Bill") + " " + v.bill_no : ""].filter(Boolean).join(" · ");
			const files = v.files
				.map((f, j) => {
					const [kind, ext] = file_kind(f.attachment);
					const url =
						"/api/method/" +
						API +
						"download_file?" +
						$.param({
							fy_code: v.fy_code,
							trc_code: v.trc_code,
							vr_no: v.vr_no,
							sr_no: f.sr_no,
							dsr_no: f.dsr_no,
							source: this.source,
						});
					const meta = [f.doc_type, f.remarks, f.created_user ? __("by") + " " + f.created_user : ""]
						.filter(Boolean)
						.join(" · ");
					return `
						<div class="epad-f">
							<input type="checkbox" class="epad-check-file" data-v="${i}" data-f="${j}">
							<span class="epad-ext ${kind}">${esc(ext)}</span>
							<div style="min-width:0;">
								<a class="f-name" href="${url}" target="_blank" rel="noopener" title="${__("Download this file")}">${esc(
						f.attachment || __("(no name)")
					)}</a>
								${meta ? `<div class="f-meta">${esc(meta)}</div>` : ""}
							</div>
							<span class="epad-muted epad-num hide-sm">${fmt_date(f.vr_date)}</span>
							<span class="epad-muted epad-num">${fmt_bytes(f.size)}</span>
						</div>`;
				})
				.join("");
			return `
				<div class="epad-v ${open ? "open" : ""}" data-v="${i}">
					<div class="epad-vh" data-v="${i}">
						<input type="checkbox" class="epad-check-voucher" data-v="${i}">
						<span class="epad-chev">▶</span>
						<div style="min-width:0;">
							<span class="epad-badge ${type_family(v.trc_code)}">${esc(v.trc_code)}</span><span class="epad-vno">${esc(v.vr_no)}</span>
							<span class="epad-tname">${esc(v.trc_name || "")}${v.fy_code ? " · FY " + esc(v.fy_code) : ""}</span>
						</div>
						<div style="min-width:0;">
							<div class="epad-party">${esc(v.label) || `<span class="epad-muted">—</span>`}</div>
							${detail ? `<div class="epad-part">${esc(detail)}</div>` : ""}
						</div>
						<span class="epad-num epad-muted hide-sm">${fmt_date(v.voucher_date || v.last_date)}</span>
						<span class="epad-num hide-sm">${fmt_amount(v.amount, v.currency)}</span>
						<span class="epad-count hide-sm">${v.files.length} ${v.files.length === 1 ? __("file") : __("files")}</span>
						<span class="epad-num epad-muted hide-sm">${fmt_bytes(v.total_bytes)}</span>
					</div>
					<div class="epad-files">${files}</div>
				</div>`;
		}

		bind_results() {
			const me = this;
			const $r = this.$root.find(".epad-results");
			$r.on("click", ".epad-vh", function (e) {
				if ($(e.target).is("input")) return;
				me.set_open(Number($(this).attr("data-v")), !me.open.has(Number($(this).attr("data-v"))));
			});
			$r.on("click", ".epad-expand-all", () => this.vouchers.forEach((_, i) => this.set_open(i, true)));
			$r.on("click", ".epad-collapse-all", () => this.vouchers.forEach((_, i) => this.set_open(i, false)));
			$r.on("change", ".epad-check-all", function () {
				me.select_all(this.checked);
			});
			$r.on("change", ".epad-check-voucher", function () {
				const v = me.vouchers[Number($(this).attr("data-v"))];
				v.files.forEach((f) => (this.checked ? me.selected.add(f.key) : me.selected.delete(f.key)));
				me.refresh_selection();
			});
			$r.on("change", ".epad-check-file", function () {
				const f = me.vouchers[Number($(this).attr("data-v"))].files[Number($(this).attr("data-f"))];
				this.checked ? me.selected.add(f.key) : me.selected.delete(f.key);
				me.refresh_selection();
			});
		}

		set_open(i, open) {
			open ? this.open.add(i) : this.open.delete(i);
			this.$root.find(`.epad-v[data-v="${i}"]`).toggleClass("open", open);
		}

		select_all(on) {
			this.selected = new Set();
			if (on) this.vouchers.forEach((v) => v.files.forEach((f) => this.selected.add(f.key)));
			this.refresh_selection();
		}

		refresh_selection() {
			const me = this;
			let files = 0,
				bytes = 0,
				vouchers = 0;
			this.vouchers.forEach((v, i) => {
				const picked = v.files.filter((f) => me.selected.has(f.key));
				if (picked.length) vouchers++;
				files += picked.length;
				picked.forEach((f) => (bytes += f.size || 0));
				const box = this.$root.find(`.epad-check-voucher[data-v="${i}"]`)[0];
				if (box) {
					box.checked = picked.length === v.files.length && v.files.length > 0;
					box.indeterminate = picked.length > 0 && picked.length < v.files.length;
				}
				this.$root.find(`.epad-v[data-v="${i}"]`).toggleClass("has-sel", picked.length > 0);
			});
			this.$root.find(".epad-check-file").each(function () {
				const f = me.vouchers[Number($(this).attr("data-v"))].files[Number($(this).attr("data-f"))];
				this.checked = me.selected.has(f.key);
			});
			const total = this.result ? this.result.files || 0 : 0;
			const all = this.$root.find(".epad-check-all")[0];
			if (all) {
				all.checked = total > 0 && files === total;
				all.indeterminate = files > 0 && files < total;
			}
			this.selection = { files, bytes, vouchers };
			this.render_stats();
			this.$root.find(".epad-selbar").toggleClass("show", files > 0);
			this.$root
				.find(".epad-selbar .sb-text")
				.html(
					`<b>${num(files)}</b> ${files === 1 ? __("file") : __("files")} ${__("from")} <b>${num(vouchers)}</b> ${
						vouchers === 1 ? __("voucher") : __("vouchers")
					} · <b>${fmt_bytes(bytes)}</b> ${__("selected")}`
				);
		}

		render_stats() {
			const d = this.result || {};
			const s = this.selection || { files: 0, bytes: 0, vouchers: 0 };
			const tile = (label, value, sub, cls) =>
				`<div class="epad-stat ${cls || ""}"><div class="s-label">${label}</div><div class="s-value">${value}</div><div class="s-sub">${
					sub || "&nbsp;"
				}</div></div>`;
			this.$root
				.find(".epad-stats")
				.html(
					tile(__("Vouchers listed"), num((this.vouchers || []).length), this.trc ? esc(this.trc) : __("all types")) +
						tile(__("Files listed"), num(d.files), d.truncated ? __("newest only") : "") +
						tile(__("Size"), fmt_bytes(d.bytes), "") +
						tile(__("Selected"), num(s.files), s.files ? fmt_bytes(s.bytes) : __("tick files or vouchers"), "sel")
				);
		}

		// ── ZIP ─────────────────────────────────────────────────────────────────────────────────
		download_zip() {
			const keys = Array.from(this.selected);
			if (!keys.length) {
				frappe.msgprint(__("Tick the files (or whole vouchers) to download first."));
				return;
			}
			frappe.call({
				method: API + "start_zip",
				args: { keys: JSON.stringify(keys), source: this.source },
				freeze: true,
				freeze_message: __("Starting the ZIP…"),
				callback: (r) => r.message && this.track(r.message),
			});
		}

		track(job) {
			const dialog = new frappe.ui.Dialog({
				title: __("Preparing ZIP"),
				fields: [{ fieldtype: "HTML", fieldname: "body" }],
			});
			const $b = dialog.get_field("body").$wrapper;
			$b.html(`
				<div class="epad-muted" style="margin-bottom:10px;">${esc(job.file_name)}</div>
				<div class="progress" style="height:10px; border-radius:999px; margin-bottom:10px;">
					<div class="progress-bar epad-bar" style="width:0%; border-radius:999px;"></div>
				</div>
				<div class="epad-progress-text">${__("Queued — {0} files, {1}.", [num(job.files), fmt_bytes(job.bytes)])}</div>
				<div class="epad-progress-note epad-muted" style="margin-top:10px;">${__(
					"Files are pulled from the ePromise server, which is slow. You can close this window — the ZIP keeps building and downloads when ready."
				)}</div>`);
			dialog.show();

			const url = "/api/method/" + API + "download_zip?token=" + encodeURIComponent(job.token);
			const poll = () => {
				frappe
					.xcall(API + "zip_status", { token: job.token })
					.then((s) => {
						const pct = s.bytes_total
							? Math.round((100 * (s.bytes_done || 0)) / s.bytes_total)
							: Math.round((100 * (s.done || 0)) / (s.total || 1));
						$b.find(".epad-bar").css("width", (s.status === "done" ? 100 : pct) + "%");

						if (s.status === "done") {
							const missing = s.missing
								? `<div class="text-warning" style="margin-top:6px;">${__(
										"{0} file(s) had no content in ePromise — listed in manifest.csv inside the ZIP.",
										[s.missing]
								  )}</div>`
								: "";
							$b.find(".epad-progress-text").html(
								`<b>${__("Ready")}</b> — ${__("{0} files, ZIP {1}.", [num(s.written), fmt_bytes(s.zip_bytes)])} ` +
									`<a href="${url}">${__("Download again")}</a>${missing}`
							);
							$b.find(".epad-progress-note").hide();
							window.location.href = url;
							if (!dialog.display) {
								frappe.show_alert({ message: __("ePromise ZIP ready — downloading."), indicator: "green" }, 8);
							}
							return;
						}
						if (s.status === "failed") {
							$b.find(".epad-progress-text").html(
								`<span class="text-danger">${__("The ZIP failed")}: ${esc(s.error || "")}</span>`
							);
							$b.find(".epad-progress-note").hide();
							if (!dialog.display) frappe.msgprint(__("The ePromise ZIP failed: {0}", [esc(s.error || "")]));
							return;
						}
						$b.find(".epad-progress-text").html(
							s.status === "queued"
								? __("Waiting for a background worker…")
								: __("Fetched {0} of {1} files ({2} of {3}).", [
										num(s.done),
										num(s.total),
										fmt_bytes(s.bytes_done),
										fmt_bytes(s.bytes_total),
								  ])
						);
						setTimeout(poll, POLL_MS);
					})
					.catch(() => {
						$b.find(".epad-progress-text").html(
							`<span class="text-danger">${__("Lost track of this ZIP. Start it again.")}</span>`
						);
					});
			};
			setTimeout(poll, 800);
		}
	}
})();
