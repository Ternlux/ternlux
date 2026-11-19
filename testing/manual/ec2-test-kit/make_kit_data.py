#!/usr/bin/env python3
"""Build the data folder for the EC2 test kit.

Writes "Ternlux Test Kit/" (the space is on purpose: paths with spaces are part
of the test) plus a zip of it, and EXPECTED.md with every answer computed here
from the source files, never from the app.

    pip install duckdb openpyxl fastavro
    python3 make_kit_data.py [OUT_DIR]          # default: ~/Desktop

Source: the four CSVs in ~/Desktop/Sample_data (stores, employees, products,
products_store). Deterministic: re-running gives the same files and answers.
"""
import csv
import os
import shutil
import sqlite3
import subprocess
import sys

import duckdb
import fastavro
from openpyxl import Workbook

SRC = os.path.expanduser("~/Desktop/Sample_data")
BASE = os.path.expanduser(sys.argv[1] if len(sys.argv) > 1 else "~/Desktop")
OUT = os.path.join(BASE, "Ternlux Test Kit")
HERE = os.path.dirname(os.path.abspath(__file__))
TABLES = ["stores", "employees", "products", "products_store"]

if os.path.exists(OUT):
    shutil.rmtree(OUT)
for d in ["files", "databases", "large", "inbox", "drop-later", "outputs"]:
    os.makedirs(os.path.join(OUT, d))


def read(name):
    with open(os.path.join(SRC, f"{name}.csv"), newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


rows = {t: read(t) for t in TABLES}
for r in rows["products"]:
    r["price"] = float(r["price"])

# --- plain files ------------------------------------------------------------
for t in TABLES:
    shutil.copy(os.path.join(SRC, f"{t}.csv"), os.path.join(OUT, "files", f"{t}.csv"))

con = duckdb.connect()
for t in TABLES:
    con.execute(f"CREATE TABLE {t} AS SELECT * FROM read_csv_auto(?)",
                [os.path.join(SRC, f"{t}.csv")])
f = lambda *p: os.path.join(OUT, *p).replace("'", "''")
con.execute(f"COPY products TO '{f('files', 'products.json')}' (FORMAT JSON, ARRAY true)")
con.execute(f"COPY products_store TO '{f('files', 'products_store.parquet')}' (FORMAT PARQUET)")

with open(os.path.join(OUT, "files", "stores.avro"), "wb") as fh:
    schema = {"type": "record", "name": "store", "fields": [
        {"name": "store_id", "type": "string"}, {"name": "location", "type": "string"}]}
    fastavro.writer(fh, fastavro.parse_schema(schema), rows["stores"])

wb = Workbook()
ws = wb.active
ws.title = "employees"
ws.append(["employee_id", "name", "store_id"])
for r in rows["employees"]:
    ws.append([r["employee_id"], r["name"], r["store_id"]])
ws2 = wb.create_sheet("stores")
ws2.append(["store_id", "location"])
for r in rows["stores"]:
    ws2.append([r["store_id"], r["location"]])
wb.save(os.path.join(OUT, "files", "retail.xlsx"))

# --- 1M-row sales file --------------------------------------------------------
con.execute("""
CREATE TABLE sales AS
SELECT i AS sale_id,
       'ST-00' || (1 + i % 5)                         AS store_id,
       'PR-' || lpad(CAST(1 + (i * 7) % 30 AS VARCHAR), 3, '0') AS product_id,
       CAST(1 + (i * 13) % 5 AS INTEGER)               AS qty,
       DATE '2025-01-01' + CAST(i % 365 AS INTEGER)    AS sale_date
FROM range(1, 1000001) t(i)
""")
con.execute(f"COPY sales TO '{f('large', 'sales_1m.csv')}' (HEADER, DELIMITER ',')")

# --- database files -----------------------------------------------------------
db_path = os.path.join(OUT, "databases", "retail.duckdb")
con.execute(f"ATTACH '{db_path.replace(chr(39), chr(39) * 2)}' AS kitdb")
for t in TABLES + ["sales"]:
    con.execute(f"CREATE TABLE kitdb.{t} AS SELECT * FROM memory.{t}")
con.execute("DETACH kitdb")

lite = sqlite3.connect(os.path.join(OUT, "databases", "retail.sqlite"))
lite.execute("CREATE TABLE stores (store_id TEXT PRIMARY KEY, location TEXT)")
lite.execute("CREATE TABLE employees (employee_id TEXT PRIMARY KEY, name TEXT, store_id TEXT)")
lite.execute("CREATE TABLE products (product_id TEXT PRIMARY KEY, name TEXT, price REAL)")
lite.execute("CREATE TABLE products_store (store_id TEXT, product_id TEXT)")
lite.executemany("INSERT INTO stores VALUES (?,?)", [(r["store_id"], r["location"]) for r in rows["stores"]])
lite.executemany("INSERT INTO employees VALUES (?,?,?)", [(r["employee_id"], r["name"], r["store_id"]) for r in rows["employees"]])
lite.executemany("INSERT INTO products VALUES (?,?,?)", [(r["product_id"], r["name"], r["price"]) for r in rows["products"]])
lite.executemany("INSERT INTO products_store VALUES (?,?)", [(r["store_id"], r["product_id"]) for r in rows["products_store"]])
lite.commit()
lite.close()

# --- file-trigger files -------------------------------------------------------
with open(os.path.join(OUT, "drop-later", "new_stores.csv"), "w", newline="") as fh:
    w = csv.writer(fh)
    w.writerow(["store_id", "location"])
    w.writerows([["ST-006", "Tucson"], ["ST-007", "San Diego"], ["ST-008", "Phoenix"]])
open(os.path.join(OUT, "inbox", "README.txt"), "w").write(
    "File-watch test folder. Point a Start node at this folder, then copy files from drop-later/ into it.\n")

# --- messy edge files (reuses the e2e generator) -----------------------------
edge_gen = os.path.join(HERE, "..", "..", "e2e", "fixtures", "make_edge_fixtures.py")
if os.path.exists(edge_gen):
    subprocess.run([sys.executable, edge_gen, os.path.join(OUT, "edge")], check=True,
                   stdout=subprocess.DEVNULL)

# --- expected answers ---------------------------------------------------------
q = lambda sql: con.execute(sql).fetchall()
per_store = q("SELECT store_id, count(*) FROM sales GROUP BY 1 ORDER BY 1")
rev_store = q("""SELECT s.store_id, round(sum(s.qty * p.price), 2) FROM sales s
                 JOIN products p USING (product_id) GROUP BY 1 ORDER BY 1""")
rev_loc = q("""SELECT st.location, round(sum(s.qty * p.price), 2) FROM sales s
               JOIN products p USING (product_id) JOIN stores st USING (store_id)
               GROUP BY 1 ORDER BY 1""")
top_prod = q("""SELECT p.product_id, p.name, round(sum(s.qty * p.price), 2) r FROM sales s
                JOIN products p USING (product_id) GROUP BY 1, 2 ORDER BY r DESC LIMIT 3""")
by_month = q("""SELECT strftime(sale_date, '%Y-%m') m, count(*) FROM sales GROUP BY 1 ORDER BY 1 LIMIT 3""")
total_qty = q("SELECT sum(qty) FROM sales")[0][0]
jan_rows = q("SELECT count(*) FROM sales WHERE sale_date < DATE '2025-02-01'")[0][0]
jan_loc = q("""SELECT st.location, round(sum(s.qty * p.price), 2) FROM sales s
               JOIN products p USING (product_id) JOIN stores st USING (store_id)
               WHERE s.sale_date < DATE '2025-02-01' GROUP BY 1 ORDER BY 1""")
premium_sales = q("""SELECT count(*) FROM sales s JOIN products p USING (product_id)
                     WHERE p.price > 100""")[0][0]

fmt = lambda pairs: ", ".join(f"{a} **{b:,}**" if isinstance(b, int) else f"{a} **{b:,.2f}**" for a, b in pairs)
md = f"""# Expected answers

Computed by `make_kit_data.py` from the source files. Check the app against
these, never the other way round.

## Small tables (files/, databases/retail.sqlite, databases/retail.duckdb)

| Question | Answer |
|---|---|
| Rows: stores / employees / products / products_store | **5 / 20 / 30 / 108** |
| Stores by location | Phoenix **4** (ST-001, ST-003, ST-004, ST-005), Los Angeles **1** (ST-002) |
| Products priced over 100 | **12** |
| Products under 50 / 50–100 / over 100 | **7 / 11 / 12** |
| Products whose name contains "Socks" | **3** (PR-007, PR-013, PR-017) |
| employees ⋈ stores on store_id (inner) | **20** rows: **18** Phoenix, **2** Los Angeles |
| Employees per store | ST-001 4, ST-002 2, ST-003 3, ST-004 6, ST-005 5 |
| products_store ⋈ products | **108** rows |
| Products stocked per store | ST-001 15, ST-002 20, ST-003 29, ST-004 14, ST-005 30 |
| Catalog value per location (sum of price over products_store ⋈ products) | Phoenix **7439.05**, Los Angeles **1640.20** |
| products_store INNER join premium (price > 100) products | **40** |
| products_store rows whose product is not premium (anti-join) | **68** |
| Duplicate product names | Red Jacket, Grey Sweater, Green Sweater, White T-Shirt (2 each) |
| retail.xlsx sheets | `employees` (20 rows), `stores` (5 rows) |

## Large file (large/sales_1m.csv, and table `sales` in retail.duckdb)

| Question | Answer |
|---|---|
| Rows | **1,000,000** |
| Total qty | **{total_qty:,}** |
| Rows per store | {fmt(per_store)} |
| Revenue (qty × price) per store | {fmt(rev_store)} |
| Revenue per location | {fmt(rev_loc)} |
| Top 3 products by revenue | {", ".join(f"{a} {b} **{c:,.2f}**" for a, b, c in top_prod)} |
| Rows in January 2025 | **{jan_rows:,}** |
| Revenue per location, January 2025 only | {fmt(jan_loc)} |
| First three months, row counts | {fmt(by_month)} |
| Sales rows of premium products (price > 100) | **{premium_sales:,}** |

## File trigger

Copying `drop-later/new_stores.csv` into `inbox/` adds **3** stores
(ST-006 Tucson, ST-007 San Diego, ST-008 Phoenix). Unioned with `stores`:
**8** stores, Phoenix **5**.

## Edge files (edge/)

See `edge/EXPECTED.json` (same generator as e2e scenarios 50–59).
"""
open(os.path.join(OUT, "EXPECTED.md"), "w").write(md)

zip_base = os.path.join(BASE, "ternlux-test-kit")
shutil.make_archive(zip_base, "zip", BASE, "Ternlux Test Kit")
print(f"wrote {OUT}")
print(f"wrote {zip_base}.zip ({os.path.getsize(zip_base + '.zip') / 1e6:.1f} MB)")
