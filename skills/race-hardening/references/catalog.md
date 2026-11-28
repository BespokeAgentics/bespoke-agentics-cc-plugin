# Race and lifecycle rule catalog

SQL is PostgreSQL. Client code is TypeScript. Translate to the repo's stack.

## Backend

### BE1. Compare-and-swap on status writes

Bug: read the status, decide, then write without re-checking. Two actors both pass the check.

```sql
UPDATE jobs SET status = 'claimed', owner = $1
WHERE id = $2 AND status = 'queued';          -- affected rows = 1 means this actor won
```

Check the affected-row count. Zero means the race was lost: return a typed "lost race" result and
emit nothing. `WHERE status IN (...)` when several source states are legal.

### BE2. Atomic JSON and counter updates

Bug: read a JSON column, spread it in application code, write it back. A concurrent writer's keys
are lost. The same bug with counters: read, add, write.

```sql
UPDATE users SET metadata = metadata || jsonb_build_object('seenTour', true) WHERE id = $1;
UPDATE users SET metadata = jsonb_set(metadata, '{prefs,theme}', '"dark"') WHERE id = $1;
UPDATE accounts SET balance = balance - $1 WHERE id = $2 AND balance >= $1;
```

One statement. No read first.

### BE3. Idempotency keys

Bug: a retried request or a redelivered webhook runs the effect twice.

Store the key with a unique constraint and do the work in the same transaction:

```sql
INSERT INTO processed_events (provider, event_id) VALUES ($1, $2)
ON CONFLICT DO NOTHING;                        -- affected rows = 0 means already handled
```

For client requests, accept an `Idempotency-Key` header and return the stored response on replay.

### BE4. Out-of-order and duplicate events

Bug: a late webhook moves the record backward (`paid` then a delayed `pending`).

Apply an event only if it moves the state forward. Use the owner's transition table, or a
monotonic version or provider timestamp: `WHERE id = $1 AND version < $2`. Never trust arrival
order.

### BE5. Side effects after commit, on a real transition

Bug: an email is sent inside the transaction, then the transaction rolls back. Or a retry sends it
again although nothing changed.

Collect effects during the transaction, run them after commit, and gate them on the
compare-and-swap having changed a row. For effects that must not be lost, write an outbox row in
the same transaction and let a worker deliver it.

### BE6. Locks on write paths only

Use `SELECT ... FOR UPDATE` or `pg_advisory_xact_lock` when a single-statement update cannot
express the invariant (a multi-row check, a quota across rows). Keep the lock scope minimal and
the order consistent to avoid deadlock. Never add a lock or a write to a read path that had none.
`FOR UPDATE SKIP LOCKED` for queue claims.

### BE7. Single-flight on cold caches

Bug: a cache entry expires and a hundred requests recompute it at once.

Share one in-flight promise per key within the process. Across processes, use a short lock or
serve stale while one actor refreshes.

```ts
const inflight = new Map<string, Promise<Value>>()
function load(key: string): Promise<Value> {
  let p = inflight.get(key)
  if (!p) {
    p = compute(key).finally(() => inflight.delete(key))
    inflight.set(key, p)
  }
  return p
}
```

### BE8. Read-after-write on replicas

Bug: write to the primary, then read from a replica that has not caught up, and act on old data.

Read your own write from the primary, or return the written row from the write statement
(`RETURNING *`) and use that.

### BE9. Leases and expiry

Bug: a worker's lease expires while it still works, a second worker claims the job, both finish.

Carry a fencing token (a lease version) and include it in the final write:
`WHERE id = $1 AND lease_version = $2`. Compare times using the database clock, not the worker's.

### BE10. Clocks, time zones and exact numbers

Use one clock source per comparison, preferably the database (`now()`). Store UTC. Inject the
clock into pure code. Compare money and quotas as exact decimals or integers in minor units, never
as binary floats. Treat an unknown external enum value as an explicit "unknown" case.

### BE11. Bounded queries

Every list query has a limit and a stable order. An unbounded query on a growing table is a
latent outage and widens every race window around it.

## Frontend

### FE1. Generation token on every async request

Bug: request A is slow, request B is fast, A's response arrives last and overwrites B's.

```ts
let requestGen = 0
async function load(query: string) {
  const gen = ++requestGen
  setView({ status: 'loading' })
  try {
    const data = await api.search(query)
    if (gen !== requestGen) return            // a newer request owns the view
    setView({ status: 'ready', data })
  } catch (error) {
    if (gen !== requestGen) return
    setView({ status: 'error', error: toAppError(error), canRetry: true })
  }
}
```

The check runs after every `await`, on the success path and the error path. Reset also bumps the
generation, so a reset cancels what is in flight.

### FE2. Disposal checks and abort

Bug: a response lands after the component unmounted or the scope was disposed.

Create an `AbortController` per request, abort it on unmount (`useEffect` cleanup,
`onScopeDispose`, `ngOnDestroy`), and treat `AbortError` as "ignore", never as an error state.

### FE3. Cancel every timer, listener and subscription

Every `setTimeout`, `setInterval`, `addEventListener`, observer and subscription has a matching
cancel that runs on **reset and on unmount**. Keep the handle next to the state it serves. A
retry timer that fires after reset is a stale write.

### FE4. Double-submit guard

Bug: two clicks, two requests, two orders.

The submitting state is part of the view union, and the handler returns early when already
submitting. Disable the control as well, but do not rely on that alone. Pair with a backend
idempotency key (BE3).

### FE5. Errors are never masked

Loading must not hide an error, an empty result or an offline state. Derive the view with one
pure function that checks error and offline before loading (see `state-ownership`). After a
failed retry, the view returns to an error state with a way out, not to a spinner.

### FE6. Every state has an exit

For each view state the user can act: retry, go back, reload, or contact support. A loading state
has a timeout that leads to an error state. A terminal error state has a control that works.

### FE7. Version-guarded writes for multi-tab and multi-device

Bug: two tabs edit the same record, and the last write silently wins.

Send the version the client read. The server applies the write with a compare-and-swap on that
version and returns a conflict otherwise. The client shows the conflict and offers a reload. Sync
tabs with `BroadcastChannel` or a `storage` event where the flow needs it.

### FE8. Cold reload and reconnect recovery

On reload or reconnect, rebuild the view from the server's state, not from memory. A flow that
was mid-submit asks the server what happened (by idempotency key) before offering to submit
again.

### FE9. Tolerant boundary parsing

Treat a response as untrusted: a 5xx with an HTML body, a timeout, a missing or null optional
field, an unknown enum value. Parse into the typed view or into a typed error. Never let a parse
exception leave the view in `loading`.

## Reproduction tools

- **Deferred promises** to control the order in which responses arrive.
- **Fake timers** (`vi.useFakeTimers`, `jest.useFakeTimers`) for retry and timeout paths.
- **An injected clock** for expiry and skew.
- **Two real connections** to a test database to interleave transactions step by step.
- **A property test** that generates response orders, latencies and failures, and asserts the
  final view matches the last request the user made (see `formal-verify`).
