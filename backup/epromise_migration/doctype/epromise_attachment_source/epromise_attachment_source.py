# backup/epromise_migration/doctype/epromise_attachment_source/epromise_attachment_source.py
"""ePromise Attachment Source -- one ePromise SQL Server connection the "ePromise Attachment Download"
page can read legacy attachments from. Several sources = several servers/company databases in the
page's Source dropdown, independent of ePromise Settings (which stays the migration's own connection).

Database names are only ever passed to the server as bound parameters or as the `database` argument of
the connection; the Scan Server query quotes them server-side with QUOTENAME. The name check in
validate() is a second fence, not the only one.
"""

import difflib
import re

import frappe
from frappe import _
from frappe.model.document import Document
from frappe.utils import cint, cstr

DB_NAME = re.compile(r"^[A-Za-z0-9_.\- ]{1,128}$")

_SCAN_DATABASES = (
	"SELECT name, OBJECT_ID(QUOTENAME(name) + '.dbo.ATTACHMENT_DETAIL') AS att_id, "
	"OBJECT_ID(QUOTENAME(name) + '.dbo.dichdata') AS tx_id "
	"FROM sys.databases WHERE state_desc = 'ONLINE' AND database_id > 4 ORDER BY name"
)
_ROWS_ATTACHMENTS = (
	"SET NOCOUNT ON; DECLARE @oid INT = OBJECT_ID(QUOTENAME(%(db)s) + '.dbo.ATTACHMENT_DETAIL'); "
	"DECLARE @sql NVARCHAR(MAX) = N'SELECT SUM(rows) AS n FROM ' + QUOTENAME(%(db)s) "
	"+ N'.sys.partitions WHERE object_id = @oid AND index_id IN (0, 1)'; "
	"EXEC sp_executesql @sql, N'@oid INT', @oid = @oid"
)
_COUNT_ATTACHMENTS = (
	"SET NOCOUNT ON; DECLARE @sql NVARCHAR(MAX) = N'SELECT COUNT(*) AS files, MIN(vr_date) AS first_date, "
	"MAX(vr_date) AS last_date FROM ' + QUOTENAME(%(db)s) + N'.dbo.ATTACHMENT_DETAIL WHERE imageobject IS NOT NULL'; "
	"EXEC sp_executesql @sql"
)
# One round trip for the whole server. Every per-database query costs a network round trip to the
# ePromise server (~0.35 s from the AWS UAT), so looping 37 + 20 databases took 23-26 s. This batch walks
# sys.databases server-side and collects everything into a table variable. Each database sits in its own
# TRY/CATCH: the SFT server has a database ("test") that sys.databases calls ONLINE but that fails to open
# (error 945), and one such database must not sink the scan. Names come from sys.databases and are quoted
# with QUOTENAME; no value from Python is spliced in.
_BATCH_SCAN = """
SET NOCOUNT ON;
DECLARE @r TABLE (name NVARCHAR(128), kind CHAR(1), n BIGINT, first_date DATETIME, last_date DATETIME);
DECLARE @db NVARCHAR(128), @sql NVARCHAR(MAX), @n BIGINT, @f DATETIME, @l DATETIME, @oid INT;
DECLARE dbs CURSOR LOCAL FAST_FORWARD FOR
	SELECT name FROM sys.databases WHERE state_desc = 'ONLINE' AND database_id > 4 ORDER BY name;
OPEN dbs;
FETCH NEXT FROM dbs INTO @db;
WHILE @@FETCH_STATUS = 0
BEGIN
	BEGIN TRY
		IF OBJECT_ID(QUOTENAME(@db) + N'.dbo.ATTACHMENT_DETAIL') IS NOT NULL
		BEGIN
			SET @sql = N'SELECT @n = COUNT(*), @f = MIN(vr_date), @l = MAX(vr_date) FROM ' + QUOTENAME(@db)
				+ N'.dbo.ATTACHMENT_DETAIL WHERE imageobject IS NOT NULL';
			EXEC sp_executesql @sql, N'@n BIGINT OUTPUT, @f DATETIME OUTPUT, @l DATETIME OUTPUT',
				@n = @n OUTPUT, @f = @f OUTPUT, @l = @l OUTPUT;
			INSERT INTO @r VALUES (@db, 'A', @n, @f, @l);
		END
		SET @oid = OBJECT_ID(QUOTENAME(@db) + N'.dbo.dichdata');
		IF @oid IS NOT NULL
		BEGIN
			SET @sql = N'SELECT @n = SUM(rows) FROM ' + QUOTENAME(@db)
				+ N'.sys.partitions WHERE object_id = @oid AND index_id IN (0, 1)';
			EXEC sp_executesql @sql, N'@oid INT, @n BIGINT OUTPUT', @oid = @oid, @n = @n OUTPUT;
			INSERT INTO @r VALUES (@db, 'V', @n, NULL, NULL);
		END
	END TRY
	BEGIN CATCH
		-- a database that cannot be opened is simply left out
	END CATCH;
	FETCH NEXT FROM dbs INTO @db;
END
CLOSE dbs;
DEALLOCATE dbs;
SELECT name, kind, n, first_date, last_date FROM @r ORDER BY kind, name;
"""

# Voucher tables are big (up to 1.2M rows): COUNT(*) + MIN/MAX(VR_DATE) over 20 of them made a scan take
# 34 s on the SFT server (2026-11-28). SQL Server's stored row count is instant and plenty for picking.
_COUNT_VOUCHERS = (
	"SET NOCOUNT ON; DECLARE @oid INT = OBJECT_ID(QUOTENAME(%(db)s) + '.dbo.dichdata'); "
	"DECLARE @sql NVARCHAR(MAX) = N'SELECT SUM(rows) AS vouchers FROM ' + QUOTENAME(%(db)s) "
	"+ N'.sys.partitions WHERE object_id = @oid AND index_id IN (0, 1)'; "
	"EXEC sp_executesql @sql, N'@oid INT', @oid = @oid"
)


class ePromiseAttachmentSource(Document):
	def validate(self):
		for field in ("source_name", "host", "username", "attachment_database", "transaction_database"):
			self.set(field, cstr(self.get(field)).strip())
		self.port = cint(self.port) or 1433
		for field in ("attachment_database", "transaction_database"):
			value = self.get(field)
			if value and not DB_NAME.match(value):
				frappe.throw(_("{0} may only contain letters, digits, spaces, dot, dash and underscore.").format(
					_(self.meta.get_label(field))))
		if self.is_default and not self.enabled:
			frappe.throw(_("A disabled source cannot be the default."))

	def on_update(self):
		# only one default: this one wins, the rest are cleared quietly
		if self.is_default:
			for name in frappe.get_all(self.doctype, filters={"is_default": 1, "name": ["!=", self.name]}, pluck="name"):
				frappe.db.set_value(self.doctype, name, "is_default", 0, update_modified=False)


def _load(source):
	if "System Manager" not in frappe.get_roles():
		frappe.throw(_("Only a System Manager can use ePromise attachment sources."), frappe.PermissionError)
	from backup.epromise_migration.attachment_download import source_config

	return source_config(source, require_enabled=False)


@frappe.whitelist()
def test_connection(source):
	"""Try the saved connection: the attachment database (file count) and, if set, the voucher database."""
	from backup.epromise_migration.attachment_download import connect

	cfg = _load(source)
	out = {"attachment": None, "transaction": None}

	if cfg["attachment_db"]:
		try:
			conn = connect(cfg, cfg["attachment_db"])
			try:
				cur = conn.cursor()
				cur.execute("SELECT COUNT(*) AS files, MAX(vr_date) AS last_date FROM ATTACHMENT_DETAIL "
					"WHERE imageobject IS NOT NULL")
				row = cur.fetchone()
				out["attachment"] = {"ok": True, "files": cint(row["files"]), "last_date": row["last_date"]}
			finally:
				conn.close()
		except Exception as e:
			out["attachment"] = {"ok": False, "error": cstr(e)[:300]}

	if cfg["transaction_db"]:
		try:
			conn = connect(cfg, cfg["transaction_db"])
			try:
				cur = conn.cursor()
				cur.execute("SELECT COUNT(*) AS vouchers, MAX(VR_DATE) AS last_date FROM dichdata")
				row = cur.fetchone()
				out["transaction"] = {"ok": True, "vouchers": cint(row["vouchers"]), "last_date": row["last_date"]}
			finally:
				conn.close()
		except Exception as e:
			out["transaction"] = {"ok": False, "error": cstr(e)[:300]}

	if not cfg["attachment_db"] and not cfg["transaction_db"]:
		# no database picked yet: at least prove the server login works
		conn = connect(cfg, "master")
		conn.close()
		out["server_only"] = True
	return out


@frappe.whitelist()
def scan_server(source):
	"""Every online database on the source's server that holds ePromise attachments (ATTACHMENT_DETAIL)
	or vouchers (dichdata), with counts and date ranges, plus a best-guess voucher database for each
	attachment database (by name)."""
	from backup.epromise_migration.attachment_download import connect

	cfg = _load(source)
	conn = None
	for database in ("master", cfg["attachment_db"], cfg["transaction_db"]):
		if not database:
			continue
		try:
			conn = connect(cfg, database)
			break
		except Exception:
			conn = None
	if conn is None:
		frappe.throw(_("Could not log in to {0} with this source's username and password.").format(cfg["host"]))

	try:
		try:
			attachments, vouchers = _scan_batched(conn, cfg)
		except Exception:
			# e.g. a login that cannot open every database: ask database by database instead
			conn.close()
			conn = connect(cfg, database)
			attachments, vouchers = _scan_one_by_one(conn, cfg)
	finally:
		conn.close()

	tx_names = [v["name"] for v in vouchers]
	for a in attachments:
		a["suggested_transaction_database"] = suggest_voucher_database(a["name"], tx_names)
	return {"host": cfg["host"], "attachment_databases": attachments, "voucher_databases": vouchers}


def _scan_batched(conn, cfg):
	cur = conn.cursor()
	cur.execute(_BATCH_SCAN)
	attachments, vouchers = [], []
	for r in cur.fetchall():
		name = cstr(r["name"])
		if r["kind"] == "A":
			# every ePromise company database carries an (empty) ATTACHMENT_DETAIL table of its own; only
			# the ones that actually hold files are worth offering
			if cint(r["n"]) > 0 or name == cfg["attachment_db"]:
				attachments.append({"name": name, "files": cint(r["n"]), "first_date": r["first_date"],
					"last_date": r["last_date"]})
		else:
			vouchers.append({"name": name, "vouchers": cint(r["n"])})
	return attachments, vouchers


def _scan_one_by_one(conn, cfg):
	attachments, vouchers = [], []
	cur = conn.cursor()
	cur.execute(_SCAN_DATABASES)
	for db in cur.fetchall():
		name = cstr(db["name"])
		if db["att_id"]:
			# the stored row count rules the empty tables out at once; the real count runs on the rest
			if not cint(_first_row(conn, _ROWS_ATTACHMENTS, name).get("n")) and name != cfg["attachment_db"]:
				row = {}
			else:
				row = _first_row(conn, _COUNT_ATTACHMENTS, name)
			if cint(row.get("files")) > 0 or name == cfg["attachment_db"]:
				attachments.append({"name": name, "files": cint(row.get("files")),
					"first_date": row.get("first_date"), "last_date": row.get("last_date")})
		if db["tx_id"]:
			vouchers.append({"name": name, "vouchers": cint(_first_row(conn, _COUNT_VOUCHERS, name).get("vouchers"))})
	return attachments, vouchers


def _first_row(conn, sql, database):
	try:
		cur = conn.cursor()
		cur.execute(sql, {"db": database})
		return cur.fetchone() or {}
	except Exception:
		return {}


def _stem(name):
	name = cstr(name).lower()
	for prefix in ("epromis_attachment", "attachment", "epromis", "steelforce", "sf"):
		if name.startswith(prefix):
			name = name[len(prefix):]
			break
	return name.strip("_- ")


def suggest_voucher_database(attachment_db, voucher_dbs):
	"""Closest voucher database by name: Attachment_Trading_Ltd -> SF_Trading_Ltd, Attachment_Bahrain26 ->
	SteelForce_Bahrain_26. Only a suggestion for the Scan Server dialog; the user confirms it."""
	stem = _stem(attachment_db)
	best, best_score = "", 0.0
	for name in voucher_dbs:
		score = difflib.SequenceMatcher(None, stem, _stem(name)).ratio()
		if score > best_score:
			best, best_score = name, score
	return best if best_score >= 0.6 else ""
