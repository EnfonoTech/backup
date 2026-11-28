# backup/epromise_migration/attachment_download.py
"""ePromise Attachment Download -- list the files ePromise keeps for any voucher(s) and download them as
one ZIP, straight from the ePromise SQL Server.

Powers the "ePromise Attachment Download" desk page. Nothing in ERPNext is read or written for this: the
vouchers do NOT need to exist in ERPNext (that is the whole point -- the "ePromise Attachment
Verification" page is the one that matches files to migrated documents).

Where the files come from: an "ePromise Attachment Source" record (DocType in this module) = one SQL
Server login + an Attachment_* database + optionally the matching voucher database. The page has a Source
dropdown, so several servers/company databases can be browsed side by side. With no source records at
all, ePromise Settings (the migration's own connection) is used instead. The files are in table
ATTACHMENT_DETAIL, one row per file, primary key FY_CODE + TRC_CODE + VR_NO +
SR_NO + DSR_NO, the bytes in `imageobject`. The file NAME (ATTACHMENT) is not unique within a voucher
(the same "Scan.pdf" twice is common), so every file here is addressed by the full primary key, never by
its name. Voucher context (date, party, amount) and readable names (voucher type, employee, document
type) come from the transactional database (Database Name) and are best effort: when a table is missing
there, the listing still works, just with fewer labels.

Why the ZIP is built in a background job: the SQL Server is remote and slow to pull blobs from (measured
on sft-uat 2026-11-28: ~0.35 MB/s), so a ZIP of a few dozen files easily outlives the 120 s web
request timeout. The job writes the ZIP to sites/<site>/private/epromise_attachment_exports/<token>/
(outside private/files, so it never lands in a files backup), reports progress through the cache, and
the finished file is handed out by `download_zip` through Frappe's own private-file response (nginx
X-Accel-Redirect on a bench, so a large ZIP never streams through a gunicorn worker). Exports older than
a day are removed whenever a new one starts.

SQL: every value goes through a bound %(name)s parameter. The only text ever joined into a statement is
a hardcoded column name and the generated placeholder names (see in_clause).

History: this module was attachment_export.py in 37079c5/efbfa71; renamed when sources were added so a
running bench picks the new code up as a fresh import (gunicorn workers that had imported the old module
keep it until their next restart).
"""

import csv
import io
import mimetypes
import os
import re
import shutil
import time
import zipfile
from datetime import datetime
from urllib.parse import quote

import frappe
from frappe import _
from frappe.utils import cint, cstr, flt, getdate, now_datetime

#: Readable names for attachment "voucher types" that are not ledger vouchers at all, so DICTRC has no
#: row for them: EMP = an employee's own documents (VR_NO is the employee code), RHD = a customer's
#: documents (VR_NO is the customer's receivable account number).
BUILTIN_TYPE_NAMES = {"EMP": "Employee Documents", "RHD": "Customer Documents"}

MAX_VOUCHERS = 5000  # voucher numbers accepted in one search
MAX_RANGE = 2000  # widest "from-to" range accepted in the voucher number box
MAX_LIST_ROWS = 3000  # files listed when no voucher numbers are given
MAX_ZIP_FILES = 5000
MAX_ZIP_BYTES = 750 * 1024 * 1024
IN_CHUNK = 500  # values per SQL IN (...) -- SQL Server allows 2100 parameters per statement

EXPORT_DIR = "epromise_attachment_exports"  # under sites/<site>/private/
EXPORT_TTL_SECONDS = 24 * 3600
STATE_KEY = "epromise_attachment_zip:"

#: Already-compressed formats are stored as-is in the ZIP: deflating them again costs CPU for nothing.
STORED_EXTENSIONS = {".jpg", ".jpeg", ".png", ".gif", ".webp", ".pdf", ".zip", ".rar", ".7z", ".docx",
	".xlsx", ".pptx", ".heic", ".mp4", ".mov"}

_META_SELECT = (
	"FY_CODE, TRC_CODE, VR_NO, SR_NO, DSR_NO, ATTACHMENT, REMARKS, sub_code, created_user, "
	"vr_date, DATALENGTH(imageobject) AS blob_size FROM ATTACHMENT_DETAIL"
)

_BLOB_BY_KEY = (
	"SELECT TOP 1 ATTACHMENT, DSR_NO, imageobject FROM ATTACHMENT_DETAIL WHERE FY_CODE = %(fy)s "
	"AND TRC_CODE = %(trc)s AND VR_NO = %(vr)s AND SR_NO = %(sr)s AND DSR_NO = %(dsr)s"
)


# ---------------------------------------------------------------------------------------------------
# access + connections


def _check_role():
	if "System Manager" not in frappe.get_roles():
		frappe.throw(_("Only a System Manager can download ePromise attachments."), frappe.PermissionError)


SOURCE_DOCTYPE = "ePromise Attachment Source"
SETTINGS_SOURCE = "ePromise Settings"  # pseudo source: the migration's own connection


def _sources_table_exists():
	try:
		return bool(frappe.db.table_exists(SOURCE_DOCTYPE))
	except Exception:
		return False


def list_sources():
	"""Enabled sources that name an attachment database, the default first. Falls back to ePromise
	Settings only when no source record exists at all."""
	rows = []
	if _sources_table_exists():
		rows = frappe.get_all(
			SOURCE_DOCTYPE,
			filters={"enabled": 1, "attachment_database": ["is", "set"]},
			fields=["name", "source_name", "host", "attachment_database", "transaction_database", "is_default"],
			order_by="is_default desc, source_name asc",
		)
	out = [{
		"name": r.name, "label": r.source_name or r.name, "host": r.host,
		"attachment_database": r.attachment_database, "transaction_database": r.transaction_database,
		"is_default": cint(r.is_default),
	} for r in rows]
	if not out and not (_sources_table_exists() and frappe.db.count(SOURCE_DOCTYPE)):
		s = frappe.get_single("ePromise Settings")
		if cstr(s.mssql_host).strip():
			out.append({
				"name": SETTINGS_SOURCE, "label": _("ePromise Settings"), "host": cstr(s.mssql_host).strip(),
				"attachment_database": cstr(s.get("attachment_mssql_database") or s.mssql_database).strip(),
				"transaction_database": cstr(s.mssql_database).strip(), "is_default": 1,
			})
	return out


def source_config(source=None, require_enabled=True):
	"""Connection details for `source` (an ePromise Attachment Source name), the default source when
	none is given, or ePromise Settings (only when there are no sources, or asked for by name)."""
	source = cstr(source).strip()
	if not source:
		available = list_sources()
		if not available:
			frappe.throw(_("No ePromise Attachment Source is set up yet. Add one under ePromise Attachment Source."))
		source = available[0]["name"]

	if source == SETTINGS_SOURCE:
		s = frappe.get_single("ePromise Settings")
		return {
			"name": SETTINGS_SOURCE, "label": _("ePromise Settings"),
			"host": cstr(s.mssql_host).strip(), "port": cint(s.mssql_port) or 1433,
			"user": cstr(s.mssql_username).strip(),
			"password": s.get_password("mssql_password", raise_exception=False) or "",
			"attachment_db": cstr(s.get("attachment_mssql_database")).strip() or cstr(s.mssql_database).strip(),
			"transaction_db": cstr(s.mssql_database).strip(),
		}

	if not _sources_table_exists() or not frappe.db.exists(SOURCE_DOCTYPE, source):
		frappe.throw(_("ePromise Attachment Source {0} does not exist.").format(source))
	doc = frappe.get_doc(SOURCE_DOCTYPE, source)
	if require_enabled and not doc.enabled:
		frappe.throw(_("ePromise Attachment Source {0} is disabled.").format(source))
	return {
		"name": doc.name, "label": doc.source_name or doc.name,
		"host": cstr(doc.host).strip(), "port": cint(doc.port) or 1433, "user": cstr(doc.username).strip(),
		"password": doc.get_password("password", raise_exception=False) or "",
		"attachment_db": cstr(doc.attachment_database).strip(),
		"transaction_db": cstr(doc.transaction_database).strip(),
	}


def connect(cfg, database):
	import pymssql

	if not cfg["host"] or not cfg["user"] or not database:
		frappe.throw(_("Source {0} is missing the host, username or database name.").format(cfg["label"]))
	return pymssql.connect(
		server=cfg["host"], port=cfg["port"], database=database, user=cfg["user"], password=cfg["password"],
		as_dict=True, login_timeout=20,
	)


def _connect_attachments(cfg):
	if not cfg["attachment_db"]:
		frappe.throw(_("Source {0} has no Attachment Database yet. Open it and use Scan Server.").format(cfg["label"]))
	return connect(cfg, cfg["attachment_db"])


def _connect_transactions(cfg):
	return connect(cfg, cfg["transaction_db"])


# ---------------------------------------------------------------------------------------------------
# pure helpers (unit tested in test_attachment_export.py)


def parse_voucher_nos(text):
	"""Voucher numbers typed or pasted into the page: one per line, or separated by commas, semicolons or
	spaces. A numeric range "102600100-102600150" expands to every number in it (leading zeros kept when
	both ends have the same width). Duplicates are dropped, first-seen order kept."""
	text = re.sub(r"\s*-\s*", "-", cstr(text).strip())
	out, seen = [], set()

	def add(value):
		if value and value not in seen:
			seen.add(value)
			out.append(value)

	for token in re.split(r"[\s,;]+", text):
		if not token:
			continue
		m = re.fullmatch(r"(\d+)-(\d+)", token)
		if not m:
			add(token)
			continue
		start, end = int(m.group(1)), int(m.group(2))
		if start > end:
			start, end = end, start
		if end - start + 1 > MAX_RANGE:
			frappe.throw(_("The range {0} covers more than {1} voucher numbers. Narrow it down.").format(
				token, MAX_RANGE))
		width = len(m.group(1)) if len(m.group(1)) == len(m.group(2)) else 0
		for n in range(start, end + 1):
			add(str(n).zfill(width))

	if len(out) > MAX_VOUCHERS:
		frappe.throw(_("Search at most {0} voucher numbers at a time ({1} given).").format(MAX_VOUCHERS, len(out)))
	return out


def chunks(values, size=IN_CHUNK):
	for i in range(0, len(values), size):
		yield values[i:i + size]


def in_clause(column, values, prefix, params):
	"""`column IN (%(p0)s, %(p1)s, ...)` with every value bound through `params` -- only the column name
	(always a hardcoded literal at the call site) and the generated placeholder names are joined into
	the SQL text, never a value."""
	names = []
	for i, value in enumerate(values):
		key = prefix + str(i)
		params[key] = value
		names.append("%(" + key + ")s")
	return column + " IN (" + ", ".join(names) + ")"


def num_key(value):
	"""SR_NO / DSR_NO arrive as Decimal('5000'); carry them as plain strings so a row key survives the
	JSON round trip to the browser and back unchanged."""
	if value is None:
		return ""
	try:
		f = float(value)
		return str(int(f)) if f == int(f) else str(value)
	except (TypeError, ValueError):
		return cstr(value)


def row_key(fy_code, trc_code, vr_no, sr_no, dsr_no):
	return "|".join([cstr(fy_code).strip(), cstr(trc_code).strip(), cstr(vr_no).strip(), num_key(sr_no),
		num_key(dsr_no)])


_SIGNATURES = (
	(b"%PDF", ".pdf"), (b"\xff\xd8\xff", ".jpg"), (b"\x89PNG", ".png"), (b"GIF8", ".gif"),
	(b"PK\x03\x04", ".zip"), (b"\xd0\xcf\x11\xe0", ".doc"), (b"II*\x00", ".tif"), (b"MM\x00*", ".tif"),
	(b"BM", ".bmp"),
)


def sniff_extension(blob):
	head = bytes(blob[:8]) if blob else b""
	for magic, ext in _SIGNATURES:
		if head.startswith(magic):
			return ext
	return ".bin"


def clean_component(text, limit=80):
	"""A file or folder name that is valid on Windows, macOS and Linux: no path separators or reserved
	characters, no leading/trailing dots or spaces."""
	text = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "_", cstr(text)).strip(" .")
	return text[:limit].strip(" .")


def file_name_for(attachment, blob, dsr_no):
	name = clean_component(os.path.basename(cstr(attachment).replace("\\", "/")).strip(), 150)
	if not name:
		name = "attachment-" + (num_key(dsr_no) or "file")
	if not os.path.splitext(name)[1] and blob:
		name += sniff_extension(blob)
	return name


def unique_name(name, used):
	"""`name`, or `name (2)`, `name (3)` ... when an earlier member of the same ZIP folder took it."""
	stem, ext = os.path.splitext(name)
	candidate, n = name, 1
	while candidate.lower() in used:
		n += 1
		candidate = stem + " (" + str(n) + ")" + ext
	used.add(candidate.lower())
	return candidate


def voucher_folder(trc_code, vr_no, label=None):
	base = cstr(trc_code).strip() + "-" + cstr(vr_no).strip()
	label = clean_component(label, 60) if label else ""
	return clean_component(base + (" " + label if label else ""), 100) or "voucher"


def safe_download_name(text):
	return re.sub(r"[^A-Za-z0-9._-]+", "-", cstr(text)).strip("-") or "attachments"


def fmt_bytes(n):
	n = flt(n)
	for unit in ("B", "KB", "MB", "GB"):
		if n < 1024 or unit == "GB":
			return ("%.0f %s" if unit == "B" else "%.1f %s") % (n, unit)
		n /= 1024


def write_zip(path, items, fetch_blob, on_progress=None):
	"""Write every item into a new ZIP at `path`, one folder per voucher, plus a manifest.csv listing what
	went in (and what could not be read). `items` are dicts with fy_code, trc_code, trc_name, vr_no, label,
	sr_no, dsr_no, attachment, doc_type, vr_date, blob_size; `fetch_blob(item)` returns the bytes or None.
	A missing blob or a failed read never aborts the ZIP -- it is reported in the manifest instead.
	Returns (manifest_rows, files_written, missing_count)."""
	used_by_folder, manifest = {}, []
	written = missing = bytes_done = 0

	with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, allowZip64=True) as archive:
		for index, item in enumerate(items, 1):
			folder = voucher_folder(item["trc_code"], item["vr_no"], item.get("label"))
			status, member, size = "Included", "", 0
			try:
				blob = fetch_blob(item)
			except Exception as e:
				blob, status = None, "Could not read: " + cstr(e)[:200]

			if blob:
				blob = bytes(blob)
				size = len(blob)
				name = unique_name(file_name_for(item.get("attachment"), blob, item.get("dsr_no")),
					used_by_folder.setdefault(folder, set()))
				member = folder + "/" + name
				info = zipfile.ZipInfo(member, date_time=_zip_time(item.get("vr_date")))
				ext = os.path.splitext(name)[1].lower()
				info.compress_type = zipfile.ZIP_STORED if ext in STORED_EXTENSIONS else zipfile.ZIP_DEFLATED
				info.external_attr = 0o644 << 16
				archive.writestr(info, blob)
				written += 1
				bytes_done += size
			else:
				missing += 1
				if status == "Included":
					status = "No file content in ePromise"

			manifest.append([
				item.get("trc_code"), item.get("trc_name") or "", item.get("vr_no"), item.get("fy_code"),
				item.get("label") or "", member, cstr(item.get("attachment")), item.get("doc_type") or "",
				size, cstr(item.get("vr_date"))[:19], status,
			])
			if on_progress:
				on_progress(index, bytes_done)

		buffer = io.StringIO()
		writer = csv.writer(buffer)
		writer.writerow(["Voucher Type", "Voucher Type Name", "Voucher No", "FY", "Party / Name",
			"File in ZIP", "Original File Name", "Document Type", "Size (bytes)", "Attachment Date", "Status"])
		writer.writerows(manifest)
		archive.writestr("manifest.csv", "﻿" + buffer.getvalue())  # BOM: Excel opens it as UTF-8

	return manifest, written, missing


def _zip_time(value):
	try:
		d = value if isinstance(value, datetime) else datetime.fromisoformat(cstr(value)[:19])
		if d.year >= 1980:
			return (d.year, d.month, d.day, d.hour, d.minute, d.second)
	except (TypeError, ValueError):
		pass
	now = datetime.now()
	return (now.year, now.month, now.day, now.hour, now.minute, now.second)


# ---------------------------------------------------------------------------------------------------
# ePromise lookups


def _type_names(cur_tx):
	names = dict(BUILTIN_TYPE_NAMES)
	try:
		cur_tx.execute("SELECT TRC_CODE, MAX(TRC_NAME) AS TRC_NAME FROM DICTRC GROUP BY TRC_CODE")
		for r in cur_tx.fetchall():
			code = cstr(r["TRC_CODE"]).strip()
			if code and cstr(r["TRC_NAME"]).strip():
				names[code] = cstr(r["TRC_NAME"]).strip()
	except Exception:
		pass  # no DICTRC in this database -- codes stay bare
	return names


def _type_names_cached(cfg):
	"""Voucher type names for a source, cached an hour: the page re-reads the type counts on every date
	change, and opening the voucher database just for these names costs ~1.7 s each time."""
	key = "epromise_attachment_type_names:" + cfg["name"] + ":" + cfg["transaction_db"]
	names = frappe.cache.get_value(key)
	if names:
		return names
	names = dict(BUILTIN_TYPE_NAMES)
	if cfg["transaction_db"]:
		try:
			tx = _connect_transactions(cfg)
			try:
				names = _type_names(tx.cursor())
			finally:
				tx.close()
		except Exception:
			return names  # don't cache a failed lookup
	frappe.cache.set_value(key, names, expires_in_sec=3600)
	return names


def _doc_type_names(cur_tx):
	"""(TRC_CODE, sub_code) -> attachment document type name (e.g. EMP + E14000 -> 'Passport'), from
	ePromise's own attachment-type setup. Best effort."""
	out = {}
	try:
		cur_tx.execute("SELECT TRC_CODE, CODE, NAME FROM ATTACHMENT_TRC_DETAIL")
		for r in cur_tx.fetchall():
			if cstr(r["NAME"]).strip():
				out[(cstr(r["TRC_CODE"]).strip(), cstr(r["CODE"]).strip())] = cstr(r["NAME"]).strip()
	except Exception:
		pass
	return out


def _voucher_details(cur_tx, pairs):
	"""{(trc, vr): {label, vr_date, amount, currency, particulars, bill_no}} for the given vouchers.
	Ledger vouchers come from dichdata (VR_NO is numeric there); EMP from the payroll employee master;
	anything else is simply left without details."""
	out = {}
	by_trc = {}
	employees = []
	for trc, vr in pairs:
		if trc == "EMP":
			employees.append(vr)
		elif vr.isdigit():
			by_trc.setdefault(trc, []).append(int(vr))

	for trc, numbers in by_trc.items():
		for part in chunks(sorted(set(numbers))):
			params = {"trc": trc}
			sql = (
				"SELECT VR_NO, VR_DATE, PAYEE_NAME, supplier_name, ACC_NAME, PARTICULARS, LOCAL_CUR_AMT, "
				"ACC_AMT, CUR_CODE, BILL_NO FROM dichdata WHERE TRC_CODE = %(trc)s AND "
				+ in_clause("VR_NO", part, "v", params) + " ORDER BY VR_DATE DESC"
			)
			try:
				cur_tx.execute(sql, params)
				rows = cur_tx.fetchall()
			except Exception:
				return out  # no dichdata here -- skip details altogether
			for r in rows:
				key = (trc, num_key(r["VR_NO"]))
				if key in out:
					continue  # same voucher number in an older year: keep the newest
				amount = r["LOCAL_CUR_AMT"] if r["LOCAL_CUR_AMT"] is not None else r["ACC_AMT"]
				out[key] = {
					"label": cstr(r["PAYEE_NAME"] or r["supplier_name"] or r["ACC_NAME"]).strip(),
					"vr_date": r["VR_DATE"], "amount": flt(amount) if amount is not None else None,
					"currency": cstr(r["CUR_CODE"]).strip(), "particulars": cstr(r["PARTICULARS"]).strip(),
					"bill_no": cstr(r["BILL_NO"]).strip(),
				}

	for part in chunks(sorted(set(employees))):
		params = {}
		sql = (
			"SELECT CAST(CODE AS VARCHAR(30)) AS CODE, NAME FROM PAY_EMPLOYEE_MASTER WHERE "
			+ in_clause("CAST(CODE AS VARCHAR(30))", part, "e", params)
		)
		try:
			cur_tx.execute(sql, params)
			rows = cur_tx.fetchall()
		except Exception:
			break
		for r in rows:
			out[("EMP", cstr(r["CODE"]).strip())] = {"label": cstr(r["NAME"]).strip()}
	return out


def _filters(trc_code=None, from_date=None, to_date=None, file_name=None):
	"""WHERE fragments (static text) + bound values for the page's filters on ATTACHMENT_DETAIL."""
	where, params = ["imageobject IS NOT NULL"], {}
	if trc_code:
		where.append("TRC_CODE = %(trc)s")
		params["trc"] = trc_code
	if from_date:
		where.append("CAST(vr_date AS DATE) >= %(from_date)s")
		params["from_date"] = str(getdate(from_date))
	if to_date:
		where.append("CAST(vr_date AS DATE) <= %(to_date)s")
		params["to_date"] = str(getdate(to_date))
	if file_name:
		where.append("ATTACHMENT LIKE %(file_name)s")
		params["file_name"] = "%" + file_name + "%"
	return where, params


def _fetch_meta(cfg, trc_code=None, voucher_nos=None, from_date=None, to_date=None, file_name=None, limit=None):
	"""ATTACHMENT_DETAIL rows (no blob) matching the filters. Returns (rows, truncated). Without voucher
	numbers only the newest `limit` files are returned (at most MAX_LIST_ROWS)."""
	where, params = _filters(trc_code, from_date, to_date, file_name)
	limit = min(cint(limit) or MAX_LIST_ROWS, MAX_LIST_ROWS)

	rows, truncated = [], False
	conn = _connect_attachments(cfg)
	try:
		cur = conn.cursor()
		if voucher_nos:
			for part in chunks(voucher_nos):
				p = dict(params)
				clause = in_clause("VR_NO", part, "v", p)
				cur.execute("SELECT " + _META_SELECT + " WHERE " + " AND ".join(where + [clause]), p)
				rows.extend(cur.fetchall())
		else:
			p = dict(params, limit=limit + 1)
			cur.execute(
				"SELECT TOP (%(limit)s) " + _META_SELECT + " WHERE " + " AND ".join(where)
				+ " ORDER BY vr_date DESC", p)
			rows = cur.fetchall()
			if len(rows) > limit:
				rows, truncated = rows[:limit], True
	finally:
		conn.close()
	return rows, truncated


def _describe(cfg, rows):
	"""Group raw ATTACHMENT_DETAIL rows into vouchers and add the readable labels."""
	pairs = {(cstr(r["TRC_CODE"]).strip(), cstr(r["VR_NO"]).strip()) for r in rows}
	type_names, doc_types, details = dict(BUILTIN_TYPE_NAMES), {}, {}
	try:
		conn = _connect_transactions(cfg) if cfg["transaction_db"] else None
	except Exception:
		conn = None  # no transactional database configured -- files still list, just unlabelled
	if conn:
		try:
			cur = conn.cursor()
			type_names = _type_names(cur)
			doc_types = _doc_type_names(cur)
			details = _voucher_details(cur, pairs)
		finally:
			conn.close()

	vouchers = {}
	for r in rows:
		trc, vr, fy = cstr(r["TRC_CODE"]).strip(), cstr(r["VR_NO"]).strip(), cstr(r["FY_CODE"]).strip()
		v = vouchers.get((fy, trc, vr))
		if not v:
			d = details.get((trc, vr), {})
			v = vouchers[(fy, trc, vr)] = {
				"fy_code": fy, "trc_code": trc, "trc_name": type_names.get(trc, ""), "vr_no": vr,
				"label": d.get("label", ""), "voucher_date": d.get("vr_date"), "amount": d.get("amount"),
				"currency": d.get("currency", ""), "particulars": d.get("particulars", ""),
				"bill_no": d.get("bill_no", ""), "files": [], "total_bytes": 0, "last_date": None,
			}
		sub_code = cstr(r["sub_code"]).strip()
		v["files"].append({
			"key": row_key(fy, trc, vr, r["SR_NO"], r["DSR_NO"]),
			"sr_no": num_key(r["SR_NO"]), "dsr_no": num_key(r["DSR_NO"]),
			"attachment": cstr(r["ATTACHMENT"]).strip(), "remarks": cstr(r["REMARKS"]).strip(),
			"doc_type": doc_types.get((trc, sub_code), ""), "sub_code": sub_code,
			"created_user": cstr(r["created_user"]).strip(), "vr_date": r["vr_date"],
			"size": cint(r["blob_size"]),
		})
		v["total_bytes"] += cint(r["blob_size"])
		if r["vr_date"] and (not v["last_date"] or r["vr_date"] > v["last_date"]):
			v["last_date"] = r["vr_date"]

	for v in vouchers.values():
		v["files"].sort(key=lambda f: (flt(f["sr_no"]), flt(f["dsr_no"])))
	return list(vouchers.values())


# ---------------------------------------------------------------------------------------------------
# page API


@frappe.whitelist()
def get_sources():
	"""The Source dropdown: enabled sources (default first), or ePromise Settings when none exist."""
	_check_role()
	return list_sources()


@frappe.whitelist()
def get_overview(source=None, from_date=None, to_date=None, file_name=None):
	"""Source header + per-voucher-type counts. The counts follow the page's date range and file-name
	filter (the type chips re-read them on every change); the totals and first/last attachment date are
	always for the whole source, so the page can say "nothing in this range, newest file is ...".

	Sizes come from ePromise's own `flen` (the stored file length): SUM(DATALENGTH(imageobject)) has to
	touch every blob and took 51 s on Attachment_Trading_Ltd (19.8k files, 8 GB, sft-uat 2026-11-28)
	against 0.3 s for this; flen == DATALENGTH on 300/300 sampled rows there."""
	_check_role()
	cfg = source_config(source)
	file_name = cstr(file_name).strip()
	filtered = bool(from_date or to_date or file_name)
	where, params = _filters(None, from_date, to_date, file_name)

	# whole-source totals don't change with the filters: cache them for a few minutes so a date change
	# costs one query (connect + per-type counts, ~2 s against the remote server) instead of four
	totals_key = "epromise_attachment_totals:" + cfg["name"] + ":" + cfg["attachment_db"]
	total = frappe.cache.get_value(totals_key)
	conn = _connect_attachments(cfg)
	try:
		size_sql = "SUM(CAST(ISNULL(flen, 0) AS BIGINT))"
		cur = conn.cursor()
		try:
			cur.execute(
				"SELECT TRC_CODE, COUNT(*) AS files, COUNT(DISTINCT VR_NO) AS vouchers, " + size_sql + " AS bytes "
				"FROM ATTACHMENT_DETAIL WHERE " + " AND ".join(where) + " GROUP BY TRC_CODE ORDER BY TRC_CODE",
				params,
			)
		except Exception:
			# no flen column in this ePromise version: counts without sizes
			size_sql, cur = "0", conn.cursor()
			cur.execute(
				"SELECT TRC_CODE, COUNT(*) AS files, COUNT(DISTINCT VR_NO) AS vouchers, 0 AS bytes "
				"FROM ATTACHMENT_DETAIL WHERE " + " AND ".join(where) + " GROUP BY TRC_CODE ORDER BY TRC_CODE",
				params,
			)
		types = cur.fetchall()
		if not total:
			cur = conn.cursor()
			cur.execute(
				"SELECT COUNT(*) AS files, COUNT(DISTINCT VR_NO) AS vouchers, " + size_sql + " AS bytes, "
				"MIN(vr_date) AS first_date, MAX(vr_date) AS last_date FROM ATTACHMENT_DETAIL "
				"WHERE imageobject IS NOT NULL"
			)
			row = cur.fetchone()
			total = {"files": cint(row["files"]), "vouchers": cint(row["vouchers"]), "bytes": flt(row["bytes"]),
				"first_date": cstr(row["first_date"] or ""), "last_date": cstr(row["last_date"] or "")}
			frappe.cache.set_value(totals_key, total, expires_in_sec=600)
	finally:
		conn.close()

	names = _type_names_cached(cfg)
	out = [{
		"trc_code": cstr(t["TRC_CODE"]).strip(), "trc_name": names.get(cstr(t["TRC_CODE"]).strip(), ""),
		"files": cint(t["files"]), "vouchers": cint(t["vouchers"]), "bytes": flt(t["bytes"]),
	} for t in types if cstr(t["TRC_CODE"]).strip()]
	return {
		"source": cfg["name"], "label": cfg["label"], "host": cfg["host"],
		"attachment_db": cfg["attachment_db"], "transaction_db": cfg["transaction_db"],
		"filtered": filtered, "types": out,
		"range_files": sum(t["files"] for t in out), "range_vouchers": sum(t["vouchers"] for t in out),
		"range_bytes": sum(t["bytes"] for t in out),
		"files": total["files"], "vouchers": total["vouchers"], "bytes": total["bytes"],
		"first_date": total["first_date"] or None, "last_date": total["last_date"] or None,
	}


@frappe.whitelist()
def search(source=None, trc_code=None, voucher_nos=None, from_date=None, to_date=None, file_name=None, limit=None):
	"""Vouchers with their files for the given filters. Voucher numbers are matched exactly; with none
	given, the newest `limit` files matching the other filters are listed (at most MAX_LIST_ROWS)."""
	_check_role()
	cfg = source_config(source)
	trc_code = cstr(trc_code).strip()
	numbers = parse_voucher_nos(voucher_nos)
	file_name = cstr(file_name).strip()

	rows, truncated = _fetch_meta(cfg, trc_code, numbers, from_date, to_date, file_name, limit)
	vouchers = _describe(cfg, rows)

	if numbers:
		order = {vr: i for i, vr in enumerate(numbers)}
		vouchers.sort(key=lambda v: (order.get(v["vr_no"], len(order)), v["trc_code"], v["fy_code"]))
		found = {v["vr_no"] for v in vouchers}
		not_found = [vr for vr in numbers if vr not in found]
	else:
		vouchers.sort(key=lambda v: v["last_date"] or datetime.min, reverse=True)
		not_found = []

	return {
		"vouchers": vouchers, "not_found": not_found, "truncated": truncated,
		"files": sum(len(v["files"]) for v in vouchers),
		"bytes": sum(v["total_bytes"] for v in vouchers),
	}


@frappe.whitelist()
def download_file(fy_code, trc_code, vr_no, sr_no, dsr_no, source=None):
	"""One file, straight from ePromise."""
	_check_role()
	cfg = source_config(source)
	conn = _connect_attachments(cfg)
	try:
		cur = conn.cursor()
		cur.execute(_BLOB_BY_KEY, {"fy": cstr(fy_code), "trc": cstr(trc_code), "vr": cstr(vr_no),
			"sr": flt(sr_no), "dsr": flt(dsr_no)})
		row = cur.fetchone()
	finally:
		conn.close()
	if not row or not row["imageobject"]:
		frappe.throw(_("This file has no content in ePromise."))

	blob = bytes(row["imageobject"])
	return _attachment_response(blob, file_name_for(row["ATTACHMENT"], blob, row["DSR_NO"]))


def _attachment_response(content, file_name):
	from werkzeug.wrappers import Response

	response = Response(content, mimetype=mimetypes.guess_type(file_name)[0] or "application/octet-stream")
	response.headers["Content-Disposition"] = content_disposition(file_name)
	return response


def content_disposition(file_name):
	"""ASCII fallback plus the RFC 5987 UTF-8 name, so Arabic/accented file names survive."""
	fallback = re.sub(r"[^A-Za-z0-9._ ()-]+", "_", file_name).strip() or "download"
	return 'attachment; filename="' + fallback + "\"; filename*=UTF-8''" + quote(file_name)


# ---------------------------------------------------------------------------------------------------
# ZIP export (background)


def _export_root():
	return frappe.get_site_path("private", EXPORT_DIR)


def _cleanup_old_exports():
	root = _export_root()
	if not os.path.isdir(root):
		return
	cutoff = time.time() - EXPORT_TTL_SECONDS
	for entry in os.listdir(root):
		path = os.path.join(root, entry)
		try:
			if os.path.isdir(path) and os.path.getmtime(path) < cutoff:
				shutil.rmtree(path, ignore_errors=True)
		except OSError:
			pass


def _get_state(token):
	return frappe.cache.get_value(STATE_KEY + token)


def _set_state(token, state):
	frappe.cache.set_value(STATE_KEY + token, state, expires_in_sec=EXPORT_TTL_SECONDS)


def _parse_keys(keys):
	if isinstance(keys, str):
		keys = frappe.parse_json(keys)
	out, seen = [], set()
	for k in keys or []:
		key = cstr(k).strip()
		if key and key.count("|") == 4 and key not in seen:
			seen.add(key)
			out.append(key)
	return out


@frappe.whitelist(methods=["POST"])
def start_zip(keys, source=None):
	"""Queue a ZIP of the chosen files (`keys` = the `key` of each file from `search`). Returns a token to
	poll with `zip_status`."""
	_check_role()
	cfg = source_config(source)
	keys = _parse_keys(keys)
	if not keys:
		frappe.throw(_("Select at least one file."))
	if len(keys) > MAX_ZIP_FILES:
		frappe.throw(_("One ZIP can hold at most {0} files ({1} selected).").format(MAX_ZIP_FILES, len(keys)))

	wanted = set(keys)
	numbers = sorted({k.split("|")[2] for k in keys})
	rows, _truncated = _fetch_meta(cfg, voucher_nos=numbers)
	rows = [r for r in rows if row_key(r["FY_CODE"], r["TRC_CODE"], r["VR_NO"], r["SR_NO"], r["DSR_NO"]) in wanted]
	if not rows:
		frappe.throw(_("None of the selected files were found in ePromise any more."))

	items = []
	for v in _describe(cfg, rows):
		for f in v["files"]:
			items.append({
				"fy_code": v["fy_code"], "trc_code": v["trc_code"], "trc_name": v["trc_name"],
				"vr_no": v["vr_no"], "label": v["label"], "sr_no": f["sr_no"], "dsr_no": f["dsr_no"],
				"attachment": f["attachment"], "doc_type": f["doc_type"], "vr_date": cstr(f["vr_date"]),
				"blob_size": f["size"],
			})
	total_bytes = sum(i["blob_size"] for i in items)
	if total_bytes > MAX_ZIP_BYTES:
		frappe.throw(_("The selected files come to {0}; one ZIP can hold at most {1}. Select fewer files.")
			.format(fmt_bytes(total_bytes), fmt_bytes(MAX_ZIP_BYTES)))

	_cleanup_old_exports()
	token = frappe.generate_hash(length=16)
	types = sorted({i["trc_code"] for i in items})
	voucher_count = len({(i["trc_code"], i["vr_no"]) for i in items})
	zip_name = safe_download_name("-".join([
		"ePromise-attachments", types[0] if len(types) == 1 else "mixed",
		str(voucher_count), "voucher" if voucher_count == 1 else "vouchers",
		now_datetime().strftime("%Y%m%d-%H%M"),
	]) + ".zip")

	_set_state(token, {
		"status": "queued", "user": frappe.session.user, "done": 0, "total": len(items),
		"bytes_done": 0, "bytes_total": total_bytes, "missing": 0, "file_name": zip_name,
		"vouchers": voucher_count, "error": None, "source": cfg["name"], "source_label": cfg["label"],
	})
	# ~0.35 MB/s from the remote SQL Server (sft-uat, 2026-11-28) plus a round trip per file; generous
	# headroom, capped at 2 h.
	timeout = min(7200, max(600, int(total_bytes / (150 * 1024)) + 2 * len(items)))
	frappe.enqueue(
		"backup.epromise_migration.attachment_download.build_zip_job",
		queue="long", timeout=timeout, job_name="epromise_attachment_zip_" + token,
		token=token, items=items, source=cfg["name"],
	)
	return {"token": token, "files": len(items), "bytes": total_bytes, "file_name": zip_name}


def build_zip_job(token, items, source=None):
	state = _get_state(token) or {}
	state.update({"status": "running", "started": cstr(now_datetime())})
	_set_state(token, state)

	folder = os.path.join(_export_root(), token)
	os.makedirs(folder, exist_ok=True)
	final_path = os.path.join(folder, state.get("file_name") or "attachments.zip")
	temp_path = final_path + ".part"
	conn = {"c": None}
	cfg = {"c": None}

	def fetch_blob(item):
		params = {"fy": item["fy_code"], "trc": item["trc_code"], "vr": item["vr_no"],
			"sr": flt(item["sr_no"]), "dsr": flt(item["dsr_no"])}
		for attempt in (1, 2):
			try:
				if conn["c"] is None:
					conn["c"] = _connect_attachments(cfg["c"])
				cur = conn["c"].cursor()
				cur.execute(_BLOB_BY_KEY, params)
				row = cur.fetchone()
				return row["imageobject"] if row else None
			except Exception:
				# a dropped connection mid-export: reconnect once, then let write_zip record the failure
				try:
					if conn["c"] is not None:
						conn["c"].close()
				except Exception:
					pass
				conn["c"] = None
				if attempt == 2:
					raise

	last = {"t": 0.0}

	def on_progress(done, bytes_done):
		if time.time() - last["t"] < 1 and done < len(items):
			return
		last["t"] = time.time()
		state.update({"done": done, "bytes_done": bytes_done})
		_set_state(token, state)

	try:
		cfg["c"] = source_config(source)  # a deleted/disabled source fails the job here, cleanly
		_manifest, written, missing = write_zip(temp_path, items, fetch_blob, on_progress)
		os.replace(temp_path, final_path)
		state.update({
			"status": "done", "done": len(items), "written": written, "missing": missing,
			"zip_bytes": os.path.getsize(final_path), "finished": cstr(now_datetime()),
		})
		_set_state(token, state)
	except Exception as e:
		state.update({"status": "failed", "error": cstr(e)[:500]})
		_set_state(token, state)
		frappe.log_error(title="ePromise attachment ZIP failed", message=frappe.get_traceback())
		if os.path.exists(temp_path):
			os.remove(temp_path)
	finally:
		if conn["c"] is not None:
			try:
				conn["c"].close()
			except Exception:
				pass


def _own_state(token):
	_check_role()
	token = cstr(token).strip()
	state = _get_state(token) if re.fullmatch(r"[0-9a-f]{8,32}", token) else None
	if not state:
		frappe.throw(_("This download has expired or does not exist. Start it again."))
	if state.get("user") != frappe.session.user and frappe.session.user != "Administrator":
		frappe.throw(_("This download belongs to another user."), frappe.PermissionError)
	return token, state


@frappe.whitelist()
def zip_status(token):
	token, state = _own_state(token)
	return {k: state.get(k) for k in ("status", "done", "total", "bytes_done", "bytes_total", "missing",
		"written", "file_name", "error", "zip_bytes", "source_label")}


@frappe.whitelist()
def download_zip(token):
	"""Hand out a finished ZIP through Frappe's private-file response: on a bench behind nginx this is
	an X-Accel-Redirect, so nginx streams the file and no gunicorn worker is tied up however big it is."""
	from frappe.utils.response import send_private_file

	token, state = _own_state(token)
	if state.get("status") != "done":
		frappe.throw(_("The ZIP is not ready yet."))
	file_name = state.get("file_name")
	path = os.path.join(_export_root(), token, file_name)
	if not os.path.exists(path):
		frappe.throw(_("This download has expired. Start it again."))

	response = send_private_file(os.path.join(EXPORT_DIR, token, file_name))
	response.headers["Content-Disposition"] = content_disposition(file_name)
	response.headers["Content-Type"] = "application/zip"
	return response
