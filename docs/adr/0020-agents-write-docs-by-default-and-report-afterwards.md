# Agents write docs by default and report afterwards, where ownership allows

Supersedes the approval menu wherever an earlier record requires one:

- [ADR 0017](0017-promotion-keeps-cited-output-and-is-opt-in.md): the operator approves
  each identifier found in cited output, and approves twice at wrap-up. The rest of it
  stands: cited output is kept, the whole file is read, promotion is opt-in.
- [ADR 0007](0007-one-entry-point-reached-by-a-scanner.md),
  [ADR 0015](0015-tmp-promotion-copies-what-runs-and-rewrites-what-is-read.md) and
  [ADR 0018](0018-big-directories-move-out-and-are-never-recorded.md): where they mention
  a menu, read a list the agent works from and reports, not one that waits for approval.
- [ADR 0019](0019-private-project-context-is-written-without-a-menu.md): writing without a
  menu was an exception for `tmp/projects/`. It is now the rule everywhere, and a
  project lives under the home folder, not under whichever repo the session is in.

## Write first, report after

Every mode of `repo-context-audit`, and `promote-tmp`, writes without an approval menu
and then reports what went where. The operator was approving about 99% of menus, and
these are docs for agents, in git, easy to correct. The menu cost a stop in every
session for a list that was nearly always approved as shown.

Three things still ask:

- **a fact whose place is ambiguous**: no project fits, or several do
- **deleting original notes**, or clearing a `tmp/` folder, because neither is in git
- **opening a GitHub issue**, because other people are notified

`promote-tmp` commits to its own branch, and still stops when a scan is not clean.

## Ownership decides where a fact is written

An agent often starts deep inside a clone that sits in a larger workspace. Writing by
default there would put docs in someone else's repo. So the scanner first finds
**home**, the highest folder at or above the start that has agent docs, across git
boundaries and stopping before `~`. Then:

| repo | facts about it go |
|---|---|
| ours | in the repo, with docs set up if it has none |
| anyone else's | to home; the repo is never written to |
| no remote | in the repo if it has docs or no home above it, otherwise home |

Facts about a client always go to home, and a tool repo a session merely used gets no
update. If home is itself someone else's repo, facts go only to its `tmp/projects/`, if
that exists and is ignored, and otherwise nowhere.

**Ours means the remote's `host/owner` is in the git setting `context.owner`**, set once
per machine. Anything unlisted is not ours, so a missing setting costs a write and never
causes a wrong one. A repo's own `.git/config` is not consulted, because a repo must not
be able to declare itself ours. The scanner runs none of the code of a repo that is not
ours.

## The leak rule replaces the reader

The menu was also the last time a human saw the text before it was published. In its
place, before anything is written to a public repo, the agent carefully removes
everything that could identify a client. Visibility that cannot be confirmed counts as
public, and a doubtful fact stays in the private project. The rule is in
`skills/stable/repo-context-audit/references/where-to-write.md` and in step 5 of
`promote-tmp`.

**The accepted cost:** no tool proves the rule was met. `envscan` blocks only values
listed in `.env`, so a client name that is not listed, or a description that points to
one client, is caught by the agent's own reading or not at all.

## Considered options

- **Keep the menu for public repos only.** Rejected: it keeps the stop in the repos
  used most, for a list that was nearly always approved as shown.
- **Write only where docs already exist.** Rejected: our own repos without docs would
  never get any, and a client's repo that has an `AGENTS.md` would be written to.
- **Match the owner name alone, without the host.** Rejected: the same account name on
  another host can belong to anyone. The cost is that an SSH alias needs its own entry.
- **Ask the host whether we can push.** Rejected: push access to a client's repo does
  not make it ours, and the scan would need a network and a login.
- **Keep the owner list in this repo.** Rejected: it is public, and the list differs per
  machine.
- **Treat the nearest folder with docs as home.** Rejected: in a nested clone that is the
  clone, often someone else's, and the workspace around it would never hear of the work.
