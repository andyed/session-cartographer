---
summary: "Spec for a hook that refuses whole-tree git writes in a checkout holding other sessions' uncommitted work."
read_when:
  - "Adding or changing a PreToolUse hook that can refuse a command"
  - "Several sessions share one checkout and commits have swept in someone else's changes"
---
# Guard for shared checkouts

Status: spec, 2026-12-29. Nothing here is built. Plan item
`shared-checkout-write-guard`.

## What happens

A session runs `git commit -am "fix"` in a checkout where another session has
unsaved work. The command does not run. The agent reads:

```text
Refused: this commit would take in 3 files you did not change.
  src/rig.js      edited 12m ago by claude e01b43da
  src/spray.js    edited 12m ago by claude e01b43da
  docs/WATER.md   no session recorded
Commit your own files by name:
  git commit -m "…" -- src/rocks.js
```

The agent commits its own file and carries on. The person sees nothing, and no
one else's half-finished work reaches main.

## Why

The plan item lists five rules that exist only as prose, and memory notes show
them being broken: work swept to main on 2026-12-07 and 2026-12-19, and a
`commit --only` over a file a peer had changed on 2026-12-20. Agents read the
rules and still slip in long sessions. Andy, 2026-12-17: "backlog 3".

## What exists and is reused

- `hooks/check-edit-collision.sh` and `scripts/cartographer-collision.js`
  already run before each edit and name a peer who touched the same file. They
  never block. `findCollisions()` is most of the lookup needed here.
- `scripts/contention.js` maps files in linked worktrees to one key and reads
  only the end of the changelog.
- `scripts/edit-paths.js` parses the paths in edit events.
- The hook manifests for Claude, Codex, Cursor and Antigravity have a
  before-tool event, matched today to edit tools only.
- `~/.claude/hooks/roadmap-read-guard.mjs` is a working example on this Mac of a
  hook that refuses a command and says what to run instead.

## Approach

A new before-tool hook on shell commands. A quick text test comes first, so an
ordinary command costs almost nothing. It continues only for these:

| Command | Refused when |
|---|---|
| `git commit -a`, `-am`, `--all` | A tracked change belongs to someone else |
| `git add -A`, `git add .`, `git add -u` | The same |
| `git commit` with no paths | A staged file belongs to someone else |
| `git stash` (push, or bare), `git reset --hard` | Any change belongs to someone else |
| `git checkout -- <path>`, `git restore <path>` | A named path belongs to someone else |
| `copy-plugin-runtime.sh`, plugin install from a checkout | The checkout has changes that belong to someone else |

`git stash list`, `git stash show`, and commits that name their files always
pass. So does everything in a worktree where only this session has edits.

A file belongs to the session whose edit event last touched it. A file no
session claims counts as someone else's, because the person may have edited it by
hand.

Rejected: warn without refusing. The collision note already warns, and the
December sweeps happened anyway. Also rejected: a git `pre-commit` hook. It
cannot tell which session is committing, and it does not see `stash` or `reset`.

## First slice

Only `git commit -a`/`-am` and `git stash`, Claude Code only, off by default
(`CARTOGRAPHER_CHECKOUT_GUARD=1`). Run it for a week in **log-only** mode first:
write what it would have refused, and refuse nothing. Between 2026-12-15 and
2026-12-29 the changelog shows about 11 stash pushes, 2 hard resets, 20
`checkout --` or `restore` calls and 14 plugin runtime copies across all
repositories, so a week gives a small set that can be read by hand.

## Risks and limits

- **A wrong refusal stops an overnight run.** That is why it logs first, always
  prints the command that will work, and allows an override:
  `CARTO_ALLOW_TREE_WRITE=1` in front of the command. The override is logged.
- **Shell edits.** A file changed by `sed` or a script may have no edit event and
  will look like someone else's. The log-only week shows how often.
- **Commands inside scripts are not seen.** The hook reads the command line. A
  script that runs `git stash` passes.
- **It must fail open.** Any error lets the command run.
- **Codex** may ask for the hooks to be approved again when the hook file
  changes, and skips them until then. Ship the Codex part with a plugin release,
  not alone.

## How each criterion is checked

- `refuses`: a fixture repository with edits from two sessions; each command in
  the table exits refused and lists the right owner. The first slice covers two
  of them, so this criterion stays open until the rest are added.
- `named-paths`: `git commit -- <file>` and the same commands in a clean
  worktree pass.
- `attribution`: a file edited by both sessions goes to the later one, and one
  with no event is reported as "no session recorded".
- `log-only-week`: Andy or an agent reads the week's log; every would-be refusal
  is labelled right or wrong before the guard is switched on.

## Open decisions

1. Who may override? Recommend that an agent may, with the reason logged.
   Requiring a person would stop unattended work.
2. Refuse on files with no recorded owner? Recommend yes for `commit -a` and
   `stash`, since both hide or publish the file.
