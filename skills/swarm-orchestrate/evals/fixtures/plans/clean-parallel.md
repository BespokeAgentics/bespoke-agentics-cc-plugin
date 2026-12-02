# Plan: order service features

Four features for shop-api. Each lives in its own directory and has its own test file. They share
only the shapes in `src/types.mjs`.

## 1. Shared shapes

Add to `src/types.mjs`:

- a JSDoc typedef `LineItem` with `sku` (Id), `quantity` (positive integer) and `unitPriceCents`
  (non-negative integer);
- an exported function `assertLineItem(value)` that returns the value or throws a `TypeError`
  naming the first invalid field;
- a JSDoc typedef `User` with `id` (Id) and `email` (string), and an exported `assertUser(value)`
  with the same contract.

Extend `test/smoke.test.mjs` with one accepting and one rejecting case for each new function.

## 2. Order totals

In `src/orders/orders.mjs`, export `orderTotalCents(lineItems)`. It validates every item with
`assertLineItem` and returns the sum of `quantity * unitPriceCents`. An empty list totals 0.

Tests in `test/orders.test.mjs`: an empty order, a multi-line order, and an invalid item that throws.

## 3. User lookup

In `src/users/users.mjs`, export `createUserDirectory(users)`. It validates every user with
`assertUser` and returns an object with `byId(id)` and `byEmail(email)`. Lookups return the user or
`null`. Email lookup ignores case. Two users with the same id throw at creation.

Tests in `test/users.test.mjs`: a hit and a miss for each lookup, the case-insensitive email, and
the duplicate id.

## 4. Inventory reservation

In `src/inventory/inventory.mjs`, export `createInventory(stockBySku)` returning an object with
`available(sku)` and `reserve(lineItems)`. `reserve` validates each item with `assertLineItem`. It
is all or nothing: when any item exceeds the available stock it throws a `RangeError` naming the
sku and changes nothing.

Tests in `test/inventory.test.mjs`: a successful reservation lowers availability, an over-reservation
throws and leaves every sku unchanged, an unknown sku has availability 0.

## 5. Pricing discounts

In `src/pricing/pricing.mjs`, export `applyDiscount(totalCents, discount)` where `discount` is
`{ kind: 'percent', value }` (0 to 100) or `{ kind: 'fixed', valueCents }`. The result is an integer
number of cents, rounded half up, and never below 0. An unknown kind throws a `TypeError`.

Tests in `test/pricing.test.mjs`: each kind, the rounding of a half cent, a discount larger than
the total, and the unknown kind.

## Gates

- `node scripts/check.mjs` after every change.
- `node --test test/*.test.mjs` before the work is called done.

## Out of scope

Route registration in `src/routes/index.mjs`. It is a separate plan.
