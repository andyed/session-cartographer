> Historical note. Moved from `docs/` on 2026-12-21. Current contracts live in the owning docs named by `docs/archive/README.md`.

# Floorplan recent-work adapter — spike and verdict (2026-11-14)

**Verdict: a nonstarter for this workspace.** Floorplan is built around one project.
The adapter worked, but the map it feeds cannot represent how these repos relate. The
spike was deleted; this note keeps what it taught.

## What Floorplan is

[haydenschmitty/floorplan](https://github.com/haydenschmitty/floorplan) (MIT, v0.8, a
Claude Code + Codex plugin, ~4.3k stars three weeks after its first commit). Dependency-free
Node scripts scan a codebase (imports, endpoints, outgoing requests, request→endpoint
matches) and lay out an ELK map; the agent writes `architecture.json` (the parts) and a
plain-English description of every file. A local server adds an Ask bar that runs
`claude -p` / `codex exec` read-only.

Its **Recent work** layer is where it meets this project. `recent.mjs` lists git facts
(changed since the last map, uncommitted files, recent commits, each matched to its card).
The *why* — "You asked: …" and a note per card — comes only from the running agent's memory
of the current conversation. A fresh session, an unattended run (`workflow.json`'s
`recent_work` job says outright there is "no conversation to go on"), or work spread
across sessions gets bare commits.

## What the spike did

`scripts/floorplan-recent.js` (branch `spike/floorplan-recent`, never committed, deleted)
wrote Floorplan's `recent-work.json` from the corpus:

1. Stream `changelog.jsonl` for `tool_file_edit` and `git_commit`, scoped by project, so
   edits in any worktree of the repo count.
2. Map each candidate path to a card on the map; a path that is not a card is dropped.
3. Read each session's transcript through `normalizeEvidenceEntries` (Claude and Codex,
   `.zst` included) and tie each edit to the last human prompt before it.
4. One task per session: the prompt behind the most edits as the request, the session's
   commit subjects on the cards they touched.

Test: a scratch clone of mindbendingpixels-www with a minimal hand-written architecture.
8 sessions (Claude and Codex) across ~10 worktrees, 23 cards, 1.3 s over a 170 MB log;
Floorplan's build accepted every ref and the viewer showed request and note per card.
Floorplan's own `recent.mjs` on the same map listed commits on the mapped branch and no
requests.

## Lessons for carto

- **Edits go missing from the log; commits do not.** Session `de92cb87` committed
  `c483c96` (the Spinodal essay) with no `tool_file_edit` row for the file it changed.
  The adapter had to count a commit's files as edited. Anything that answers "which files
  did this session touch" from edit rows alone (digests, standup contention) undercounts
  the same way. Cause, confirmed by replay (investigation `evt-7gf58c4ayvda`): the
  essay was written by `p='…/index.html'` … `open(p,'w')` in a Python heredoc whose
  CSS held `.strip-wrap > .events {`. The hook's write harvest read that `>` as a
  redirect to `.events`, which passes `filter_paths`, so the `open(var,'w')` fallback
  never ran. In the week to 2026-11-14, 141 of 435 such Claude commands lost a target
  this way or because any explicit target suppressed the fallback. Fixed in
  121903e on `fix/hook-write-harvest`.
- **A known file set is the best resolver for the bash-path noise.** Keeping only paths
  that are cards on the map dropped every `errors.push`-style candidate without a
  heuristic. `git ls-files` of the target repo would do the same job anywhere
  (`edit-paths.js` resolvers).
- **A session is not a task.** "The prompt behind the most edits" picked a mid-course
  correction or an aside about as often as the real request, and session titles drift in
  long sessions (one titled for an audio experiment committed the essay). The commit is
  the better unit: request = the person's prompts since the previous commit.
- **Prompt text needs cleaning before it is shown as "You asked".** Pasted blocks, the
  app's `[Image: …]` captions, and short replies ("Yes, wire it") that only make sense
  with the prompt before them all showed up.
- **Verbatim prompts leave with the artifact.** Floorplan's
  `serve.mjs --export --include recent` would put them in a shared HTML copy.

## Why it does not fit here

- **Several projects means sibling repos linked by web requests.** Cross-repo links come
  from matching request URLs to endpoints. Here repos connect by deploy:
  mindbendingpixels-www's `spinodal/app` is a build of lavites and `protoplasm/app` a
  build of liquid-light-warp. Floorplan maps those bundles as source (cards named after
  hashed asset files), and the link exists only in commit subjects
  ("promote Spinodal app to lavites 8adf727"), which it never reads.
- **Worktrees are dropped.** `discover()` skips a linked worktree when its main checkout
  is in the mapped folder, and worktrees outside it (`dev/worktrees/*`,
  `~/.codex/worktrees`) are never seen. Most in-flight work lives there.
- **Scale.** Mapping the workspace means one map of `~/Documents/dev`: hundreds of repos
  against its own guidance of 3–9 top-level parts.

## Potential, not pursued

- **A recent-work provider for Floorplan users with one repo.** The adapter fits
  `workflow.json`'s unattended `recent_work` job, which has no conversation to draw on.
  It would be an upstream offer, not something this workspace uses.
- **Deploy edges.** Carto could add source repos as outside parts with "deploys into"
  connections built from deploy commit subjects; `architecture.json` accepts explicit
  edges. That fixes one of the three gaps above, not the other two.
- **For carto's own work map:** "what changed, and what the person asked for" per commit
  is a view carto can draw across repos and worktrees without Floorplan, and the
  edit→prompt join above is the piece it needs.
