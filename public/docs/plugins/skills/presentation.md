# Presentation skill (Dashboards)

A **chat** skill: the main chat assistant uses it to turn saved data into a
**dashboard** of headline numbers, charts and written findings. In the app it is
called a Dashboard; inside the code the tool is still `build_dashboard`.
Node builders never see it. Transformer and Join nodes cannot pick it, and
the workflow builder does not offer it.

## When the assistant uses it

Only when you explicitly ask for a presentation, dashboard, report or deck.
For an ordinary question you get a normal answer, with charts inline when
they help.

## How a presentation is made

1. **Questions first.** Before any code is written, the assistant asks you
   2–5 questions: which data, which metrics, the time range, the breakdowns
   and the audience. Where there is an obvious default, it suggests one so
   you can just confirm.
2. **One analysis function, which you approve.** From your answers, the
   [JavaScript Executor](javascript-executor.md) writes one function that
   reads your connections and returns named datasets: totals, trends,
   breakdowns, top-N lists. Its time windows are computed from the day it runs
   (`CURRENT_DATE`, `now()`, `new Date()`), never from a hard-coded date, so the
   same code gives current numbers when it is run again. A fixed period you ask
   for ("2024 only") stays fixed. As with any generated code in the chat, you see
   the code and approve it before it runs. It runs **read-only** (a query
   that would change data is blocked) and saves nothing.
3. **The write-up.** The datasets go to one more AI call, which writes the
   title, an executive summary, the headline numbers and the sections. Each
   chart names a dataset and its columns, so the numbers on a chart come
   from the data, not from the model. Where the data cannot answer part of
   the request, the section says so.

To change a dashboard, ask for the change. The assistant builds it again, which
means a new round of questions and a new approval.

## Refresh

**Refresh** runs the analysis you approved again, read-only, on current data,
with no AI call and no new approval. The layout stays; the KPIs, charts and
tables are redrawn from the new datasets.

- Only code you approved on this computer can be refreshed. When you approve an
  analysis, Ternlux signs its code with a key kept in your app data
  (`dashboard-signing.key`); Refresh refuses code whose signature does not match.
- The written text (summary, headings, insights) is not rewritten. After a
  refresh changes the numbers, the dashboard shows a notice that the text is
  from the day it was built. Ask the assistant to rebuild it for new text.
- Dashboards made before Refresh existed have no saved analysis; their Refresh
  button is disabled.

## Dashboards tab

**Save to Dashboard** on the chat card copies the dashboard into the
**Dashboards** tab (next to Workflows). Saved dashboards are stored locally in
`ternlux-dashboards.db` in your app data. Saving the same chat dashboard again
updates the saved copy, and a refresh in the chat updates it too.

## What you get

Under the answer, a card with the title, a few headline numbers and when the
data was pulled, and one button: **Save to Dashboard**. Click the card to open
the dashboard in a popup (the Dashboards tab opens its cards the same way). The
popup has **Refresh** and a **⋮** menu with:

- **Present.** The cover first, then one section per screen. Use the arrow
  keys to move and Esc to leave.
- **Export PDF.** Saves the whole dashboard as a PDF, laid out at page width
  with every section and chart. You choose where the file goes. Desktop app
  only.
- **Delete.** In the Dashboards tab it deletes the saved dashboard; in the chat
  it removes the dashboard from that conversation (a saved copy stays).

Visual types: bar, horizontal bar, stacked bar, line, area, pie, doughnut,
scatter, table, funnel, waterfall, heatmap, leaderboard, segmented bar,
treemap, dumbbell (before vs after), goal (progress to target), small
multiples, histogram and key values. Above six series (three for scatter) or
six slices, the rest are grouped as "Other".

KPI tiles can also show the change against the previous period (green or red
depending on whether up is good), a sparkline, and progress toward a target.

There is no fixed size. A presentation usually has 4–8 sections with 1–3
charts each, and can have more when the request needs it.

The dashboard, including its data and its approved analysis, is saved with the
chat. Reopening it shows the last numbers; only Refresh runs the analysis again.

## Requirements

The JavaScript Executor skill must be installed. The analysis can read any
saved connection the chat can read.
