# Repo discovery, interview and pre-flight

## Step 0 — Repo discovery (silent)

Before asking anything, scan the repo so the interview rests on evidence.

1. List the top level and one level down.
2. Read `README.md`, `AGENTS.md` and `CLAUDE.md` at the root and one level down. Note whether
   `CLAUDE.md` already loads `AGENTS.md` (an `@AGENTS.md` line), and whether either file already
   holds a `wiki:managed` block.
3. Read the manifests (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, workspace files).
   They show the stack and whether the repo holds one project or several.
4. Find knowledge that already lives outside a wiki. These are the candidates for seeding:
   - plans: `plans/`, `docs/plans/`, `.claude/plans/`, files named `*-plan.md`, `ROADMAP.md`
   - decisions: `docs/adr/`, `docs/decisions/`, `adr/`, files named `NNNN-*.md`
   - documentation: `docs/`, `ARCHITECTURE.md`, `CONTRIBUTING.md`, runbooks
   - meeting notes, transcripts, analysis output (these suggest the engagement profile)
5. Identify the main parts of the system: top-level packages, apps, services, or directories that a
   new contributor would need explained. These are the candidate component pages.
6. Note any existing Markdown vault or wiki, so you do not create a second one.

Come out of discovery able to state: what the project is, whether it is one project or several, what
its main parts are, and which existing files hold plans, decisions and docs.

## Step 1 — Interview (`AskUserQuestion`)

Ask only what discovery cannot settle. Build every option list from what you found; never offer a
component, document folder or platform that is not in the repo.

### Q1 — What you found

Summarize the project in two or three lines and ask whether it is right. Options: `Yes, that's
right`, plus one or two specific corrections you think are plausible.

### Q2 — What the wiki is for

```
What should this wiki be the source of truth for?
```

- `Project implementation (Recommended)` — plans, decisions, the work done, and documentation for
  this codebase.
- `Client engagements` — what each client needs, gaps against a target platform, meetings.

Recommend `Client engagements` first only when discovery found client folders, meeting analyses or
migration material and no codebase of the project's own.

### Q3 — Layout

**Project profile.** Ask only if discovery found several projects, packages or apps:

```
Should the wiki keep one set of pages for the whole repo, or one per project?
```

- `One set for the repo (Recommended)` — `plans/`, `decisions/`, `work/`, `docs/`, … at the wiki root.
- `One per project` — `projects/<slug>/plans/`, … for each of: {the projects you found}.

With a single project, do not ask; use one set.

**Engagement profile.** Ask how to group: `By client`, `By project`, `By team`, `By domain`
(`clients/`, `projects/`, `teams/`, `domains/`).

### Q4 — Existing material to bring in (multi-select; skip if discovery found none)

```
I found these outside a wiki. Which should become wiki pages?
```

One option per group you found, with its path and count, for example
`Plans in docs/plans/ (5 files)`, `Decision records in docs/adr/ (12 files)`,
`ARCHITECTURE.md`. Add `None — start empty`.

Say in the question that importing copies the content into typed pages and leaves the original
files where they are.

### Q5 — Components (project profile; skip if discovery found fewer than two)

```
Which parts of the system should get a component page?
```

Multi-select over the parts you found, each with its path. Add `None for now`.

### Q6 — Platforms and team section (engagement profile only)

Ask which platforms need shared pages (only platforms found in the repo; include `None`), and what
name to use for the team's own process section (derive from the repo; include `Skip`).

### Q7 — Obsidian

```
Will anyone open this wiki in Obsidian?
```

- `No (Recommended)` — plain Markdown; `/wiki:site` builds a browsable copy when one is wanted.
- `Yes` — also create the `.obsidian/` configuration.

## Step 2 — Pre-flight

1. Resolve `WIKI_DIR` (default `./wiki`).
2. If `{WIKI_DIR}` exists, stop:

```
✗ A wiki already exists at {WIKI_DIR}
  Nothing was changed. To start over, move or remove that folder yourself, then run /wiki:init again.
```

3. **Look for instructions the block will contradict.** Search `CLAUDE.md`, `AGENTS.md` and any rule
   files for lines that say where plans, decisions or docs are saved ("save each plan to `plans/`",
   "ADRs live in `docs/adr/`"). If you find any, quote them in the summary and ask the user to choose
   before anything is written: update those lines to name the wiki; install the block and leave the
   lines for them to settle; or create the vault without touching the instruction files. Two
   contradicting instructions are worse than either one, and other agents may be working under the
   old lines right now.
4. Show the summary and the `AGENTS.md` block (from `references/agents-block.md`, with this project's
   paths filled in), and ask for a go-ahead. The block changes how every agent in the repo behaves,
   so the user sees it before it is written.

```
=== Wiki Init ===
Wiki directory:   {WIKI_DIR}
Project:          {one-line description}
Profile:          {project | engagement}
Layout:           {one set for the repo | projects/<slug>/ for: a, b | clients/ …}
Bringing in:      {N plans from docs/plans/, N decisions from docs/adr/, … | nothing}
Component pages:  {list | none}
Obsidian config:  {yes | no}
Conflicts:        {none | file:line "quoted text" — and what the user chose}
Viewer:           copy the site generator to .claude/wiki/{; add `wiki` and `wiki:build` scripts to package.json}
AGENTS.md:        {create | add wiki-first block | replace existing wiki-first block}
CLAUDE.md:        {already loads AGENTS.md | add "@AGENTS.md" | create with "@AGENTS.md"}

Block to be written to AGENTS.md:
{the block}
```
