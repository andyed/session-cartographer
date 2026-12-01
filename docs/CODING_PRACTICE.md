---
summary: "Audit recall opportunities, route documentation by task, and finish worktrees with existing tool ownership intact."
read_when:
  - "Evaluating agent use of Cartographer or context-loading changes"
  - "Connecting Cartographer, Roadmaip, Muriel, Science Agent and worktree tooling"
---
# Coding-practice integration

This implementation connects existing tools through inspectable files and
read-only commands. It does not install another memory store, planning engine,
startup search or Bash hook. Maintainer diagnostics live in the source checkout;
they are not new MCP endpoints or plugin runtime requirements.

## Recall: measure the evidence we actually have

`scripts/recall-practice-audit.js` uses `buildRecallIndex` from
`scripts/recall-join.js`. With `--transcripts`, it also uses the existing Codex
rollout evidence reader. Sessionless MCP attribution was implemented before
this audit; see [its contract](MCP_CALL_ATTRIBUTION.md). Raw logs remain unchanged.

```sh
node scripts/recall-practice-audit.js \
  --since 2026-11-10T01:30:00Z --until 2026-11-17T01:30:00Z --transcripts

node scripts/recall-practice-audit.js --days 7 --transcripts --json > /tmp/recall-audit.json
```

The interval includes its start and excludes its end. Calls and marks are both
bounded; a later fetch/use cannot improve a frozen earlier window. Default
purposes are `remember`, `mcp` and legacy `focus`. Prompt-cue and feed activity
are separate from agent recall. No session is inferred from query text or a
quoted call id. Recorded and transcript-derived results remain distinct.

The report includes:

- Provider call counts, empty calls and recorded/derived/unresolved sessions.
- Recorded and transcript-derived result fetches and use marks, deduplicated
  within each call. These are not counts of distinct knowledge across calls.
- Exact-byte SHA-256 receipts for each log, malformed records and invalid times;
  missing required logs fail with exit 2. The optional prompt log reports missing
  coverage. Sources are read separately, not as an atomic multi-file snapshot.
- Rollout file versions and unreadable paths. Attribution reflects transcripts
  available when the audit ran, which can change after the measured interval.
- A reproducible hash-ordered sample within provider/recall strata. `--sample 3`
  means three sessions per stratum, not three total; `--seed` fixes its order.

The prompt-hook cohort is a convenience sample. It includes resumed sessions,
probes, automations and potentially missing transcripts. Neither its denominator
nor raw call volume measures recall opportunities or successful application.
Unattributed calls and missing transcripts remain coverage gaps.

### Review task episodes, not just sessions

For each selected session, inspect a bounded task episode and its complete
relevant evidence. Record its prompt, what prior context was needed, whether
that context was already supplied, actual recall/fetch calls, the resulting
work, corrections and outcome. A session can contain several unrelated episodes.
Retain probes, missing records, resumes and uncertain cases as explicit exclusions
or unknowns; do not silently replace them with easier positive examples.

`--reviews <file>` accepts this annotation packet:

```json
{
  "window": {"since":"2026-11-10T01:30:00.000Z","until":"2026-11-17T01:30:00.000Z"},
  "reviews": [{
    "provider":"codex", "session_id":"a sampled session id",
    "episode":"turn or bounded task identifier", "reviewer":"reviewer identity",
    "opportunity":"yes", "initiation":"user", "application":"unverified",
    "evidence":["transcript path:line", "owning source or output receipt"],
    "rationale":"The user explicitly requested history; application still needs checking."
  }]
}
```

Allowed opportunity values are `yes`, `no`, `unclear`; initiation is `agent`,
`user`, `none`, `unclear`; application is `correct`, `incorrect`, `unverified`,
`not-applicable`. A correct application requires an identified initiating actor.
The command validates window, sampled identity, unique episode, enums and evidence
locators. Locators and judgments remain reviewer attestations, not automated
proof. It reports reviewed opportunities and independent/prompted correct
applications separately. It never extrapolates a population adoption percentage.

Muriel's task-observation method informs this distinction: events establish an
observed route, while context and output inspection support an interpretation
of task success. This is an evaluation design, not a measured human benefit.
Use the installed Muriel task-analysis/observation references when designing
a comparison; don't invoke its visual workflow for a backend-only change.

### Reproduce the recorded baseline before interpreting a change

Save a reviewed fixed-window JSON report as a baseline. On a later run, use
the same explicit timestamps and `--baseline /absolute/path/baseline.json`.
The audit refuses changed windows, schemas, purposes, provider sets or any of
eight recorded metrics per provider. It aborts before printing new results
when a pinned value changes. Derived metrics may change as evidence improves;
they are deliberately outside this gate.

The emitted `gate` is compatible with Science Agent's existing reproduction
auditor. Save JSON output as `summary.json`, then run:

```sh
node /path/to/science-agent/cli.js repro-audit /path/to/audit-output --require-gate --json
```

Science Agent checks the gate and its source pins. It does not rerun the audit
or certify the original baseline's correctness. Independently check the initial
baseline, preserve its sources, and use fixtures with known composition.
Do not redirect over the baseline itself. A rolling `--days` report is useful
for inspection but cannot reproduce an earlier fixed window.

## Documentation: mandatory invariants plus task routes

The Psychodeli pilot keeps universal constraints in its `CLAUDE.md`, retains
`AGENTS.md` as the same symlink, and preserves detailed guidance in four
`docs/agent/` references. `tools/docs-list.mjs` reads `summary` and `read_when`
beside the owning document and emits a bounded list or JSON. It reports the
documents outside its curated coverage. No hit means broaden the search,
not that documentation is absent.

This borrows the documentation-discovery pattern from
[agent-scripts](https://github.com/steipete/agent-scripts), and the filesystem
context/evaluation framing from
[Context Engineering skills](https://github.com/muratcankoylan/Agent-Skills-for-Context-Engineering).
The implementation is local and dependency-free; those repositories' instructions
are not imported as workspace policy.

An adapter can consume the JSON route records without copying document bodies.
Keep the document path, summary, triggers and byte size together. Resolve source
against the actual worktree; a dated codebase map cannot establish current line
locations. Keep mandatory edit constraints visible even when the detail is routed.

The demonstrated reduction is authored bytes, not measured model tokens,
latency or agent correctness. For adoption, compare equivalent fresh tasks with
and without routing: correct owner found, required invariant retained, conflicting
history resolved, implementation verified and recovery after a failed first search.
Record actual retrieved bytes and task outcomes; do not reward a shorter prompt
that omits necessary evidence.

## Worktrees: explicit lifecycle evidence

See [Worktrunk pilot](WORKTRUNK_PILOT.md) for the exercised configuration,
fixture receipts and `scripts/worktree-review.mjs`. Worktrunk can create/navigate
trees using the central path convention. Its permissive removal and rewriting
defaults require the supplied conservative configuration and an explicit release
target. The reviewer is read-only, and a candidate is not task-completion proof.

## Tool ownership and opportunities

| Task | Existing owner and connection |
| --- | --- |
| Recover a prior decision, failed approach or technical detail | Cartographer recall → get → verify current source → mark_used for evidence actually used |
| Find current subsystem instructions | Source-owned documentation routes, then bounded source reads and ordinary symbol/file search |
| Determine authored scope, release placement and dependencies | Roadmaip's owning roadmap; its read-only `branch-review --roadmap <path> --json` exposes committed local branch proposals |
| Explain agent workflow friction and design a useful comparison | Muriel task methods, knowledge requirements, recovery and outcome review |
| Verify scientific citations or numerical reproduction | Science Agent's citation tools or `repro-audit`, with their stated scope |
| Create/navigate a task tree | Optional Worktrunk configuration; canonical Git history owns ancestry |
| Finish a task | Required tests, scoped commit, plan reconciliation, Cartographer wrapup, then landed/clean task-tree removal |

Roadmaip remains independent. Its JSON is an export; its TOML is authored intent.
Neither a passing audit, Git merge nor deleted worktree means an item shipped.
Reconcile evidence into the owning plan at wrapup, preserving open criteria and
branch provenance. Do not resurrect the older Cartographer work-ledger proposal
as a second tracker.

Useful next integrations are a route-list reader in context assembly, episode
review alongside the existing Recall view, and branch-review plus worktree-review
receipts in session wrapup. Each should consume these owners' outputs, retain
version/source provenance, and be introduced through an evaluated task. Automatic
startup loading, hook-driven completion and a global Worktrunk rollout are not
part of this implementation.
