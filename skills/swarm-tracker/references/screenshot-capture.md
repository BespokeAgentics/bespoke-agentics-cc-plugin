# Pictures when no test takes them

The gallery shows pictures that the run's own tests wrote. Some projects have no test that writes
a picture. When the user still wants pictures of the screens a plan builds, the swarm builds the
capture itself, as workstreams and a gate in the tasking plan. This file holds the detail behind
the tracker's Step 0 and the part of Step 3 that applies in that case.

The orchestrating session never builds the capture. It checks the project, decides with the user,
and passes a decision to the planner. Builders write the capture code in their worktrees, the
swarm script runs it as a gate, and the session collects what the gate wrote.

## Contents

- [The check](#the-check)
- [When the swarm builds the capture](#when-the-swarm-builds-the-capture)
- [The decision for the planner](#the-decision-for-the-planner)
- [Facts the planner needs](#facts-the-planner-needs)
- [Collecting the pictures](#collecting-the-pictures)
- [What to tell the user](#what-to-tell-the-user)
- [Worked example](#worked-example)

## The check

**When.** At the swarm's pre-flight, right after the orchestrate skill has loaded this skill, and
in any case before Phase 2 launches the planner. The gate commands are settled in Phase 1; if they
were not known at pre-flight, check them there. Skip the check with `--no-screens`, or when the
user has said they do not want pictures.

**How.** Search the test files, and the scripts the gate commands run, for picture output:

```
git grep -n -i -E 'screenshot|toHaveScreenshot|toMatchImageSnapshot|captureScreenshot|\.png' -- '*test*' '*spec*' '*e2e*'
```

Add the folders where the project keeps browser scripts, and read each gate command's script
(`package.json` scripts, `Makefile` targets). Then read the lines around each hit. A comment, an
image a test reads, or a test that writes a picture only when it fails is not a source of pictures.

| Case | What the search found | What happens |
| --- | --- | --- |
| 1 | A test or gate that writes picture files each time it runs | Nothing new. Step 3 collects from the folder those tests write. |
| 2 | Only browser walk scripts that drive the running app and need it, a database, a port or a signed-in session | Builders cannot run these in parallel worktrees, and the session does not run them. Treat it as case 3. |
| 3 | Nothing that writes a picture | The swarm builds the capture when the user wants pictures (next section). Otherwise say so once and skip, as Step 3 says. |

**Record the result** in `{WORK}/pictures.json`, so a resumed session does not search again:

```json
{ "case": 3,
  "found": ["<file:line>: a comment", "<file:line>: a browser walk that needs the running app"],
  "capture": "requested",
  "picture_dir": ".data/screens/<plan-id>/",
  "gate": "G-pictures" }
```

`capture` is the first of these that applies: `not_needed` (case 1), `no_screens` (the plan draws
or changes no screen), `requested` (the user asked), `not_requested`. In case 1, `picture_dir` is
the folder the tests write. Update the file when the user's answer changes `capture`.

## When the swarm builds the capture

All four must hold:

1. The check found case 2 or 3.
2. Pictures are on: no `--no-screens`, and the user has not declined them.
3. The user asked for pictures in this run, in their own words: "pictures of the new screens",
   "screenshots from the tests". Pictures being on by default is not enough on its own.
4. The plan draws or changes at least one screen. A plan with no screen has nothing to capture.

When 1, 2 and 4 hold and the user has not asked, say in the pre-flight line that no test writes
pictures and that the run can add picture tests if they want pictures. If they say yes before the
approval, go on as below. After the approval the plan is fixed: say that pictures need a revised
plan and a new approval, and let the user choose.

**Who builds it.** The swarm, as part of the run. Never the orchestrating session by hand, and never
by starting the app, a database or a browser walk.

**How it reaches the planner.** As a decision the user made. When it is known before the first
planner call, it goes in the draft packet's "Decisions the user made" block. When it comes later,
it goes in the revise packet's "Decisions the user made" in Phase 5, and Phase 3 runs again. Both
packets are in the orchestrate skill's `references/packets.md`.

## The decision for the planner

Fill every `{slot}`, then paste the text as it is. The numbered rules are what the run is judged
against, so do not shorten them.

| Slot | Fill with |
| --- | --- |
| `{SCREENS}` | The screens the plan draws or changes, or "every screen the plan draws or changes" |
| `{PICTURE_DIR}` | A folder inside a git-ignored folder, under the plan's id or the run's slug, for example `.data/screens/<plan-id>/` |
| `{SIZES}` | Each width name with its window size, only the ones the user needs, for example `wide 1440x900, phone 390x844` |
| `{THEMES}` | `light and dark`, or the one theme the project has |
| `{GATE_ID}` | `G-pictures`, unless the catalog already uses it |
| `{GATE_CMD}` | A plain command that runs every picture test, for example the test runner with a path filter that matches only the picture test files |
| `{GATE_TIMEOUT}` | `run.limits.gate_timeout_seconds` in `{RUN_DIR}/tasking-plan.draft.json` |
| `{FACTS}` | The facts from the next section, one line each |

```
Pictures of the screens this plan draws or changes. The user asked for them, and no test in this
repository writes pictures today, so this run builds the capture.

1. Capture helper. One early workstream provides a capture helper as a frozen contract. Given a
   drawn screen, a screen name and a state name, it writes one PNG per theme and size below and
   returns their paths. Its kind is "contract"; it may be a workstream that already lands other
   contracts. It lists no plan task, which the checker allows. Its own test draws a small fixture
   into a temporary folder and checks the PNG, so the helper is proved before anyone builds on it.
2. Picture tests. Every workstream that draws or changes a screen adds, in a new test file of its
   own, a test that draws that screen from fixture data in each state it shows (for example
   loaded, empty and error) and writes the pictures through the helper. There is no shared list or
   registry file, so parallel workstreams never edit the same file. Screens: {SCREENS}.
3. Names and folder. Each file is named <screen>-<state>-<light|dark>-<wide|desktop|phone>.png.
   <screen> may contain hyphens; <state> uses only letters, digits and underscores. Every picture
   goes in {PICTURE_DIR}, a path from the worktree's root. That folder is git-ignored, so no
   picture is ever committed. Sizes: {SIZES}. Themes: {THEMES}.
4. Pictures gate. Add {GATE_ID} to gates.catalog with the command `{GATE_CMD}`: a plain command
   that runs every picture test, never one that works from a diff. Put it in the gates of each
   workstream that owes pictures, and last in final_full. Leave it out of per_worktree and
   post_merge_fast. Each picture test fails when a picture it should write is missing, empty, or
   not the pixel width its name claims. Each such workstream's done_when names every picture file
   it owes, with gate {GATE_ID}.
5. Data. Fixture or sample data only. No real client, real person, real customer name or secret
   appears in a picture.
6. No app. The capture starts no app, database or port and needs no signed-in session, so it is
   safe in parallel worktrees. A workstream's check kills each gate at {GATE_TIMEOUT} seconds, and
   the pictures gate runs every picture test in the worktree, a set that grows as workstreams
   merge: keep to the states and sizes listed.

Put rules 3, 5 and 6 in guardrails, so every builder's brief carries them.

What the session found (use these facts; the session has checked them):
{FACTS}
```

Why the rules are as they are:

- **One git-ignored folder.** The swarm script's check lists untracked files that git does not
  ignore and fails a workstream for any outside its write surface. Its resets around the final gate
  run `git clean` without `-x`, which keeps ignored files and deletes the others. A picture in a
  folder that is not ignored fails the next check, and is gone after the final gate.
- **Missing pictures stop the merge.** A test cannot fail for a picture nobody wrote a test for.
  The `done_when` list closes that gap: the validator checks each named file in the worktree.
- **The width check** catches pictures named for a phone that have the wide frame, which happened
  in the first tracker run.
- **Last in `final_full`.** The final gate stops at the first red gate. With the pictures gate last,
  the gates that judge the code run first.

## Facts the planner needs

The planner cannot ask questions, so gather these before the planner call. One read-only `Explore`
agent can do it beside the Phase 1 grounding agents, in the same message, with this table as its
brief; it returns the facts, not file contents.

| Fact | Where to look | Why the planner needs it |
| --- | --- | --- |
| Can the project draw a screen in-process from fixtures? | A render or frame harness in the UI tests, a server-side renderer, component stories | The picture tests draw through it. Name the file and the function. |
| Does that return an HTML string or a node tree? | What the harness returns | A node tree needs a step that turns it into HTML before a browser can draw it. |
| Where the page's styles and tokens live | The stylesheet the app loads, its `@import`s, the tokens file | The helper's HTML links them by absolute `file://` path, or the pictures are unstyled. |
| How a theme is chosen | An attribute or class on the root element, or the browser's colour-scheme setting | The helper sets it for each theme. |
| Which browser binaries the machine has | A system Chrome (`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` on macOS; `google-chrome` or `chromium` on the `PATH` on Linux); Playwright's browser cache (`~/Library/Caches/ms-playwright/` on macOS, `~/.cache/ms-playwright/` on Linux) | Builders run on this machine, so the helper can use a browser found here. |
| Whether a browser automation package is a dependency | `playwright`, `playwright-core` or `puppeteer` in any `package.json` or other manifest | If one is, the helper may use it and reuse one browser for many pictures. |
| Whether an agent may change the lockfile | The project's `CLAUDE.md`, `AGENTS.md` and hooks | If not, no new package. Headless Chrome takes a picture of a local HTML file with no library: `<chrome> --headless --screenshot=<png> --window-size=<w>,<h> file://<html>`. |
| A git-ignored folder for the pictures | `git check-ignore -v <folder>/x.png` prints the rule that ignores it | The picture folder goes inside it. |
| The gate limits | `run.limits.gate_timeout_seconds` in the draft (540 seconds unless changed); the final gate allows 3600 seconds per gate unless `final-gate --timeout-seconds` says otherwise | The pictures gate must fit inside a workstream's check. |
| Whether the usual test gate works from a diff | Its command and script | A command that runs only what changed against a branch finds nothing on the integration branch, so it cannot be the pictures gate. |
| Which other commands would also run the picture tests | A whole-suite test command in `per_worktree`, the project's CI | The planner decides how the picture tests stay out of them (a file name that runner skips, or a variable only the pictures gate sets), so other gates and the project's CI do not need a browser. |

Two flags are worth passing to headless Chrome: `--hide-scrollbars`, and a fresh `--user-data-dir`
for each call so parallel worktrees do not share one browser profile. The second is a precaution;
the run below did not test it.

## Collecting the pictures

Every rule of Step 3 holds: look at every picture before upload, drop any with real data, a secret,
a real person's or customer's name or a broken render, compare pixel sizes with what the names
claim, and write captions. Only the folders and two `select` options differ.

**From workstream worktrees.** At the first refresh after a workstream that owes pictures merges,
its pictures are in `{PROJECT}/.claude/worktrees/swarm-{SLUG}-ws-<n>/{PICTURE_DIR}`. Its check ran
the pictures gate there and passed. Use only merged workstreams: a failed or parked workstream's
pictures show code that is not on the integration branch.

```
python3 {SCRIPTS}/shots.py select --run {RUN_DIR} --newest-per-name --src <folder> [--src <folder> ...]
```

- Name every folder collected so far, not only the newest. `record` writes the gallery from the
  latest choice alone.
- `--newest-per-name` keeps one picture per file name, the one written last. A workstream's
  pictures gate also draws the screens merged before it started, so one name can be in several
  worktrees.
- Leave out `--ws` at `record`. Each picture is marked with the workstream whose worktree it came
  from, and the gallery says so.

**From the final gate.** `final-gate` runs `final_full` in
`{PROJECT}/.claude/worktrees/swarm-{SLUG}-_integration/`. After it, and before `cleanup`, find the
pictures gate's line in `{RUN_DIR}/final-gate.log` (`[G-pictures] exit 0 in <n>s`).

- `exit 0`: select from the integration worktree's `{PICTURE_DIR}` alone. These pictures are drawn
  from the integrated code, and they replace the workstreams' pictures in the gallery.
- Any other exit, or no line because an earlier gate was red: keep the workstream folders as the
  source, and say that the gallery does not show the integrated code. After a red pictures gate,
  `final-gate --bisect` reruns it at older commits, so the integration folder may hold older
  pictures; do not use it.

`cleanup` removes the merged worktrees, then the integration worktree. Collect first.

## What to tell the user

- **At pre-flight**, one line in the pre-flight summary. For example:
  - Case 1: "Pictures: the tests in `<folder>` write pictures; the gallery will use them."
  - Case 2 or 3, and the user asked: "Pictures: no test writes pictures (`<what the search found>`).
    You asked for them, so the run adds a capture helper, picture tests and a pictures gate as
    workstreams."
  - Case 2 or 3, and the user did not ask: "Pictures: no test writes pictures, so the gallery will
    stay empty. Say so before approval if you want picture tests added to the run."
  - No screen in the plan: "Pictures: this plan draws or changes no screen, so there is nothing to
    capture."
- **At approval**, the capture helper's workstream and the pictures gate are in the tasking plan
  like any other workstream and gate. Nothing extra is asked.
- **In the final report**, the Pictures line says how many pictures came from workstream worktrees
  and how many from the final gate. `record` prints both counts under `taken_by`.

## Worked example

From the run that showed the gap. The project's name and paths are left out.

What the check found:

- A Bun and TypeScript monorepo whose tests run in-process with `bun test`. No test wrote a picture.
- A search for `screenshot` found only comments in four test files, and browser walk scripts that
  needed the running app and a Playwright package installed under a git-ignored folder that did not
  exist on the machine. That is case 2 in form, with nothing a builder could run: case 3.
- The user wanted pictures of the new screens on the progress page.

Facts gathered for the planner:

- The surface tests already drew every page in-process from fixture answers, through a frame
  harness that returns a node tree, not an HTML string.
- One stylesheet `@import`s the page styles and a tokens file.
- Chrome was at the standard macOS path, and Playwright's browser cache existed. No `playwright` or
  `puppeteer` package was in any `package.json`, and a hook refused agents' lockfile edits.
- `.data/` was git-ignored. The picture folder chosen was `.data/screens/<plan-id>/`.
- The swarm script killed each baseline and workstream gate at 540 seconds. A gate that diffs
  against the integration branch is empty when run on the integration branch itself.

The last block of the decision for that run:

```
What the session found (use these facts; the session has checked them):
- Screens are drawn in-process from fixtures by the surface tests' frame harness
  (<harness file>). It returns a node tree, not HTML: the helper turns the tree into an HTML page
  before the browser draws it.
- Styles: <stylesheet> @imports the page styles and the tokens file. The helper's HTML links it
  by absolute file:// path.
- Browser: Google Chrome at /Applications/Google Chrome.app/Contents/MacOS/Google Chrome.
  Playwright's browser cache exists, but no playwright or puppeteer package is a dependency.
- Agents may not change the lockfile (a hook refuses it), so add no package. Headless Chrome takes
  the picture of a local HTML file: --headless --screenshot=<png> --window-size=<w>,<h> file://<html>
- .data/ is git-ignored. Picture folder: .data/screens/<plan-id>/
- Each gate is killed at 540 seconds in a workstream's check. A gate that diffs against the
  integration branch finds nothing on that branch, so G-pictures is a plain bun test command that
  runs the picture test files.
```
