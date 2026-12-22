# Archived notes

These files are session records, superseded specs, or abandoned proposals.
They are kept for provenance. They are not current contracts.

Find living documentation with:

```sh
node scripts/docs-list.mjs "<task words>"
```

| Archived file | Why it left `docs/` | Current owner |
|---|---|---|
| `CHANGELOG_SPEC.md` | Early Claude-centric event envelope; omitted later logs and provider fields | [LOG_SCHEMAS.md](../LOG_SCHEMAS.md) |
| `companion_explorer_spec.md` | Product pitch that still named `/explore` | [EXPLORER_SPEC.md](../EXPLORER_SPEC.md), [agent/EXPLORER.md](../agent/EXPLORER.md) |
| `MEMORY_WORKSPACE_IMPLEMENTATION_PLAN.md` | September 2026 plan; the Memory Desk shipped | [WORK_DESK.md](../WORK_DESK.md) |
| `MEMORY_WORKSPACE_DELIVERY.md` | Branch delivery log for that same work | [WORK_DESK.md](../WORK_DESK.md) |
| `SESSION_ID_ATTRIBUTION.md` | 0.5.0 hold note; `CLAUDE_CODE_SESSION_ID` is the live chain | [agent/IDENTITY_PROVIDERS.md](../agent/IDENTITY_PROVIDERS.md) |
| `query_rewrite_spec.md` | Unimplemented LLM query-expansion proposal; no inbound references | none |
| `floorplan-adapter-2026-11-14.md` | Spike discarded as a nonstarter | none |
| `HANDOFF_BIGFU_2026-11-13.md` | Machine handoff after work landed on `main` | none |
| `HANDOFF_BIGFU_2026-11-14.md` | Follow-up to the 11-13 handoff | none |
| `perf-checkin-2026-09-14.md` | Frozen output of `scripts/perf-checkin.js` | [FACTS.md](../FACTS.md), `scripts/perf-checkin.js` |
| `UI_COPY_AUDIT.md` | 2026-10-29 repeated-copy snapshot | [UI_REVIEW_GUARDS.md](../UI_REVIEW_GUARDS.md) |
| `ARCHIVAL_RECALL_2026-09-24.md` | 2026-09-24 plan and dated measurement diary | [ARCHIVAL_RECALL.md](../ARCHIVAL_RECALL.md), [SCORING.md](../SCORING.md) |

Release notes stay in `docs/releases/` because the tag workflow publishes them.
Dated interaction audits stay in `docs/` because the style guide and roadmap
still cite them as the pre-fix baseline.
