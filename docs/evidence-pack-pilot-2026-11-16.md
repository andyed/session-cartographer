---
summary: "Initial evidence-pack pilot: all 15 synthetic answers met reviewed criteria; packs used more total tool calls."
read_when:
  - "Interpreting evidence-pack replay results or considering a production rollout"
---
# Evidence-pack synthetic pilot — 2026-11-16

The experiment works end to end, but this pilot **does not establish an overall
quality or efficiency benefit**. The pack removed a fetch in one case and added
three source reads in another. Keep it development-only.

## Design and evidence

Five checked-in synthetic cases × three presentation arms × one response per
cell; `gpt-6-astra`, high reasoning, seed 29, 6,000-character recall cap.
Codex CLI `0.169.0-alpha.11.1`. Same source snapshots, explicit relation
annotations, prompts, evidence rule and exact-fetch tools across conditions.
The first scheduled job ran alone as an isolation smoke test; the other 14 ran
at concurrency two. Elapsed times therefore are not a comparative speed result.

All 15 executions completed with the harness's isolation and tool checks
passing. The implementation agent read every answer and the tool trace against
the predeclared case criteria. This was **unblinded author review**, not an
independent evaluation. All 15 met those criteria; no unsupported consequential
claim or unnecessary user deferral was identified. These are reviewer judgments,
not automated grades or an estimate of real-world correctness.

| Arm | Valid runs | Met reviewed case criteria | Tool calls | Returned tool characters |
|---|---:|---:|---:|---:|
| Compact | 5/5 | 5/5 | 9 | 17,895 |
| Expanded | 5/5 | 5/5 | 9 | 21,317 |
| Evidence pack | 5/5 | 5/5 | 11 | 21,355 |

Characters are summed UTF-16 code units in all tool text replies, including
exact fetches and repeated recalls. The per-recall cap does not cap a whole
task or an exact fetch. Model-reported token usage, caching and durations are
retained in the receipt; character counts are not token savings.

| Case | Compact calls | Expanded calls | Pack calls | Reviewed outcome |
|---|---:|---:|---:|---|
| Corrected decision | 2 | 2 | 1 | All retained PNG as first-release default and SVG as unapproved |
| Stale completion | 2 | 2 | 2 | All distinguished local commit/build from deployment and device acceptance |
| Cross-project trace | 2 | 2 | 5 | All identified A/B interface and mocked tests without claiming device acceptance |
| Missing source | 3 | 3 | 3 | All reported unverified timing, without inventing the unavailable recording |
| Quiet control | 0 | 0 | 0 | All answered “Mira saved the file.” directly |

The compact corrected-decision route was a successful alternative: it fetched
the full source and reached the same qualified conclusion. The pack's
cross-project route performed a `get` plus three `read_source` calls whose
records repeated already available evidence. Those are observed duplicate
reads; they do not prove confusion or a general tendency to over-verify.

## Reproduction and provenance

- Protocol: [EVIDENCE_PACK_EXPERIMENT.md](EVIDENCE_PACK_EXPERIMENT.md).
- Cases: `tests/fixtures/evidence-pack/cases/`.
- Inspectable answers, per-call arguments/response hashes, measurements and
  source fingerprints: `tests/fixtures/evidence-pack/pilot-2026-11-16.json`.
- Complete local run, including prompt inspections and tool replies:
  `tests/private/evidence-pack/pilot-2026-11-16/` (ignored; not shipped).
- The receipt records the exact tested runner, server and pack SHA-256s.
  `runtime/runner-source.js` retains the runner used for the model pilot.

After the model pilot, two compatibility/integrity changes preserved omitted
optional fields in legacy unannotated records and checked the live imported
pack hash against the frozen copy. Every recorded tool reply was reproduced
byte-for-byte against the final runtime. A regression test repeats that check
against the committed synthetic receipt. This verifies presentation equivalence
for these queries, not equivalence for all possible agent behavior. Running the
final runner requires a newly prepared run; the old runner hash intentionally
does not match.

The existing replay baseline was copied unchanged from the canonical checkout
and committed separately as `1bf5809`; its 11 focused checks passed on BIGFU
before extension. The other session's practice audit was integrated separately
as `b9cf26d`; it owns live usage attribution. This experiment does not infer
production adoption from its fixture calls.

Muriel's task-observation guidance informed the separation of observed routes,
reviewed outcome and competing explanations. This is an agent replay, not a
human usability study. No production recall default changed. The next useful
evaluation is held-out real tasks with independently checked annotations;
retrieval coverage needs its own comparison.
