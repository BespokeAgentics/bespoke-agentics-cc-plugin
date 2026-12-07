# The tasking plan

`tasking-plan.json` is the one document the whole run is built and judged against. Three writers
touch it, and the checker enforces the split.

| Writer | Fields |
| --- | --- |
| Script (`intake seed`) | `schema_version`, `run` |
| Planner | everything else outside `computed` |
| Script (`plan check --fill`) | `computed` |

A draft that already contains `computed` is rejected (`E-COMPUTED`). The planner never writes
minutes, tiers (outside `tier_override`) or a swarm size: those are computed, so two runs on the
same draft give the same numbers.

## Contents

- [Shape](#shape)
- [Field rules](#field-rules)
- [Ownership](#ownership)
- [Hotspots](#hotspots)
- [Computed block](#computed-block)
- [Rule table](#rule-table)

## Shape

The canonical example is `validDraft` in `scripts/testkit.mjs`; the checker's first test is that it
passes. In outline:

```jsonc
{
  "schema_version": 1,
  "run": {                                   // script
    "slug": "billing-v2",
    "source": { "kind": "plan", "path": "plans/billing-v2.md", "fingerprint": "sha1:<40 hex>" },
    "base_ref": "main", "base_sha": "<40 hex>",
    "integration_branch": "swarm/billing-v2/integration",
    "budget_minutes": 240, "max_agents": 8,
    "limits": { "build_attempts": 3, "integrate_rounds": 2, "max_failures": 3, "batch": 6,
                "checks_per_ws": 12, "gate_timeout_seconds": 540,
                "gates_at_once": 0, "check_reruns": 1 }
  },
  "verdict": "swarm",                        // swarm | sequential | blocked
  "verdict_reason": "...",
  "mission": "one paragraph",
  "source_tasks": [ { "id": "T1", "section": "3.1", "quote": "verbatim text from the plan",
                      "disposition": "covered", "why": null } ],   // covered | out_of_scope | deferred
  "environment": {
    "package_manager": "pnpm",               // or "none"
    "setup": [ { "cmd": "pnpm install --frozen-lockfile --offline", "source": "CLAUDE.md:41" } ],
    "deps_dirs": ["node_modules"],           // git-ignored directories to clone into each worktree
    "env_files": [ { "path": ".env.local", "mode": "copy" } ],     // copy | template | absent
    "exclusive_resources": [ { "id": "db", "kind": "db", "evidence": "drizzle.config.ts:7" } ],
    "ports": { "strategy": "env", "env_var": "PORT", "base": 3000, "evidence": "src/server.ts:12" },
    "env_overrides": { "PORT": "{port}", "DATABASE_URL": "postgres://localhost/app_swarm_{slot}" }
  },
  "gates": {
    "catalog": [ { "id": "G-typecheck", "cmd": "pnpm typecheck", "source": "package.json#scripts.typecheck" } ],
    "per_worktree": ["G-typecheck"],         // every workstream's check runs these
    "post_merge_fast": ["G-typecheck"],      // run once per merge batch
    "final_full": ["G-typecheck", "G-test", "G-build"]
  },
  "integration": { "regenerate": [ { "cmd": "pnpm install --lockfile-only", "outputs": ["pnpm-lock.yaml"] } ] },
  "guardrails": ["plan-specific hard rule, pasted verbatim into every brief"],
  "hard_gates": [ { "id": "HG-1", "statement": "a crafted X cannot force Y", "enforced_at": "src/x.ts::fn",
                    "proof_method": "...", "workstreams": ["WS-4"] } ],
  "contracts": [ { "id": "C-1", "title": "Invoice types",
                   "artifact": { "path": "src/billing/types.ts", "symbols": ["Invoice", "createInvoice"] } } ],
  "hotspots": [ { "id": "HS-1", "path": "src/routes/index.ts", "kind": "registry",
                  "strategy": "reserved_slots", "owner": "WS-0", "writers": [],
                  "evidence": "14 registrations", "origin": "mined" } ],
  "workstreams": [ {
    "id": "WS-3", "title": "Invoice PDF", "goal": "one-sentence outcome",
    "kind": "feature",       // contract | deps | feature | refactor | migration | test | docs | integration
    "tasks": ["T4", "T5"],
    "owned_paths": [
      { "path": "src/billing/invoice/", "type": "dir", "state": "existing",
        "except": ["src/billing/invoice/index.ts"] },
      { "path": "src/billing/pdf.ts", "type": "file", "state": "new" }
    ],
    "read_first": [ { "path": "src/billing/types.ts", "lines": "1-80", "why": "C-1" } ],
    "consumes": ["C-1"], "provides": [],
    "depends_on": [ { "on": "WS-1", "why": "extends the table WS-1 creates" } ],
    "gates": ["G-invoice-tests"],            // in addition to gates.per_worktree
    "done_when": [ { "check": "`pnpm vitest run src/billing/invoice` exits 0", "gate": "G-invoice-tests" } ],
    "hard_gates": [], "exclusive": [],
    "size": "M", "risk": "medium", "risk_notes": "...",
    "notes": "grounded hints for the builder, at most 1200 characters",
    "tier_override": null,                   // { "model": "opus", "effort": "high", "why": "..." }
    "inferred": ["owned_paths", "size"]      // fields the planner proposed and the plan did not state
  } ],
  "stop_and_ask": [ { "id": "SA-1", "condition": "...", "applies_to": "run" } ],
  "definition_of_done": [ { "check": "`pnpm test` exits 0 on the integration branch", "gate": "G-test" } ],
  "open_questions": [ { "id": "Q1", "question": "...", "options": ["..."], "blocking": false,
                        "default": "the option builders follow until answered", "affects": ["WS-2"] } ],
  "inferred": ["run-level choices the planner proposed, one sentence each"],
  "computed": { }                            // script; see below
}
```

## Field rules

- **Ids.** Workstreams `WS-0`, `WS-1`, … ; contracts `C-n`; hotspots `HS-n`; hard gates `HG-n`;
  gates `G-<name>`; tasks `T<n>`; stop conditions `SA-n`; questions `Q<n>`. Unique within their kind.
- **Source tasks.** Every piece of work the plan states appears once, with a verbatim quote. A
  task that is not built in this run is `out_of_scope` or `deferred` with a `why`; a line the plan
  itself marks out of scope is listed that way too. Lines that name a gate command are not tasks:
  they go in `gates`. Quotes are compared to the source file after collapsing whitespace. The
  checker cannot tell that a plan line was left out, so this list is the planner's responsibility
  and the coverage critic's target.
- **Effective dependencies.** A workstream depends on everything in its `depends_on` and on the
  provider of every contract it `consumes`. Every explicit `depends_on` entry carries a `why`:
  ordering without a stated reason is how hidden assumptions get into a plan.
- **Contracts.** Each has exactly one provider (a workstream whose `provides` names it), and the
  provider's `owned_paths` cover the artifact path. Consumers receive the artifact as a path and a
  list of symbols, never as pasted text: the file at the consumer's worktree HEAD is the frozen truth.
- **Gates.** A workstream's check runs `gates.per_worktree` plus its own `gates`. Put a gate in
  `per_worktree` when every workstream must pass it (typecheck, lint, a fast whole suite). Put it in
  one workstream's `gates` when only that workstream needs it (its own slow test file).
  `post_merge_fast` runs once per merge batch and should stay under about three minutes;
  `final_full` runs once at the end, with 3600 seconds per gate unless `final-gate --timeout-seconds`
  says otherwise (every other gate stops at `run.limits.gate_timeout_seconds`). Every gate id
  resolves in `gates.catalog`.
  Every workstream has at least one `done_when` item that names a gate.
- **Done conditions.** Each `check` names something a command can observe: a backticked command, a
  path, a number, a status code or a quoted string. `E-DONE-VAGUE` rejects a check that has no such
  anchor, and any check containing one of these words, even beside a command: "works",
  "working", "works as expected", "looks good", "is done", "is correct", "properly", "better",
  "improved". Write what is observed instead: "`npm test` exits 0".
- **Exclusive resources.** A workstream lists in `exclusive` the ids from
  `environment.exclusive_resources` that it cannot share. The scheduler never runs two workstreams
  that hold the same id at the same time.
- **Environment overrides.** Values may contain `{slot}` (the worktree's slot number, from 1) and
  `{port}` (`ports.base + slot * 10`). They are appended to the worktree's copied env file and
  exported by `exec` and by every gate.
- **Read first.** `lines` is a range `"a-b"` in the file as it is at the base commit. Use `null`
  for a file an earlier workstream will rewrite or create: the builder reads it whole, as it is
  when the workstream starts.
- **Package manager.** Name the manager whose lockfile the repository has (`"npm"`, `"pnpm"`,
  `"bun"`, `"uv"`), or `"none"`. `setup` stays empty when nothing has to be installed.
- **Open questions.** A non-blocking question carries a `default`: the option builders follow
  until the user answers. A blocking question has none; it is asked at approval.
- **Inferred fields.** Extract before you invent. Where the plan already names workstreams, gates
  or decisions, they are extracted. Anything the planner proposed is listed in `inferred`: on the
  workstream for a field of that workstream, at the top level (a list of sentences) for a
  run-level choice such as which gates run after every merge. The human plan marks both.

## Ownership

`owned_paths` is the workstream's write surface: exact files, or directory prefixes ending in `/`.
No globs, so coverage is decidable exactly. The definition lives once, in `scripts/lib/own.mjs`.

- An entry covers a path when it equals it, or is a directory prefix of it, and no `except` item
  covers it. Comparison ignores case, because two paths that differ only by case are one file on
  the default macOS and Windows filesystems.
- Two entries overlap when some path is covered by both.
- Two workstreams may overlap only when one is an ancestor of the other in the effective
  dependency graph (they can never run at the same time). That is a warning, shown in the lane
  matrix. Any other overlap is an error.
- `state` is `existing` (the path is tracked at `base_sha`) or `new` (it is not).

At run time `check` applies the same definition to the files an agent actually changed.

## Hotspots

A hotspot is a file several workstreams would otherwise all need: a lockfile, a route registry, a
barrel of exports, a migration directory, generated code.

| Strategy | Meaning | Who may write it |
| --- | --- | --- |
| `reserved_slots` | An early workstream pre-adds every entry (route, export, key, migration number), pointing at stubs. | `owner` only |
| `single_owner` | One workstream, usually the final `integration` one, wires in what the others deliver in their own directories. | `owner` only |
| `sequential` | The workstreams that touch it are totally ordered in the dependency graph. | each id in `writers`, one at a time |
| `generated` | Codegen output, snapshots, lockfiles. No workstream owns it; `integration.regenerate` rebuilds it as each workstream is merged, and the result is part of that workstream's commit. | `owner` is `"@integration"` |
| `union` | A line-append file where order does not matter. Merged with git's built-in `union` driver. | each id in `writers` |

`origin` is `mined` (found by `intake facts`) or `planner`.

## Computed block

Written by `plan check --fill`. Byte-identical across two runs on the same draft.

| Field | Meaning |
| --- | --- |
| `plan_hash` | sha1 of the canonical planner fields; the approval is bound to it |
| `deps_effective` | direct effective dependencies per workstream |
| `levels` | topological levels, for display only (the scheduler is a ready queue, not waves) |
| `priority` | dispatch order: longest remaining path first, ties by id |
| `contract_consumers` | consumers per contract |
| `tiers` | `{build: {model, effort}, validate: {model, effort}, rule}` per workstream, from `assets/roster.json` |
| `estimates` | `{p50, p90, overhead}` minutes per workstream |
| `briefs` | `{path, brief_bytes, context_bytes, budget_bytes}` per workstream |
| `baseline` | `{exit, seconds}` per gate, from `baseline.json` |
| `critical_path` | `{workstreams, p50, p90}` |
| `schedule` | the per-k table, `chosen_k`, `rule`, `sequential_p50`, `lower_bound_p50`, `fits_budget`, `bottleneck`, `timeline` |
| `calibration` | `{source, label, n}`: where the minutes came from |
| `warnings` | `[{code, ws?, message}]` |

## Rule table

Generated by `swarm.mjs plan rules --markdown`. A test fails when this section differs from the
checker, so the rules have one source.

<!-- rules:begin -->
| Code | Level | Rule |
| --- | --- | --- |
| `E-SCHEMA` | error | A field has the wrong type, a required field is missing, or a field is unknown. |
| `E-COMPUTED` | error | The draft contains `computed`. Only `plan check --fill` writes it. |
| `E-ID` | error | An id is malformed or used twice within its kind (`WS-n`, `C-n`, `HS-n`, `HG-n`, `G-<name>`, `T<n>`, `SA-n`, `Q<n>`). |
| `E-FINGERPRINT` | error | The source file is unreadable, or its sha1 differs from `run.source.fingerprint`. |
| `E-BASE` | error | `run.base_sha` does not resolve to a commit. |
| `E-DEP-UNKNOWN` | error | A `depends_on` entry names a workstream that does not exist. |
| `E-DEP-SELF` | error | A workstream depends on itself. |
| `E-DEP-CYCLE` | error | The effective dependencies (`depends_on` plus the provider of each consumed contract) contain a cycle. The cycle is printed. |
| `E-DEP-NOWHY` | error | An explicit `depends_on` entry has no `why`. |
| `E-CONTRACT-PROVIDER` | error | A contract has no provider, or more than one. |
| `E-CONTRACT-UNKNOWN` | error | A workstream consumes or provides a contract that is not defined. |
| `E-CONTRACT-ARTIFACT` | error | A contract artifact path is not covered by its provider's `owned_paths`. |
| `E-PATH-FORM` | error | A path is not repo-relative POSIX: absolute, a glob, a `.` or `..` segment, a backslash, or a directory entry without a trailing `/`. |
| `E-OWN-EMPTY` | error | A workstream has no `owned_paths`. |
| `E-OWN-OVERLAP` | error | Two workstreams own a common path and neither is an ancestor of the other in the effective graph. |
| `E-OWN-MISSING` | error | An `existing` owned path is not tracked at `base_sha` (a directory needs at least one tracked file under it). |
| `E-OWN-EXISTS` | error | A `new` owned path is already tracked at `base_sha`. |
| `E-OWN-IGNORED` | error | An owned path is git-ignored, so its changes could never be committed. |
| `E-HOTSPOT-OWNER` | error | A hotspot breaks its strategy: `reserved_slots` and `single_owner` need an `owner` whose `owned_paths` cover the path, and no other workstream on it; `generated` needs owner `@integration` and no workstream on it; `sequential` needs writers that are all ordered in the graph; `union` needs at least one writer. |
| `E-HOTSPOT-UNDECLARED` | error | A high-confidence candidate in `repo-facts.json` (lockfile, manifest, migration directory) is inside a write surface and no hotspot declares it. |
| `E-READ-MISSING` | error | A `read_first` file is not tracked at `base_sha` and is not a `new` path owned by an ancestor. |
| `E-READ-RANGE` | error | A `read_first` line range is reversed or runs past the end of the file at `base_sha`. |
| `E-READ-FUTURE` | error | A `read_first` file is a `new` path owned by a workstream that is not an ancestor, so it will not exist yet. |
| `E-GATE-EMPTY` | error | A workstream has no gate (`gates.per_worktree` plus its own `gates` is empty), or `post_merge_fast` or `final_full` is empty. |
| `E-GATE-UNKNOWN` | error | A gate id is not in `gates.catalog`. |
| `E-GATE-BASELINE` | error | A `per_worktree` or `post_merge_fast` gate is red in `baseline.json` and `approval.json` holds no waiver for it. |
| `E-DONE-EMPTY` | error | A workstream has no `done_when`, or the plan has no `definition_of_done`. |
| `E-DONE-VAGUE` | error | A done condition names nothing a command can observe (no backticked command, path, number, status code or quoted string), or uses a vague phrase such as "works as expected". |
| `E-DONE-NOGATE` | error | No `done_when` item of a workstream names a gate. |
| `E-HG-OWNER` | error | A hard gate names no workstream, or a hard gate and a workstream name each other with an unknown id. |
| `E-COVER-TASK` | error | A source task is `covered` and no workstream lists it. |
| `E-COVER-UNKNOWN` | error | A workstream lists a task id that is not in `source_tasks`. |
| `E-COVER-WHY` | error | A source task is `out_of_scope` or `deferred` without a `why`. |
| `E-QUOTE` | error | A source task quote is not in the source file (whitespace is collapsed on both sides before comparing). |
| `E-EXCL-UNKNOWN` | error | A workstream lists an exclusive id that is not in `environment.exclusive_resources`. |
| `E-PORT` | error | `environment.ports.strategy` is `fixed` and no exclusive resource of kind `port` is declared. |
| `E-BRIEF-BUDGET` | error | With `--fill`: a workstream's context (brief, read-first ranges and owned existing files) is over `context_budget_bytes`. |
| `E-WARN-HIDDEN` | error | With `--final`: a warning code is missing from the rendered human plan. |
| `E-HASH` | error | At run start, not in `plan check`: `approval.json` is bound to a different `plan_hash`. |
| `W-OWN-SEQUENTIAL` | warning | Two workstreams own a common path and one is an ancestor of the other, so they never run at the same time. |
| `W-HOTSPOT-CANDIDATE` | warning | A low-confidence candidate in `repo-facts.json` (barrel, registry, generated, i18n) is inside a write surface and no hotspot declares it. |
| `W-READ-RACE` | warning | A `read_first` file is owned by a workstream that can run at the same time as the reader. |
| `W-CONTRACT-UNUSED` | warning | A contract has no consumer. |
| `W-OVERSIZE` | warning | A workstream is over a granularity limit: owned existing files, top-level areas, done conditions or hard gates. |
| `W-TINY` | warning | A workstream's estimated build time is below its own overhead (setup, gates, validation), and it is not a contract, deps or integration workstream. |
| `W-SIZE-LOW` | warning | The declared size is below the floor for the number of existing files the workstream owns. |
| `W-NO-INTEGRATION` | warning | The plan has five or more workstreams and none of kind `integration`. Acceptable when the glue is out of scope and `final_full` exercises the parts together; say so in the notes. |
| `W-DEPS-LATE` | warning | The owner of a lockfile hotspot has dependencies, so it is not at level 0. |
| `W-GATE-DB` | warning | A gate command looks like it touches a database and no exclusive resource of kind `db` is declared. |
| `W-GATE-UNTIMED` | warning | A gate has no baseline timing, so the estimate uses `default_gate_seconds`. |
| `W-BRIEF-HEAVY` | warning | With `--fill`: a workstream's context is over 70% of `context_budget_bytes`. |
| `W-SPEEDUP-LOW` | warning | With `--fill`: the best predicted speedup is under `planning.refusal_speedup`. |
| `W-SEQ-CHAIN` | warning | With `--fill`: the critical path holds over half of all work. |
| `W-MERGE-QUEUE` | warning | With `--fill`: the bottleneck is the merge queue. |
| `W-BUDGET-P90` | warning | With `--fill`: the p50 prediction fits the budget and the pessimistic scenario does not. |
<!-- rules:end -->
