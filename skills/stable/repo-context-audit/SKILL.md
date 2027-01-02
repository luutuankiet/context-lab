---
name: repo-context-audit
description: Audit and wire a repo's own agent context — AGENTS.md, docs/, the generated docs/README.md, and the .claude/skills/ index skills — reporting what is missing, orphaned, stale or unpromoted before writing. Use when AGENTS.md is absent or oversized, docs/README.md is stale, .claude/skills/ is missing, or a gitignored notes directory needs promoting. Also use to keep context that is not ready to publish, such as client work in planning or an internal decision, in a private project folder under tmp/projects/. Works from any depth of a nested workspace: it finds the parent folder whose docs should take the facts, and never writes to a repo that is not ours.
metadata:
  verified: "2027-01-02"
---

# Repo context audit

**One entry point.** It runs in any repository, at any time, and it is safe to
invoke before you know anything about the one you are in. The scan writes nothing.
The routes write without asking first and report afterwards, and only where
[references/where-to-write.md](references/where-to-write.md) allows.

## Scan first

```bash
<this skill's base directory>/scripts/audit.sh
```

Eight filesystem checks, no model involved. Read its output; it names the route.
How to read the state, and the one tie-break, is
[references/audit-output.md](references/audit-output.md).

**Its `where facts go` block comes before the state.** A repo that is not ours is
never written to, whatever its state: the route is then
[references/where-to-write.md](references/where-to-write.md), and the facts go to
home, the highest parent folder with agent docs.

## State decides the route

| state | what it means | route |
|---|---|---|
| **cold** | no contract file, or nothing imports it | [references/route-setup.md](references/route-setup.md) |
| **structured** | the contract stands; the index skills are missing or empty | [references/route-author-skills.md](references/route-author-skills.md) |
| **wired** | all five checks pass | [references/route-wrapup.md](references/route-wrapup.md) |

**Private project context is a route you enter on request, not a state.** Context
that is not ready to publish goes in `tmp/projects/<slug>/`, by
[references/route-private.md](references/route-private.md). The scanner never
routes there.

**Cleaning up `tmp/` is also on request.** When the scan prints `old tmp/ content`,
suggest it and follow [references/route-cleanup.md](references/route-cleanup.md) if
the user agrees.

## The two flags are orthogonal to state

They are not a progress bar and they never change the state. A cold repository
with 40 KB of notes takes setup first and then promotion. A fully wired
repository accumulates unpromoted notes continuously — that is the steady state,
not a regression. Run the flag routes the scanner lists under `then:`, after the
state route.

## Authority

**Write by default, then report.** No route shows a menu or waits for approval. Sort
the material, write the pages, and say afterwards what went where.

**Ask only in these cases:**

- **It is ambiguous which place a fact belongs**: no project fits, or several do.
  Write everything else first.
- **Before deleting original notes, old `tmp/` content, or any clone.**
- **Before opening a GitHub issue.** Draft them all, then ask once.

**Apply the leak rule before anything is written to a public repo**: carefully remove
everything that could identify a client. Visibility you cannot confirm counts as
public, and a doubtful fact stays in the private project. The full rule is in
[references/where-to-write.md](references/where-to-write.md).

**On re-run, patch and never rewrite.** Hand-written prose in a converted
repository is the human's, not yours.

## Which reference, and when

| load | when |
|---|---|
| [references/audit-output.md](references/audit-output.md) | always, with the scan |
| [references/where-to-write.md](references/where-to-write.md) | before any write, and when the scanner routes there |
| [references/route-setup.md](references/route-setup.md) | cold |
| [references/route-author-skills.md](references/route-author-skills.md) | structured |
| [references/route-promote.md](references/route-promote.md) | the notes flag is set |
| [references/route-repair.md](references/route-repair.md) | the drift flag is set |
| [references/route-wrapup.md](references/route-wrapup.md) | wired, no flags |
| [references/route-private.md](references/route-private.md) | asked to keep context that is not ready to publish, or working in `tmp/projects/` |
| [references/route-cleanup.md](references/route-cleanup.md) | the scan reports old `tmp/` content, or asked to clean up `tmp/` |
| [references/page-formats.md](references/page-formats.md) | any route that writes a page |
| [references/sort-and-ladder.md](references/sort-and-ladder.md) | setup, promote, wrapup |
| [references/topology-check.md](references/topology-check.md) | the second gate of promote only |
| [references/env-file.md](references/env-file.md) | adding, naming, retiring or rebuilding `.env` entries, and before a commit that reintroduces a retired value |
| [references/reference-clones.md](references/reference-clones.md) | recording a private repo cloned with permission, citing its code, or rebuilding it on a new machine |

## Report in this shape

- **written**: each page, where it is, one clause on why it earned a page
- **discarded**: what you did not carry over, and what caught it: one row per
  subdirectory with a file count, never a row per file
- **held back**: facts the leak rule kept out of a public repo, and the private
  project that has them
- **waiting for you**: original notes ready to delete, issues ready to open, and
  facts whose place is ambiguous
- **left alone** — anything you could not verify, said plainly rather than
  written up on a guess
- **resident bytes, before and after.** The always-loaded file is paid on every
  request of every session, so growth there is a cost, not an achievement.

## Two prohibitions, in force before any reference loads

- **Never `git add -f`, `cp` or `git mv` anything out of a private notes
  directory, and never copy a value out of one into a page.** A single `-f`
  defeats the only control that directory ever had. The one exception is a runnable
  file, or tool output a page cites, from a dated `tmp/` folder, on the opt-in
  promote-tmp route, after dehydration and a clean scan; prose is never copied.
  A project under `tmp/projects/` is a private notes directory for this rule:
  copying out of it is as forbidden as ever.
  Rewrite, never copy.
- **Never hand-maintain an index.** A hand-written one silently orphans pages:
  the page still exists, nothing links to it, and nobody notices for a year. This
  holds inside a project too.
