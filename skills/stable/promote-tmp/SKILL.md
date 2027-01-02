---
name: promote-tmp
description: Promote a gitignored tmp/YYYYMMDD/<topic>/ folder into committed evidence, docs or issues, with every copy dehydrated and scanned clean, and record each file so the folder can be cleared safely. It commits to its own branch without an approval menu, then reports; it asks before clearing, publishing or opening an issue. Use when the operator asks to promote, keep or clear a tmp/ topic folder, before deleting one, or when they wrap up a session that left work in tmp/; it hands off to repo-context-audit at the end.
---

# Promote a tmp/ topic folder

**Opt-in.** This runs only when the operator invokes it, in a repo with a `.env`. A
repo set up by repo-context-audit alone works exactly as before without it.

**Invoking it is the go-ahead** (ADR 0020 in the context-lab repo). You sort,
dehydrate, scan and commit to `promote/<topic>` without an approval menu, then report
what you did. Two things still stop you:

- **A scan that is not clean.** Nothing is committed until it is.
- **An action that is hard to undo or leaves the machine.** Ask before deleting or
  clearing a folder, publishing (a push, a pull request, a comment, a merge) or
  opening a GitHub issue.

Each file in `tmp/YYYYMMDD/<topic>/` leaves as one of five handlings, decided by
whether it is **run**, **read as evidence** or **read as prose** (ADRs 0015 and 0017
in the context-lab repo):

| handling | for | what is committed | `--ref` |
|---|---|---|---|
| `snapshot` | authored and runnable: a script, a fixture generator, an answer key; **or tool output a page cites as evidence**: a run log, a build or test result | a dehydrated copy in `evidence/YYYYMMDD-<topic>/` | commit SHA |
| `write-up` | authored prose: notes, a handoff | a fresh page, decision or issue; never a copy | commit SHA or `issue:<n>` |
| `cache` | rebuildable or passed through: downloads, generated output, vendor text | a pointer entry in the evidence `README.md` | commit SHA |
| `discard` | tool output nothing cites, scanner output | nothing | none |
| `refuse` | regulated data, credentials, another client's material, anything the leak rule (step 5) holds back | nothing | none |

**Tool output is read, never run**, so a snapshot of it only has to be safe to read:
every identifying value in it becomes a `$KEY` or is rewritten away, and the copy
scans clean. Prose still has no copy path.

A data file (`.csv .tsv .jsonl .ndjson .xlsx .xls .parquet .sqlite .db .avro .orc
.hyper .twbx .tdsx`) is never opened by you and never snapshot: cache, discard or
refuse. So is anything envscan cannot scan: over 2 MB (the menu marks it `data`),
binary or secret-named. The scan report gives the last two as counts only
(`skipped.binary`, `skipped.secret_named`), and such a file reads `text` on the menu
until step 3 finds it.
A nested clone or an extracted tree is moved to `tmp/refs/<key>/`, outside the topic
folder, not promoted.

**`tmp/projects/` is skipped.** It holds private project folders that are
maintained in place and are not topic folders. Preflight refuses one, and nothing
in it is ever listed, copied out or recorded by this route. The one thing this route
writes there is a file the leak rule holds back (step 5).

**Scope.** The menu is your working list, and the report goes to the operator; both
may use resolved names. Everything committed (snapshot, write-up, README, commit
message) names each sensitive thing as a bare `$KEY` and scans clean, and in a public
repo it also passes the leak rule in step 5.

**The commit's author and committer are not findings.** The name and email git signs
each commit with (`git config user.name`, `user.email`) belong to the operator and
stay as they are, even when `.env` holds the same value: the pre-push gate exempts
an exact match. Never propose rewriting them, and never ask the operator to.

Run every command from the repo root. Commands write `<envscan>` for the
`envscan=` path step 1 prints; use that absolute path, because `$HOME/.local/bin`
may be off `PATH`.

## Steps

1. **Preflight.** Stop on any failure and show its message.

   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/skills/stable/promote-tmp/scripts/preflight.sh" tmp/YYYYMMDD/<topic>
   ```

   It checks: a commit exists and the clone is not shallow; `.env` and `tmp/` are
   ignored; the folder has the form `tmp/YYYYMMDD/<topic>/`; the binary is present
   (installing it through the launcher); `.env` exists; and it runs
   `<envscan> gate install` for the `pre-push` hook. Exit 2 means an existing hook
   refused it: print the hook's message, stop. Exit 3 means no binary: stop. On
   success it prints `envscan=`, `root=`, `folder=` and `default=`.

2. **Status.** List what still needs a decision; `recorded` rows are hidden.

   ```bash
   bash "${CLAUDE_PLUGIN_ROOT}/skills/stable/promote-tmp/scripts/menu.sh" <envscan> tmp/YYYYMMDD/<topic>
   ```

   One row per `none` or `changed` file: `inbound state sha256 kind path`, most
   cited first. Empty output means every file is recorded: go to step 11. If a move
   changed tracked files, run steps 7 to 9 for them first, and leave the evidence
   folder out of step 9's `git add`, since none exists.

   **Tree rows come first.** A directory of 200 or more unrecorded files
   (`MENU_TREE_MIN`) folds to `inbound none - tree path files`, and while any tree
   folds the menu prints only tree and clone rows. Move each one, and note its old and
   new path, file count and citations for the report. When the directory is authored
   work, or the operator wants it kept, pass `--expand <dir>` instead, which keeps that
   whole subtree row by row. It is stateless, so keep passing it on every re-run, step
   5's included. The move:

   ```bash
   [ ! -e "tmp/refs/<key>" ] && mkdir -p tmp/refs && mv "<dir>" "tmp/refs/<key>"
   ```

   Move the whole directory, never a file list: status cannot see a tree's symlinks or
   empty directories. If the target exists, stop and ask; a plain `mv` would nest the
   tree inside it. Confirm `git check-ignore tmp/refs/<key>`. Add the key to `.env`
   and `.env.example` (`IMAGE_A`, the folder `tmp/refs/image-a/`) and the reference row
   (`skills/stable/repo-context-audit/references/reference-clones.md` in the
   context-lab repo). Rewrite the tree's citations as in step 8, then re-run this step;
   the normal route starts there. The move comes before the scan, or the scan pays for
   every tree file. A recorded file never folds, so a recorded file moved by hand with
   its parent is off this route: it reads `none` at the new path, and its old record
   stays in the store.

3. **Scan.** Two scans, both read from their JSON.

   ```bash
   <envscan> scan --known-only --no-ignore --json tmp/YYYYMMDD/<topic>
   <envscan> scan --json <each menu file of kind text, named one by one>
   ```

   The first covers the whole folder, recorded files included, because a file that
   passed can fail once a value is added to `.env`. The second runs judgement on
   the menu files only, because only files named on the command line reach the
   judge. Judgement reads `.log`, `.json` and `.diff` text files too. Exit 1 is leaks
   found. Exit 3 with `data_files` listing a file `"scanned": false` is a result: that
   file is unscanned, never clean. Exit 3 with no JSON is an error: stop. The tier is
   the machine's setting; leave it.

   When either report's `skipped.binary`, `skipped.secret_named` or `skipped.non_utf8`
   is above 0, find which rows they are: scan each `text` row alone. `--known-only`
   keeps this off the judge whatever the tier.

   ```bash
   <envscan> scan --known-only --no-ignore --json <file>
   ```

   A row whose own report shows any of those counts above 0 (it exits 3, nothing
   scanned) is data from here on: draw it as kind `data`, never open or snapshot it,
   and name it in the report.

   Read the report's tier label: a `plain (fallback...)` report exits 0, so report it
   as "not judged", never as clean. Read the `unjudged` list: those values got no
   verdict. A specific shape tagged rejected (`ip`, `email`, `home-path`, `account-id`,
   `bucket`, `gh-repo`) still gets a look from you, because judgement is triage and not
   the decision on what is private. An `email` equal to the repo's `git config
   user.email` is the operator's own commit identity: name it as such, never as a leak.

4. **Sort.** Decide every row yourself: one row per menu file, in step 2's order (inbound
   references, then the verdict line): path, kind, inbound count, first 12
   characters of the digest, handling and a one-line reason. Under each
   row, every leak and candidate in that file with its treatment: **variable**
   (an existing `$KEY`, or a new neutral key such as `CLIENT_B`), **rewrite**, or
   **refuse**. Read file names as well as scores: a durable file can score 0. Raw
   scanner output is a row with handling `discard`, shown as one.

   A tool-output row sorted as `snapshot` needs more than the scan: **read the
   whole file yourself.** The judge does not read every extension, and a judged file
   can still hold a host, account, path or person not yet in `.env` that gets no
   verdict. List each one you find under the row as a new **variable** or a
   **rewrite**. Output too long to read, or holding regulated data, is `discard` or
   `refuse`, never a snapshot.

   When two handlings both seem right, take the one that commits less and say so in
   the report. Keep the rows: step 11 reports them.

5. **Recheck, then apply the leak rule.** Rerun step 2 with the same `--expand`
   flags. A row that is new, or whose digest changed, goes back through steps 3 and 4.
   Then find out who can read this repo:

   ```bash
   gh repo view --json visibility
   ```

   **Visibility you cannot confirm counts as public**: no remote, no `gh`, an error, or
   a repo that may be opened later.

   **The leak rule. Before anything is written to a public repo, carefully remove
   everything that could identify a client**, and use a made-up or generic equivalent
   (a bare `$KEY` is one):

   - client and company names, people, emails
   - hostnames, internal URLs and paths
   - project, dataset, bucket and table names
   - ticket keys
   - screenshots and sample data that show any of these

   *Written* covers more than files: branch names, commit messages, pull request and
   issue text, file and folder names, `.env.example` keys and their `what` lines. If
   `<topic>` itself identifies a client, use a neutral name for it from step 7 on. The
   operator's own name and email are fine.

   **When in doubt, hold it back.** If a file makes no sense once sanitized, or you
   are unsure whether it identifies a client, do not commit it. Copy it to the private
   project folder, `tmp/projects/<slug>/` (the repo-context-audit skill creates one),
   sort the row as `refuse`, and say so in the report. Credentials and regulated data
   are not copied there either.

   **A clean scan does not prove this rule was met.** You have to read the text,
   because envscan cannot catch:

   - **a value not in `.env`.** Only `.env` values count as leaks. Anything else is at
     most a candidate, and a scan with candidates still exits 0.
   - **names with no recognisable shape**: ticket keys, `snake_case` dataset and table
     names, people with short names. They are not even candidates.
   - **another spelling of a known value**: split by a space, abbreviated, or joined to
     more letters or digits.
   - **a description** that points to one client without naming it.
   - **images, other binary files and files over 2 MB.** They are skipped. In a folder
     scan the other files can still give exit 0, so read the skipped counts.
   - **text you never scan.** The `pre-push` hook reads commit messages and branch
     names for `.env` values only; nothing reads pull request or issue text.

6. **Record discards and refusals.**

   ```bash
   <envscan> promotion add tmp/YYYYMMDD/<topic>/<file> --sha256 <digest> --handling discard
   <envscan> promotion add tmp/YYYYMMDD/<topic>/<file> --sha256 <digest> --handling refuse
   ```

   `<digest>` is the full digest from step 2. Exit 3 means the file changed since
   the menu: it goes back to the menu, step 4.

7. **Branch.** The name is published with the branch, so the leak rule covers it.

   ```bash
   git switch -c promote/<topic> <default>
   ```

   Each new variable from step 4 goes into `.env` and `.env.example`
   together, the example line with a `# what:` line that does not name the value
   (`skills/stable/repo-context-audit/references/env-file.md` in the context-lab
   repo).

8. **Write the evidence.** Everything goes under `evidence/YYYYMMDD-<topic>/`.

   - **Snapshot**, per file; rename any name that holds an identifier:

     ```bash
     bash "${CLAUDE_PLUGIN_ROOT}/skills/stable/promote-tmp/scripts/snapshot.sh" <envscan> tmp/YYYYMMDD/<topic>/<file> evidence/YYYYMMDD-<topic>/<name>
     ```

     It copies through `envscan dehydrate` and scans the copy. Exit 1 means the copy
     is not clean: apply the menu's rewrites to the copy and scan it again with
     `<envscan> scan --no-ignore <copy>`; still not clean, stop.
   - **Write-up**: author the page, decision or issue fresh from what you learned,
     never by pasting the file. Scan the page with `<envscan> scan <page>` before
     committing. **Ask before opening an issue**: put its title and body in the report,
     leave the row unrecorded, and after a yes post it through `--body-file`, following
     the same scan and the leak rule.
   - **Cache**: one pointer entry in the README. A row with no rebuild command
     goes back to the menu as write-up or discard.
   - **README**, `evidence/YYYYMMDD-<topic>/README.md`, in this shape:

     ```markdown
     # <topic>: snapshot, not maintained

     Promoted from the YYYYMMDD/<topic> topic folder. Frozen when committed; read it
     as evidence, never as current truth.

     ## <name>
     - was: `<file>` in the YYYYMMDD/<topic> topic folder
     - handling: snapshot | cache
     - pin: sha256 `<digest>`, or `owner/repo@sha:path:line`
     - captured: <UTC time>
     - rebuild: `<command using $KEY names only>`
     ```

     A dehydrated script reruns through a pipe, so no command cites `tmp/`:
     `envscan hydrate evidence/YYYYMMDD-<topic>/<name> | bash -s` (or `| python3 -`).
     For tool output, `rebuild:` is the command that produced it, or `none: a
     recorded run` when a rerun would differ. Write the original location without
     the `tmp/` prefix, as above.
   - Rewrite every tracked citation of the topic folder's files (the `inbound`
     column) to the evidence path or the page that replaced it.
   - **A moved tree's citations** take the form `$IMAGE_A@<image digest>:<path>:<line>`.
     Find them with `git grep --untracked -n -F -e "<dir>"`, because the menu's count
     hides locations. Rewrite only `<dir>` followed by `/` or a non-path character: a
     prefix rewrite turns sibling `<dir>-notes.md` into a broken citation.

9. **Commit named paths only.** Keep the message file
   outside the topic folder and scan it too, then read the staged diff and
   the message once more against the leak rule. Commit only when every scan in step 8
   and this one is clean; otherwise stop and report what is left.

   ```bash
   git add -- evidence/YYYYMMDD-<topic> <each page, .env.example, each rewritten citation>
   <envscan> scan --no-ignore <message file>
   git diff --cached
   git commit -F <message file>
   ```

   Then confirm no citation of the folder or of a moved tree is left. Both must print
   nothing for this topic:

   ```bash
   git grep -nE 'tmp/([0-9]{8}|refs)/' -- . ':!docs/reference/reference-clones.md'
   git grep -nE 'tmp/([0-9]{8}/|refs/[^[:space:]`]+/)' -- docs/reference/reference-clones.md
   ```

   A path under `tmp/refs/` resolves on one machine only. The one exception is a
   rebuild command on the reference page, which names the folder and nothing inside it
   (`git clone "$url" tmp/refs/repo-a`), so the second command lets it through.

10. **Record the rest, after the commit.** For every snapshot, write-up and cache
    row, with the commit that holds its copy, page or pointer:

    ```bash
    <envscan> promotion add tmp/YYYYMMDD/<topic>/<file> --sha256 <digest> --handling snapshot --ref <full SHA of that commit>
    ```

    A write-up filed as an issue takes `--ref issue:<n>`. Exit 3 sends the file
    back to the menu.

11. **Report what you did.** Give the branch and commit, every row with its handling
    and reason, each new variable and rewrite, each moved tree, everything held back
    and where it is now, and anything reported as not judged. Then list what needs a
    yes: pushing or merging the branch, each proposed issue, clearing the folder. Print
    this command's output verbatim:

    ```bash
    <envscan> promotion status tmp/YYYYMMDD/<topic>
    ```

    `safe_to_clear` stays `false` until the operator merges the branch into the
    default branch; that is correct. You never delete the folder: clearing it is
    the operator's call, after they see `refused_deleted_on_clear`.

    A folder that held only a tree can never read `true`. Status gives exit 0,
    `"files": []`, `"safe_to_clear": false` and the reason `the folder holds no
    regular files`; if the directory is gone too, it exits 3 with `No such file or
    directory`. Explain this and report the folder as finished, once anything its move
    changed has been through steps 7 to 9 (step 2).

12. **Wrap up the session's context.** Promotion keeps the evidence; it does not
    decide what the repo should now say. Invoke the `context-lab:repo-context-audit`
    skill next and follow its route, so what this session learned reaches
    `AGENTS.md`, `docs/` or an issue. That skill decides for itself what it writes and
    when it asks. The leak rule in step 5 still covers whatever is written.

## Proof

`tests/route.sh` runs this route end to end on a synthetic folder, including a
changed file returning to the menu, a fresh-checkout rebuild and a tree's move.
`tests/menu.sh` covers the folding rules, and `tests/mutants.sh`, run by hand, checks
that it catches a broken menu.
