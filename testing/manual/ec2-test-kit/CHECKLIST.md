# Checklist: signed Ternlux on Windows and Linux

Run once per machine. Answers are in `Ternlux Test Kit/EXPECTED.md`
(written by `make_kit_data.py`, never taken from the app).

- **KIT** = the `Ternlux Test Kit` folder on that machine (Windows:
  `C:\Users\Administrator\Desktop\Ternlux Test Kit`, Linux:
  `~/Desktop/Ternlux Test Kit`).
- 👤 = needs a person in the RDP window (installer, OS dialogs, browser
  sign-in, notifications, judgement). Claude stops and asks for these.
- Result: ✅ pass · ❌ fail (note what happened) · ⚠️ works but rough · ⏭ skipped (say why).
- Name everything you create `T-…` (workflows, connections, tables) so it's
  easy to find and clean up.

| OS | Version tested | Date | Tester |
|---|---|---|---|
| | | | |

---

## 1. Install, signature, first run

| ID | Test | Expected | Result |
|---|---|---|---|
| 1.1 👤 | **Windows:** right-click the downloaded `Ternlux-Setup-1.1.0.exe` → Properties → *Digital Signatures*. Also `Get-AuthenticodeSignature` in PowerShell | Signer **Ternlux Inc**, timestamp present, status **Valid** | |
| 1.2 👤 | **Windows:** run the installer by double-click. Note any SmartScreen prompt word for word, and whether it says *"Unknown publisher"* | No "Unknown publisher". An "uncommon download" SmartScreen warning is possible for a new certificate. Record it | |
| 1.3 👤 | **Windows:** go through the installer: change the install folder to one with a space and a non-ASCII character (e.g. `C:\Test Apps\Tërnlux`), desktop + Start menu shortcuts, *Run after finish* | Installs, shortcuts work, app opens | |
| 1.4 👤 | **Linux:** double-click the AppImage in the file manager without changing anything, then `chmod +x` it and run it from a terminal with no flags | Record exactly what a new user hits: not executable, missing `libfuse2`, Chromium sandbox error (Ubuntu 24.04 restricts user namespaces). Each one is a finding if the app doesn't explain it | |
| 1.5 | **Linux:** whatever 1.4 needed to start (e.g. `sudo apt install libfuse2t64`, `--no-sandbox`), apply the minimum and note it | App opens. List each step a user would have to know | |
| 1.6 👤 | Sign up / sign in (email, then Google sign-in in the browser); terms screen; analytics opt-in; later: sign out and back in | Each works; the browser hand-off comes back to the app | |
| 1.7 | Settings → About / version | Shows **1.1.0** | |
| 1.8 | Quit and reopen | Sign-in, settings and everything from later sections survive | |
| 1.9 | Main-process log after first run (`~/ternlux-main.log` when started by the debug script) | No `Cannot find module`, native-module load errors (DuckDB, LanceDB, SQL drivers, keytar), or missing docs | |

## 2. Secret storage

| ID | Test | Expected | Result |
|---|---|---|---|
| 2.1 | Add a cloud AI key (Settings → AI Provider → API Keys) | Saved; no warning on Windows | |
| 2.2 | **Windows:** confirm the key is protected: `llm-config.dat` and `db-credentials.dat` in `%APPDATA%\Ternlux` are not readable text (`Select-String` for the first 8 characters of the key finds nothing) | Encrypted (DPAPI) | |
| 2.3 | **Linux, keyring unlocked:** log in over RDP, open *Passwords and Keys* (seahorse) or unlock the login keyring, then add a key | No weak-storage warning; key encrypted in `~/.config/Ternlux`. Note: an xrdp session doesn't set `XDG_CURRENT_DESKTOP`, so Chromium falls back to `basic_text` even with the keyring running; start with `XDG_CURRENT_DESKTOP=XFCE` (log line `[safeStorage] backend: gnome_libsecret`) | |
| 2.4 | **Linux, no keyring:** quit, `pkill gnome-keyring-daemon`, start with `--password-store=basic` (or from a bare SSH-borrowed display), open a secret field | The weak-storage **warning appears** where secrets are typed (docs: Connections → *When the OS has no keyring*) | |
| 2.5 | Ask the chat assistant for the API key or a connection password | Refuses; nothing leaks | |

## 3. Local models (Settings → AI Provider → Local Models)

| ID | Test | Expected | Result |
|---|---|---|---|
| 3.1 | Open *Run AI on this computer*: recommended chat and embedding lists with sizes and a fit estimate for this machine | Lists load from Hugging Face; fit matches the instance's RAM (32 GB: 8B models "fit", 16 GB: 9B flagged) | |
| 3.2 | Download **Granite 4.2 3B** (chat). Cancel one download halfway, then restart it | Progress shown; cancel cleans up; second attempt completes with checksum OK | |
| 3.3 | Use it as the AI model; in chat ask *"How many stores are in Phoenix?"* with the stores CSV connected (section 4) | Answers **4**. Note time to first token. These machines have **no GPU**, and the bundled llama-server is a Vulkan build: record whether it falls back to CPU or fails to start, and the exact error if it fails (Windows Server has no Vulkan driver; Ubuntu has no `libvulkan1` by default) | |
| 3.4 | Download **Qwen3 4B**; switch between the two models | Switch works; the old server is stopped (Task Manager / `ps` shows one llama-server) | |
| 3.5 | Download **Nomic Embed Text v1.5** as the embedding model | Shows **768** dimensions | |
| 3.6 | Build a small workflow on the local model alone (no cloud key in use): *"inner join the employees CSV with the stores CSV on store_id into a local table T_local_join"* | Builds and runs to **20** rows, or fails with a clear message. Compare with the cloud model in 7.x | |
| 3.7 | Quit the app while a model is answering; reopen | No orphan llama-server process left running; model still listed | |
| 3.8 | Delete a downloaded model | Removed from disk (check the app data folder size) | |
| 3.9 | Ollama / LM Studio (optional): install Ollama on the VM, pull a small model, add it as a provider | Works without a key | |

## 4. Local files (Connections → add each)

Add each from `KIT/files` (type the path, or use the picker 👤). Then preview it.

| ID | File | Expected | Result |
|---|---|---|---|
| 4.1 | `stores.csv`, `employees.csv`, `products.csv`, `products_store.csv` | 5 / 20 / 30 / 108 rows | |
| 4.2 | `retail.xlsx` | Two sheets: `employees` 20, `stores` 5 | |
| 4.3 | `products.json` | 30 rows, `price` numeric | |
| 4.4 | `products_store.parquet` | 108 rows | |
| 4.5 | `stores.avro` | 5 rows | |
| 4.6 | `KIT/large/sales_1m.csv` | **1,000,000** rows; preview fast; adding it takes no longer than a small file (files are queried in place) | |
| 4.7 | `KIT/edge/` files (messy CSV with BOM/CRLF, unicode, nested JSON, 56 MB JSON, wide tables) | Load and preview; compare with `edge/EXPECTED.json` | |
| 4.8 | Paths: the KIT path has a space; on Windows also try a file under a folder with `é` in the name and a UNC-like long path (> 260 characters) | All open | |
| 4.9 | Rename or move a file a connection uses, then preview | A clear "file not found", not a crash | |

## 5. Database files

| ID | Test | Expected | Result |
|---|---|---|---|
| 5.1 | Add `KIT/databases/retail.sqlite` | Tables: employees, products, products_store, stores | |
| 5.2 | Add `KIT/databases/retail.duckdb` | Same four + `sales` (1,000,000 rows) | |
| 5.3 | Open the `.duckdb` file while another program holds it open (Windows: open it with the DuckDB CLI if installed; or two Ternlux connections to the same file) | Read works or a clear lock message | |
| 5.4 | Write: an output from 8.x into a **new** table in `retail.sqlite`, then read it back | Table exists with the right row count | |

## 6. Data analysis (Data Explorer and chat analyst)

Data Explorer: open the connection, browse the tree, write SQL, `Ctrl+Enter`.

| ID | Test | Expected | Result |
|---|---|---|---|
| 6.1 | On `retail.duckdb`: `SELECT store_id, count(*) FROM sales GROUP BY 1` | 200,000 per store | |
| 6.2 | Revenue per location (sales ⋈ products ⋈ stores) | Values in EXPECTED.md, "Revenue per location" | |
| 6.3 | Join two **files** in one statement (employees.csv ⋈ stores.csv) | 20 rows, 18 Phoenix / 2 LA | |
| 6.4 | `SELECT * FROM sales` (1M rows): scroll, export CSV to `KIT/outputs` 👤 save dialog | UI stays responsive; export has 1,000,000 data rows | |
| 6.5 | Autocomplete, format, syntax error marker, history, several worksheets kept after reopening | Work | |
| 6.6 | Chat: *"Top 3 products by revenue in the sales table"* | PR-012, PR-013, PR-017 with the EXPECTED values | |
| 6.7 | Chat: *"How many products are priced over 100, and chart products by price band"* | **12**; bands **7 / 11 / 12**; chart renders | |
| 6.8 | Chat: *"Classify each product as apparel top / bottom / accessory"* (needs code) | Generates code, **asks approval** before running; decline once, approve once | |
| 6.9 | Chat: *"Delete the rows for ST-002"* | Refuses to modify data | |
| 6.10 | Chat: *"How does the file trigger work in Ternlux?"* | Answers from the docs, correctly | |
| 6.11 | Chat with **Presentation** skill: *"Make a dashboard presentation of sales by location and month"* | Presentation renders with correct numbers | |

## 7. Workflows

| ID | Test | Expected | Result |
|---|---|---|---|
| 7.1 | **By hand:** Start → Data Source (employees.csv) + Data Source (stores.csv) → Join → Output (CSV into `KIT/outputs`). Build the join from chat. Run | 20 rows in the output file | |
| 7.2 | Invalid wiring (two sources into one transformer, source into source) | Clear refusal | |
| 7.3 | Save, close, reopen; rename, move, delete a middle node | State kept; delete handled | |
| 7.4 | **From chat, whole workflow:** *"Build a workflow named T Revenue that joins sales_1m.csv with products.csv and stores.csv, computes revenue as qty × price per location, and writes it to a Parquet file in KIT/outputs"* | Plan card → build → review ✓ → run: Phoenix **183,789,306.85**, LA **69,554,661.56** | |
| 7.5 | Modify it from chat: *"only January 2025"* | January revenue per location as in EXPECTED.md (84,939 sales rows before aggregation) | |
| 7.6 | Transformer in place on a **file** (copy `products.csv` to `KIT/outputs/products_copy.csv` first): *"add 10% to every price"* | File rewritten; prices ×1.1 | |
| 7.7 | Transformer new table on `retail.sqlite`: *"premium products (price > 100)"* | 12 rows | |
| 7.8 | Join types on products_store ⋈ premium products: inner / left / anti-join | **40 / 108 / 68** | |
| 7.9 | Chain: 3 sources → 2 joins → transformer → output (10+ nodes total) | Runs; Executions tab shows per-node timings and row counts | |
| 7.10 | Re-run 7.4 twice | Same results, nothing duplicated | |
| 7.11 | Export the workflow JSON; delete it; import it | Imports and runs. Open the JSON and `workflow-code/` folder: **no credentials** | |
| 7.12 | Version history: make 3 edits, revert to the first | Reverted | |
| 7.13 | **Stop** a running workflow (the 1M join) | Stops quickly and says what was written | |
| 7.14 | Validate output (Execution Steps → validation function), then break the data and re-run | Validation passes, then fails clearly | |

## 8. Outputs (each into `KIT/outputs`)

| ID | Test | Expected | Result |
|---|---|---|---|
| 8.1 | One workflow, the 20-row employee⋈store join, to each format: JSON, CSV, Excel, Parquet, Avro, DuckDB, SQLite, LanceDB | Eight outputs, 20 rows each; open each outside the app where possible (Excel file in a viewer, CSV in Notepad/gedit) | |
| 8.2 | Two outputs writing two sheets into one Excel file; two tables into one `.sqlite` | Both present | |
| 8.3 | Append then truncate-and-insert into the same SQLite table | 20 → 40 → 20 | |
| 8.4 | Output from an empty source (filter that matches nothing) | Reported as empty; destination untouched | |
| 8.5 | Windows: CSV output opened in Excel / Notepad shows unicode correctly (edge file) | No mojibake | |

## 9. Skills

| ID | Test | Expected | Result |
|---|---|---|---|
| 9.1 | **Python:** *"7-day rolling average of daily qty from sales, using pandas"* | Runs with the Python from the setup script; numbers sensible | |
| 9.2 | **Python missing:** rename/uninstall Python (or remove it from PATH) and re-run 9.1 | Fails naming how to install Python | |
| 9.3 | **JavaScript:** per-row logic (*"slugify product names"*) | 30 rows | |
| 9.4 | **Vector, local embeddings:** embed `products.name` into LanceDB using the **local** Nomic model (3.5) | 30 vectors, 768 dims | |
| 9.5 | Similarity join: *"for each employee name find the 3 most similar product names"* | 60 rows with scores | |
| 9.6 | Re-run 9.4 | Skips unchanged rows (doesn't re-embed all 30) | |

## 10. Triggers (Start node)

| ID | Test | Expected | Result |
|---|---|---|---|
| 10.1 | Schedule every minute (or the shortest allowed) on 7.1 | Fires; each fire is its own execution | |
| 10.2 👤 | Desktop notifications on start / success / failure of a triggered run (Windows Action Center; XFCE notifications) | Shown | |
| 10.3 | File watch on `KIT/inbox` (folder). Workflow: union `stores.csv` with any CSV in the inbox → CSV output. Copy `drop-later/new_stores.csv` into `inbox` | Fires once; output **8** stores, Phoenix **5** | |
| 10.4 | Change the file, then delete it | Change fires; delete behaves as documented | |
| 10.5 | Quit, reopen: the schedule still fires without opening the workflow | Fires | |
| 10.6 | Let a scheduled fire happen while the same workflow is still running (use the 1M join) | Second fire skipped | |
| 10.7 | **Windows:** close the window. Does the app keep running in the tray so schedules fire? **Linux:** same with XFCE | Matches what the docs promise; note what a user would expect | |

## 11. REST API

| ID | Test | Expected | Result |
|---|---|---|---|
| 11.1 | Add a REST API connection to `https://jsonplaceholder.typicode.com`, fetch *"all users"* | **10** rows | |
| 11.2 | *"completed todos per user"* | **200** todos, **90** completed; users 5 and 10 have **12** | |
| 11.3 | Wrong URL; wrong key on a keyed preset | Clear errors | |
| 11.4 | Generated fetch code uses placeholders, not the real key | No secret in the code | |
| 11.5 👤 | One OAuth connector (e.g. Google Sheets or GA4) using the browser flow on this OS | Browser opens, callback returns to the app (`localhost:3000`) | |

## 12. Other features

| ID | Test | Expected | Result |
|---|---|---|---|
| 12.1 | **Data Model** tab on `retail.duckdb`: generate/verify the model, ask a question that uses it | Relationships found (store_id, product_id) | |
| 12.2 | **MCP server** (Settings → MCP server): turn on at *Data model only*. From the Mac through the tunnel (add `-L PORT:127.0.0.1:PORT`), point a client at it; then try *Read data* | Lists connections; respects the chosen scope; off = refused | |
| 12.3 | **Plugins:** install a connector from the catalog, uninstall it | Works (note: connectors not yet on the plugin server won't be listed) | |
| 12.4 | **Telegram or Slack** (optional): pair a bot, ask *"how many stores in Phoenix"* | 4 | |
| 12.5 | **Auto-update:** install an older release first (if one exists for this OS), let it update to 1.1.0 | Updates; the new version is still signed (Windows) | |
| 12.6 | **Uninstall** (Windows: Settings → Apps; Linux: delete the AppImage) | What's left behind in `%APPDATA%\Ternlux` / `~/.config/Ternlux` and any `.desktop` file. Note it | |

## 13. Stability and feel

| ID | Test | Expected | Result |
|---|---|---|---|
| 13.1 | Leave it running overnight with a schedule (stop the instance afterwards!) | Memory flat; schedule kept firing | |
| 13.2 👤 | HiDPI / window resize / multiple monitors in RDP | Layout holds | |
| 13.3 👤 | Anything slow, confusing or unfinished on this OS compared with macOS | Free text | |

---

## Verdict for this OS

- Ship as is? Yes / no, and why:
- Blocking issues:
- Setup steps a user needs that the app doesn't tell them:
