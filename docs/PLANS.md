---
summary: "The Explorer's /plans view: real-time SSE portfolio and single-project roadmap desk, the carto.plans/1 contract served by /api/plans, Git Roadmap-Item trailer joins, and read-only copyable triage prompts."
read_when: ["Asking what the /plans view is for or how Explorer reads roadmap.toml files", "Changing /plans, PlansStatusLink, /api/plans, /api/plans/doc, or /api/plans/stream", "Joining release trains, recall hits, or session search with roadmap items", "Deciding whether roadmap edits belong in Explorer HTTP endpoints or copyable agent prompts"]
---
# Plans in the Explorer

`/plans` is a live page in the Explorer (`http://localhost:2527/plans`) that
surfaces every repository's `roadmap.toml` (plus sibling `roadmap.archive.toml`
and legacy `roadmap.json` files) across `$CARTOGRAPHER_DEV_DIR` and joins plan
intent with real-time operational evidence.

## Who it is for

- **The person steering plans across many repositories.** Instead of rebuilding
  static Markdown vaults or opening multi-thousand-line TOML files by hand, the
  portfolio opens directly on items waiting on an owner answer, items whose
  every criterion has a `met` receipt (ready to close), items that slipped past
  a shipped release, and broken plan files that need schema repair. Items waiting
  on anyone else, and items whose receipts do not state a result, are listed
  apart and never added to those counts.
- **Someone inspecting one repository's plan while agents work.** Selecting a
  project switches between **Releases**, **Areas**, **Triage**, and **Closed**
  items, while the **Item Inspector** joins the item's authored `asked`,
  `done_when`, `scope`, `depends_on`, and `spec`/`docs` with live `/trains`
  queue/riding/held branches, recent agent sessions, and produced screenshots.
- **An agent handing over a checked deep link.** `show(what="plan", id="repo")`
  or `show(what="plan", id="repo/item")` verifies the target against `/api/plans`
  and returns a `http://localhost:2527/plans?...` link.

- **Someone asking an agent where things stand.** The MCP tool `snapshot` puts
  the same counts and the oldest waiting questions in the conversation, drawn as
  a panel in the Claude desktop app ([MCP.md](MCP.md)).

## Read-only boundary and triage prompts

Cartographer reads plan files and Git history and never writes to a repository.

- `/api/plans`, `/api/plans/doc`, and `/api/plans/stream` accept `GET` and
  `HEAD` only (`405` on writes) and enforce `validateUiRequest` loopback host,
  origin, and `Sec-Fetch-Site` guards (`403` on cross-origin or DNS-rebound
  requests).
- All filesystem and `git log` reads execute off the Explorer UI thread inside
  `explorer/server/plans-worker.js` under a 15-second stall watchdog so a TCC
  prompt or hung volume returns `503` cleanly without wedging the server.
- `/api/plans/doc` opens only paths declared in an item's `spec` or `docs` array
  after `fs.realpathSync` confirms containment inside the repository root (`256 KiB`
  UTF-8 cap).
- Instead of mutating `roadmap.toml` over HTTP, `TriagePills` synthesizes
  one-click copyable prompts and CLI commands anchored to the item's exact
  multi-span `#Lstart-Lend` locale (answer `waiting_on`, close `ahead`, place or
  park/drop, start work, or run `roadmaip item`).

## Where plan state and operational state meet

**Roadmaip owns authored plan semantics. Cartographer joins live evidence.**

1. **Authored TOML (`roadmap.toml` + `roadmap.archive.toml`):** Parsed with
   exact multi-span `#Lstart-Lend` locales so non-contiguous subtables never
   inflate line spans across neighboring items.
2. **Git `Roadmap-Item:` trailers:** Merged on read (`HEAD`-cached per repository)
   so commits carrying `Roadmap-Item: <item>` or `Roadmap-Item: <item>#<criterion>`
   advance open items to `In progress` and surface `ahead` closure candidates
   before `roadmap.toml` itself is edited.
3. **Release trains (`carto.release-train/1`):** Joined by `Roadmap-Item:` tokens
   on queued, riding, and held branches, with bidirectional links between
   `/trains?repo=<repo>` and `/plans?repo=<repo>&item=<id>`.
4. **Corpus events (`plan-*`):** `EventCard` and `MemoryRecall` route
   `milestone_roadmap_item` (`plan-*`) hits directly to
   `/plans?repo=<repo>&item=<id>` rather than opening `roadmap.toml` inside
   `TranscriptViewer`.

## Routes and `carto.plans/1` contract

### Browser address grammar

- `/plans` — Portfolio triage desk and project roll-up.
- `/plans?repo=<repo>` — Single-project plan desk (`lens=releases|areas|triage|retired`, `area=<id>`, `state=<label>`, `q=<filter>`).
- `/plans?repo=<repo>&item=<id>` — Single-project desk with the Item Inspector open on `<id>`.

### HTTP endpoints

- `GET /api/plans` — Portfolio roll-up (`contract: "carto.plans/1"`, `revision`,
  `health`, `plans`, `broken`, `duplicates`, `triage`, `crossPlanEdges`).
- `GET /api/plans?repo=<repo>` — Full detail for one repository (`plan.lines`,
  `plan.phases`, `plan.areas`, `plan.items` with criteria, receipts, Git trailer
  commits, dependencies, validation findings, and joined train branches).
- `GET /api/plans/doc?repo=<repo>&item=<id>&slot=spec|doc:<n>` — Bounded UTF-8
  text preview for an item's declared local `spec` or `docs` entry.
- `GET /api/plans/stream` — Server-Sent Events stream emitting `connected` and
  debounced `plans_changed` notifications when watched `roadmap*.toml`,
  `.git/logs/HEAD`, or `.git/release-train/current.json` files change, plus a
  25-second heartbeat comment.
