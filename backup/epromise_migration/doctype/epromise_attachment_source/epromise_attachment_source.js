// backup/epromise_migration/doctype/epromise_attachment_source/epromise_attachment_source.js
const EPAS_METHOD = "backup.epromise_migration.doctype.epromise_attachment_source.epromise_attachment_source.";

frappe.ui.form.on("ePromise Attachment Source", {
	refresh(frm) {
		if (frm.is_new()) {
			frm.set_intro(
				__("Fill in the server and login, save, then use Scan Server to pick the databases."),
				"blue"
			);
			return;
		}
		frm.set_intro("");

		frm.add_custom_button(__("Test Connection"), () => epas_saved(frm, () => epas_test(frm)));
		frm.add_custom_button(__("Scan Server"), () => epas_saved(frm, () => epas_scan(frm)));
		if (frm.doc.enabled && frm.doc.attachment_database) {
			frm.add_custom_button(__("Open Attachment Download"), () => {
				frappe.route_options = { source: frm.doc.name };
				frappe.set_route("epromise-attachment-download");
			});
		}
	},
});

// both actions use the SAVED login (the password never travels back to the browser), so unsaved edits
// would silently be ignored -- ask for a save first instead.
function epas_saved(frm, fn) {
	if (frm.is_dirty()) {
		frappe.msgprint(__("Save the source first, then try again."));
		return;
	}
	fn();
}

function epas_date(v) {
	return v ? frappe.datetime.str_to_user(String(v).slice(0, 10)) : "";
}

function epas_test(frm) {
	frappe.call({
		method: EPAS_METHOD + "test_connection",
		args: { source: frm.doc.name },
		freeze: true,
		freeze_message: __("Connecting to {0}…", [frm.doc.host]),
		callback(r) {
			const d = r.message || {};
			const line = (label, res, what) => {
				if (!res) return "";
				return res.ok
					? `<div>✅ <b>${label}</b>: ${res[what]} ${what === "files" ? __("files") : __("vouchers")}${
							res.last_date ? `, ${__("latest")} ${epas_date(res.last_date)}` : ""
					  }</div>`
					: `<div>❌ <b>${label}</b>: ${frappe.utils.escape_html(res.error || "")}</div>`;
			};
			const html =
				(d.server_only ? `<div>✅ ${__("Login to the server works. Now use Scan Server to pick the databases.")}</div>` : "") +
				line(__("Attachment Database") + " " + frappe.utils.escape_html(frm.doc.attachment_database || ""), d.attachment, "files") +
				line(__("Voucher Database") + " " + frappe.utils.escape_html(frm.doc.transaction_database || ""), d.transaction, "vouchers");
			frappe.msgprint({ title: __("Connection"), message: html, indicator: "blue" });
		},
	});
}

function epas_scan(frm) {
	frappe.call({
		method: EPAS_METHOD + "scan_server",
		args: { source: frm.doc.name },
		freeze: true,
		freeze_message: __("Scanning databases on {0}…", [frm.doc.host]),
		callback(r) {
			const d = r.message || {};
			const atts = d.attachment_databases || [];
			const txs = d.voucher_databases || [];
			if (!atts.length) {
				frappe.msgprint(__("No database with ePromise attachments (ATTACHMENT_DETAIL) was found on {0}.", [d.host]));
				return;
			}
			const range = (x) =>
				x.first_date || x.last_date ? ` · ${epas_date(x.first_date)} – ${epas_date(x.last_date)}` : "";
			const att_options = atts.map((a) => ({
				value: a.name,
				label: `${a.name} — ${a.files.toLocaleString()} ${__("files")}${range(a)}`,
			}));
			const tx_options = [{ value: "", label: __("(none)") }].concat(
				txs.map((t) => ({
					value: t.name,
					label: `${t.name} — ${t.vouchers.toLocaleString()} ${__("vouchers")}${range(t)}`,
				}))
			);
			const suggested = {};
			atts.forEach((a) => (suggested[a.name] = a.suggested_transaction_database || ""));

			const start_att =
				frm.doc.attachment_database && suggested.hasOwnProperty(frm.doc.attachment_database)
					? frm.doc.attachment_database
					: atts.slice().sort((a, b) => b.files - a.files)[0].name;

			const dialog = new frappe.ui.Dialog({
				title: __("Databases on {0}", [d.host]),
				size: "large",
				fields: [
					{
						fieldtype: "Select",
						fieldname: "attachment_database",
						label: __("Attachment Database"),
						options: att_options,
						default: start_att,
						reqd: 1,
						change() {
							const s = suggested[dialog.get_value("attachment_database")];
							if (s) dialog.set_value("transaction_database", s);
						},
					},
					{
						fieldtype: "Select",
						fieldname: "transaction_database",
						label: __("Voucher Database"),
						options: tx_options,
						default: frm.doc.transaction_database || suggested[start_att] || "",
						description: __(
							"Suggested by name — check the date ranges match. Only used for voucher type names, party, amount and employee names."
						),
					},
				],
				primary_action_label: __("Use These"),
				primary_action(values) {
					frm.set_value("attachment_database", values.attachment_database);
					frm.set_value("transaction_database", values.transaction_database || "");
					dialog.hide();
					frappe.show_alert({ message: __("Databases set — save the source."), indicator: "blue" });
				},
			});
			dialog.show();
		},
	});
}
