# Connections

A connection is a saved, named handle to one external system. You set up
a connection once and then reference it from any number of nodes in any
number of workflows.

## What a connection holds

- A name you choose (e.g. "Production Postgres", "Sales Snowflake").
- A type (which connector backs it).
- A category — database, file, REST API, cloud storage, or vector.
- The non-secret configuration (host, port, base URL, default schema,
  bucket region, etc.).
- The secret configuration (passwords, tokens, API keys), stored
  separately and encrypted.
- For a file connection, what it points at: the path, the tables it owns,
  and for a workbook, which sheet each table is.

## Connection types

| Type | What it points at | Examples |
| --- | --- | --- |
| Local file | A file, or a whole folder, read in place by DuckDB | CSV / Excel, JSON, Parquet, Avro, DuckDB, SQLite, LanceDB, a folder of these |
| Database | Plugin-driven database connection | PostgreSQL, MySQL / MariaDB, SQL Server, MongoDB, BigQuery, Snowflake |
| Cloud storage | Bucket-style storage with object pickers | S3, Google Cloud Storage, Azure Blob, Dropbox, Google Drive, OneDrive, Google Sheets |
| API | REST API base URL plus your own key/value credentials, or a ready-made vendor connection | Auth headers, API keys, tenant ids; [GitHub, HubSpot, Stripe, Notion and more](../plugins/connectors/api-presets/README.md) |
| Vector | Vector index | Pinecone (cloud), LanceDB (local, under Local file) |

Adding a local file does not import or convert it. Ternlux asks DuckDB
what tables the file holds and records them; the file stays where you put
it. A workbook contributes one table per sheet, and a `.duckdb` or
`.sqlite` file contributes the tables inside it.

## Folder connections

A **Folder** connection (Local Files → Folder) points at a directory
instead of a file. Every CSV, Excel, JSON, Parquet and Avro file under it,
**including subfolders**, is a table, so is every table inside a SQLite
(`.sqlite`, `.sqlite3`, `.db`) or DuckDB (`.duckdb`) file, and files saved there later become
tables without re-adding anything: the folder is listed again each time it
is used. Nothing is imported.

- **Table names** come from each file's path inside the folder:
  `sales/q3/invoices.csv` is `sales_q3_invoices`, a name that would start
  with a digit gets `t_` in front (`2026/q3.csv` → `t_2026_q3`), and each
  sheet of a multi-sheet workbook is `<file>__<sheet>`, and each table in
  a database file is `<file>__<table>` (`shop.sqlite`'s `orders` →
  `shop__orders`). Names that collide
  get `_2`, `_3`.
- **Skipped**: hidden folders, `node_modules` and similar, symbolic links
  (never followed, so nothing outside the folder is reachable), Excel lock
  files (`~$…`), `.db` files that are not SQLite databases, a database
  that cannot be opened (for example one another program has locked),
  files stored in the cloud but not downloaded to this computer (an iCloud
  Drive, OneDrive or Dropbox placeholder on macOS; reading one would wait
  for the download, so it is listed as unreadable with the reason instead,
  and works once you download it in Finder), and
  files whose names look like
  credentials (`.env`, `secret`, `credential`, `password`, `api_key`…).
- **Limits**: up to 5,000 files and 12 levels deep; past that the folder
  is listed only in part, and the connection says so.
- **Read-only** through the assistant's `run_query`; only the tables a
  query names are opened.
- In the chat, **find_files** finds files across folder and file
  connections by path, format, date or column name, and **search_files**
  finds rows containing a value inside them, each with
  connection › file › sheet › row. See [Chat assistant](../chat-assistant/README.md).
- Code and text files in the folder (`.py`, `.ipynb`, `.sql`, `.js`, `.md`,
  …) are not tables, but the chat assistant can find and read them, for
  example to rebuild a script as a workflow. See
  [Reading code files](../chat-assistant/README.md#reading-code-files).
- A workflow Data Source can use the files that were in the folder when
  the connection was saved (re-save the connection to pick up new ones);
  reading new files in a workflow as they arrive is not supported yet.

Every local file connection is backed by the same DuckDB engine whatever
its format — the format is recorded alongside the path rather than
changing what reads it — which is why a CSV, a workbook and a SQLite
database all browse, query and join the same way. A LanceDB directory is
the exception: it is a vector store and is read through the vector
skill.

## DuckDB version

The engine is **DuckDB 2.0**, set up to behave like DuckDB 1.x where 2.0
changed defaults, so SQL and files from earlier versions keep working:

- **Files stay readable by DuckDB 1.x.** A `.duckdb` file Ternlux creates
  is written in the 1.5 storage format, and an existing file keeps the
  format it already has. Files written by DuckDB 2.0 itself can be read too.
- **List lambdas**: both `lambda x: x + 1` (the 2.0 form, which the
  assistant writes) and the older `x -> x + 1` work.
- **Integer division and modulo by zero** (`//`, `%`) return `NULL`, as
  before, rather than an error. `/` by zero returns `Infinity`.
- **Regex operator**: `~` must match the whole string; `regexp_matches()`
  matches anywhere in it.
- A column created from an untyped `NULL` is an `INTEGER`, as in 1.x.

## How forms are built

Most connection forms are generated from the connector's own
configuration schema. Each field has a name, a type (text, number,
password, boolean, key/value list), a label, an optional default, and a
flag saying whether it is sensitive. Sensitive fields go to the encrypted
credential store; everything else is saved with the public connection
record. A few connectors with richer setup needs use hand-tailored forms
(local file imports and spreadsheet uploads among them); the end result
is the same.

A **key/value field** (used by the REST API connector) lets you enter up
to 50 entries of your own. Keys must be unique within a connection, and
rows left without a key are discarded when you save. The values are
encrypted and never sent to the chat: the assistant sees only your key
names and refers to each value by a placeholder, so a key named
`X-API-Key` appears in the generated request as `{{X_API_KEY}}` and is
filled in at run time. When you edit a saved connection the values come
back blank — leave one blank to keep what's stored, or delete the row to
remove it.

## Testing and editing

Connection forms offer a test before you save, and OAuth-based connectors
offer an Authorize button (see
[Credentials and authentication](credentials-and-auth.md)). Updating a
saved connection's credentials replaces the stored blob wholesale and
closes any cached pooled connection, so the next query reconnects with
the new values.

## Contents

- [Credentials and authentication](credentials-and-auth.md) — how
  secrets are stored and how OAuth-based connections are authorised
- [Data Explorer](data-explorer.md) — browsing a connection's schema and
  running statements against it directly
