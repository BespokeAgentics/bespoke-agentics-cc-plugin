# State ownership patterns

Examples are TypeScript. The shapes carry over to any language with sum types or tagged unions.

## 1. Boolean ladder to discriminated union

Before: three booleans and two nullable fields allow 32 combinations. About five are meant.

```ts
const [isLoading, setIsLoading] = useState(false)
const [isErrored, setIsErrored] = useState(false)
const [hasSubmitted, setHasSubmitted] = useState(false)
const [data, setData] = useState<Order | null>(null)
const [error, setError] = useState<Error | null>(null)
```

After: one tag. Data lives on the variant that owns it.

```ts
type OrderView =
  | { status: 'idle' }
  | { status: 'loading'; requestGen: number }
  | { status: 'ready'; order: Order }
  | { status: 'empty' }
  | { status: 'error'; error: AppError; canRetry: boolean }
```

`loading` with an error is now unrepresentable. `order` cannot be read unless `status` is `ready`.

## 2. Exhaustive switch

```ts
function assertNever(x: never): never {
  throw new Error(`unhandled state: ${JSON.stringify(x)}`)
}

function label(view: OrderView): string {
  switch (view.status) {
    case 'idle': return 'Start'
    case 'loading': return 'Loading'
    case 'ready': return view.order.title
    case 'empty': return 'No orders yet'
    case 'error': return view.canRetry ? 'Try again' : 'Contact support'
    default: return assertNever(view)
  }
}
```

Adding a sixth state fails the build at every switch until it is handled. Do not add a `default`
that returns a fallback. It hides the missing case.

## 3. Pure, total view reducer

A component often derives what to show from several independent inputs (query state, auth, flags,
network). Put the derivation in one pure function that returns a union. It must be total: every
input combination maps to a view, and none throws.

```ts
type Inputs = {
  query: { status: 'pending' | 'success' | 'error'; data?: Order[]; error?: unknown }
  online: boolean
  canCreate: boolean
}

export function resolveOrdersView(i: Inputs): OrdersView {
  if (i.query.status === 'error') return { status: 'error', error: toAppError(i.query.error), canRetry: i.online }
  if (!i.online && !i.query.data) return { status: 'offline' }
  if (i.query.status === 'pending') return { status: 'loading' }
  if (i.query.data!.length === 0) return { status: 'empty', canCreate: i.canCreate }
  return { status: 'ready', orders: i.query.data!, stale: !i.online }
}
```

Order matters and is the design: **error and offline are checked before loading**, so a loading
flag can never mask them. Sibling views call the same function. Property-test it: for every
generated input, the result is a valid view and never a blank screen.

## 4. Owner module for a persisted status

```ts
// orders/order-status.ts  — the only module that changes orders.status
export const ORDER_STATUSES = ['pending', 'paid', 'shipped', 'delivered', 'cancelled', 'refunded'] as const
export type OrderStatus = (typeof ORDER_STATUSES)[number]

export const TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  pending: ['paid', 'cancelled'],
  paid: ['shipped', 'refunded'],
  shipped: ['delivered'],
  delivered: ['refunded'],
  cancelled: [],
  refunded: [],
}

export const TERMINAL: readonly OrderStatus[] = ['cancelled', 'refunded']

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return TRANSITIONS[from].includes(to)
}

// Pure: decides. Does not write.
export function planTransition(order: Order, to: OrderStatus, now: Date):
  | { ok: true; patch: Partial<Order>; effects: Effect[] }
  | { ok: false; reason: 'illegal_transition' | 'already_in_state' } {
  if (order.status === to) return { ok: false, reason: 'already_in_state' }
  if (!canTransition(order.status, to)) return { ok: false, reason: 'illegal_transition' }
  return { ok: true, patch: { status: to, statusChangedAt: now }, effects: effectsFor(order, to) }
}
```

The shell applies the plan with a compare-and-swap and runs effects after commit:

```ts
// orders/order-status.repo.ts — thin shell
export async function applyTransition(db: Db, id: string, to: OrderStatus, clock: Clock) {
  const order = await db.orders.get(id)
  const plan = planTransition(order, to, clock.now())
  if (!plan.ok) return plan
  const changed = await db.orders.updateWhere({ id, status: order.status }, plan.patch) // CAS
  if (changed === 0) return { ok: false as const, reason: 'lost_race' as const }
  await runAfterCommit(plan.effects)
  return { ok: true as const }
}
```

The table is data, so it can be exported for a Lean proof and fuzzed by a property test. The clock
is a parameter, so tests control time.

## 5. Core and shell checklist

| Belongs in the pure core | Belongs in the shell |
| --- | --- |
| transition tables, guards, reducers | HTTP handlers, webhooks, workers |
| pricing, scoring, eligibility matrices | DB queries and transactions |
| retry and recovery planners (return a plan) | SDK and network calls |
| parsers, codecs, mappers from external status | timers, clocks, randomness (passed in) |
| view derivation | rendering, navigation |

Test for the split: the core's import list. If it imports a DB client, an HTTP library, a
framework or `process.env`, the split is not done.

## 6. External status mapping

Map an external provider's status to the internal one in a single pure function. Unknown values
must map to an explicit variant, never fall through.

```ts
export function fromProviderStatus(raw: string): PaymentStatus | { unknown: string } {
  switch (raw.toLowerCase()) {
    case 'succeeded': return 'paid'
    case 'requires_action': case 'processing': return 'pending'
    case 'canceled': return 'cancelled'
    default: return { unknown: raw }
  }
}
```

## 7. Signs of over-abstraction

Stop and reconsider when: the owner module needs a config object to serve two domains; a generic
`createStateMachine` appears with one user; two statuses were merged because their names match but
the business rules differ; or the new code is longer than what it replaced and no bug class went
away.
