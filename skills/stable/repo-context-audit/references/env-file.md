# The env file: what goes where

A repo keeps its identifying values in a local, gitignored `.env`, and commits
`.env.example` with the same keys and empty values. Committed text then uses key
names, and the real values never leave the machine.

## What goes where

**If it is in `.env`, it is blocked,** with one exception below. `envscan scan` fails
committed text that holds a value, and the `pre-push` hook refuses a push that does,
without knowing what the value means.

**The exception: a key whose `what` line ends `| match: warn` warns instead of
blocking.** It is for a value that is also an ordinary word, such as a machine named
after one. The key stays in `.env`, and `hydrate` and `dehydrate` treat it as usual.
Only a whole-word hit warns; the scan names the key under `warnings`, and a hit never
changes an exit code or stops `pre-push`. Without the marker, a value blocks.
A warned value can still leave, so set the marker only where blocking would stop
ordinary work.

## Where the rules apply

**Variables and sanitizing apply only where text is committed or published:** commits,
pull requests, issues, comments, docs and promoted evidence. Day-to-day agent work uses
resolved names, including replies, working notes, web searches, `curl` and MCP calls,
and none of those is checked. Credentials and regulated data stay out of
both. Hydrate a ticket before quoting it to the operator.

| item | where it goes |
|---|---|
| a stable identifying value: client, repo, host, URL | `.env`, one value per key |
| a harmless setting | somewhere else, because `.env` would block it |
| an API key or password | the operator's shell profile or secret store, because a credential is not an identifier |
| a value that needs judgement, or is too short or too common to match safely | not `.env` as a rule; reword it where it appears, and name it in the report |
| what a key means | `.env.example` only |

A machine name is the one deliberate exception for common words: it stays in `.env`
when a script needs it, and the repo's text names that machine by its key too.

## Writing a key in text

**A phrase that points to one specific sensitive thing is written as a bare `$KEY`,
never as a prose description and never with a role beside it.** Use `${KEY}` when text
directly follows it. An agent resolves it with `envscan hydrate`, so it never has to
rebuild the meaning from context. General terms such as "client repos" stay as words.

The scanner matches values, so it cannot recognise a prose stand-in. This rule and your
own reading of the text before you write it are the only controls on one.

In a shell, an unquoted or double-quoted `$KEY` expands, usually to blank, because
`.env` is never sourced. Post through a body file or a literal heredoc.

## One value per key

The gate matches a value as a whole string, so `HOSTS="one two"` does not block
`one` alone. Give a URL two keys when both forms matter: the full URL and its host.
A private repo's URL gets a different set, because a shared host cannot be blocked;
see [reference-clones.md](reference-clones.md).

Notes go on their own line. In `KEY=value # note` the note can become part of the
value, and the bare value then passes the gate.

## Naming a key

**A key must not identify anything sensitive.** That is the only rule. The gate cannot
catch `CLIENT_ACME=`, so the name has to be safe in itself, because `.env.example` is
committed.

The default suggestion is a role and a letter, such as `CLIENT_A`, `REPO_B` or a
numbered `DEPLOY_HOST_1`, with letters not reused. Agents decide on the spot, and
suggest a rename when a key gives something away. Rename early: committed evidence
is frozen, so a key cited there can no longer change.

## Explaining a key

Each key, or block of keys, has one line above it in `.env.example`:

```
# what: short name of the client behind the oldest engagement | group: clients
CLIENT_A=
```

Append `| match: warn` to the line to make a hit on that key warn instead of block.

`what` is the question asked during a rebuild, so it must let the operator recognise
the value without naming it. `git log` holds who added a key, when and why.

## Rebuilding on a new machine

Copy `.env.example` to `.env`, then ask for one value per key using its `what` line.
Until every key has a value or has been removed from the example, `pre-push` treats
protection as incomplete and refuses the push.

## Reading and writing

- Read line by line, and read only the keys a script names. Never `source` the file:
  URLs carry `&` and `#`.
- A script that creates a new ID writes the value to `.env`, and the key with a safe
  `what` line to `.env.example`, in the same step.

## Retiring a value

Comment the line out in `.env` when the value stops being useful, and remove its key
from `.env.example` in the same commit.

**A commented-out value is no longer blocked.** Before committing, the agent knows the
repo's context and judges whether a retired value is back in use, and suggests adding
it again if so. The scanner warns, without blocking, when a commented-out value
appears in outgoing text. That warning cannot fire on a machine rebuilt after the key
was removed, because that machine never had the value.

## Checking the file

Where the scanner provides an env check, it reports and suggests but never rewrites
`.env`, because renaming a key also means changing the text that uses it. It flags:

- notes on the same line as a value
- keys holding several values
- keys containing their own value
- values too short to match
- values with many hits in tracked files
- keys present in only one of the two files
- keys with no `what` line
