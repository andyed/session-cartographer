---
summary: "Cross-provider recall assessment measured on the maintainer corpus."
read_when:
  - "Reading current cross-provider recall measurements"
---
# Assessment: cross-provider recall

*Measured 2026-12-09 on the maintainer's corpus: 369,082 events across Claude
Code, Codex, Antigravity and Hermes. Rerun any number here with the command
beside it.*

## What works

Any of the three coding agents can recall the work of the other two. Every
direction appears in explicit result use, where an agent marks a recalled
record as having informed its answer:

| Recalled by ↓ / work by → | Claude | Codex | Antigravity |
|---|---:|---:|---:|
| **Claude** | 284 | 119 | 16 |
| **Codex** | 570 | 398 | 38 |
| **Antigravity** | 104 | 32 | 30 |

Of the 1,630 explicit uses where both sides have a known provider (Hermes
included), 910 (56%) recall another provider's work. Antigravity joined on
2026-11-25; all four of its cross directions were in use within two days.

This is the product: one passive memory plane under competing agent CLIs.
Claude auto-memory and Codex memories are both siloed by provider and by
project; Cartographer is the only layer in the surveyed landscape
([landscape-survey.md](landscape-survey.md), July 2026) that captures every provider
passively into one ranked index.

## How the corpus is fed

| Provider | Live capture | Catch-up | Last 30 days |
|---|---|---|---:|
| Claude | Plugin hooks (SessionStart through SessionEnd) | `retro-index.sh` | 45,879 events |
| Codex | Plugin hooks, including `Stop` and `apply_patch` | `catch-up-transcripts.sh` on SessionStart | 25,665 |
| Antigravity | Hooks through `antigravity-hook-bridge.cjs` | `catch-up-transcripts.sh --provider antigravity` | 9,634 |
| Hermes | Ledger and molt feed wrapper | — | 112 |

Every event carries `provider`, and provider is provenance, never a partition:
all providers share the logs, the Qdrant collection, the scoring and the
Explorer. Adapters stop raw transcript formats at the boundary
([PROVIDERS.md](PROVIDERS.md)).

Counts: `node scripts/cartographer-facts.js --verb census --since 30d`.

## Speed

| Path | Wall clock per `/remember` |
|---|---:|
| Turbo (warm shared service) | 0.43–0.58 s |
| Portable CLI (`--no-turbo`) | 31–35 s |

Turbo keeps the index resident in one service shared by every provider and
starts on demand ([TURBO_MODE_SPEC.md](TURBO_MODE_SPEC.md)). The portable path
re-reads the logs on every query; at this corpus size it is a fallback, not a
daily path. Stage-level numbers come from `node scripts/perf-checkin.js`; the
2026-09-14 snapshot is in [archive/perf-checkin-2026-09-14.md](archive/perf-checkin-2026-09-14.md).

## Recall quality

Every search and every result use share a `call_id`, so a use is credited to
the search that served it ([SCORING.md](SCORING.md)). Across 780 attributed
`/remember` calls:

- 31.9% of calls lead to an explicit use; first-use MRR is 0.149.
- With the semantic leg available, first-access MRR is 0.182.
- 65.6% of calls lead to no recorded access at all.

Report: `node scripts/hit-rate-report.js`. The matrix above comes from the same
access ledger, joined to each used event's `provider`.

## Where it falls short

- **Most recalls still miss.** Two of three calls end without a result opened.
  The [live precision pass](../roadmap.toml) works from explicit-use evidence to
  find which queries fail and why.
- **Old work ranks too low.** Recency weighting buries archival records that
  are still the right answer ([ARCHIVAL_RECALL.md](ARCHIVAL_RECALL.md)).
- **No Turbo means slow recall.** A machine without the warm service waits
  half a minute per query.
- **Unattributed projects.** Sessions opened at the workspace root file under
  `dev` (14,020 events in the last 30 days) unless their tool calls name a
  repository.

## Next

1. Precision pass on live misses, then ranking changes judged against the
   explicit-use record rather than the synthetic truth set alone.
2. Archival recall: an age curve measured from use, then a ranking change gated
   on it.
3. Gardener: a periodic reconciliation pass that checks coverage across
   providers instead of trusting each hook to have fired.
