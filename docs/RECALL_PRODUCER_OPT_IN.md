---
summary: "Spec for asking recall to include a producer the user normally leaves out, and for saying when records were left out."
read_when:
  - "Changing recall.exclude_providers or the recall request fields"
  - "A question about FrakBot or Hermes returns nothing useful"
---
# Including a left-out producer for one query

Status: spec, 2026-12-29. Excluding a producer is built; this is not. Plan item
`recall-producer-opt-in`.

## What the agent sees

```text
10 results · 6 Hermes records left out (include_providers: ["hermes"] to see them)
```

When Andy asks what FrakBot concluded last week, the agent reads that line, asks
again with the field set, and gets FrakBot's own records.

## Why

Andy, 2026-12-09: "Right, for day to day use maybe we need n opt-in? Backlog
that, add exclusion." Hermes is excluded in the user config now. A replay of 123
calls found no measurable loss from that (mean reciprocal rank 0.337 with
Hermes, 0.336 without). The exception is a question about Hermes itself. Today
it returns Claude and Codex notes *about* FrakBot, which read like a full
answer. The recall tool's description still says it searches Hermes.

## What exists and is reused

- `scripts/provider-exclusion.js` reads the setting and decides whether a record
  is excluded.
- `hybridSearch` in `explorer/server/search.js` already accepts
  `ranking.excludeProviders`, so the service can take a list per call.
- `scripts/cartographer-search.sh` reads the same setting for the command line,
  and `bm25-search.awk` applies it.
- `explorer/server/recall-contract.js` validates request fields.

`CARTOGRAPHER_EXCLUDE_PROVIDERS=` on one command affects only the portable
search. The service reads the config itself, so the request has to carry the
choice.

## Approach

- `--include-provider hermes` on the command line, and `include_providers` in
  the service request and the `recall` tool. `all` includes every producer.
- The list is subtracted from the configured exclusion. It never excludes more.
- Both engines count matching records they drop. The count is printed once, only
  when it is above zero.
- The call record stores the excluded names and the count.

Rejected: opting in automatically when a query says "FrakBot". TODO.md suggests
measuring that first. Many such queries come from sessions working on
FrakBot-related code, which want the default. The count line gives the agent
what it needs to choose.

## First slice

The count line on both engines. It needs no new request field and fixes the
misleading case. The opt-in field follows.

## Risks and limits

- **The count is a lower bound.** The semantic side looks at a limited number of
  candidates. Print "at least 6" when that limit was reached.
- **Older services.** A new client may talk to a running service that does not
  know the field. `recall-contract.js` copies the fields it knows and has no
  error for others, so an old service would ignore the opt-in silently. The
  response should echo the included names, and the client should warn when they
  are missing.
- **Result differences.** Include both engines in one fixture test.

## How each criterion is checked

- `both-engines`: one fixture with a Hermes record that matches best. Default
  drops it on both engines; the opt-in returns the same set on both.
- `visible`: the same fixture prints the count once, and prints nothing when no
  producer was dropped.
- `telemetry`: the call row for that query holds the names and the count.

## Open decisions

1. Automatic opt-in when the project is `frakbot`? Recommend no until the count
   line has run for two weeks and shows how often agents then opt in.
