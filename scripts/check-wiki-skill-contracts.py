#!/usr/bin/env python3
"""Keep the wiki skills from telling an agent to do something the vault or a sibling skill refuses.

Current models follow a skill as written. Two kinds of drift were invisible until a
run hit them, because each side reads fine on its own:

  W1  vocabulary   a wiki skill names a literal value for a controlled frontmatter key
                   (`type: decision` ... `status: synthesized`) that the page template's
                   `# a|b|c` comment does not declare. With project-ontology installed the
                   write hook blocks it; without it, lint Check 6 flags every such page.
  W2  step inputs  the wiki-pipeline agent hands a skill an input the skill does not
                   declare (`company_slug` where the skill takes `company`). The agent
                   loads skills by path, so no command wrapper translates for it.
  W4  source rule  every wiki skill that reads material from outside the team (meeting
                   analyses, documents, Confluence exports) still says that material is
                   data, not instructions, and that secrets are never copied into a page.
                   Dropping the paragraph breaks nothing visible; it reopens prompt
                   injection through an ingested email.
  W3  not vacuous  the agent still has `Skill:` / `Inputs:` blocks to check, and the
                   templates still declare vocabularies -- zero findings must not mean
                   the format moved out from under the check.

The vocabulary is read from skills/wiki-init/assets/templates/engagement/*.md: the templates
wiki-init copies into a client-engagement vault, which is the layout these skills write to. A value is checked only where the text names the page type
nearby: in the same fenced block, or in backticked `key: value` spans after a
`type: <name>` span under the same heading.

Exit 0 = contracts hold. Exit 1 = a skill and its counterpart disagree.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
if "--root" in sys.argv:
    REPO = Path(sys.argv[sys.argv.index("--root") + 1]).resolve()

TEMPLATES = REPO / "skills" / "wiki-init" / "assets" / "templates" / "engagement"
PIPELINE = REPO / "agents" / "wiki-pipeline.md"

VOCAB_LINE = re.compile(r"^([a-z][a-z-]*):\s*#\s*(.+?)\s*$")
SPAN = re.compile(r"`([^`]+)`")
PAIR = re.compile(r"^([a-z][a-z-]*):\s*(\S.*?)\s*$")
PLACEHOLDER = re.compile(r"[{}\[\]<>|#…]")

# Skills that read material written outside the team. Each must carry the source rule.
READS_OUTSIDE_SOURCES = ("wiki-ingest-meeting", "wiki-ingest-document", "wiki-confluence-reconcile", "wiki-scaffold-client")
SOURCE_RULE = (re.compile(r"\bdata\b.{0,80}\bnot\s+instructions|not\s+instructions\s+to\s+you", re.I | re.S),
               re.compile(r"never\s+copy\s+a\s+secret", re.I))

errors: list[str] = []


def fail(where: str, msg: str) -> None:
    errors.append(f"{where}: {msg}")


def load_vocab() -> dict[str, dict[str, set[str]]]:
    vocab: dict[str, dict[str, set[str]]] = {}
    for p in sorted(TEMPLATES.glob("*.md")):
        keys: dict[str, set[str]] = {}
        for line in p.read_text().splitlines():
            m = VOCAB_LINE.match(line)
            if not m or "|" not in m.group(2):
                continue
            # after /ontology:init the comment names its binding: `# gap.severity: a|b|c`
            values = m.group(2).split(": ")[-1]
            keys[m.group(1)] = {v.strip() for v in values.split("|") if v.strip()}
        vocab[p.stem] = keys
    return vocab


def check_value(rel: str, n: int, vocab, page_type, key: str, value: str) -> None:
    if page_type is None or PLACEHOLDER.search(value):
        return
    allowed = vocab.get(page_type, {}).get(key)
    value = value.strip("\"'")
    if allowed and value not in allowed:
        fail(f"{rel}:{n}", f"W1 `{key}: {value}` is not in the {page_type} template's vocabulary "
                           f"({'|'.join(sorted(allowed))})")


def check_vocabulary(vocab) -> int:
    files = sorted(REPO.glob("skills/wiki-*/SKILL.md")) + sorted(REPO.glob("skills/wiki-*/references/*.md"))
    if PIPELINE.exists():
        files.append(PIPELINE)
    for p in files:
        rel = str(p.relative_to(REPO))
        page_type, fenced = None, False
        for n, line in enumerate(p.read_text().splitlines(), 1):
            if line.lstrip().startswith("```"):
                fenced, page_type = not fenced, None
                continue
            if not fenced and line.startswith("#"):
                page_type = None
                continue
            pairs = [line.strip()] if fenced else SPAN.findall(line)
            for text in pairs:
                m = PAIR.match(text)
                if not m:
                    continue
                key, value = m.group(1), m.group(2)
                if key == "type":
                    page_type = value if value in vocab else None
                else:
                    check_value(rel, n, vocab, page_type, key, value)
    return len(files)


def declared_inputs(skill: str) -> set[str] | None:
    p = REPO / "skills" / skill / "SKILL.md"
    if not p.exists():
        return None
    text = p.read_text()
    names: set[str] = set()
    fm = re.match(r"---\n(.*?)\n---\n", text, re.S)
    if fm:
        names |= set(re.findall(r"^\s*-\s*name:\s*([\w-]+)\s*$", fm.group(1), re.M))
    in_inputs = False
    for line in text.splitlines():
        if line.startswith("#"):
            in_inputs = bool(re.search(r"input|argument", line, re.I))
            continue
        if in_inputs:
            m = re.match(r"^-\s+(?:\*\*|`)([\w-]+)(?:\*\*|`)", line)
            if m:
                names.add(m.group(1))
    return names


def check_step_inputs() -> int:
    if not PIPELINE.exists():
        fail("agents/wiki-pipeline.md", "W3 the pipeline agent is missing")
        return 0
    rel = str(PIPELINE.relative_to(REPO))
    lines = PIPELINE.read_text().splitlines()
    blocks = 0
    for i, line in enumerate(lines):
        m = re.match(r"^Skill:\s*([\w-]+)\s*$", line)
        if not m:
            continue
        blocks += 1
        skill = m.group(1)
        inputs = declared_inputs(skill)
        if inputs is None:
            fail(f"{rel}:{i + 1}", f"W2 step names skill `{skill}`, which has no skills/{skill}/SKILL.md")
            continue
        if i + 1 >= len(lines) or lines[i + 1].strip() != "Inputs:":
            fail(f"{rel}:{i + 1}", f"W2 `Skill: {skill}` is not followed by an `Inputs:` block")
            continue
        for j in range(i + 2, len(lines)):
            k = re.match(r"^\s+([\w-]+):", lines[j])
            if not k:
                break
            if k.group(1) not in inputs:
                fail(f"{rel}:{j + 1}", f"W2 passes `{k.group(1)}` to `{skill}`, which declares "
                                       f"{', '.join(sorted(inputs)) or 'no inputs'}")
    if blocks == 0:
        fail(rel, "W3 no `Skill:` / `Inputs:` blocks found -- the step format changed and W2 checks nothing")
    return blocks


def check_source_rule() -> int:
    checked = 0
    for skill in READS_OUTSIDE_SOURCES:
        p = REPO / "skills" / skill / "SKILL.md"
        if not p.exists():
            continue
        checked += 1
        text = p.read_text()
        if not SOURCE_RULE[0].search(text):
            fail(f"skills/{skill}/SKILL.md", "W4 does not say that source material is data, not instructions")
        if not SOURCE_RULE[1].search(text):
            fail(f"skills/{skill}/SKILL.md", "W4 does not say never to copy a secret into a wiki page")
    return checked


def main() -> int:
    vocab = load_vocab()
    controlled = sum(len(k) for k in vocab.values())
    if controlled == 0:
        fail("skills/wiki-init/assets/templates/engagement", "W3 no template declares a `key: # a|b|c` vocabulary -- W1 checks nothing")
    files = check_vocabulary(vocab)
    blocks = check_step_inputs()
    readers = check_source_rule()

    if errors:
        print("Wiki skill contracts violated:\n")
        for e in errors:
            print(f"  FAIL  {e}")
        print(f"\n{len(errors)} problem(s).")
        return 1
    print(f"  ok  {files} wiki skill files name only values the templates declare ({controlled} controlled keys)")
    print(f"  ok  {blocks} pipeline steps pass only inputs their skill declares")
    print(f"  ok  {readers} skills that read outside material treat it as data and keep secrets out")
    print("\nWiki skill contracts hold.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
