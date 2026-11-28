// backup/epromise_migration/page/epromise_attachment_download/epromise_attachment_download.js
//
// ePromise Attachment Download: pick a voucher type and one or many voucher numbers, see every file
// ePromise keeps for them, then download a single file or one ZIP of the selection. Reads the ePromise
// SQL Server directly -- the vouchers do NOT need to exist in ERPNext. The Source dropdown picks which
// server/database to read (DocType "ePromise Attachment Source"; ePromise Settings when none exist).
// Server side: backup/epromise_migration/attachment_download.py
//
// Everything lives inside this IIFE: desk page scripts share the window's global scope, and a top-level
// const/class here would clash with another page script that happens to use the same name.
(function () {
	const API = "backup.epromise_migration.attachment_download.";
	const POLL_MS = 2000;
	const SOURCE_KEY = "epromise_attachment_download:source";

	function remembered_source() {
		try {
			return localStorage.getItem(SOURCE_KEY) || "";
		} catch (e) {
			return "";
		}
	}

	function remember_source(name) {
		try {
			localStorage.setItem(SOURCE_KEY, name || "");
		} catch (e) {
			// private window / blocked storage: just don't remember
		}
	}

	const esc = (v) => frappe.utils.escape_html(v == null ? "" : String(v));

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
		return currency ? `${esc(currency)} ${n}` : n;
	}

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
		if (ctl && wanted) {
			frappe.route_options = null;
			ctl.use_source(wanted);
		}
	};

	class EPromiseAttachmentDownload {
		constructor(page) {
			this.page = page;
			this.vouchers = [];
			this.selected = new Set(); // file keys
			this.expanded = new Set(); // voucher indexes
			this.sources = [];
			this.source = null;
			this.make();
			this.load_sources();
		}

		// ── layout ──────────────────────────────────────────────────────────────────────────────
		make() {
			const me = this;
			this.page.add_button(__("ePromise Migration"), () => frappe.set_route("epromise-migration"));
			this.page.add_button(__("Manage Sources"), () => frappe.set_route("List", "ePromise Attachment Source"));
			this.update_primary();

			this.$body = $(`
				<div class="epad" style="padding: 4px 0 24px;">
					<div class="epad-source small" style="margin-bottom: 12px;"></div>
					<div class="epad-filters"></div>
					<div class="epad-results" style="margin-top: 8px;"></div>
				</div>`).appendTo(this.page.main);
			this.$source = this.$body.find(".epad-source");
			this.$results = this.$body.find(".epad-results");

			this.fields = new frappe.ui.FieldGroup({
				body: this.$body.find(".epad-filters"),
				fields: [
					{
						fieldtype: "Select",
						fieldname: "source",
						label: __("Source"),
						options: [""],
						change: () => {
							const v = me.fields.get_value("source");
							if (v && v !== me.source) me.use_source(v);
						},
					},
					{ fieldtype: "Select", fieldname: "trc_code", label: __("Voucher Type"), options: [""] },
					{ fieldtype: "Data", fieldname: "file_name", label: __("File Name Contains") },
					{ fieldtype: "Column Break" },
					{
						fieldtype: "Small Text",
						fieldname: "voucher_nos",
						label: __("Voucher No(s)"),
						description: __(
							"One per line, or separated by commas or spaces. A range like 102600100-102600150 takes every number in it. Leave empty to list the latest files."
						),
					},
					{ fieldtype: "Column Break" },
					{ fieldtype: "Date", fieldname: "from_date", label: __("Attached From") },
					{ fieldtype: "Date", fieldname: "to_date", label: __("Attached To") },
					{ fieldtype: "Section Break" },
					{ fieldtype: "Button", fieldname: "find", label: __("Find Attachments"), click: () => me.search() },
				],
			});
			this.fields.make();
			this.fields
				.get_field("find")
				.$input.removeClass("btn-default btn-xs")
				.addClass("btn-primary btn-sm");

			// Enter in the file-name box / Ctrl+Enter in the voucher box runs the search
			this.fields.get_field("file_name").$input.on("keydown", (e) => {
				if (e.key === "Enter") me.search();
			});
			this.fields.get_field("voucher_nos").$input.on("keydown", (e) => {
				if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) me.search();
			});

			this.bind_results();
			this.$results.html(
				`<div class="text-muted">${__(
					"Choose a voucher type and/or enter voucher numbers, then Find Attachments."
				)}</div>`
			);
		}

		load_sources() {
			this.$source.html(`<span class="text-muted">${__("Loading sources…")}</span>`);
			frappe.call({
				method: API + "get_sources",
				callback: (r) => {
					this.sources = r.message || [];
					const field = this.fields.get_field("source");
					if (!this.sources.length) {
						field.df.options = [""];
						field.refresh();
						this.$source.html(
							`<div class="alert alert-warning">${__(
								"No ePromise server is set up yet."
							)} <a href="/app/epromise-attachment-source/new">${__("Add an ePromise Attachment Source")}</a></div>`
						);
						return;
					}
					field.df.options = this.sources.map((s) => ({
						value: s.name,
						label: `${s.label} — ${s.attachment_database}${s.host ? " @ " + s.host : ""}`,
					}));
					field.refresh();
					const names = this.sources.map((s) => s.name);
					const wanted =
						this.load_sources_then ||
						(frappe.route_options && frappe.route_options.source) ||
						remembered_source();
					this.load_sources_then = null;
					if (frappe.route_options && frappe.route_options.source) frappe.route_options = null;
					this.use_source(names.includes(wanted) ? wanted : names[0]);
				},
				error: () => this.$source.html(""),
			});
		}

		use_source(name) {
			if (!this.sources.some((s) => s.name === name)) {
				// a source added after the page was opened: reload the list first
				this.load_sources_then = name;
				return this.load_sources();
			}
			this.source = name;
			remember_source(name);
			if (this.fields.get_value("source") !== name) this.fields.set_value("source", name);
			// a new source means new voucher types and different files: start clean
			this.result = null;
			this.vouchers = [];
			this.selected = new Set();
			this.expanded = new Set();
			this.selection = null;
			this.fields.set_value("trc_code", "");
			this.$results.html(
				`<div class="text-muted">${__(
					"Choose a voucher type and/or enter voucher numbers, then Find Attachments."
				)}</div>`
			);
			this.update_primary();
			this.load_overview();
		}

		load_overview() {
			const source = this.source;
			this.$source.html(`<span class="text-muted">${__("Connecting to ePromise…")}</span>`);
			frappe.call({
				method: API + "get_overview",
				args: { source },
				callback: (r) => {
					if (source !== this.source) return; // the user switched source meanwhile
					const o = r.message || {};
					const types = o.types || [];
					const field = this.fields.get_field("trc_code");
					field.df.options = [{ label: __("All types"), value: "" }].concat(
						types.map((t) => ({
							value: t.trc_code,
							label: `${t.trc_code}${t.trc_name ? " — " + t.trc_name : ""} (${t.vouchers} ${__(
								"vouchers"
							)}, ${t.files} ${__("files")})`,
						}))
					);
					field.refresh();
					this.$source.html(
						`<span class="text-muted">${__("Reading")}</span> <b>${esc(o.attachment_db)}</b>` +
							` <span class="text-muted">${__("on")} ${esc(o.host)}` +
							(o.transaction_db ? ` · ${__("voucher details from")} ` : "") +
							`</span>${o.transaction_db ? `<b>${esc(o.transaction_db)}</b>` : ""}` +
							` <span class="text-muted">— ${o.files || 0} ${__("files in")} ${o.vouchers || 0} ${__(
								"vouchers"
							)}, ${fmt_bytes(o.bytes)}. ${__("Vouchers do not need to exist in ERPNext.")}</span>` +
							(o.source === "ePromise Settings"
								? ` <a href="/app/epromise-settings" class="small">${__("Change in ePromise Settings")}</a>`
								: ` <a href="/app/epromise-attachment-source/${encodeURIComponent(o.source)}" class="small">${__(
										"Edit source"
								  )}</a>`)
					);
				},
				error: () => {
					this.$source.html(
						`<div class="alert alert-danger">${__(
							"Could not reach this source's attachment database. Check its host, login and Attachment Database."
						)} <a href="/app/epromise-attachment-source">${__("Open ePromise Attachment Sources")}</a></div>`
					);
				},
			});
		}

		// ── search + render ─────────────────────────────────────────────────────────────────────
		search() {
			if (!this.source) {
				frappe.msgprint(__("Pick a Source first."));
				return;
			}
			const source = this.source;
			const v = this.fields.get_values(true) || {};
			this.$results.html(`<div class="text-muted">${__("Searching ePromise…")}</div>`);
			frappe.call({
				method: API + "search",
				args: {
					source: this.source,
					trc_code: v.trc_code || null,
					voucher_nos: v.voucher_nos || null,
					from_date: v.from_date || null,
					to_date: v.to_date || null,
					file_name: v.file_name || null,
				},
				callback: (r) => {
					if (source !== this.source) return; // switched source while searching
					const d = r.message || {};
					this.result = d;
					this.vouchers = d.vouchers || [];
					this.selected = new Set();
					this.expanded = new Set();
					const asked_for_numbers = !!(v.voucher_nos || "").trim();
					// asked for specific vouchers: take all their files by default
					if (asked_for_numbers) {
						this.vouchers.forEach((vch) => vch.files.forEach((f) => this.selected.add(f.key)));
					}
					if ((d.files || 0) <= 100) this.vouchers.forEach((_, i) => this.expanded.add(i));
					this.render();
				},
				error: () => this.$results.html(""),
			});
		}

		render() {
			const d = this.result || {};
			const parts = [];

			if ((d.not_found || []).length) {
				parts.push(
					`<div class="alert alert-warning small" style="margin-bottom:10px;">${__(
						"No attachments in ePromise for"
					)} ${d.not_found.length} ${__("voucher number(s)")}: ${esc(d.not_found.slice(0, 50).join(", "))}${
						d.not_found.length > 50 ? " …" : ""
					}</div>`
				);
			}
			if (d.truncated) {
				parts.push(
					`<div class="alert alert-info small" style="margin-bottom:10px;">${__(
						"Showing the newest files only. Enter voucher numbers or a date range to narrow the list."
					)}</div>`
				);
			}
			if (!this.vouchers.length) {
				parts.push(`<div class="text-muted">${__("No attachments found for these filters.")}</div>`);
				this.$results.html(parts.join(""));
				this.update_primary();
				return;
			}

			parts.push(`
				<div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:8px;">
					<div class="epad-summary"></div>
					<div>
						<button class="btn btn-default btn-xs epad-select-all">${__("Select all")}</button>
						<button class="btn btn-default btn-xs epad-select-none">${__("Clear selection")}</button>
						<button class="btn btn-default btn-xs epad-expand-all">${__("Expand all")}</button>
						<button class="btn btn-default btn-xs epad-collapse-all">${__("Collapse all")}</button>
					</div>
				</div>
				<div class="table-responsive">
				<table class="table table-bordered epad-table" style="margin-bottom:0;">
					<thead>
						<tr>
							<th style="width:34px;"><input type="checkbox" class="epad-check-all" title="${__("Select all")}"></th>
							<th>${__("Voucher")}</th>
							<th style="width:110px;">${__("Date")}</th>
							<th>${__("Party / Name")}</th>
							<th style="width:140px;" class="text-right">${__("Amount")}</th>
							<th style="width:70px;" class="text-right">${__("Files")}</th>
							<th style="width:90px;" class="text-right">${__("Size")}</th>
						</tr>
					</thead>
					<tbody>${this.vouchers.map((v, i) => this.voucher_rows(v, i)).join("")}</tbody>
				</table>
				</div>`);

			this.$results.html(parts.join(""));
			this.refresh_selection();
		}

		voucher_rows(v, i) {
			const open = this.expanded.has(i);
			const detail = [v.particulars, v.bill_no ? __("Bill") + " " + v.bill_no : ""].filter(Boolean).join(" · ");
			const rows = [
				`<tr class="epad-voucher" data-v="${i}" style="background: var(--subtle-fg);">
					<td><input type="checkbox" class="epad-check-voucher" data-v="${i}"></td>
					<td>
						<a class="epad-toggle" data-v="${i}" style="cursor:pointer; text-decoration:none; display:inline-block; width:14px;">${
							open ? "▾" : "▸"
						}</a>
						<b>${esc(v.trc_code)} ${esc(v.vr_no)}</b>
						${v.trc_name ? `<span class="text-muted small">${esc(v.trc_name)}</span>` : ""}
						${v.fy_code ? `<span class="text-muted small">· FY ${esc(v.fy_code)}</span>` : ""}
					</td>
					<td>${fmt_date(v.voucher_date || v.last_date)}</td>
					<td>${esc(v.label)}${detail ? `<div class="text-muted small">${esc(detail)}</div>` : ""}</td>
					<td class="text-right">${fmt_amount(v.amount, v.currency)}</td>
					<td class="text-right">${v.files.length}</td>
					<td class="text-right">${fmt_bytes(v.total_bytes)}</td>
				</tr>`,
			];
			v.files.forEach((f, j) => {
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
				rows.push(`
					<tr class="epad-file" data-v="${i}" data-f="${j}" style="${open ? "" : "display:none;"}">
						<td><input type="checkbox" class="epad-check-file" data-v="${i}" data-f="${j}"></td>
						<td colspan="3" style="padding-left:34px;">
							<a href="${url}" target="_blank" rel="noopener" title="${__("Download this file")}">${esc(
								f.attachment || __("(no name)")
							)}</a>
							${meta ? `<span class="text-muted small"> — ${esc(meta)}</span>` : ""}
						</td>
						<td class="text-muted small text-right">${fmt_date(f.vr_date)}</td>
						<td></td>
						<td class="text-right small">${fmt_bytes(f.size)}</td>
					</tr>`);
			});
			return rows.join("");
		}

		bind_results() {
			const me = this;
			this.$results.on("click", ".epad-toggle", function () {
				const i = Number($(this).attr("data-v"));
				me.set_expanded(i, !me.expanded.has(i));
			});
			this.$results.on("click", ".epad-expand-all", () => this.vouchers.forEach((_, i) => this.set_expanded(i, true)));
			this.$results.on("click", ".epad-collapse-all", () =>
				this.vouchers.forEach((_, i) => this.set_expanded(i, false))
			);
			this.$results.on("click", ".epad-select-all", () => this.select_all(true));
			this.$results.on("click", ".epad-select-none", () => this.select_all(false));
			this.$results.on("change", ".epad-check-all", function () {
				me.select_all(this.checked);
			});
			this.$results.on("change", ".epad-check-voucher", function () {
				const v = me.vouchers[Number($(this).attr("data-v"))];
				v.files.forEach((f) => (this.checked ? me.selected.add(f.key) : me.selected.delete(f.key)));
				me.refresh_selection();
			});
			this.$results.on("change", ".epad-check-file", function () {
				const f = me.vouchers[Number($(this).attr("data-v"))].files[Number($(this).attr("data-f"))];
				this.checked ? me.selected.add(f.key) : me.selected.delete(f.key);
				me.refresh_selection();
			});
		}

		set_expanded(i, open) {
			open ? this.expanded.add(i) : this.expanded.delete(i);
			this.$results.find(`.epad-file[data-v="${i}"]`).toggle(open);
			this.$results.find(`.epad-toggle[data-v="${i}"]`).text(open ? "▾" : "▸");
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
				const box = this.$results.find(`.epad-check-voucher[data-v="${i}"]`)[0];
				if (box) {
					box.checked = picked.length === v.files.length && v.files.length > 0;
					box.indeterminate = picked.length > 0 && picked.length < v.files.length;
				}
			});
			this.$results.find(".epad-check-file").each(function () {
				const f = me.vouchers[Number($(this).attr("data-v"))].files[Number($(this).attr("data-f"))];
				this.checked = me.selected.has(f.key);
			});
			const total = this.result ? this.result.files || 0 : 0;
			const all = this.$results.find(".epad-check-all")[0];
			if (all) {
				all.checked = total > 0 && files === total;
				all.indeterminate = files > 0 && files < total;
			}
			const r = this.result || {};
			this.$results
				.find(".epad-summary")
				.html(
					`<b>${this.vouchers.length}</b> ${__("vouchers")} · <b>${r.files || 0}</b> ${__("files")} · ${fmt_bytes(
						r.bytes
					)}` +
						` <span class="text-muted">— ${__("selected")}: ${files} ${__("files in")} ${vouchers} ${__(
							"vouchers"
						)} (${fmt_bytes(bytes)})</span>`
				);
			this.selection = { files, bytes, vouchers };
			this.update_primary();
		}

		update_primary() {
			const s = this.selection || { files: 0, bytes: 0 };
			const label = s.files
				? __("Download ZIP ({0} files, {1})", [s.files, fmt_bytes(s.bytes)])
				: __("Download ZIP");
			this.page.set_primary_action(label, () => this.download_zip(), "download");
			this.page.btn_primary.prop("disabled", !s.files);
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
				<div class="small text-muted" style="margin-bottom:8px;">${esc(job.file_name)}</div>
				<div class="progress" style="height:14px; margin-bottom:8px;">
					<div class="progress-bar epad-bar" style="width:0%;"></div>
				</div>
				<div class="epad-progress-text small">${__("Queued — {0} files, {1}.", [job.files, fmt_bytes(job.bytes)])}</div>
				<div class="epad-progress-note text-muted small" style="margin-top:8px;">${__(
					"Files are pulled from the ePromise server, which is slow; you can close this window — the ZIP keeps building and downloads when ready."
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
								`<b>${__("Ready")}</b> — ${__("{0} files, ZIP {1}.", [s.written || 0, fmt_bytes(s.zip_bytes)])} ` +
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
										s.done || 0,
										s.total || 0,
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
