# The tracker's page and store

This file describes what the tracker saves to the artifact, the fields of the state document,
how to change the page, and what the first run taught. The Dashboard type's own instructions and
reference files are the authority on the store and the page runtime. Read them on every new
artifact; this file records how the tracker uses them and may trail a later release of the type.

## Store documents

The tracker is a Dashboard-type artifact (listed as "Data"). Its content is documents in the
artifact's store, written with the `ArtifactData` tool. The artifact's files belong to the type.

| Collection / document | Content | Written |
| --- | --- | --- |
| `dash/meta` | `{"title": "<page name>"}` | once |
| `dash/params` | `{"status": "", "pick": "", "group": "level"}`: the page's filters | once |
| `datasets/state` | the source: `{"title", "description", "source": {"kind": "store", "path": "data/swarm/run/state"}}` | once |
| `files/index.html` | `{"text": "<the page>"}` | once, then on page changes |
| `data/swarm/run/state` | the state document below | on every refresh |
| `data/users/me/check` | the page's own check of its last run (`status`: `passed`, `not_shown`, or a fault) | by the page; read only |

Uploaded pictures are assets of the artifact. A picture is addressed as `/_blob/<id>`, where the
id is 32 hex characters from the upload result. The state document stores the ids.

One document holds at most 256 KB. The first run's state document was 45 KB with 23 workstreams,
30 events and 56 pictures. `sync.py` trims the event feed and then the workstream goals when the
document nears the cap, and reports `too_large` if it still does not fit.

## The state document

`sync.py` writes it. The page reads nothing else.

| Field | Meaning |
| --- | --- |
| `slug`, `branch`, `base_commit` | the run, its integration branch, the first 7 characters of the base commit |
| `phase`, `phase_note` | the phase label and one sentence of context |
| `agents`, `workstream_count`, `budget_min` | the approved swarm size, the number of workstreams, the wall-clock budget |
| `predicted_p50_min`, `predicted_pessimistic_min`, `sequential_min`, `critical_path_min` | the schedule simulation's figures for the chosen size |
| `estimate_label` | the calibration label, for example "uncalibrated estimate" |
| `started_at`, `ended_at`, `elapsed_min`, `updated_at` | ISO times in UTC; `elapsed_min` is set when the run has finished |
| `workstreams` | one row each, see below |
| `gates` | `id`, `command`, `baseline`, `baseline_s`, `final`, `final_s` |
| `events` | the latest 30 events, newest first: `n`, `at`, `ws`, `text` |
| `screenshots` | one row per picture, see below |

A workstream row: `id`, `order`, `title`, `level` (dependency level), `group` (area), `size`,
`model` (builder tier), `status`, `status_label`, `planned_start_min`, `planned_end_min`,
`planned_min` (p50), `planned_p90_min`, `planned_slot`, `start_min`, `end_min`, `actual_min`,
`slot`, `checks`, `checks_failed`, `note` (its last event in words), `deps`, `critical`, `risk`,
`goal`. Minutes are counted from the run's start.

A picture row: `n`, `asset`, `thumb` (optional; the full picture stands in when missing), `file`,
`title`, `state`, `theme`, `caption`, `ws`, `taken_at`. The page ignores a row whose `asset` is
not a 32-character hex id.

Statuses are the swarm script's: `pending`, `building`, `checked`, `validated`, `rejected`,
`merged`, `failed`, `parked`, `blocked`, `skipped`. The page groups them as waiting, in progress
(building, checked, validated), sent back (rejected), merged, and needs attention (failed,
parked, blocked).

## How the page is put together

- **Source.** One dataset, `state`, reads the saved state document.
- **Calculations.** `dash.calc` derives `workstreams`, `summary` (counts by status group),
  `accuracy` (planned against measured totals), `gates`, `screens` and `events` from `state`.
  Sources, beside the page, shows each calculation's code and rows.
- **Figures in text.** Elements with `data-draw="fig"`, `data-source` and `data-field` show one
  value. `when` formats a time, `elapsed` counts minutes since the start, `note` shows the phase
  note.
- **Drawings.** `dash.draw` fills `status-bar`, `screen-main`, `screen-strip`, `lanes`, `burn`,
  `graph`, `tree`, `accuracy`, `ws-rows`, `event-rows` and `gate-rows`. Charts are drawn with d3
  and take colours from the theme.
- **Filters.** `dash/params` holds `status` (a status group), `pick` (one workstream id) and
  `group` (`level`, `area` or `slot`). The status buttons, a selected row and the group menu set
  them, and every chart and the table read them.
- **Visibility.** `dash.onData` shows or hides blocks marked `data-sw="…"` (for example
  `has-screens`, `not-started`, `error`) and sets loading skeletons on `data-sw-wait` elements.

## Changing the page

The first run kept to these rules from the type's `one-writer.md`. Read that file before a
change; it is the authority.

1. Read `files/index.html` from the store (`ArtifactData get` with `out_dir`) and compare its
   `text` with `{WORK}/index.html`. If they differ, someone changed the page: build on the
   stored text.
2. Keep words and controls in the HTML. Put content that comes from data in an element with
   `data-draw`, filled by a `dash.draw` function.
3. Outside a drawing, a script only attaches listeners and sets `class`, `style`, `hidden`,
   `disabled` and `aria-*`. No inline `on…=` attributes in the markup.
4. Set values with `textContent`. A value from data never becomes markup.
5. Run `build_page.py --from <edited page>` for its checks (placeholders, inline handlers,
   script parse, size), then save `files/index.html` with `set` and `if_version`.
6. Read `data/users/me/check` afterwards. `passed` confirms the page ran in an open view.

## What the first run taught

The tracker was first built during a swarm run on December 2, 2026 (23 workstreams, 14 agents,
43 saves of the state document, 4 of the page).

- **Start from the type.** `Artifact` quickstart with `intent: "other"` names the Dashboard
  type for a progress page. The page was never published with `file_path`.
- **One document drives the page.** Saving `data/swarm/run/state` redrew every open copy with no
  republish. Putting the workstreams, gates, events and pictures in one document kept each
  refresh to a single write.
- **Pin every write.** Each save used `if_version`. A save with a stale version was refused,
  which is the wanted result; read the version and retry once.
- **Refresh on change.** A background watcher that exits when the counts change kept the page
  within a few minutes of the run without a polling loop. Its 25-minute ceiling kept the "last
  synced" time fresh during long builds.
- **Per-gate results are in the log.** The `final_gate` event carried only the overall result.
  The per-gate exit codes and seconds came from `final-gate.log`.
- **Uploads need paths inside the working directory.** A batch from the session's scratch
  folder was refused. Staging short-named copies under the run directory worked, at most 25
  files per call.
- **Use thumbnails.** Full pictures were 160 to 215 KB each. A row of 56 full pictures is slow
  to load; 360-pixel thumbnails with lazy loading are light, and the full picture loads when
  selected.
- **`sips` on macOS.** The machine had no ImageMagick and no Pillow. `sips -Z <pixels>` made the
  reduced copies. `shots.py` tries `sips`, then ImageMagick, then Pillow.
- **Take pictures before cleanup.** The pictures lived in a workstream's worktree, and the swarm
  script's `cleanup` removed that worktree.
- **Check what the pictures are.** Pictures named for a phone had the same 1280 by 860 frame as
  the wide ones. The gallery said so in their captions, and the final report listed phone-width
  coverage as unverified.
- **Drop near-duplicates by judgment.** Exact duplicates are dropped by hash. Seven "shell"
  pictures that differed only slightly were dropped with `--drop-state shell` after looking at
  them.
- **Verify by screenshot.** Browser tools that read a page's elements did not see inside the
  artifact's frame. A screenshot and clicks by coordinate confirmed the gallery and its arrows.
- **Text size.** The page sets its small and body sizes to at least 14.5 px
  (`--sw-small`, `--sw-body`), an owner preference in the project it came from. Change the two
  variables at the top of the page's style block to suit another project.
- **The work folder under the run directory is new in this skill.** In the first run the
  tracker's files were in the session's scratch folder, and only the upload staging was under
  the run directory for a short time. Version 2.17.2 of the swarm script did not object to that
  extra folder. If a later version does, pass `--work <dir>` to the scripts, keeping the upload
  staging inside the project.
