# Context Lab

Designs agent context and ships it to this operator's hosts. Bash and markdown; no
build, no runtime.

## Hard constraints

- **`claude/` ships to `~/.claude/`; `.claude/` configures agents on this repo and
  ships nowhere.** Read the path twice before editing either.
- **No client leaks.** This repo is public. Before writing anything, commit, branch, PR
  and issue text included, swap client, company and people names, emails, hosts, data
  names, ticket keys, internal URLs/paths and revealing screenshots or samples for
  made-up ones. Unsure, or senseless once sanitized: keep it in `tmp/projects/` and say
  so. The operator's own name and email are fine. Scans miss most of this.
- **What this repo emits into another repo carries no brand.**
- **Nothing is symlinked or copied into `~/.claude/`.** Executables are plugin content
  at `${CLAUDE_PLUGIN_ROOT}`; `install.sh` only registers (ADR 0014).
- **Plugin hooks merge with settings hooks.** Add to `hooks/hooks.json` and delete the
  matching `settings.json` entry in one commit, or it silently fires twice.
- **Key material is blocked by pattern, not path.** Ignoring a tracked file does
  nothing; `git rm --cached` it.
- **Published text names a sensitive thing by a bare `$KEY`, never a prose
  description**, which no scanner catches. `envscan hydrate` resolves it
  (`skills/stable/repo-context-audit/references/env-file.md`).
- **Write for bash 3.2**, under `set -euo pipefail`. No `timeout(1)`, no GNU coreutils.
- **This repo contributes one statusline segment; it does not own the line.** Add or
  remove an executable in `statusline.d/` with `git mv`; each owns its width (ADR 0012).
- **[teach-ide](https://github.com/luutuankiet/teach-ide) has copies** of
  `skills/stable/pair-programming/`, `claude/hooks/pair-programming*.mjs` and
  `repo-context-audit`. Nothing checks they agree: after a change here, update it or
  open an issue there.

## Layout

```
AGENTS.md  always loaded, keep under 4 KB; CLAUDE.md = @AGENTS.md
skills/    stable | in-progress | deprecated
scripts/   repo tooling      .claude/  two index skills
tests/     dispatcher suite  .claude-plugin/  the manifests
hooks/hooks.json  plugin hooks, found by filename
```

Only `skills/stable/` installs (`plugin.json`), so moving a skill between buckets
changes behaviour. Invoke as `context-lab:<name>`; address a skill's scripts from its
base dir. Hosts read GitHub `main`, not this clone: an edit is live
after push plus `claude plugin update` (ADR 0008).

## Check commands

```sh
./install.sh --check              # this host; mutates nothing
./install.sh --dry-run            # print mutations only
./test-install.sh
scripts/skills-publish-gate.sh
scripts/gen-docs-index.sh --check # fail if an index is stale
skills/stable/*/tests/run.sh
tests/statusline/run.sh
```

CI runs only the promote-tmp tests; run the rest yourself.

## Documentation

Index: [docs/README.md](docs/README.md). Every page is self-contained.

- [architecture/](docs/architecture/): where behaviour lives; read before searching
- [traps/](docs/traps/): silent failures by symptom; read when wrong but not crashing
- [reference/](docs/reference/): facts expensive to re-derive
- [adr/](docs/adr/): why; read before changing something odd

## Before you wrap up

Leave the repo holding what this session learned.

1. **Expect most of it to go nowhere.** Next action: issue. Durable, expensive fact:
   page. Hard-to-reverse choice with a rejected alternative: ADR. Delete status, dates,
   version pins and plans.
2. **A doc is the last resort.** Type error → test → comment at the site → doc. If you
   can name the line to comment, comment it and stop.
3. **Verify against running code before writing; date the page `verified:`.** Re-read
   anything remembered. Deleting a draft already fixed is a success.
4. **Append, never rewrite.** Supersede a merged ADR with a new one naming it. Edit a
   trap's body, never its filename.

Then run `scripts/gen-docs-index.sh`. Never hand-maintain an index.
