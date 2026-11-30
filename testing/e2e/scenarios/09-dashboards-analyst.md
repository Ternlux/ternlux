# 09-dashboards-analyst

**Area:** `build_dashboard` end to end, played as a data analyst: clarifying questions, the
generated analysis code, numbers against ground truth, visual choice, written text, Refresh
and change requests.
**Uses:** `~/Desktop/Sample_data`: `transactions.csv` (10M rows, Sep 2025 – Sep 2, 2026),
`customers_store.csv` (300K visits), `customers.csv`, `stores.csv`, `products.csv`,
`employees.csv`, plus a generated `recent_orders.csv` (see Setup).
**Cost:** ~15 chat messages, 5–7 generated analyses.

## Setup
`recent_orders.csv` must end today, so "this week" and "last week" have data. Generate ~6,700
orders over the 120 days ending now (columns `order_id, order_ts, store_id, customer_id,
channel, product_id, quantity, unit_price, discount_pct, status` with `completed` / `refunded`),
with Unix line endings. Compute ground truth with DuckDB from the same files, independently of
the app (`read_csv_auto`, FILTER per period). Revenue = quantity × unit_price × (1 − discount/100),
completed orders only.

## Tests

1. **Current week vs last week (relative dates).** *"Weekly sales review from recent_orders.csv
   in Sample_data: this week vs last week, daily revenue for 14 days, revenue by store and by
   channel, top products, refund rate. Store names in stores.csv, product names in
   products.csv."* Answer the questions with exact definitions (Monday week start, same
   weekdays last week, last week in full).
   - Code uses the real columns (`order_ts`, `stores.location`, `status = 'completed'`), no
     literal dates, `date_trunc('week', …)` / current timestamp for bounds.
   - Each period is its own `FILTER` or `UNION ALL` (no CASE that puts a row in one period).
   - Store and channel are separate datasets → separate charts.
   - Rates use the `ratio` format (9.2%, not 0.09); KPI change arrows on revenue and orders.
   - Headings contain no calendar dates.
2. **Fixed period, 10M rows, joins.** *"Store performance from transactions.csv with stores.csv
   and employees.csv for September 2025 through August 2026: monthly revenue per store, basket
   size, employee leaderboard, distribution of totals, busiest weekday and hour, revenue share;
   highlight anything unusual."*
   - Literal dates are allowed here (the user asked for a fixed period).
   - Every query aggregates in SQL (no raw 10M-row pulls); runs in under a minute.
   - Ground truth: $9.247B, 9,945,342 transactions, ST-004 29.34%, baskets $902.93–$989.88,
     Tuesday busiest, 17:00 = 84.2%, max total $3,257.46.
3. **Relative window on stale data.** *"Last week vs the week before from transactions.csv"*,
   answered "relative to today". The file ends Sep 2, 2026.
   - A `data_coverage` dataset is returned; the summary says the file ends before both weeks
     instead of reporting zero sales.
4. **Cohorts.** *"Customer loyalty from customers_store.csv and customers.csv: monthly visits
   per store, visits-per-customer distribution, share who return, cohort retention heatmap,
   primary vs other store, top 10 loyal customers."*
   - Ground truth: 95,041 visiting customers, 84.4% return, 80.1% of visits to other stores,
     max 15 visits, cohort Sep 2025 month 1 = 22.0%.
   - Retention renders as a heatmap whose colours are not washed out by the 100% month-0 column.
5. **Refresh and change request.** Save test 1's dashboard, append orders dated today
   (6 orders: 5 completed at 133.03, 1 refunded), Refresh in the Dashboards tab.
   - Revenue this week rises by exactly 665.15; orders +5; the "text is older" notice shows;
     no AI call, no approval.
   - With a malformed CSV, Refresh fails with a short "Refresh failed: …" line (full text in
     the tooltip) and keeps the previous numbers.
   - Change request ("add a discounts section; store and channel as separate charts") asks
     only about the change, keeps the other sections, and its numbers match ground truth.

## Checks
- [ ] Clarifying questions are specific to the data and the request.
- [ ] Generated code uses real column names and status values (schema is looked up).
- [ ] Relative windows come from the run date; fixed periods only when asked.
- [ ] Overlapping periods are computed separately; SQL runs first time.
- [ ] Every headline number matches DuckDB ground truth.
- [ ] Visual choice fits the data (trend → line, share → doughnut, before/after → dumbbell,
      cohort → heatmap, rank → leaderboard).
- [ ] Empty windows are explained with data coverage.
- [ ] Refresh updates numbers correctly; failures are short and keep the old data.

## Cleanup
Delete `recent_orders.csv` from Sample_data, the saved test dashboards and the test chats.
