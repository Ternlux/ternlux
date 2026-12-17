# Ternlux

<p align="center">
  <a href="https://github.com/Ternlux/ternlux/releases/latest"><img alt="release" src="https://img.shields.io/github/v/release/Ternlux/ternlux?label=release"></a>
  <a href="https://github.com/Ternlux/ternlux/releases"><img alt="downloads" src="https://img.shields.io/github/downloads/Ternlux/ternlux/total"></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <img alt="platforms" src="https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-informational">
</p>

**One desktop app for your data work.** Build workflows, analyze your data
and build dashboards in the same place, with an AI assistant that writes code
you can read and run. Free, open source, and your data stays on your machine.

<p align="center">
  <a href="https://ternlux.com/download"><b>Download Ternlux</b></a> for macOS, Windows and Linux
</p>

## Build workflows

Describe a pipeline in plain English. The assistant drafts a plan, you approve
it, and it builds the steps on a canvas: sources, joins, transformers and
outputs. Steps are SQL, JavaScript or Python. SQL runs on your own database or
locally on the built-in DuckDB engine, and joins work across sources, so a
Postgres table, an Excel file and an S3 folder can meet in one step.

Each step's code is saved as a real `.sql`, `.js` or `.py` file you can edit in
any editor or AI coding tool, and the canvas updates as you save. Workflows run
on a schedule or when files change in a folder. Already have a script? Point
the assistant at it and it rebuilds it as a workflow.

<p align="center">
  <img src="assets/screenshots/2-workflow-nodes.png" width="800" alt="A workflow on the canvas: a schedule, Postgres and Snowflake sources, a join and an Excel output">
</p>

## Analyze your data

Ask a question in the chat. The assistant looks at your tables and files, runs
the queries, keeps going until it has the answer, and shows you the records it
found with a chart. CSV, Excel, Parquet, JSON and Avro files are queried where
they are, never imported. Embeddings and semantic search are built in.

<p align="center">
  <img src="assets/screenshots/1-chat-analysis.png" width="800" alt="The chat answering which regions grew the most last quarter, with the queries it ran and a bar chart">
</p>

## Build dashboards

Turn an analysis into a dashboard with KPI tiles, written findings and charts,
refreshed from your live data. Present it full screen or export it as a PDF.

<p align="center">
  <img src="assets/screenshots/3-dashboard.png" width="800" alt="A dashboard with revenue KPIs, key insights and a monthly revenue chart by segment">
</p>

## See every run

Every run is logged with each step's status, rows, time and logs, so when
something breaks you can see where.

<p align="center">
  <img src="assets/screenshots/4-execution-logs.png" width="800" alt="A finished scheduled run with each step's status, row count, duration and logs">
</p>

## Connect everything

- **80+ connectors**: Postgres, MySQL, SQL Server, BigQuery, Snowflake,
  MongoDB, Pinecone, LanceDB, S3, GCS, Azure Blob, Google Drive, OneDrive,
  Dropbox, SharePoint, Google Sheets, Slack, REST APIs and local files.
- **Bring your own AI**: OpenAI, Claude, Gemini, any OpenAI-compatible
  provider, or a model running on your computer through Ollama or LM Studio.
- **MCP**: AI apps such as Claude can use your Ternlux connections and
  workflows, and the assistant can call the MCP servers you connect.
- **Private**: credentials are encrypted with your OS keychain, stay on your
  machine, and never reach the model.

**Download:** get the signed builds for macOS, Windows and Linux at
[ternlux.com/download](https://ternlux.com/download). The app updates itself.

If Ternlux saves you time, a star helps other analysts and data engineers
find it.

## Tutorial

[![Ternlux tutorial on YouTube](https://img.youtube.com/vi/lyfZjq1DRUM/maxresdefault.jpg)](https://youtu.be/lyfZjq1DRUM)

## Build from source

Requirements: Node.js 22 or later, npm, and Git. Python 3 is needed for the
Python skill.

```bash
git clone https://github.com/Ternlux/ternlux.git
cd ternlux
npm install
for d in plugins/connectors/* plugins/skills/*; do (cd "$d" && npm install --omit=dev); done
npm run electron-dev
```

`npm run electron-dev` starts the React dev server on port 3000 and opens the
app. To try it without touching an existing Ternlux profile:

```bash
npx electron . --user-data-dir=/tmp/ternlux-test-profile
```

### Package an unsigned build

The `dist:*` and `release:*` scripts sign, notarize and publish with Ternlux's
own certificates, so they won't work on your machine. For an unsigned local
package:

```bash
npx react-scripts build && node scripts/minify-dist.js
SKIP_DMG_NOTARIZE=true npx electron-builder --mac -c.mac.identity=null -c.mac.notarize=false
SKIP_WIN_SIGN=true npx electron-builder --win
npx electron-builder --linux -c.npmRebuild=false
```

Run the `--mac`, `--win` or `--linux` line for your platform. Output goes to
`dist/`. Please give builds you distribute a different name and icon; see
[TRADEMARKS.md](TRADEMARKS.md).

## Project layout

| Path | What it is |
|---|---|
| `public/electron.js` | Electron main process: IPC, secrets, workflow execution, triggers |
| `public/pluginManager.js` | Loads connector and skill plugins |
| `public/chat`, `public/ChatPrompts` | AI assistant and prompt templates |
| `src/` | React renderer |
| `plugins/connectors`, `plugins/skills` | Plugins, each its own npm package |
| `public/docs` | Developer documentation |

The app talks to `api.ternlux.com` only for the optional account, the plugin
catalog, and opt-in anonymous telemetry (`public/analytics.js`). Set
`BACKEND_URL` to point it elsewhere.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security issues privately as
described in [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE). See [NOTICE](NOTICE). The Ternlux name and logo
are trademarks of Ternlux Inc.; see [TRADEMARKS.md](TRADEMARKS.md).
