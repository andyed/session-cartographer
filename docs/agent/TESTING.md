---
summary: "Fixture isolation and original test entry-point guidance."
read_when: ["Writing tests, isolating hooks from live telemetry and semantic services", "Selecting unit, packaging or Explorer browser regression checks"]
---
# Testing

Moved from the root agent guides at `b9cf26d`. Historical measurements retain
their original scope; verify current behavior in the owning source. Inline code
paths are repository-relative. This reference preserves detail; root `AGENTS.md`
keeps the mandatory invariants and read triggers visible.

## Testing
**Read [docs/TESTING.md](../TESTING.md) before writing a test here.** Every real
defect in the recall path returned a confident, well-formed, wrong answer with no
stage reporting failure, so "it didn't error" and "it returned results" are both
worthless as signals — assert on *composition* (which ladders contributed, whether
a count survives an independent scan, whether an id fetches back).
- `env -u CLAUDE_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u CODEX_SESSION_ID -u CARTOGRAPHER_SESSION_ID node --test tests/unit/*.test.js` — portable unit suite; use Node 22 to match CI and unset session variables so delta serving does not eat repeat results.
- `npm run build --prefix explorer` and `node tests/browser/memory-entry.cjs` — Explorer build and isolated headless Chromium regression; see the testing guide for dependencies.
- `bash tests/release-smoke.sh`, `bash tests/source-marketplace-smoke.sh` — packaging.
- `tests/private/` is gitignored and absent from a fresh checkout. Anything documented against it does not run for anyone who clones.
- **A fixture must prove it exercises the defect.** These bugs are absences, so a test asserting only "results came back" passes against the broken code. Add the second assertion — that in-window rows really do fall past `FUSION_DEPTH`, that the keyword and semantic ladders agree on scope.
- **Hook tests clear the trial gates.** Claude Code applies settings.json `env` to its Bash tool, so a developer running a trial has `CARTOGRAPHER_RECALL_ON_PROMPT`/`_FILE_HISTORY_ON_EDIT`/`_FOCUS_ON_START` in the suite's environment. Spread `withoutTrialGates(process.env)` (`tests/unit/helpers/trial-gates.js`) instead of `process.env`; `trial-gate-isolation.test.js` derives the gates from the hooks and fails a test file that runs one without it.
- **Pin the semantic leg off** with `process.env.CARTOGRAPHER_SEMANTIC = '0'` at the top of the file, before any import, or a live Qdrant leaks corpus ids into fixture expectations and the suite passes only where the service is down.
- **No MCP-based browser testing.** Use the checked-in headless browser harness and manual visual review; don't puppet Chrome via desktop-control MCP.

Read [docs/TESTING.md](../TESTING.md) before writing tests. Assert on result
composition and provenance, not merely successful responses.

- `env -u CLAUDE_SESSION_ID -u CLAUDE_CODE_SESSION_ID -u CODEX_SESSION_ID -u CARTOGRAPHER_SESSION_ID node --test tests/unit/*.test.js` — portable unit suite; use Node 22 to match CI.
- `npm run build --prefix explorer` and `node tests/browser/memory-entry.cjs` — Explorer build and isolated headless Chromium regression; install locked root/Explorer dependencies and Chromium first as documented in the testing guide.
- `bash tests/release-smoke.sh`, `bash tests/source-marketplace-smoke.sh` — packaging and available CLI installation checks.
- `tests/private/` is gitignored and optional, not a fresh-clone prerequisite.
