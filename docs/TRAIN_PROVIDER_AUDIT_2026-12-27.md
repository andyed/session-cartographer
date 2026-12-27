# Train and provider audit · 27 December 2026

The audit split train state, Grok and Antigravity into independent reviews.
This is the repository copy of the findings from the local audit, repair and
live verification receipts. Session content and machine-specific links stay local.

## Train

Cartographer 60012db reconciles the release log with staging and keeps each
gate's progress on its own commit. Mavericks e24b5dd6 preserves the rider's
session ID and clears inherited identity in the detached conductor. That change
landed via the release-owner train in d563d3d4. The public staging manifest and
the rendered train page agreed at desktop and phone widths. The page showed
b2a4bb83 running while d563d3d4 waited. The latter passed at 09:10 UTC.
The check covered staging and gate state. It did not promote production.

## History and retrieval

Cartographer de2b12f and eef9cc7 repaired capture, prompt extraction,
source selection, catch-up and transcript reopening. The installed plugin
copies matched build 9f6fa7888f4f of 0.11.3. Turbo reported a compatible
runtime and live index after restart.

| Source | Sessions with turns | Verified event IDs |
| --- | ---: | ---: |
| Grok via Cursor | 33 | 306 |
| Antigravity transcripts | 105 | 1,441 |
| Antigravity SQLite only | 100 | 233 |

The check regenerated IDs from local sources and compared provider, session,
project and locator. One older Antigravity record held a seven-character
prefix. A same-ID upsert restored the full summary. Exact lookup returned
two samples per source. Explorer opened five sessions per source. Flow Map
returned actions on file-backed samples and the expected file requirement
on SQLite-only samples. Fresh-client capture and message delivery remain open.

## Verification limits

The focused Windows run passed 170 tests. A wider comparison retained 41
baseline failures. Two new metadata tests stopped at the missing jq prerequisite
on Windows and passed isolated Mac probes. Codex reported 16 modified hooks
awaiting approval after installation. The wrapup prompt reader also missed
Codex user messages stored only as response items. Direct transcript inspection
recovered the requests for this handoff.
