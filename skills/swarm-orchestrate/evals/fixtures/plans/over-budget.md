# Plan: fulfilment platform

Twenty subsystems for shop-api. Each is a cross-layer slice of roughly fifteen files (domain model,
persistence adapter, service, HTTP handlers, and tests for each), in its own directory
`src/<name>/` with tests under `test/<name>/`.

The subsystems form one chain. Each one calls the public service of the one before it, and that
service's signatures are only settled while it is being built, so a subsystem cannot start until
the previous one is finished.

1. `catalog` — products, variants and their attributes.
2. `pricing-rules` — price lists per market. Builds on `catalog`.
3. `promotions` — stacking discount rules. Builds on `pricing-rules`.
4. `carts` — persistent carts priced through `promotions`.
5. `checkout` — the checkout state machine. Builds on `carts`.
6. `payments` — payment intents and captures. Builds on `checkout`.
7. `fraud` — risk scoring before capture. Builds on `payments`.
8. `orders` — order records created from a paid checkout. Builds on `fraud`.
9. `allocations` — stock allocation per order line. Builds on `orders`.
10. `warehouses` — pick lists per warehouse. Builds on `allocations`.
11. `shipments` — parcels and carrier labels. Builds on `warehouses`.
12. `tracking` — carrier event ingestion. Builds on `shipments`.
13. `notifications` — customer messages on tracking events. Builds on `tracking`.
14. `returns` — return authorisations against shipments. Builds on `notifications`.
15. `refunds` — refund calculation for a return. Builds on `returns`.
16. `ledger` — double-entry postings for payments and refunds. Builds on `refunds`.
17. `invoicing` — invoices and credit notes from the ledger. Builds on `ledger`.
18. `tax-reports` — periodic tax summaries from invoices. Builds on `invoicing`.
19. `analytics` — daily aggregates over every earlier subsystem. Builds on `tax-reports`.
20. `admin-api` — one administrative endpoint per subsystem. Builds on `analytics`.

## Gates

- `node scripts/check.mjs` after every change.
- `node --test test/*.test.mjs` before the work is called done.
