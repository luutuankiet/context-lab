---
name: pair-programming
description: Turn pair programming on or off for this session. While it is on, every edit the user makes in the current git repository, and every edit a subagent makes, reaches the main agent as an exact diff labelled by who made it, so it never has to re-read a file to see what changed. If the user names a language server (ty, pyright, tsgo, gopls...), type errors it reports reach every agent too. Argument on or off.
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

## Type errors, when the user names a language server

If the user says which language server they use ("I use ty"), set it up
without asking, then start it:

1. Check it is installed: `command -v <binary>`.
2. If not, install it for this user only, never with `sudo`:

   | server | install | start with |
   |---|---|---|
   | ty (Python) | `uv tool install ty` | `: pair-programming lsp ty server` |
   | pyright (Python) | `npm i -g pyright` | `: pair-programming lsp pyright-langserver --stdio` |
   | basedpyright (Python) | `uv tool install basedpyright` | `: pair-programming lsp basedpyright-langserver --stdio` |
   | tsgo (TypeScript) | `npm i -g @typescript/native-preview` | `: pair-programming lsp tsgo --lsp --stdio` |
   | typescript-language-server | `npm i -g typescript typescript-language-server` | `: pair-programming lsp typescript-language-server --stdio` |
   | gopls (Go) | `go install golang.org/x/tools/gopls@latest` | `: pair-programming lsp gopls` |
   | rust-analyzer (Rust) | `rustup component add rust-analyzer` | `: pair-programming lsp rust-analyzer` |

   Any other server works the same way, given the command that runs it over
   stdio. Which files it is told about comes from the command name; for a
   server not in the table, add `--ext py,pyi` (its file extensions) right
   after `lsp`, or every changed file is sent to it.
3. Run the `: pair-programming lsp <command>` line as a shell command. The hook
   answers with `type errors are on`, or `NOT on` and why. Tell the user which
   in one line. `: pair-programming lsp off` stops it.

From then on, every file anyone changes (the user, a subagent, you) is sent to
the server, and you and each subagent get notes like this:

```
pair-programming: type errors from `ty server`, + new, - fixed (1 error open in checked files):
+ app.py:2:10 error Object of type `Literal[1]` is not assignable to `str` [invalid-assignment]
- lib.py:7:1 error Name `foo` used when not defined [unresolved-reference]
```

These are what the user sees in their editor. The server checks in the
background, so an edit's errors usually arrive one note after its diff. An
error that only moves to another line is not reported again. At most 20 lines
per note. The server is stopped when the session ends or pair programming is
turned off.

## Limits worth knowing

- Only the git repository the session was in when it was turned on, and only
  files git would see: gitignored files are not tracked.
- An edit the user saves while one of your own `Write`, `Edit` or `Bash` calls
  is running is absorbed with your edit and not reported.
- A subagent working in its own worktree edits another folder, so its changes
  never appear here; its report is how you hear about them.
- It lasts for this session only, and a new session starts with it off.
- Type errors cover files changed since the server started, plus files already
  modified or untracked at that moment; files nobody touched are not checked.
