---
summary: "Explorer security, guarded file access, rendering and interaction invariants."
read_when: ["Editing Explorer routes, corpus file access, image wall or artifact rendering", "Reviewing provider badges, source provenance, UI interaction or contrast"]
---
# Explorer

Moved from the root agent guides at `b9cf26d`. Historical measurements retain
their original scope; verify current behavior in the owning source. Inline code
paths are repository-relative. This reference preserves detail; root `AGENTS.md`
keeps the mandatory invariants and read triggers visible.

- **Explorer binds to 127.0.0.1 only.** Never 0.0.0.0. Binding does not stop DNS rebinding, so every listener (the API, headless Turbo, the UI host) also refuses a non-loopback `Host`, a foreign `Origin` and `Sec-Fetch-Site: cross-site` through `explorer/server/loopback-guard.js`. `api-loopback-guard.test.js` and `turbo-loopback-guard.test.js` send a forged Host to each port. Path traversal protection on transcript endpoints. Rendered content is never parsed as HTML, with no HTML sanitizer needed: markdown is emitted as React elements, nothing uses `dangerouslySetInnerHTML`, the Memory Weather view's `innerHTML` templates are static strings, and every corpus URL that becomes an `href` (Memory Desk markdown links, `EventCard`'s event `url`) passes `safeArtifactLink` (`http(s)`, `mailto`, `#` only); a refused one renders as text. React 19 rewrites only a `javascript:` href, so it is not the guard; `event-card-links.test.js` fails if an `EventCard` href skips the allowlist. A render path that emits raw HTML must bring its own sanitizer. No browser code calls Qdrant (the API proxies it), so `start-services.sh` runs it with CORS off, because Qdrant's default reflects any `Origin`. CORS off stops a web page reading :6333, not writing to it — Qdrant 1.12.1 parses a preflight-free `text/plain` POST as JSON, so only an API key closes that, and the launcher provisions one: generated on first start into `$CARTOGRAPHER_QDRANT_STORAGE/api-key` (mode 600), written into its mode-600 config as `service.api_key`, and sent as the `api-key` header by every client through `scripts/qdrant-auth.js` or `qdrant-auth.sh`, which read that file (loopback URLs only) or `CARTOGRAPHER_QDRANT_API_KEY`. A new Qdrant client goes through one of the two, or it fails against a keyed Qdrant without erroring; `qdrant-api-key.test.js` lists every client and checks the header arrives, and `qdrant-start-services-key.test.js` sends the blind write to a launcher-started Qdrant and expects 401.
- **Never open a corpus-named file on the Explorer's main thread.** Transcripts name images anywhere on disk, and macOS privacy controls (TCC) guard `~/Downloads`, `~/Desktop`, `~/Documents`, the Photos library, cloud storage and mounted volumes. A process without a grant parks in `open(2)` until someone answers the permission prompt, which a server started by launchd or a desktop app may never show. Measured 2026-10-29: the first image wall build froze every Explorer route, with 0% CPU and the main thread in `__open`, on one PNG in `~/Downloads`. A replay from a shell passed, because the shell had the grant. `guarded-open.js` opens on workers, treats 5 s without progress as a stall, skips that protected folder for 10 minutes and finishes the rest on a fresh worker. One inspector serves every route. `/api/session/artifacts` and the image wall list what it found (a blocked image is `unavailable` with the folder named), and `/api/session/artifact`, `/api/session/document` and `/api/images/file` open on their own thread only after a worker opened the same file within 10 minutes, or answer 503. `lstat(2)` returned on the same path, so listing a document's metadata needs no guard. An open refused outright (EPERM/EACCES, which is how macOS answers once someone declines a folder's prompt) is marked `refused`, does not block the folder, and is treated like a stall from here on. A blocked or refused file with a copy at `copyPathFor()` (under `~/Library/Application Support/session-cartographer/protected-copies/`, the original's absolute path re-rooted) is answered by the copy: the result carries `openPath`, every route opens that path, and the wall's note says it is a copy. The Explorer cannot make copies, since it cannot read the originals; `scripts/copy-blocked-images.js` asks it for `stats.blockedFiles` and copies them from a process that can. `createSessionArtifactCache` refuses to start without an inspector; `inspectImage`/`inspectDocument` and the sync `discoverSessionArtifacts` export still open on the calling thread and are for workers and tests. The Memory Desk's paged reader (`/api/memory/file?action=page|search`) reads on its own long-lived worker (`memory-file-worker.js`) under a 10 s stall timeout; its evidence check (`checkReviewFile`) stays on the main thread because it opens nothing.
- **The image wall is Wunderkammer's, pinned by tag.** `explorer/package.json` depends on `github:andyed/wunderkammer#v0.5.1` (not on npm). The Explorer builds the collection document and serves the package's page; it does not fork the wall. A document the endpoint returns must pass Wunderkammer's own `validateCollection`, which `tests/unit/image-wall.test.js` and `tests/browser/image-wall.cjs` both call. Clip props must not reuse a clip field name (`source`, `kind`, `title` …), and a facet with more than 24 values is groupable only when `ui.facetOrder` lists it.
- **Every Explorer view names the agent that produced the row.** Roughly half this corpus is Codex (54,826 of 110,752 changelog events; 50,533 of 86,055 tool-use rows), and the Explorer shipped provider-blind for months while `/remember` and the Memory Desk handled both — `/api/sessions` folded the field away and no classic view read it, so a mixed corpus rendered as one agent with nothing reporting a problem. `explorer/server/sessions.js` owns the fold and attributes through `isResolved()`; `computeFacets` carries a `providers` dimension (`?fa=codex`); `AgentBadge` is the one palette, outlined rather than tinted, and measured at 8:1 on every surface it sits on. It measures 7.0–7.5:1 on the Memory Desk's selected row, so the agent appears there as plain text; the badge and selected rows are measured from computed styles in `tests/browser/memory-entry.cjs`. The classic views' type and project badges and facet pills take their hues from `explorer/src/lib/palette.js` under the same outlined rule, and the harness measures every classic ground the same way. Transcript derivation is **per-provider** — the pre-port fallback could only ever build `~/.claude/projects/<encoded>/<sid>.jsonl`, which no Codex session can match, so Codex rows silently derived nothing (7 of 28 openable in a 7-day window; 10 after the port, the other 18 genuinely absent from disk). List views use `codexSessionIndex()`, one directory walk for the whole window (3,916 files in both spellings, 23 ms); the per-transcript ladder with its `find` stays in `/api/transcript`, where the user asked for one specific session. A second copy of provider attribution exists client-side (`explorer/src/lib/provider.js`) because the Timeline groups raw events itself and the server module sits on a shebanged Node script — `tests/unit/carto-provider-coverage.test.js` asserts the two agree, which is the only thing keeping that pair honest.
- **A file review diff is bounded by the session's commits, never by HEAD.** `reviewRange()` in `explorer/server/memory.js` picks base = last commit at or before the session's first event and head = last commit within a grace of its last event, falling to the working tree only when the session is in flight or committed nothing for that file. `sessionBounds()` folds over the whole warm corpus, not the desk window, because a 90-day view and a 1-hour view must bound the same session the same way. Boundaries are commit *times*, not authorship: a session whose first act commits a previous session's leftovers inherits them, and the response says so in `range` caveats rather than hiding it. Do not "simplify" back to `git diff HEAD` — that answers "what is uncommitted", a different question the panel is not asking.
- **Explorer binds to 127.0.0.1 only.** Never 0.0.0.0. Binding does not stop DNS rebinding, so every listener (the API, headless Turbo, the UI host) also refuses a non-loopback `Host`, a foreign `Origin` and `Sec-Fetch-Site: cross-site` through `explorer/server/loopback-guard.js`; `api-loopback-guard.test.js` and `turbo-loopback-guard.test.js` send a forged Host to each port. Path traversal protection on transcript endpoints. Rendered content is never parsed as HTML, with no HTML sanitizer needed: markdown is emitted as React elements, nothing uses `dangerouslySetInnerHTML`, and every corpus URL that becomes an `href` (Memory Desk markdown links, `EventCard`'s event `url`) passes `safeArtifactLink` (`http(s)`, `mailto`, `#` only); a refused one renders as text. React 19 rewrites only a `javascript:` href, so it is not the guard; `event-card-links.test.js` fails if an `EventCard` href skips the allowlist. A render path that emits raw HTML must bring its own sanitizer. No browser code calls Qdrant (the API proxies it), so `start-services.sh` runs it with CORS off, because Qdrant's default reflects any `Origin`. CORS off stops a web page reading :6333, not writing to it — Qdrant 1.12.1 parses a preflight-free `text/plain` POST as JSON, so only an API key closes that, and the launcher provisions one: generated on first start into `$CARTOGRAPHER_QDRANT_STORAGE/api-key` (mode 600), written into its mode-600 config as `service.api_key`, and sent as the `api-key` header by every client through `scripts/qdrant-auth.js` or `qdrant-auth.sh`, which read that file (loopback URLs only) or `CARTOGRAPHER_QDRANT_API_KEY`. A new Qdrant client goes through one of the two, or it fails against a keyed Qdrant without erroring; `qdrant-api-key.test.js` lists every client and checks the header arrives, and `qdrant-start-services-key.test.js` sends the blind write to a launcher-started Qdrant and expects 401.
## Product gospel: useful summaries, never JSON dumps

User directive, 2026-10-29: “There are a slew of tools that print the session
out; our goal is to provide a more useful summary.” “If it's worth showing,
it's worth rendering.”

- The default review answers what was produced, what changed, what was found,
  and what remains unresolved. A transcript printed with nicer typography does
  not satisfy this product's purpose.
- Never display raw JSON, serialized tool envelopes, orchestration JavaScript,
  call/chunk IDs, wall-time wrappers or Promise settlement objects as session UI.
  Parse worthwhile content into documents, diffs, links, images, findings and
  actionable failures. Unsupported payloads stay out of the visible review;
  retain their original evidence for export and exact provenance.
- Source drill-down must also render meaningful content; disclosure is not a
  license to dump JSON. Routine reads/searches belong in grouped activity,
  subordinate to outputs and decisions.
- A low repeated-copy score is insufficient. Test the real task: can someone
  recover an output, understand a change, identify an unresolved issue, or
  resume the work without decoding tool plumbing?

## Session artifact presentation

Before changing interactions, read [the interaction style guide](../INTERACTION_STYLE_GUIDE.md).
The [2026-10-29 audit](../INTERACTION_AUDIT_2026-10-29.md) records the pre-fix
baseline and acceptance probes. A single-action row uses its entire header as
one native target; the icon signals that action rather than owning a tiny hit area.
Copy scores and icon dimensions do not substitute for exercising the whole task.

Session browsing should foreground what the work produced: documents created or
edited, actual commits, and available images, before the raw event log.

- Optional artifact categories render only when they contain useful evidence.
  An empty category is absent: no heading, zero count, placeholder panel, or
  sentence announcing that nothing was recorded. Loading optional categories
  must not flash empty headings. A failed explicit action may show recovery.
- Counts describe the displayed collection. Distinguish records in the current
  focus from artifacts evidenced across the full session; one timestamp does
  not establish a session duration.
- Show named content first. Use compact, recognizable glyph actions for opening
  an artifact or locating its evidence, with descriptive accessible names,
  tooltips and 44px targets. Do not repeat instructional link prose on every row.
- Preserve provenance: a referenced/read image is not proof of creation; a
  commit command is not proof of a commit. Existing sources own those facts.
- Verify absent, sparse and mixed-content states in the browser, including the
  surrounding session card and inspector. Assert that empty categories are
  absent, not merely that a populated fixture renders successfully.

- Bundle related records around the object a person is reviewing: search result
  plus subsequent fetch attempts, artifact plus its producing evidence, and
  comparison rows under shared headers. Use explicit identities/URLs and call
  links; retain errors, retries and exact source navigation. Do not infer intent.
- Run the rendered repeated-copy audit in the Explorer browser harness. Keep
  each tested page state at or below 5% excess repeated interface words. Glyphs
  remove visible-word repetition, but still require accessible names, 44px
  targets and recognizable meaning. Do not classify UI copy as source content
  or add filler to reduce the score. See [UI review guards](../UI_REVIEW_GUARDS.md)
  for the formula, exclusions and research limits.
