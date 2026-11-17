---
summary: "Worktrunk trial, conservative configuration, and a read-only review of worktree lifecycle evidence."
read_when:
  - "Creating, finishing, or auditing an agent worktree"
  - "Considering Worktrunk installation or lifecycle hooks"
  - "Checking dependency symlinks before worktree cleanup"
---
# Worktrunk pilot

Worktrunk is useful for branch-addressed navigation and creation. This pilot
keeps the workspace's existing lifecycle rules explicit. The binary is optional:
`scripts/worktree-review.mjs` uses Git and Node only. It reports evidence and
never creates, merges, removes, or rewrites anything.

## Observed result

On 2026-11-16, a downloaded Worktrunk **0.82.0** binary passed eight isolated
Git-fixture checks. The release archive matched its published SHA-256:
`6945bc82e0513d0b974c99fb1d30de24e448697fd533ed6b3f442c66a1b3620c`.
Release source: `66f0bf981ec2fad1feef8a1d816f20710d2bdb0d`.
No global installation, shell initialization, hook approval, or real worktree
removal was performed. The fixture used a local bare remote; no Git push ran.

| Exercised behavior | Observation |
| --- | --- |
| Worktree creation from canonical and secondary checkouts | Both used the canonical repository name in the configured central directory |
| Two-commit feature merge with the supplied settings | Both original SHAs survived; target fast-forwarded to the feature tip |
| Cleanup separated from merge | Merge retained the tree; explicit foreground removal completed before reporting |
| Clean, unmerged tree removal | Worktrunk removed the tree and retained its branch; this is **more permissive than our task-completion rule** |
| Dirty tree removal | Refused; the uncommitted file remained |
| Divergent target merge | Refused without changing either tip |
| Locked runtime tree removal | Refused; the locked tree remained |

The machine-readable receipt contains the exact command results and binary
digest. These checks establish Git behavior in small fixtures, not production
adoption, shell integration, hooks, or correctness of arbitrary cleanup choices.

The reviewer's three tests passed on Mac and BIGFU. Mac verifies valid direct
symlinks; BIGFU could not traverse its test junctions (`realpathSync` returned
`UNKNOWN`), so its tests verify explicit `unreadable_symlink` refusal instead.
This does not claim full Windows junction support. Directory aliases such as
`/var` and `/private/var` are normalized without accepting dependency chains
through another worktree.

## Configuration and use

The companion `worktrunk-user.example.toml` is an **opt-in user configuration**.
Pass its absolute path with `--config`; it is not a project hook configuration.
The path template places `codex/task` under
`~/Documents/dev/worktrees/<canonical-repo-name>-codex-task`.

It disables automatic staging, committing, squashing, rebasing, and worktree
removal during merge. Branch deletion is also disabled. These settings preserve
commit identity and leave lifecycle decisions reviewable. Existing project
hooks still apply: inspect them before adoption and retain mandatory checks.
No hook approval or shell setup is part of this pilot.

Start in the canonical checkout that owns `origin`. Name the real release
branch explicitly; a remote default branch is not necessarily the release line.
For example, Spinodal's workspace guidance names `release/consolidated-studio`.

```sh
wt --config /absolute/path/worktrunk-user.example.toml \
  -C /absolute/path/canonical-repo switch --create codex/task \
  --base release-branch --no-cd --format json
```

Use the returned path as the working directory of subsequent commands. Shell
initialization is unnecessary for an agent that supplies an explicit cwd.
Keep one tree per task. Do not turn an existing worktree into another task's
canonical clone.

After implementation and required tests, review and commit the intended
changes. Use the same configuration for a fast-forward-only integration:

```sh
wt --config /absolute/path/worktrunk-user.example.toml \
  -C /absolute/path/task-worktree merge release-branch \
  --no-commit --no-squash --no-rebase --no-remove --format json
```

A divergent target requires an explicit Git integration decision; do not relax
the flags to make the command pass. The selected user configuration does not
disable project hooks. Push, deploy and release retain their own authorization
and verification.

## Review before cleanup

```sh
node scripts/worktree-review.mjs \
  --repo /absolute/path/canonical-repo --target release-branch

# Add every dependency location actually used by this repository:
node scripts/worktree-review.mjs \
  --repo /absolute/path/canonical-repo --target release-branch \
  --dependency node_modules --dependency apps/electron/node_modules --json
```

The report resolves the target to a SHA and distinguishes ancestry from
patch-equivalent commits. `git cherry` evidence is advisory because a patch
comparison does not establish the whole merge graph, acceptance, or delivery.
Inspect cherry-pick receipts and the owning release history before treating
such a branch as landed.

The review excludes the canonical checkout, locked trees, detached trees,
paths outside the managed directory, dirty or unreadable trees, unfinished
Git operations, unexplained ignored files, unsafe dependency links and paths
other registered worktrees depend on. A symlink counts as canonical only when
its immediate target is the canonical checkout's real dependency directory;
a chain through another worktree does not qualify. A safe canonical dependency
link can be ignored by Git without blocking the review. Other ignored content
requires inspection; ignored does not mean disposable.

**A candidate is not an automatic deletion decision.** The task must actually
be finished. Check Cartographer standup/current activity and any owned runtime
before removing it, and refresh the review immediately before acting. The
report cannot prove process inactivity or discover every external consumer.

Cartographer's `carto-main-mirror` is a specific example: its Git lock names it
as the live Claude plugin runtime. Its detached/landed status does not make it
garbage. Never unlock it merely to satisfy a cleanup command.

Once completion, landed state and a clean tree are established, remove that
single tree from outside it and wait for completion:

```sh
wt --config /absolute/path/worktrunk-user.example.toml \
  -C /absolute/path/canonical-repo remove codex/task \
  --foreground --no-delete-branch --format json
git -C /absolute/path/canonical-repo worktree list --porcelain
```

Plain `git worktree remove /exact/path` remains sufficient. Never add `--force`,
`-D`, `--clobber`, or process-reaping to a bulk cleanup recipe. Worktrunk's own
integration indicator can use tree or patch equivalence and a default/upstream
branch; it does not replace this workspace's explicit release target.

## Integration with the existing tooling

| Owner | Appropriate connection |
| --- | --- |
| Cartographer | Recall prior work before recreating it; standup before shared edits; preserve task branch, original commits, tests and the final removed/retained path in wrapup. The review JSON is an inspectable artifact, not a new memory store. |
| Roadmaip | Run its existing read-only `branch-review --roadmap <owning-plan> --json` before wrapup. Reconcile authored intent and unresolved branch proposals; neither a fast-forward nor cleanup proves shipped status. Keep Roadmaip optional. |
| Muriel | Evaluate the full agent/user journey: finding the correct release line, opening the needed context, recovering from divergence and finishing cleanly. A shorter command count is not measured comprehension or task success. |
| Science Agent | Audit specific research claims or citations used to justify adoption. Its citation/number checks do not certify Git state or deletion safety; those remain repository observations. |

Avoid lifecycle hooks that run heavy local tests, automatically mark roadmap
items done, retrieve history on every Bash call, or duplicate Cartographer
events. Consider opt-in repository hooks only after a repeated, measured need.
Build-cache copying was not tested; the existing main-only dependency-link rule
remains in force. Do not adopt `copy-ignored` for private configuration or
irreplaceable artifacts merely because it is convenient.

## Follow-up acceptance

Try one ordinary authorized task with this configuration and compare it with
the current Git workflow. Record exact commands, context consulted, wrong-base
attempts, recovery, original commit identity and cleanup outcome. Track elapsed
time and assistance separately. A successful fixture is sufficient to offer
the workflow; it is not evidence that agents have adopted it or work faster.

Primary references: [Worktrunk source](https://github.com/max-sixty/worktrunk/tree/v0.82.0),
[configuration](https://worktrunk.dev/config/),
[merge semantics](https://worktrunk.dev/merge/), and
[removal semantics](https://worktrunk.dev/remove/).
