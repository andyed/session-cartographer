> Historical note. Moved from `docs/` on 2026-12-21. Current contracts live in the owning docs named by `docs/archive/README.md`.

# Memory focus workspace

The Memory work desk and the existing Concurrent, Sessions, and Event Feed views now use one exact time-window contract. Work is on `codex/memory-focus-window`, isolated from the installed Explorer.

## Delivery state — 2026-09-19

- `2bd468b` implements the shared workspace; `0c7b6aa` repairs pointer gestures and moves Memory view navigation beside its content.
- Implementation and runtime mirror are committed. The preview is running at [Memory](http://127.0.0.1:2537/memory) and [Concurrent](http://127.0.0.1:2537/?view=concurrent), from `/private/tmp/carto-focus-window` with its isolated API on port 2536.
- The canonical checkout on `feat/carto-codex-port` now contains the implementation via a fast-forward merge. Its original `docs/archive/MEMORY_WORKSPACE_IMPLEMENTATION_PLAN.md` was preserved byte-for-byte at the same path; it remains a local difference because the incoming tracked copy added a delivery-note link. An exact backup is in the preview runtime directory. No push or installed-plugin refresh was performed. Version remains 0.7.7.
- The normal production build is restored after demo verification. Automated and rendered checks establish the tested mechanics; they do not establish human usability acceptance.

## Interaction

The default desk concentrates on Tasks and Files. Selecting a result opens the shared evidence inspector; on narrow screens the inspector becomes the single pane. Escape returns one level and restores the originating control and scroll position.

Time is a selectable interval. Memory has a compact density strip; Concurrent retains its vertical, latest-at-top timeline, with Through at the top, From at the bottom, and a movable band. Keyboard adjustments and pointer gestures share the same range arithmetic. Dates can also be entered exactly.

The compact range selector opens an inline editor. Presets, Done, Cancel, Escape, and outside click dismiss it. Draft dates stay intact across source refreshes. Setting a return point lives inside this editor; the saved interval appears as a dated return marker. Clicking the marker restores its exact interval and filters. Since return point uses the saved right endpoint as an open lower bound. There is no always-visible Save/Return/Undo command row.

File results name the contributing tasks. Changes display the actual session commit range; Current file explicitly describes current workspace state. Missing diffs remain an unavailable Changes view rather than silently becoming a file preview. Markdown preview/source and split/unified changes reuse the existing renderers and security checks.

Tasks, Files, and Activity share navigation directly above the view they switch. Field, Wake, and Compare remain within Activity. Search retains its existing distribution view. A dedicated `/timeline` route preserves query/project filters without accidentally opening Search; `/?view=concurrent` remains supported.

## Evidence and state

- Closed exact intervals include both endpoints. Catch-up excludes the saved endpoint.
- Query and evidence filters qualify tasks using the complete evidence index, before the 60-note display preview.
- Project/provider/time filter records; matching tasks retain all their records within that scope.
- File edits and token samples are clipped to the interval. Anonymous records remain visible in Event Feed and explicit unattributed Sessions groups.
- Saved intervals are browser-local and namespaced by corpus/source. Reading old return points does not write or silently replace them.
- One completed gesture adds one history entry; cancellation adds none. Slow query typing is one history transaction until Enter or blur.
- Result pages render at most 60 rows. Concurrent caps context at 200 tasks and labels that limit.
- Source metadata distinguishes loaded records, observed dates, and unknown historical coverage. Windows wider than 90 days get an explicit recovery state.
- Live polling is ten seconds; fixed views poll every thirty seconds. Timeline requests only the context response shape, avoiding a duplicated full payload.
- Timeline framing changes only the visible span. The loaded source covers the union of the viewport and selected interval, so a one-day view cannot silently narrow a seven-day selection.

## Initial implementation validation (`2bd468b`)

- Node 22.23.2 unit suite at the initial implementation: 487 passed, zero failures (40.2 seconds). This full suite was not rerun for the later pointer repair; its focused and browser checks are recorded below.
- Live rendered checks at 1440×1000 and 390×844: task/file drill-down, both Escape returns, Timeline inspector, and no page errors.
- Inline range editor: save/return marker, Done, Cancel, Escape, outside click, normal document flow, and 390px control bounds passed.
- Final static demo build and browser journey passed: 7 sessions, 5 groups, exact fixed fixture, saved interval reload, Memory/Timeline handoff, Field/Compare, outside-fixture coverage, and no escaped API calls. The normal production build was restored afterward.
- Viewport regression: a seven-day focus retained its complete request coverage and focused count when the visible timeline changed to one day (chart height changed from over 3000px to about 480px).
- Source-marketplace and release archive smoke checks passed at unchanged version 0.7.7, including temporary CLI-managed plugin installations.
- Development browser journeys passed in both `memory-entry.cjs` and `focus-workspace.cjs`, including retained chart behavior, artifact security, exact boundaries, source refresh, and navigation. The normal production build passed (97 modules).
- Both complete browser journeys also passed against the normal production build. Coverage includes the observed 30-second draft-preservation poll, keyboard commit/cancel, two Escape returns, shared-file contributors, legacy root links, same-time anonymous records, and 390px/1440px layout bounds. The exact-focus built-preview journey is included in CI.

Performance observations are local measurements, not cold-start or human usability claims. In Chromium 145.0.7632.6 at 1440×1000, five fresh pages against an already-warm live backend showed first results median 262ms / p95 464ms and filter repaint median 29ms / p95 45ms. Filtering made zero API requests; those runs rendered 16 task rows and recorded no long tasks.

For a seven-day sample with 105 tasks and 10,829 evidence records, the context-only response reduced serialized data from 25,693,076 to 12,670,771 bytes (50.68%). Gzip sizing was measured offline: 3,205,255 to 1,582,069 bytes; this is not a claim that every local host sends compressed responses. Projection p95 was 16.86ms over 200 warmed iterations in Node 26.8.2. Larger corpora still warrant measurement before widening the 90-day limit.

## Preview and implementation

- Preview: http://127.0.0.1:2537/memory and http://127.0.0.1:2537/?view=concurrent
- Worktree: `/private/tmp/carto-focus-window`
- Preview runtime and captured evidence: `/private/tmp/carto-focus-window-runtime`
- Existing installed service on port 2527 remains unchanged.
- Entry points: `WorkingMemory.jsx`, `Timeline.jsx`, `ConcurrentTimeline.jsx`, `FocusToolbar.jsx`, `MemoryInspector.jsx`, `useFocusWorkspace.js`.
- Shared semantics: `explorer/shared/focus.js` and `activity-scope.js`.
- Harnesses: `focus-workspace.cjs`, `memory-entry.cjs`, and `demo-memory.cjs`.

Muriel delta: the focus interval joins the existing timeline grammar; task/file evidence is primary and exploratory charts are secondary. The final range control replaces the command row with an inline editor and dated return marker. Rendered checks and behavioral tests establish those mechanics; faster human catch-up remains for user evaluation. No new jury ranking is claimed for this implementation pass.

## Pointer and navigation repair

The first delivery missed a real pointer defect. Pixel positions produced fractional milliseconds, while shared range validation required integer milliseconds. Keyboard checks and integer-friendly geometry fixtures passed without exercising this failure. The center control also advertised movement when the selected range already filled the entire visible interval, and repeated the date over the histogram.

Pointer coordinates now round to the timestamp contract at the geometry boundary. Dragging across the strip selects a range; its edges resize it; a narrowed selection can move within the visible bounds. Full-width selections do not expose a no-op pan control. Preview begins on pointer-down, freezing the gesture's source and bounds. The toolbar carries the single date label, and the activity histogram remains visible through the transparent selection.

Muriel synthesis: use the existing interval as the direct manipulation target, keep the date in one place, and place Tasks / Files / Activity beside the content they change. This bounded repair uses the canonical workspace route and gesture state. The decisive proof is actual pointer input and rendered geometry, because keyboard success did not establish pointer behavior.

Muriel delta: thin range grips retain 44-pixel targets; the narrowed range becomes the move target; view navigation stays at the same vertical position when Activity opens. Live 1440- and 390-pixel checks verified selection, local navigation, target bounds, and absence of horizontal overflow. The regression harness now covers native mouse selection, both horizontal edges, panning, Escape, capture loss, and the inverted vertical edge; explicit pointer cancellation is the one synthesized lifecycle event.

Repair validation: 22 focused Node 22 unit checks passed; the fast pointer journey passed; the normal production build and both complete built-preview journeys (Memory entry and exact-focus workspace) passed. Source-marketplace smoke verified the runtime mirror at unchanged version 0.7.7. Activity duration labels use the existing duration formatter, so an arbitrary selection reads `11h 31m` rather than fractional hours. Final desktop and narrow screenshots are `refined-memory-{1440,390}.png` and `refined-activity-{1440,390}.png` in the preview runtime directory.

The repaired static demo build and browser journey also passed under Node 22 (7 sessions, 5 groups, edit/commit/event axes). The normal production build was restored afterward.

## Resume and open decisions

Development can resume from the canonical Cartographer checkout on `feat/carto-codex-port`; the isolated worktree still hosts the preview. The task's original starting directory is unrelated to the implementation. The session digest attributes the task to that starting directory and leaves file paths unresolved; Git and the preview listener identify the actual Cartographer implementation. Correcting hook/digest project attribution is separate follow-up work.

The user rejected the permanent Save / Return / Undo row, repeated date labels, dead-looking controls, and navigation detached from its view. Preserve the compact range editor, single date label, direct range manipulation, and local Tasks / Files / Activity navigation when continuing.

The return point remains an explicit browser-local bookmark. Automatically remembering the last window is still an open product decision. Integration into the canonical checkout is complete; updating the installed plugin remains pending. The current preview remains available for evaluation. Warm local performance measurements do not establish cold-start behavior or larger-corpus performance beyond the current 90-day limit.

The preview process metadata and logs live in `/private/tmp/carto-focus-window-runtime`. Keep the worktree and that runtime directory while the preview is in use; they are temporary filesystem paths, while the commits remain in the repository's Git history. If a restart becomes necessary, inspect `preview.json` and listener ownership first; `restart.py` manages only this isolated 2536/2537 preview. It is not the installed service controller.

## Large-file review v1

The former 256 KiB rejection is now a preview budget: current text is read and displayed up to 256 KiB or 2,000 lines. A partial preview reports the shown size and total file size. UTF-8 characters cut at the byte boundary are withheld intact. Truncated Markdown uses source view so an incomplete document is not presented as a complete rendered page.

Download full file streams the current workspace file as an attachment through the same session/evidence, workspace-path, and UI-origin checks. It reuses the validated file descriptor, sends no-store/nosniff headers, and does not buffer the complete file into a JSON response. The download is current workspace content, not the historical version selected by Changes. As before, binary or invalid UTF-8 prefixes are unavailable in text review; downloads are opaque attachments rather than executable browser documents. The UI proxy permits a download to run for up to 60 seconds.

Diff output has a separate 256 KiB / 4,000-line ceiling and the existing per-Git-command timeout. Small changes in large files remain available as unified hunks with nearby context. Full old/new text is omitted when it exceeds the preview budget; split/context-expansion controls are hidden in that case. An oversized or unavailable diff preserves the current-file preview and download action. Complete diffs are never silently truncated.

Historical file existence is explicit metadata, separate from omitted full text. A missing large-text payload must not claim that the file did not exist at the base commit.

Validation: 40 focused Node 22 tests passed across file review, the UI proxy, and artifact provenance; the production build passed. The complete production-preview browser journey verified bounded output, recovery from an oversized diff, exact downloaded bytes and 390-pixel layout. Live checks on a recorded 598,164-byte source file confirmed small session changes remain visible as unified hunks, a bounded source preview replaces the size error, and the historical-file label is accurate. Source-marketplace smoke passed; the final source/plugin mirror was checked for parity. Captures are `large-review-{changes,file}-1440.png` and `large-review-file-390.png` in the preview runtime directory.

V1 follow-ups:

- Add page/line navigation and in-file search beyond the first preview segment.
- Add a native editor handoff; the full-file action currently downloads a copy.
- Support larger diffs with virtualization and on-demand context instead of increasing the render budget.
- Add resumable downloads and a stable snapshot option for files being actively rewritten. A download currently reads the opened descriptor up to its initial size; it is not an immutable snapshot of a concurrently edited file.
