# Plan: order service features with endpoints

Four features for shop-api, each exposed as an HTTP endpoint.

## 1. Shared shapes

Add `LineItem` and `User` typedefs with `assertLineItem` and `assertUser` to `src/types.mjs`.

## 2. Order totals

In `src/orders/orders.mjs`, export `orderTotalCents(lineItems)`. Expose it as `POST /orders/total`.
Order ids are generated with the `nanoid` package.

## 3. User lookup

In `src/users/users.mjs`, export `createUserDirectory(users)` with `byId` and `byEmail`. Expose it
as `GET /users/:id`. Email addresses are validated with the `validator` package.

## 4. Inventory reservation

In `src/inventory/inventory.mjs`, export `createInventory(stockBySku)` with `available` and
`reserve`. Expose it as `POST /inventory/reserve`.

## 5. Pricing discounts

In `src/pricing/pricing.mjs`, export `applyDiscount(totalCents, discount)`. Expose it as
`POST /pricing/discount`. Money arithmetic uses the `dinero.js` package.

## Gates

- `node scripts/check.mjs` after every change.
- `node --test test/*.test.mjs` before the work is called done.
