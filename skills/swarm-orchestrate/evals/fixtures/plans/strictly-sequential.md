# Plan: reporting pipeline

Everything in this plan lives in `src/report/pipeline.mjs`. Each stage takes the previous stage's
output as its input, and each step changes the function signatures the next step builds on.

## 1. Parse rows

Change `loadRows(text)` to return objects `{ sku, quantity, unitPriceCents }` parsed from
comma-separated lines, instead of raw strings.

## 2. Group by sku

Add `groupBySku(rows)`, which takes the output of step 1 and returns a `Map` from sku to the list
of its rows. Change `loadRows` to skip rows whose sku is empty, because grouping cannot key on it.

## 3. Totals per sku

Add `totals(groups)`, which takes the output of step 2 and returns `{ sku, quantity, revenueCents }`
per sku. Change `groupBySku` to keep insertion order, because the totals must list skus in the
order they first appear.

## 4. Render

Add `render(totalsList)`, which takes the output of step 3 and returns the report as text, one line
per sku, widest revenue first. Change `totals` to return an array sorted by revenue.

## Gates

- `node scripts/check.mjs` after every change.
- `node --test test/*.test.mjs` before the work is called done.
