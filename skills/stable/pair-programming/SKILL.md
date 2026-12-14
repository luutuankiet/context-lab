---
name: pair-programming
description: Turn pair programming on or off for this session; it stays on across exit, claude -c and --resume. While it is on, every edit the user makes in the current git repository, and every edit a subagent makes, reaches the main agent as an exact diff labelled by who made it, so it never has to re-read a file to see what changed. Turning it on also lists the language servers for the repo's languages (ty, tsgo, gopls...), which the agent installs per user and starts, so type errors reach every agent too. Argument on or off.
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

## Language servers: start them without being asked

The on note ends with `Language servers for this repo`: one line per language
the repo's files use, most files first, each naming the server, whether it was
found, how to install it and the exact line that starts it. Work through the
list straight away, without asking the user:

1. If `command -v <binary>` finds nothing, install it for this user only,
   never with `sudo`. If the install fails, skip that server and say so in one
   line.
2. Run its `: pair-programming lsp <command>` line as its own shell command.
   The hook answers `type errors are on`, or `NOT on` and why.
3. Tell the user in one line which servers are on and which were skipped.

The defaults:

| language | server | per-user install | start line |
|---|---|---|---|
| TypeScript, JavaScript | tsgo (TypeScript 7) | `npm i -g @typescript/native-preview` | `tsgo --lsp --stdio` |
| Python | ty | `uv tool install ty` | `ty server` |
| YAML | yaml-language-server | `npm i -g yaml-language-server` | `yaml-language-server --stdio` |
| JSON | vscode-json-language-server | `npm i -g vscode-langservers-extracted` | `vscode-json-language-server --stdio` |
| Dockerfile | docker-langserver | `npm i -g dockerfile-language-server-nodejs` | `docker-langserver --stdio` |
| Shell | bash-language-server | `npm i -g bash-language-server` | `bash-language-server start` |
| Go | gopls | `go install golang.org/x/tools/gopls@latest` | `gopls` |
| Rust | rust-analyzer | `rustup component add rust-analyzer` | `rust-analyzer` |
| Svelte | svelte-language-server | `npm i -g svelte-language-server` | `svelteserver --stdio` |
| HTML | vscode-html-language-server | `npm i -g vscode-langservers-extracted` | `vscode-html-language-server --stdio` |
| CSS, SCSS, Less | vscode-css-language-server | `npm i -g vscode-langservers-extracted` | `vscode-css-language-server --stdio` |
| PHP | intelephense | `npm i -g intelephense` | `intelephense --stdio` |
| Lua | lua-language-server | release download into `~/.local`, if you can | `lua-language-server` |
| C, C++ | clangd | release download into `~/.local`, if you can | `clangd` |
| Java | jdtls | none: start it only if present, else skip | `jdtls -data <folder>` |
| TOML | taplo | release download into `~/.local/bin`, or `cargo install taplo-cli --locked` | `taplo lsp stdio` |
| Terraform | terraform-ls | release download into `~/.local/bin`, if you can | `terraform-ls serve` |
| Perl | Perl Navigator | `npm i -g perlnavigator-server` (needs `perl`) | `perlnavigator --stdio` |

Several servers run at once, each told only about its own files (by
extension, or by name for `Dockerfile` and `go.mod`). Running the same
server's line again replaces it. Any other server works too, given the
command that runs it over stdio; add `--ext py,pyi` (its file extensions)
right after `lsp`, or every changed file is sent to it. If the user names a
different server for a language ("I use pyright"), use theirs instead.
`: pair-programming lsp off` stops them all.

From then on, every file anyone changes (the user, a subagent, you) is sent to
the servers, and you and each subagent get notes like this:

```
pair-programming: type errors from `ty server`, + new, - fixed (1 error open in checked files):
+ app.py:2:10 error Object of type `Literal[1]` is not assignable to `str` [invalid-assignment]
- lib.py:7:1 error Name `foo` used when not defined [unresolved-reference]
```

With more than one server the header drops the command and each line ends
with the server's name in brackets. These are what the user sees in their
editor. The servers check in the background, so an edit's errors usually
arrive one note after its diff. An error that only moves to another line is
not reported again. At most 20 lines per note.

## Closing and resuming the session

Pair programming stays on until the user turns it off. Closing the session,
killing it, `claude -c` and `claude --resume` all keep it: the language
servers stop when the session closes and restart when it resumes. On resume a
note says `pair-programming resumed for <repo>`, and the first note after it
holds every edit made while the session was closed, as the usual diff. A
continued session that got a new session id picks the state up from the
session it continues, as long as both are on the same repository. Turning it
off in the new session is final; the old one does not switch it back on.

## The status line

The status line shows `⇄pair` in green while it is on and the session is in
its repository, `⇄pair·off` in grey while it is off, and `⇄pair·?` in amber
when it is on but the session has moved out of the repository or a language
server has died. For amber, restart the server with its start line.

## Limits worth knowing

- Only the git repository the session was in when it was turned on, and only
  files git would see: gitignored files are not tracked, and neither is
  anything inside a `teaching-exercises/` folder (practice exercises, their
  grader and chat runs).
- An edit the user saves while one of your own `Write`, `Edit` or `Bash` calls
  is running is absorbed with your edit and not reported.
- A subagent working in its own worktree edits another folder, so its changes
  never appear here; its report is how you hear about them.
- `/clear` starts a fresh session that does not inherit it; turn it on again.
- State older than seven days is removed the next time anyone turns it on.
- Type errors cover files changed since the server started, plus files already
  modified or untracked at that moment; files nobody touched are not checked.
