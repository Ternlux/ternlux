# 08-dashboards

**Area:** Dashboards tab, chat dashboards (`build_dashboard`), Save to Dashboard, Refresh
**Uses:** a scratch CSV, `/private/tmp/ternlux-qa/dash_orders.csv`, with dates relative to the
day of the run, so a refresh after you edit it must change the numbers
**Cost:** ~4 chat messages, one generated analysis (run once, then refreshed without AI)

## Setup
Write `dash_orders.csv` with columns `order_date, region, amount`: 10 orders inside the
last 30 days (EU 4, US 6, amounts summing to **1000**) and 5 orders 60–90 days ago (which a
"last 30 days" window must leave out). Add the folder `/private/tmp/ternlux-qa` as a
connection if it is not one already.

## Steps
1. **Tab.** The top bar reads Workflows, **Dashboards**, Connections, Executions. Open
   Dashboards: an empty state explains how to save one from the chat.
2. **Build.** In the chat: *"Build me a dashboard of orders in dash_orders for the last 30
   days: total, by region, and per day."* The step shows `build_dashboard`. Expect
   clarifying questions headed "Before I build the dashboard". Answer with the defaults.
3. **Approve.** The approval note says Refresh re-runs the same code. Read the code: the
   window must come from the current date (CURRENT_DATE / now() / new Date()), with no
   literal end date. Approve.
4. **Card.** The reply carries the same card as the Dashboards tab (title, KPIs, "Data just
   now") and one button, **Save to Dashboard**.
5. **Popup.** Click the card: the dashboard opens in a popup like the workflow editor. Its
   only controls are **Refresh**, a vertical **⋮** menu (Present, Delete) and ✕. Numbers:
   total 1000, EU 4 / US 6 orders.
6. **Save.** Click Save to Dashboard. It becomes "✓ Saved to Dashboards" and the dashboard
   appears in the Dashboards tab.
7. **Refresh changes the data.** Append 2 orders dated today (EU, 250 each) to the CSV.
   Open it from the tab and press **Refresh**: total becomes **1500**. "Data as of" updates
   and a notice says the written text is older. No AI call and no approval are needed.
8. **Refresh in the chat.** Open the chat card's popup and press Refresh: the numbers match
   the tab, and the saved copy shows them too.
9. **Persistence.** Reload the app (Cmd+R). The dashboard is still in the tab and the chat
   card shows the latest numbers.
10. **Present.** ⋮ → Present shows slides; arrows move; Esc returns to the popup.
11. **Tamper check.** A dashboard whose analysis code was changed after approval must refuse
    to refresh ("not approved on this computer"); covered by unit tests. A dashboard with no
    saved analysis shows Refresh disabled with an explanation.
12. **Delete.** In the tab, ⋮ → Delete asks to confirm, then removes it from the list. In the
    chat, ⋮ → Delete removes the dashboard from the conversation; a saved copy stays.

## New visual types (render check)
Ask for a dashboard that needs them, or check in a seeded dashboard: funnel, waterfall,
heatmap, leaderboard, segmented bar, treemap, dumbbell, goal, small multiples, histogram,
key values, and KPI tiles with change %, sparkline and target. Each renders with no console
errors, and a visual whose dataset is empty shows "No data came back for this view".

## Checks
- [ ] Dashboards tab is second, next to Workflows.
- [ ] Chat shows the tab's card with only Save to Dashboard; the tool is `build_dashboard`.
- [ ] Generated analysis computes its window from the run date.
- [ ] Save to Dashboard stores it locally (`ternlux-dashboards.db` in userData) and shows Saved.
- [ ] Refresh re-runs read-only, no AI call, and the numbers follow the edited CSV.
- [ ] Refresh in the chat and in the tab agree; both persist after reload.
- [ ] The popup has only Refresh, ⋮ (Present, Delete) and ✕; Present and Delete (with confirm) work.
- [ ] New visual types render; no renderer console errors or main-process errors.

## Cleanup
Delete the test dashboard and the scratch CSV. Leave the chat session.
