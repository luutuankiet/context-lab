# Where to write

Which folder each fact goes to, and what must be removed first. Read it before
writing anything, and whenever `audit.sh` routes here, which means this repo may
not be written to.

**Home** is the highest folder at or above the start folder that holds an
`AGENTS.md` or `CLAUDE.md`, stopping before `~`. It crosses git boundaries: a clone
inside a larger workspace has that workspace as its home. A standalone repo is its
own home.

## Read the scanner's answer

The `where facts go` block of `audit.sh` has a `write` line. For the same answer on
any other folder:

```bash
<this skill's base directory>/scripts/ownership.sh --where <folder>
```

| answer | what you may do |
|---|---|
| `repo` | write facts about this repo here, and set up its docs if it has none |
| `project` | write here; it is a private project folder |
| `home` | write nothing here; the facts go to home |
| `private` | write only in a private project under the `tmp/projects/` of the path shown, which already exists and is ignored |
| `nowhere` | write nothing, and say in the report which facts had no place |

## Who owns the repo decides

| repo | where facts about it go |
|---|---|
| ours | in the repo; it gets docs set up if it has none |
| anyone else's, client or open source | home; **never write to the repo**, not even an ignored file |
| no git remote | in the repo if it has an `AGENTS.md` or `CLAUDE.md`, or if no home is above it; otherwise home |

- **A tool repo this session only used gets no update.** Only a fact about the tool
  itself belongs there, and only if the tool is ours.
- **Facts about a client always go to home**, in the matching private project, even
  when the work that turned them up was in a repo of ours.
- **If home is itself someone else's repo**, facts go only to its `tmp/projects/`,
  and only if that folder already exists and is ignored by git. Otherwise they go
  nowhere. Never create the folder or add the ignore rule there.

## What counts as ours

A repo is ours when the host and owner in its remote address are listed in the git
setting `context.owner`. Anything else is not ours. To list an account, once per
machine:

```bash
git config --global --add context.owner github.com/example-org
```

- **Each entry is `host/owner`.** An entry without a host is ignored. The same
  account name on another host is not ours.
- **An SSH alias needs its own entry.** The host is compared as written, so a remote
  of `git@work-alias:example-org/widgets.git` needs `work-alias/example-org`.
- **The owner is the first part of the path**, so on a host with nested groups it is
  the top-level group.
- **With an empty list, every repo with a remote is not ours.** The scanner says so.
- `origin` is used, or the only remote. Several remotes without an `origin`, or a
  remote that is a local path, is not ours.
- A repo's own `.git/config` is not consulted, so a repo cannot declare itself ours.

**Changing this setting is the operator's decision.** When a repo looks like theirs
but is not listed, give them the command and carry on as if it is not ours.

## Match each fact to a project

The scanner lists the private projects under home with the scope of each. A fact
about a project goes to the one whose scope covers it. A fact about home as a whole
goes in home's own docs, unless it is about a client. How to write in a project, and
how to start one, is [route-private.md](route-private.md).

**Ask only when the place is ambiguous**: no project fits, or several do. Write
everything else first, then ask about what is left in one question.

## The leak rule

Writes do not pass a human first, so this rule is the control. Find out who can read
the repo you are about to write to:

```bash
gh repo view --json visibility
```

**Visibility you cannot confirm counts as public**: no remote, no `gh`, an error, or
a repo that may be opened later. A `tmp/projects/` folder that git ignores is
private.

**Before anything is written to a public repo, carefully remove everything that could
identify a client**, and use a made-up or generic equivalent:

- client and company names, people, emails
- hostnames, internal URLs and paths
- project, dataset, bucket and table names
- ticket keys
- screenshots and sample data that show any of these

*Written* covers more than files: branch names, commit messages, pull request and
issue text, file and folder names, `.env.example` keys and their `what` lines. The
operator's own name and email are fine.

**When in doubt, hold it back.** If a fact makes no sense once sanitized, or you are
unsure whether it identifies a client, keep it in the private project and say so in
the report. Credentials and regulated data are not copied there either.

**A clean `envscan` does not prove this rule was met.** It blocks only values listed
in `.env`. It cannot catch a name with no recognisable shape, another spelling of a
known value, a description that points to one client without naming it, images and
other binary files, or pull request and issue text. Read what you wrote.

## Then

If the answer was `home`, scan home with the command on the scanner's last `then:`
line and follow the route it names. Report where each fact went, and what you held
back and why.
