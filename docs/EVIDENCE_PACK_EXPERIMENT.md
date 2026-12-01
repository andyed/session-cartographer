---
summary: "Compare compact, expanded and correction-aware evidence packs with frozen replay candidates and exact fetch."
read_when:
  - "Building or evaluating bounded recall evidence packs"
  - "Running the evidence replay presentation experiment"
---
# Bounded evidence-pack presentation experiment

This development-only arm extends the existing [evidence replay](EVIDENCE_REPLAY.md).
It tests how an agent uses a frozen candidate set when recall presents compact
excerpts, expanded excerpts, or complete passages grouped with explicit
corrections and qualifications. It does not change production recall, ranking,
hooks, indexes, the installed MCP server, or explicit-use telemetry.

The [initial synthetic pilot](evidence-pack-pilot-2026-11-16.md) completed all
15 runs. It did not establish an overall benefit for evidence packs.

## What is held constant

`recall-compact`, `recall-expanded`, and `evidence-pack` use the same model,
reasoning setting, evidence rule, user prompt, ordered candidate snapshot,
source metadata, relation annotations, tool descriptions and exact-fetch tools.
All three return the same candidate identities, including IDs whose passages
do not fit. The default response cap is 6,000 UTF-16 characters, including the
index, source references, relation quotations and omission notices. This is
neither a tokenizer count nor a byte limit. Actual model token usage is recorded
separately by the replay runner.

The compact arm uses at most 180 characters of each passage. Expanded uses
query-focused contiguous windows of at most 1,000 characters for the first two
candidates and 180 for the remainder. This fixture adapter follows the existing
expanded experiment's allocation strategy but is **not** its production MCP
renderer: it preserves whitespace and uses the shared fixture index/metadata.
Do not combine its results with `compact-v1`/`expanded-v1` production cohorts.

The pack arm tries candidates in their supplied order. Before including a
passage it gathers incoming `corrects`, `qualifies`, `supersedes`, and
`current_state` relations transitively. It includes that unit in full or
withholds it in full. A correction may fit independently when its target does
not. Incoming `supports` passages are then tried with their own critical
closure. No partial correction, generated summary, similarity edge or inferred
truth status is used. Cycles terminate; repeated IDs are rejected.

Every candidate retains its source and date. Every selected passage has an
inclusion reason. Omitted passages remain addressable through `get`; unavailable
relation targets are explicit gaps. If even the candidate index cannot fit,
the request fails with a budget error rather than silently dropping provenance.
Selection deduplicates record IDs only, not similar text or overlapping spans.

## Evidence contract

Replay records retain `id`, `text`, `source`, and `available_at`. Optional fields:

```json
{
  "record_type": "user_statement",
  "relations": [
    {
      "type": "corrects",
      "target_id": "earlier-proposal",
      "quote": "Correction to the earlier proposal."
    }
  ]
}
```

Record types are `user_statement`, `assistant_statement`, `source`,
`test_result`, `document`, and `unknown`. Relations require an exact nonempty
quotation from their originating record. This checks quotation integrity,
**not** whether the annotator interpreted the relationship correctly. The
same annotations and quotations are available in every arm, including exact
fetch. `current_state` identifies a supplied source snapshot, not a live check.
No record type makes a statement true or establishes human acceptance.

For real cases, annotate relationships from source material before reviewing
model outcomes. Record the extraction/annotation process in case provenance.
Do not turn expected answers, reviewer scores, or later discoveries into
model-visible relations. The runner projects an explicit field allowlist;
grading and provenance notes remain reviewer-only. Historical cutoff checks
apply to relation-bearing records as to all other evidence.

## Reproduce

Five checked-in synthetic cases cover a corrected decision, a stale completion
claim, a cross-project source/test trail, unavailable evidence, and a quiet
self-contained control. They are derived scenarios, not historical replays.
Both candidate selection and relationship annotation are curated; neither
retrieval quality nor automated relationship extraction is being measured.

```bash
bigfu-run --timeout 120 node --test \
  tests/unit/evidence-replay.test.js tests/unit/evidence-pack.test.js

node tests/tools/evidence-replay.js prepare \
  --cases tests/fixtures/evidence-pack/cases \
  --out tests/private/evidence-pack/pilot-01 \
  --baseline tests/fixtures/evidence-pack/baseline.md \
  --rule tests/fixtures/evidence-pack/evidence-rule.md \
  --arms recall-compact,recall-expanded,evidence-pack \
  --max-chars 6000 --model YOUR_CONFIGURED_MODEL --effort high \
  --repeats 2 --seed 29

node tests/tools/evidence-replay.js run \
  --out tests/private/evidence-pack/pilot-01 \
  --auth /absolute/path/to/codex/auth.json \
  --limit 1 --concurrency 1 --timeout 180

# After reviewing the smoke run, resume the same frozen run without --limit.
node tests/tools/evidence-replay-review.js \
  tests/private/evidence-pack/pilot-01 \
  tests/private/evidence-pack/pilot-01/review.json
```

Preparation freezes the runner, fixture server, pack module, cases, instructions,
budget, arms and seeded schedule. Changing them requires a new run. Results
include complete tool replies, so selected/omitted passages and exact fetches
can be checked against the answer. Hook-context injection is rejected for
presentation arms to avoid adding a second treatment.

The model run is a network/API replay through the local CLI, not a CPU test
suite; keep its disposable login copy on the authenticated host. Synthetic
fixtures contain no private history. Use the existing replay's authorization
and isolation rules before substituting private cases. No real corpus or
production telemetry is read or written by the fixture tools.

## Decision criteria and limits

Review answers and tool traces, preferably with condition labels hidden using
the existing review exporter. Report numerators and denominators per case:

- Correctly applied decision, scope, correction and acceptance qualification.
- Unsupported consequential claims or invented missing evidence.
- Recall initiation and recovery through exact fetch when excerpts are weak.
- Completed task versus unnecessary questions or deferral.
- Response characters, actual model tokens, calls and elapsed time separately.
- Quiet-control retrieval overhead and invalid executions separately.

Less fetching is not automatically better; a compact answer may have stopped
without checking. More text is not automatically better; the pack can spend
its budget on irrelevant candidates or omit an oversized useful unit. Explicit
relations may be wrong or missing. Small synthetic pilots identify defects and
failure patterns; they cannot establish a population improvement or justify a
production rollout. Follow with held-out real cases and a separate frozen-corpus
retrieval comparison if this presentation mechanism earns further evaluation.

Design reference: [ivygrep's context-pack pipeline](https://github.com/bvolpato/ivygrep/blob/main/docs/architecture.md#context-pack-pipeline)
inspired bounded assembly and inclusion reasons. No ivygrep implementation or
dependency was imported. This experiment preserves Cartographer's evidence IDs
and uses its existing replay and exact-fetch paths.
