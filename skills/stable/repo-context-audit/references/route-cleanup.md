# Route: clean up old tmp/ content

Enter when the scan prints `old tmp/ content` and the user agrees, or when they ask.
Keep what is worth keeping first. **Nothing is deleted before the user says yes to the
exact list.**

## 1. List

```bash
<this skill's base directory>/scripts/old-tmp.sh --repo <repo>
```

It covers the repo and its home, only reads, and cannot delete. `--max 0` lists
everything.

| what | old after |
|---|---|
| rebuildable folders (caches, virtual envs, `node_modules`), files of 1 MB or more | 14 days |
| git clones and worktrees, listed on their own | 14 days |
| everything else | 60 days |

Days count from the last change anywhere in the topic folder, `tmp/YYYYMMDD/<topic>/`.
Never offer a topic that holds an `AGENTS.md` or `CLAUDE.md`, or anything under
`tmp/projects/`. A place listed as unread or not scanned is unknown, not clean: say so.

## 2. Keep what is worth keeping

Take one old topic at a time. Read it, then move what should last with the
`promote-tmp` skill, into docs or a private project, by
[where-to-write.md](where-to-write.md). **Its client leak rule applies to everything
promoted.** Most topics hold nothing to keep; say so and go on. Caches need no reading.

## 3. Show what is left, and ask

Run the list again. Show each path with its size, what was kept from it and where that
went, and ask once for the whole list. Silence, or a yes to an earlier list, is not a yes.

Ask about each clone by name, with its size and its unsaved work as printed:

| the list says | tell the user |
|---|---|
| `UNSAVED` | what would be lost; offer to push or export it first |
| `UNKNOWN` | git could not tell; treat it as unsaved |
| `SAVED` | commits are on a remote as of the last fetch; files git ignores still go |

## 4. Delete only what was agreed

- Delete the listed paths, never a parent folder. A line that says `NOT the ... inside
  it` holds a clone or tracked files: delete around them.
- A linked worktree: `git -C <main repo> worktree remove <path>`, never a plain delete.
  If git refuses, show its message and ask again. Do not add `--force` by yourself.
- A clone that other worktrees depend on stays until those are gone.

Then report what was deleted, what was kept and where, and what was left.
