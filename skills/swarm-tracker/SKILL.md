---
name: swarm-tracker
description: "Manual only (/bespoke-agentics:swarm-tracker). Companion to swarm-orchestrate, which loads it by path for every run unless given --no-tracker: a live progress page for a swarm run. Creates a Data artifact on claude.ai from the run directory (headline figures, the schedule against the plan, progress over time, the dependency graph, planned against measured minutes, workstream, event and gate tables), refreshes it from the run's event log at fixed moments of the swarm and when workstream counts change, and by default uploads pictures the run's own tests took into a gallery (--no-screens turns that off). When no test takes pictures and the user asks for them, it has the planner add a capture helper, picture tests and a pictures gate, so the swarm builds the capture as part of the run. Otherwise read only towards the run: it calls `swarm.mjs status`, reads the run directory and writes only under `.swarm/<slug>/tracker/`."
argument-hint: "[<slug>|<run-dir>] [--title '<name>'] [--screens <dir> ...] [--no-screens] [--groups <file>]"
disable-model-invocation: true
---

# Swarm Tracker

This skill gives a swarm run a progress page the user can open and share. It runs beside
`/bespoke-agentics:swarm-orchestrate` and changes none of that skill's phases. It reads the run
directory, saves a summary to a Data artifact, and uploads pictures that the run's own tests took.

The same session that orchestrates the swarm uses this skill. `swarm-orchestrate` reads this file
at its pre-flight for every run, unless it was given `--no-tracker` or `--plan-only` or the user
declined a page. Run `/bespoke-agentics:swarm-tracker` yourself only to add a page to a run that
has none. Either way, treat it as a standing instruction for the rest of the run: check whether
the run can take pictures before the planner starts (Step 0), create the page once, then refresh
it at the moments listed in Step 2.

## Arguments

```
[<slug> | <run-dir>] [--title "<name>"] [--screens <dir> ...] [--no-screens] [--groups <file>]
```

- `<slug>` or `<run-dir>`: the run to track. With neither, use the run the session is
  orchestrating, or the most recently changed folder under `.swarm/`.
- `--title`: the page's name. Default: the plan's name followed by "swarm run".
- `--screens <dir>`: a folder of pictures to add in Step 3. Without it, Step 3 finds the folders
  the run's own tests write.
- `--no-screens`: never upload pictures in this run. The same applies when the user says in their
  own words that they do not want pictures. Pictures are otherwise on by default.
- `--groups <file>`: names for the "Area" grouping (see `scripts/sync.py`).

## Derived variables

```
SKILL_DIR  = the directory containing this SKILL.md
SCRIPTS    = {SKILL_DIR}/scripts
PROJECT    = the repository being changed (the current working directory)
RUN_DIR    = {PROJECT}/.swarm/{SLUG}
WORK       = {RUN_DIR}/tracker          (created by the scripts; git-ignored with the run)
URL        = the artifact's link, kept in {WORK}/tracker.json
```

The scripts use the `swarm.mjs` that ships beside this skill
(`{SKILL_DIR}/../swarm-orchestrate/scripts/swarm.mjs`). Pass `--swarm <path>` to use another copy.

Every script prints one JSON object. Read that object. Do not read `state.json`, `events.jsonl`
or the page into the conversation unless a step says so.

## What the page shows

- Headline figures: merged, in progress, needs attention, elapsed against the prediction.
- A status bar whose segments filter every chart and the table.
- A gallery of pictures from the build, in one scrolling row with back and forward arrows.
- The schedule against the plan, one row per workstream, grouped by dependency level, area or
  planned agent slot.
- Progress over time, the dependency graph, where the planned work is, and planned against
  measured minutes.
- Tables of workstreams, recent events and gates (baseline and final results with seconds).
- Status definitions and where the numbers come from.

All of it is drawn from one saved document, `data/swarm/run/state`. Saving that document again
redraws every open copy of the page. The page itself is saved once and changed rarely.

## Step 0: Check whether the run can take pictures

Skip this step with `--no-screens`, when the user has said they do not want pictures, or when the
run is already approved. Otherwise do it at the swarm's pre-flight, right after loading this
skill, and finish it before Phase 2 launches the planner. The detail, the decision text and a
worked example are in `references/screenshot-capture.md`.

1. Search the test files and the gate commands for picture output, and sort what you find:
   (1) tests or gates that write pictures; (2) browser walk scripts that need the running app, a
   database, a port or a signed-in session, which builders cannot run in parallel worktrees;
   (3) nothing.
2. Record the result in `{WORK}/pictures.json`, and give the user one line about it in the
   pre-flight summary.
3. Case 1: nothing changes. Step 3 collects from the folder those tests write.
4. Case 2 or 3, when the plan draws or changes a screen and the user asked for pictures: the swarm
   builds the capture as part of the run. Gather the facts the reference lists, fill its decision,
   and pass it to the planner as a decision the user made: in the draft packet when you know it
   before the first planner call, otherwise in the revise packet. Never build the capture yourself
   and never start the app to take pictures.
5. Case 2 or 3 otherwise: no capture is requested, and Step 3 is skipped. When the plan draws a
   screen and the user has not asked, the pre-flight line offers picture tests; a yes before the
   approval leads to item 4.

## Step 1: Create the tracker

Do this once `{RUN_DIR}/tasking-plan.json` exists, which is after the orchestrate skill's Phase 3
check. If the user asks earlier, say the page starts when the plan check has passed, and carry on
with the planning.

1. Build the state document:
   `python3 {SCRIPTS}/sync.py --run {RUN_DIR} --phase "Planning" --note "<one sentence>"`
2. Build the page and the other first documents:
   `python3 {SCRIPTS}/build_page.py --run {RUN_DIR} --title "<title>"`
   It must print `"kind": "ok"`. Fix what `problems` lists before going on.
3. Start the artifact from the Dashboard type (listed as "Data"): call `Artifact` with
   `action: "quickstart"`, `intent: "other"`, then publish with the `type_url` that result names
   for dashboards, the title, no files, and `auto_open: "after_first_write"`.
4. Read the instructions that publish result carries, and the type's `one-writer.md`,
   `sources.md`, `features.md` and `design-defaults.md` (`Artifact` read with `paths`). They are
   the authority on the store and the page. Where they disagree with this skill's template,
   change the page to fit them and tell the user what changed.
5. Save the first documents in one `ArtifactData` `batch` (load the tool with ToolSearch): the
   five writes that `build_page.py` printed under `first_batch_writes`. Never publish the page
   with `file_path`; the page is the store document `files/index.html`.
6. Read the page's own check: `ArtifactData` `list` on `data/users/me`. `passed` means the page
   ran. `not_shown` means nobody has it open yet; read it again after the user opens it. Any
   other status names a fault: fix the page and save it again.
7. Write `{WORK}/tracker.json` with `url`, `title` and the versions of the state and page
   documents from the batch result.
8. Give the user the link in one line. Say the page is private until they share it from its
   Share menu.

## Step 2: Keep it current

A refresh is two calls:

```
python3 {SCRIPTS}/sync.py --run {RUN_DIR} [--phase "<text>"] [--note "<one sentence>"]
ArtifactData set   url: {URL}   collection: "data/swarm/run"   doc_id: "state"
                   file_path: {WORK}/state.json   if_version: <last version>
```

Use `set`, which replaces the document. Keep the new version from each result. If the write is
refused for its version, `get` the document for the current version and retry once.

Without `--phase`, the phase comes from the swarm script's own status (Planning, Ready to start,
Building, Paused, Finished). Give `--phase` for moments the script does not name.

| Moment in swarm-orchestrate | Refresh with |
| --- | --- |
| Phase 3 check passes | Step 1 |
| Phase 5 produced a new plan | plain refresh, so the schedule matches the plan |
| Phase 6, before the approval question | `--phase "Awaiting approval"`; put the link in the approval message |
| Phase 7, after `init` | plain refresh |
| Phase 7, Workflow launched | plain refresh, then start the watcher below |
| Workflow returned and `record` ran | plain refresh |
| A workstream is parked and the user is asked | `--phase "Paused" --note "Waiting on the owner: <what>"` |
| After `resume` and the relaunch | plain refresh, then the watcher again |
| Phase 8, `final-gate` started | `--phase "Final gate"` |
| Phase 8, `final-gate` finished | `--phase "Final gate" --note "<passed, or red at WS-n>"`; the gates table fills from `final-gate.log` |
| Phase 8, after `report` | `--phase "Finished" --note "<n> of <n> merged; final gate <result>"` |

**The watcher.** While the Workflow runs, start
`python3 {SCRIPTS}/watch.py --run {RUN_DIR}` with `run_in_background: true`. It exits when the
workstream counts change (no sooner than 90 seconds after it started) or after 25 minutes. Each
exit re-invokes the session: refresh, then start it again while the run status is `running`. Do
not poll on a timer of your own and do not refresh more often than the watcher allows.

A tracker fault never stops the swarm. If a save fails, say so in one line, carry on with the
run, and try again at the next moment in the table.

## Step 3: Add pictures of the work in progress

Pictures are on by default. Skip this step only with `--no-screens`, or when the user has said
they do not want pictures. Uploading sends the pictures to claude.ai, so the checks in steps 2
and 3 below are never skipped. If no test in the run writes pictures and Step 0 did not ask the
swarm to build picture tests, say so once to the user and skip the step; do not make pictures
another way.

**Where pictures come from.** Use pictures the run's own tests or gates wrote, for example a
visual test's output folder inside a workstream's worktree or the integration worktree
(`git worktree list` shows them; the project's `AGENTS.md` or the plan names the folder). Do not
start the app or run tests yourself to make pictures unless the user asks for that. When Step 0
asked the swarm to build picture tests, the pictures are in the picture folder of each merged
workstream's worktree, and after the final gate in the integration worktree's;
"Collecting the pictures" in `references/screenshot-capture.md` says which folders to name and
which `select` options to add.

**When.** Take them once the workstream that produces them has passed its checks, so the files
are final: at the first refresh after such a workstream merges, and once more before `cleanup` in
Phase 8. Cleanup removes merged worktrees and the pictures in them.

1. Choose:
   `python3 {SCRIPTS}/shots.py select --run {RUN_DIR} --src <dir> [--one-width wide] [--drop-state <name>] [--screen-order a,b,c] [--max N]`
   It drops exact duplicates, writes reduced copies to `{WORK}/shots/review/` and lists the
   choice in `{WORK}/shots/chosen.json`. Use `--pattern` when the file names do not follow
   `<screen>-<state>-<light|dark>-<wide|desktop|phone>`.
2. Look at every picture you will upload (Read the review copies). Remove from `chosen.json` any
   picture that shows real data, a secret, a real person's or customer's name, or a broken render
   that would mislead. For a set over about 20 pictures, a subagent may do the viewing: give it
   the review folder and these criteria, and have it return the file names to drop.
3. Compare `pixel_sizes` in the `select` output with what the file names claim. If pictures named
   for a phone have the same frame as the wide ones, say so in their caption and to the user.
4. Write `{WORK}/shots/captions.json`: for each screen, a title and one sentence that says what
   the picture shows.
5. Stage: `python3 {SCRIPTS}/shots.py stage --run {RUN_DIR}`. It prints upload batches of at
   most 25 paths, relative to the project.
6. Upload each batch: `Artifact` publish with `url: {URL}`, `asset: true` and
   `file_paths: <batch>`. Batches may go in one message. Each result lists a `/_blob/<id>` per
   file.
7. Save the text of the upload results to `{WORK}/shots/ids.txt`, then record them:
   `python3 {SCRIPTS}/shots.py record --run {RUN_DIR} --ids {WORK}/shots/ids.txt --captions {WORK}/shots/captions.json --ws <WS-n>`
8. Refresh as in Step 2. The gallery appears when the state document has pictures.
9. If the pictures' size or source differs from what the page says, rebuild the page with
   `build_page.py --shot-size <W>x<H> --screens-note "<what they show and how they were taken>"`
   and save `files/index.html` again, following "Changing the page" in
   `references/page-and-store.md`.
10. If a browser tool is available, open the page and take a screenshot to confirm the gallery
    drew. Tools that read a page's elements do not see inside the artifact's frame.

A first pass with a few pictures (`--max 10`, one theme) gets something on the page quickly. A
later `select`, `stage` and `record` adds the rest; pictures already uploaded are skipped.

## Step 4: Close

1. Do Step 3 one last time before `cleanup`, unless pictures are off, when new ones exist.
2. After the orchestrate skill's `report`, refresh with `--phase "Finished"` and a note that
   states the result plainly, including a red final gate or workstreams that did not merge.
3. Put the tracker link in the swarm's final report. If the project has a wiki, name the link in
   the run's record.

## Resume

On `--resume` of the swarm, read `{WORK}/tracker.json` for the link. `ArtifactData get` the state
document to learn its current version, refresh once, and continue from the table in Step 2. If
`tracker.json` is missing, ask the user for the link or create a new page with Step 1. Read
`{WORK}/pictures.json` for Step 0's result instead of searching again.

## Rules

- **Read only towards the run.** The scripts call `swarm.mjs status` and read files in
  `RUN_DIR`. They write only under `{WORK}`. Nothing here creates worktrees, moves a branch or
  runs a gate. The one way this skill shapes the run is Step 0's decision, which the planner
  turns into workstreams and a gate like any other part of the plan.
- **Numbers come from the script's records.** Statuses, check counts and gate results on the
  page are what `sync.py` read from the event log, the status command and `final-gate.log`.
  Never type a result into the state document by hand. `--note` is for one sentence of context.
- **Nothing private on the page.** No secrets, credentials, environment details or file
  contents. Pictures show test or sample data only, and you have looked at each one.
- **The artifact is the user's.** Do not share, pin or delete it unless they ask. Tell them when
  it is still private and someone else is meant to read it.
- **One writer for the page.** Before changing `files/index.html`, read it from the store, and
  pin the write with `if_version`. Follow the type's page rules.
- **Page text follows the project's writing rules**, including its date format and any limits on
  tone. Dates in the data are ISO in UTC; the page formats them for the reader.
- **Cost.** A refresh costs two tool calls. Do not add refreshes beyond the table and the
  watcher.

## What to tell the user

At pre-flight: one line on Step 0's result, as `references/screenshot-capture.md` words it. When
the page is created: the link, that it is private until shared, and that it trails the run by a
few minutes. When pictures are added: how many, which were left out and why, and anything the
pictures do not cover (for example a width that was never captured). At the end: the link in the
swarm's final report, and when the swarm built the capture, how many pictures came from
workstream worktrees and how many from the final gate (`shots.py record` prints both under
`taken_by`).

## Files

- `scripts/sync.py`: builds `state.json` from the run directory.
- `scripts/watch.py`: waits for the workstream counts to change.
- `scripts/build_page.py`: fills the page template and writes the first store documents.
- `scripts/shots.py`: `select`, `stage` and `record` for pictures.
- `assets/page.html`: the page template (`{{TITLE}}`, `{{SCREENS_NOTE}}`, `{{SHOT_W}}`, `{{SHOT_H}}`).
- `references/page-and-store.md`: the store documents, the state document's fields, how to change
  the page, and what the first run taught.
- `references/screenshot-capture.md`: Step 0's check, the decision that has the swarm build picture
  tests when none exist, the facts the planner needs, where those pictures are collected from, and
  a worked example.
