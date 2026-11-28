# backup/epromise_migration/test_attachment_download.py
"""Unit tests for the pure parts of attachment_download (no SQL Server, no database writes).

Run inside a bench (needs frappe importable and a site for frappe.throw's translation lookup):
	cd frappe-bench/sites && ../env/bin/python -m unittest backup.epromise_migration.test_attachment_download
"""

import csv
import io
import os
import tempfile
import unittest
import zipfile

from backup.epromise_migration import attachment_download as ae


class TestParseVoucherNos(unittest.TestCase):
	def test_separators_dedupe_and_order(self):
		self.assertEqual(
			ae.parse_voucher_nos("102600870, 102600621\n102600870;  26030\t1005"),
			["102600870", "102600621", "26030", "1005"],
		)

	def test_empty(self):
		self.assertEqual(ae.parse_voucher_nos(None), [])
		self.assertEqual(ae.parse_voucher_nos("  \n "), [])

	def test_range_expands_both_directions_and_with_spaces(self):
		self.assertEqual(ae.parse_voucher_nos("100-103"), ["100", "101", "102", "103"])
		self.assertEqual(ae.parse_voucher_nos("103 - 101"), ["101", "102", "103"])

	def test_range_keeps_leading_zeros_of_equal_width_ends(self):
		self.assertEqual(ae.parse_voucher_nos("0098-0101"), ["0098", "0099", "0100", "0101"])

	def test_non_numeric_token_with_dash_is_kept_as_is(self):
		self.assertEqual(ae.parse_voucher_nos("ABC-12, 130302A0004"), ["ABC-12", "130302A0004"])

	def test_too_wide_range_refused(self):
		with self.assertRaises(Exception):
			ae.parse_voucher_nos("1-" + str(ae.MAX_RANGE + 5))


class TestNames(unittest.TestCase):
	def test_in_clause_binds_every_value(self):
		params = {}
		sql = ae.in_clause("VR_NO", ["1'; DROP TABLE x--", "2"], "v", params)
		self.assertEqual(sql, "VR_NO IN (%(v0)s, %(v1)s)")
		self.assertEqual(params, {"v0": "1'; DROP TABLE x--", "v1": "2"})

	def test_num_key_and_row_key(self):
		from decimal import Decimal

		self.assertEqual(ae.num_key(Decimal("5000")), "5000")
		self.assertEqual(ae.num_key(None), "")
		self.assertEqual(ae.row_key("10", " EMP", "1005 ", Decimal("13001"), Decimal("26607")),
			"10|EMP|1005|13001|26607")

	def test_unique_name_is_case_insensitive(self):
		used = set()
		self.assertEqual(ae.unique_name("Scan.pdf", used), "Scan.pdf")
		self.assertEqual(ae.unique_name("scan.PDF", used), "scan (2).PDF")
		self.assertEqual(ae.unique_name("Scan.pdf", used), "Scan (3).pdf")

	def test_file_name_for(self):
		self.assertEqual(ae.file_name_for("C:\\scans\\iqama.jpg", b"x", 1), "iqama.jpg")
		self.assertEqual(ae.file_name_for(None, b"%PDF-1.7", "26607"), "attachment-26607.pdf")
		self.assertEqual(ae.file_name_for("passport", b"\xff\xd8\xff\xe0", 2), "passport.jpg")
		self.assertEqual(ae.file_name_for('bad:na*me?.pdf', b"x", 3), "bad_na_me_.pdf")

	def test_voucher_folder(self):
		self.assertEqual(ae.voucher_folder("EMP", "1005", "SHAMSU / KHAN"), "EMP-1005 SHAMSU _ KHAN")
		self.assertEqual(ae.voucher_folder("003", "102600870"), "003-102600870")

	def test_content_disposition_keeps_unicode_name(self):
		header = ae.content_disposition("فاتورة 1.pdf")
		self.assertTrue(header.startswith('attachment; filename="'))
		self.assertIn("filename*=UTF-8''%D9%81", header)


class TestWriteZip(unittest.TestCase):
	def test_folders_duplicates_missing_and_manifest(self):
		items = [
			{"fy_code": "10", "trc_code": "EMP", "trc_name": "Employee Documents", "vr_no": "1005",
				"label": "SHAMSU", "sr_no": "13001", "dsr_no": "1", "attachment": "Scan.pdf",
				"doc_type": "Iqama", "vr_date": "2025-03-26 12:51:48", "blob_size": 8},
			{"fy_code": "10", "trc_code": "EMP", "trc_name": "Employee Documents", "vr_no": "1005",
				"label": "SHAMSU", "sr_no": "13001", "dsr_no": "2", "attachment": "Scan.pdf",
				"doc_type": "", "vr_date": "2025-03-26 12:51:48", "blob_size": 4},
			{"fy_code": "10", "trc_code": "003", "trc_name": "Cash Payment Voucher", "vr_no": "102600870",
				"label": "", "sr_no": "1", "dsr_no": "3", "attachment": "gone.jpg", "doc_type": "",
				"vr_date": "", "blob_size": 0},
			{"fy_code": "10", "trc_code": "003", "trc_name": "Cash Payment Voucher", "vr_no": "102600870",
				"label": "", "sr_no": "1", "dsr_no": "4", "attachment": "boom.jpg", "doc_type": "",
				"vr_date": "", "blob_size": 0},
		]
		blobs = {"1": b"%PDF-one", "2": b"%PDF", "3": None}

		def fetch(item):
			if item["dsr_no"] == "4":
				raise RuntimeError("connection reset")
			return blobs[item["dsr_no"]]

		progress = []
		with tempfile.TemporaryDirectory() as tmp:
			path = os.path.join(tmp, "out.zip")
			manifest, written, missing = ae.write_zip(path, items, fetch, lambda d, b: progress.append((d, b)))
			self.assertEqual((written, missing), (2, 2))
			with zipfile.ZipFile(path) as z:
				names = sorted(z.namelist())
				self.assertEqual(names, ["EMP-1005 SHAMSU/Scan (2).pdf", "EMP-1005 SHAMSU/Scan.pdf", "manifest.csv"])
				self.assertEqual(z.read("EMP-1005 SHAMSU/Scan.pdf"), b"%PDF-one")
				self.assertIsNone(z.testzip())
				rows = list(csv.reader(io.StringIO(z.read("manifest.csv").decode("utf-8-sig"))))
		self.assertEqual(rows[0][0], "Voucher Type")
		self.assertEqual(len(rows), 5)
		self.assertEqual(rows[3][-1], "No file content in ePromise")
		self.assertTrue(rows[4][-1].startswith("Could not read: connection reset"))
		self.assertEqual(progress[-1], (4, 12))


if __name__ == "__main__":
	unittest.main()


class TestSuggestVoucherDatabase(unittest.TestCase):
	def test_pairs_by_name(self):
		from backup.epromise_migration.doctype.epromise_attachment_source.epromise_attachment_source import (
			suggest_voucher_database,
		)

		vouchers = ["SF_Trading_Ltd", "SF_Trading_Ltd2024", "SF_Trading_Ltd_fortest", "SteelForce_Bahrain_26",
			"SteelForce_Factory_fortest"]
		self.assertEqual(suggest_voucher_database("Attachment_Trading_Ltd", vouchers), "SF_Trading_Ltd")
		self.assertEqual(suggest_voucher_database("Attachment_Bahrain26", vouchers), "SteelForce_Bahrain_26")
		self.assertEqual(suggest_voucher_database("Attachment_Factory_fortest", vouchers), "SteelForce_Factory_fortest")
		self.assertEqual(suggest_voucher_database("Attachment_Zzz", vouchers), "")
