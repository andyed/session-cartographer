---
summary: "Cross-repo landing runbook for Roadmaip release-channels + branch-review --preflight, unifying with delivery-status before boarding Mavericks, Spinodal, and Surf Empire."
read_when:
  - "Finishing or landing roadmaip/release-channels, roadmaip/delivery-status, or branch-review --preflight"
  - "Boarding feat/train-roadmaip-preflight in mavericks or landing feat/release-channels in lavites and feat/roadmaip-status in surf-empire"
---
# Release channels & train pre-flight landing runbook (2026-12-31)

`session-cartographer/project-foundational-state-at-start` is **shipped and closed**
on `session-cartographer` `main` (`b5d016c..7ee7c34`, spec
[PROJECT_FOUNDATION.md](PROJECT_FOUNDATION.md)).

Per Andy's 2026-12-31 ruling (**Option A**), the four companion branches across
`roadmaip`, `mavericks`, `lavites` (Spinodal), and `surf-empire` are **rebased,
tested, and held clean in isolated worktrees** so `roadmaip/delivery-status`
(currently uncommitted in `~/Documents/dev/roadmaip`) and
`roadmaip/release-channels` unify onto one `.roadmaip/releases.jsonl` reader
before landing.

## Worktrees & verified branches

| Repo | Worktree | Branch | Tip (as of 2026-12-31) | Verified |
|---|---|---|---|---|
| `roadmaip` | `~/Documents/dev/worktrees/roadmaip-channels-preflight` | `feat/release-channels-preflight` | `src/channels.mjs`, `src/branch-review.mjs`, `docs/RELEASE_CHANNELS.md` | `172/173` macOS tests, `16/17` Windows `BIGFU` targeted tests, `validate --strict`, `docs-list --check`, privacy grep |
| `mavericks` | `~/Documents/dev/worktrees/mavericks-channels-preflight` | `feat/train-roadmaip-preflight` | `df290981` | `test-train-docs.sh` (`17/17`), `test-promote.sh` (`11/11`), `test-train.sh` (`26/26` incl. Case 31 pre-flight), `602`-row `.roadmaip/releases.jsonl` |
| `lavites` (Spinodal) | `~/Documents/dev/worktrees/spinodal-channels` | `feat/release-channels` | `332fdcb` | `8` channels in `roadmap.toml`, `73`-row `.roadmaip/releases.jsonl`, `roadmaip validate` & `channels` |
| `surf-empire` | `~/Documents/dev/worktrees/surf-empire-channels` | `feat/roadmaip-status` | `37a9fdea19` | `scripts/status.mjs` → `STATUS.md` (`427` items, `7` channels, drift section, `30` buoy-log entries) |

## Landing sequence

### Step 1 — Unify `delivery-status` and `release-channels` in `roadmaip`

1. Wait for (or commit) the in-progress `delivery-status` changes in
   `~/Documents/dev/roadmaip` (`src/delivery.mjs`, `tests/delivery.test.mjs`,
   `src/trailers-state.mjs`, `src/query.mjs`, `src/cli.mjs`, `src/validate.mjs`,
   `docs/SPEC.md`, `roadmap.toml`). Do **not** reset or discard that working tree.
2. Rebase `~/Documents/dev/worktrees/roadmaip-channels-preflight`
   (`feat/release-channels-preflight`) onto the `delivery-status` commit and
   unify the 4 overlapping files as specified in `roadmaip`'s
   `docs/RELEASE_CHANNELS.md`:
   - `src/trailers-state.mjs` (`deploymentRecords()`): read tracked
     `<root>/.roadmaip/releases.jsonl` first (`(row.channel === releaseTarget || row.target === releaseTarget)`
     and `(row.status || 'released') === 'released'`), then union unlanded rows
     from `<git-common-dir>/release-log.jsonl`, picking the newest dated commit.
   - `src/query.mjs` & `src/cli.mjs`: keep both `--delivery` / `--staging-branch`
     / `--release-target` and `channels` / `--channels` / `--markdown` /
     `record-release` / `branch-review --preflight`.
   - `src/validate.mjs`: keep both `KNOWN_CHANNEL_KEYS` and
     `validDeliveryReceipt`.
3. Verify in `roadmaip`:
   ```sh
   node scripts/docs-list.mjs --check && cmp -s AGENTS.md CLAUDE.md
   node src/cli.mjs validate --strict
   bigfu-run --timeout 180 npm test
   ```
4. Merge `feat/release-channels-preflight` into `~/Documents/dev/roadmaip` `main`,
   push when authorized, and remove `worktrees/roadmaip-channels-preflight`.

### Step 2 — Board `feat/train-roadmaip-preflight` on `mavericks`

- **Invariant (`gate.sh` tree-SHA receipts):** `mavericks/scripts/gate.sh` keys
  production receipts by `git rev-parse "$SRC^{tree}"`. Never push a post-staging
  `.roadmaip/releases.jsonl` commit directly onto `origin/main` ahead of a staged
  commit awaiting `promote.sh prod`. `feat/train-roadmaip-preflight` obeys this:
  - `deploy-staging.sh` writes immediate rows to `$COMMON/release-log.jsonl`.
  - `train.sh` `one_train()` runs `sync_release_ledger` *before* minting `$CSHA`,
    so `.roadmaip/releases.jsonl` is inside the gated candidate tree.
  - `promote.sh prod` appends the production row onto
    `origin/main:.roadmaip/releases.jsonl` via `git commit-tree` *after*
    production verification and deploy complete.
- Refresh `.roadmaip/releases.jsonl` from `mavericks/.git/release-log.jsonl`,
  push the branch, and board the train (do not run `gate.sh` or
  `deploy-staging.sh` by hand):
  ```sh
  cd ~/Documents/dev/worktrees/mavericks-channels-preflight
  git fetch origin && git rebase origin/main
  git push -u origin feat/train-roadmaip-preflight
  ~/Documents/dev/mavericks/scripts/train.sh ready feat/train-roadmaip-preflight
  ```

### Step 3 — Land `spinodal-channels` and `surf-empire-channels`

Once `roadmaip` `main` holds `src/channels.mjs` (and `mavericks` lands its
`[[channel]]` blocks + `.roadmaip/releases.jsonl` for `surf-empire`):

1. **Spinodal (`lavites`):** rebase `worktrees/spinodal-channels`
   (`feat/release-channels`) onto `origin/master`, fast-forward `master`, push
   when authorized, and remove `worktrees/spinodal-channels`.
2. **Surf Empire (`surf-empire`):** rebase `worktrees/surf-empire-channels`
   (`feat/roadmaip-status`) onto `origin/main`, rerun `node scripts/status.mjs`,
   fast-forward `main`, push when authorized, and remove
   `worktrees/surf-empire-channels`.
