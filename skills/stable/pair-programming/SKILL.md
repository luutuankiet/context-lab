---
name: pair-programming
description: Turn pair programming on or off for this session. While it is on, every edit the user makes in the current git repository, and every edit a subagent makes, reaches the main agent as an exact diff labelled by who made it, so it never has to re-read a file to see what changed. Argument on or off.
argument-hint: on | off
disable-model-invocation: true
---

# Pair programming

The user ran `/pair-programming $ARGUMENTS`. A hook does the work; this page
tells you what to expect from it.

## Check that it took effect

The hook answers this message with a note that starts
`pair-programming is on for <repo>` (or `is off`, or `not turned on`). If no
such note came with the message, the prompt hook did not run: run this exact
shell command once, and the tool hook turns it on or off instead.

```
: pair-programming on
```

(`off` in place of `on` to turn it off.) Tell the user in one line what the
note said: on for which repo and branch, off, or why it did not turn on.

## What arrives while it is on

Before each of your tool calls and with each user message, a note starting
`pair-programming: changes in <repo>` may arrive. It holds exact diffs, grouped
under one heading per author:

| heading | who changed it |
|---|---|
| `changed by the user (or a shell command)` | the user, or something no subagent logged: a script, a formatter, a subagent's `Bash` |
| `edited by subagent <type>` | that subagent's `Write` or `Edit` left the file exactly as it is now |
| `mixed: the user and subagent <type>` | both touched the file; the diff is the sum of both |
| `HEAD changed: ...` | a commit, branch switch, pull or rebase, as one summary with a `--stat`, never a full diff |

Treat the diff as already read: do not re-read a file just to see what the
note shows. Your own edits are never reported back to you.

## Limits worth knowing

- Only the git repository the session was in when it was turned on, and only
  files git would see: gitignored files are not tracked.
- An edit the user saves while one of your own `Write`, `Edit` or `Bash` calls
  is running is absorbed with your edit and not reported.
- A subagent working in its own worktree edits another folder, so its changes
  never appear here; its report is how you hear about them.
- It lasts for this session only, and a new session starts with it off.
