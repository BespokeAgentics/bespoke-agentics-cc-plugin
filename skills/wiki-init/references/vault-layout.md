# Vault layout and Obsidian configuration

## Step 3 — Folders

Create the folders for the chosen profile and layout. Use individual `mkdir -p` calls; brace
expansion is unreliable across shells.

**Project profile, one set for the repo** (the default):

```
{WIKI_DIR}/
├─ _schema/
│  └─ templates/
├─ plans/          # work to be done, and how it turned out
├─ decisions/      # choices and their reasons
├─ work/           # implementation that was done
├─ docs/           # architecture, how-tos, runbooks, reference
├─ components/     # one page per part of the system
├─ questions/      # what is not yet settled
└─ meetings/
```

**Project profile, one per project:** the same seven page folders under
`{WIKI_DIR}/projects/<slug>/` for each project the user confirmed. `_schema/` stays at the root.

**Engagement profile:**

```
{WIKI_DIR}/
├─ _schema/
│  └─ templates/
├─ {clients|projects|teams|domains}/   # the grouping the user chose; /wiki:new-client fills it
├─ platforms/                          # only if the user confirmed platforms
└─ {org-slug}/processes/               # only if the user named a team section
```

Git does not keep empty folders. Put an empty `.gitkeep` file in each page folder that has no page
yet, so the layout survives a clone.

Record the result in the Vault layout block of `SCHEMA.md` (Step 5a). The other wiki skills read
that block instead of assuming folder names.

## Step 4 — Obsidian configuration (only if the user asked for it)

The wiki is plain Markdown and works without Obsidian. Create these five files only when the
interview answer was yes.

### 4a. `.obsidian/app.json`

```json
{
  "showFrontmatter": true,
  "livePreview": true,
  "defaultViewMode": "source",
  "strictLineBreaks": false,
  "showLineNumber": true,
  "readableLineLength": true
}
```

### 4b. `.obsidian/appearance.json`

```json
{
  "baseFontSize": 16,
  "theme": "obsidian"
}
```

### 4c. `.obsidian/core-plugins.json`

```json
[
  "file-explorer",
  "global-search",
  "switcher",
  "graph",
  "backlink",
  "outgoing-link",
  "tag-pane",
  "page-preview",
  "templates",
  "note-composer",
  "command-palette",
  "editor-status",
  "markdown-importer",
  "outline",
  "word-count"
]
```

### 4d. `.obsidian/graph.json`

Generate color groups based on the actual folder structure created. Map each top-level folder to a distinct color.

```json
{
  "collapse-filter": false,
  "search": "",
  "showTags": true,
  "showAttachments": false,
  "hideUnresolved": false,
  "showOrphans": true,
  "collapse-color-groups": false,
  "colorGroups": [
    { "query": "path:{top-level-1}", "color": { "a": 1, "rgb": 3447003 } },
    { "query": "path:{top-level-2}", "color": { "a": 1, "rgb": 65280 } },
    { "query": "path:{org-slug}",    "color": { "a": 1, "rgb": 16750848 } },
    { "query": "tag:#gap",           "color": { "a": 1, "rgb": 16711680 } },
    { "query": "tag:#decision",      "color": { "a": 1, "rgb": 10040268 } },
    { "query": "tag:#question",      "color": { "a": 1, "rgb": 16776960 } }
  ],
  "collapse-display": false,
  "showArrow": true,
  "textFadeMultiplier": 0,
  "nodeSizeMultiplier": 1,
  "lineSizeMultiplier": 1,
  "collapse-forces": true,
  "centerStrength": 0.5,
  "repelStrength": 10,
  "linkStrength": 1,
  "linkDistance": 250
}
```

### 4e. `.obsidian/workspace.json`

```json
{
  "main":   { "id": "main",  "type": "split", "children": [] },
  "left":   { "id": "left",  "type": "split", "children": [], "direction": "horizontal", "width": 300 },
  "right":  { "id": "right", "type": "split", "children": [], "direction": "horizontal", "width": 300 },
  "active": "main"
}
```
