---
summary: "Source-owned documentation routing, portable reader contract and connections across the tooling repositories."
read_when:
  - "Maintaining summary and read_when routes or assembling task-specific context"
  - "Integrating documentation with Cartographer, Roadmaip, Muriel or Science Agent"
---
# Documentation routing

```sh
node scripts/docs-list.mjs "JSONL rewrite locks"
node scripts/docs-list.mjs "sessionless MCP attribution" --limit 3 --json
node scripts/docs-list.mjs --check
```

Root `AGENTS.md` keeps mandatory invariants and pre-edit read triggers visible;
`CLAUDE.md` mirrors it byte-for-byte in a regular file. A parity test prevents
drift. BIGFU could not open the checked-out guide symlink, so both entry points
remain directly readable without symlink support. Detailed constraints, original failure examples and
source maps moved into eight task-specific references under `docs/agent/`.
The migration receipt records the source hashes and line-preservation check.
Historical numbers remain historical; current source and maintained owner docs
settle current behavior. Source code paths in those references are repo-relative.

The catalog reads bounded frontmatter in `docs/`. It ranks distinct query-term
coverage before repeated occurrences of a broad word, then field weights and
stable path order. Default output is eight matches, maximum thirty. It reports
omissions, malformed metadata and scoped files without routing fields. Other
directories are outside this count. An empty catalog fails validation; an
unmatched query over a valid catalog asks the reader to broaden with `rg`.

`docs/MCP.md` and `docs/SETUP.md` retain mandatory direct routes in the entry
guide and also carry catalog metadata. Experimental replay documents can declare
the same fields and enter the catalog without a second registration step.
`docs/archive/` holds superseded notes; `docs/releases/` holds tag notes for the
release workflow. Neither set is a current contract.

## Portable contract, independent repositories

The reader is a standalone snapshot of the Psychodeli pilot, generalized to
explicit repository-relative directory or Markdown-file scopes. Cartographer,
Muriel, Roadmaip and Science Agent each carry the same `scripts/doc-routing.mjs`
and `tests/doc-routing.test.mjs`. Each owns a tiny `scripts/docs-list.mjs` wrapper
selecting its actual documentation roots. They need no sibling checkout, server,
new package or shared installed runtime. Node 18+ suffices for the reader;
Cartographer's other runtime requirements still apply.

Metadata stays with its source: a one-line `summary` up to 240 characters and
one to five one-line `read_when` triggers up to 200 characters each. Existing
frontmatter survives. The intentionally small parser accepts quoted/plain
strings and string lists, never executable YAML. Configured scopes reject
traversal and symlink ancestors; directory walks do not follow symlinks.

JSON has `schema_version: 1`, `scopes`, query/coverage/omission counts, errors and
`documents`. Each document retains its relative `path`, `title`, `summary`,
`read_when`, `bytes`, matched terms and score. Consumers must resolve paths
against the queried checkout and retain its commit/worktree identity. Scores
are discovery heuristics, not correctness or importance probabilities.

Exit 0 means a valid catalog/query (including no match); exit 1 means catalog
errors; exit 2 means invalid CLI arguments. `--check --json` validates all scoped
metadata without returning document bodies. No command executes a routed file,
calls recall, appends telemetry, updates plans or modifies hook configuration.

When changing the common reader, run the shared contract fixtures and each
project's routing journeys, then deliberately update all four snapshots. Compare
reader and test SHA-256 values to detect drift. Keep wrappers and metadata local;
never make an unrelated project depend on Cartographer's running service.
Psychodeli retains its original `tools/docs-list.mjs` interface and behavior.

## Integrations that preserve the owning source

| Connection | How to use it | What it does not establish |
|---|---|---|
| Cartographer recall and evidence packs | Recover prior decisions, then use route paths to inspect current contracts. Experiment documents enter this catalog through their own metadata. | Documentation routing does not change retrieval ranking or prove a recalled claim. |
| Roadmaip | Read the authored plan and its referenced specs. Use its existing `branch-review` for committed branch variants; retain source commit and evidence receipts. | A route match or passing test cannot auto-close an item or assign a release. |
| Muriel | Route to canonical task-analysis, observation or interaction references when the task requires them. | Loading a reference does not establish human comprehension or task benefit. |
| Science Agent | Use citation checks and numeric reproduction gates for the evidence supporting a claim. Its existing `repro-audit` consumes Cartographer audit sidecars. | Valid emitted pins do not rerun the producer or certify scientific validity. |
| Context preparation | Consume versioned route JSON and read selected ranges while keeping root invariants visible. | Do not inject all documents at startup, infer absence from zero hits or create a copied knowledge store. |

The rollout validates route composition, preservation, source availability and
packaging where applicable. Authored-byte reduction is measurable. Faster or
more accurate agents require comparable real-task trials, including missed
routes and recovery, before attributing a benefit to this change.
