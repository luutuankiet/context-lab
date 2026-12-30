# Context Lab

The lab where agent context is designed, and the package that ships it to every
host this operator works on. Bash and markdown; no build, no runtime.

## Hard constraints

- **`claude/` is the payload shipped to `~/.claude/`; `.claude/` configures agents
  working on this repo and ships nowhere.** One character apart — read the path
  twice before editing either.
- **What this repo emits into another repo carries no brand.** A repo laid out this
  way reads as ordinary good housekeeping, not a methodology to learn first.
- **Nothing is symlinked or copied into `~/.claude/`.** Executables ship as plugin
  content and are addressed by `${CLAUDE_PLUGIN_ROOT}`, so what runs is a published
  commit rather than a working copy. `install.sh` registers; it places nothing
  (ADR 0014).
- **A plugin hook merges with a settings hook, it does not override it.** Adding a
  binding to `hooks/hooks.json` without deleting the matching `settings.json` entry
  makes it fire twice per event, silently. The two edits are one commit.
- **Key material is blocked by pattern, not path**, and an ignore line is inert
  against a file already tracked at HEAD. The repair is `git rm --cached`.
- **Published text names one specific sensitive thing by a bare `$KEY`, never by a
  prose description.** `envscan hydrate` resolves it; the scanner cannot catch a
  stand-in (`skills/stable/repo-context-audit/references/env-file.md`).
- **Write bash for the oldest interpreter in the fleet, 3.2**, under `set -euo
  pipefail`. No `timeout(1)`, no GNU coreutils — the oldest host has neither.
- **This repo contributes one statusline segment; it does not own the line.** An
  executable in `statusline.d/` is discovered every render, so adding or removing
  one is `git mv`. Contributors own their own width (ADR 0012).
- **Pair programming and `repo-context-audit` have a copy in another repo.** The
  [teach-ide](https://github.com/luutuankiet/teach-ide) VS Code extension carries
  its own version of `skills/stable/pair-programming/` and its hooks
  (`claude/hooks/pair-programming*.mjs`), and a plain copy of the audit skill. Nothing
  checks that they agree: after changing either here, update teach-ide too, or
  open an issue there.

## Layout

```
AGENTS.md      always in context — keep it under 4 KB     CLAUDE.md  = @AGENTS.md
claude/        the payload installed onto every host      install.sh the distributor
.claude-plugin/ marketplace.json + plugin.json — how skills/stable/ reaches a host
skills/        stable | in-progress | deprecated          scripts/   repo tooling
docs/          prose, indexed in docs/README.md           .claude/   the two index skills
statusline.d/  this repo's statusline contributors        tests/     the dispatcher's own suite
hooks/hooks.json  plugin hook bindings — discovered by filename, no manifest key
```

Only `skills/stable/` installs, enforced by `"skills": ["./skills/stable"]` in
`.claude-plugin/plugin.json` — not by a rule anyone has to remember. Moving a
directory between buckets is a behaviour change, not filing.

Skills ship as the `context-lab` **plugin**, invoked namespaced
(`context-lab:<name>`). The marketplace source is the **GitHub repo**, so a host
reads a fetched copy of `main`, not this clone — an edit is live after push plus
`claude plugin update` (ADR 0008). Address a skill's scripts from its base dir.

## Check commands

```sh
./install.sh --check              # this host's user tier; mutates nothing
scripts/skills-publish-gate.sh    # symlink ban + name/dir match + manifest validate
./install.sh --dry-run            # print every mutation without performing it
./test-install.sh                 # assertions against a throwaway $HOME
scripts/gen-docs-index.sh --check # fail if any generated index is stale
skills/stable/*/tests/run.sh      # a skill's own regression tests, where it has them
tests/statusline/run.sh           # the dispatcher's failure modes, run not asserted
```

CI runs only the promote-tmp tests (`install-check.yml`); run the rest yourself.

<!-- Standard block. Everything above belongs to this project; everything below is
     the pointer every repo laid out this way carries. -->

## Documentation

Indexed in [docs/README.md](docs/README.md). Every page is self-contained — it
assumes you opened that one file and have nothing else loaded.

| where | what | read it |
|---|---|---|
| [architecture/](docs/architecture/) | where behaviour lives, one page per area | before going looking for something |
| [traps/](docs/traps/) | failure modes with no error message, indexed by symptom | before debugging something wrong but not crashing |
| [reference/](docs/reference/) | simply true, expensive to re-derive | when you need the detail |
| [adr/](docs/adr/) | why the repo is the way it is | before changing something that looks odd |

## Before you wrap up

Leave the repo holding what this session cost you to find out. Four rules.

1. **Sort it, and expect most of it to go nowhere.** A next action is an issue. A
   durable, expensive-to-re-derive fact is a page. A hard-to-reverse choice with a
   rejected alternative is an ADR. Status, dates, version pins and plans are none of
   those — delete them.
2. **A doc is the last resort.** Type error → test → comment at the site → doc.
   Name the single line you would have commented instead; if you can name it,
   comment it and stop.
3. **Verify against running code before writing, and date the page `verified:`.**
   Anything remembered from earlier in the session is stale until re-read. Deleting
   a draft because the problem is already fixed is a success.
4. **Append, never rewrite.** Supersede a merged ADR with a new one naming what it
   replaces. A trap filename is an identifier quoted elsewhere: edit the body, never
   the name.

Then run `scripts/gen-docs-index.sh`. Never hand-maintain an index.
