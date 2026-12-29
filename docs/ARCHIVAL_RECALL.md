---
summary: "Archival recall: shipped lookup exemption, remaining frecency and interleaving."
read_when:
  - "Changing recency decay, lookup exemption or archival recall"
  - "Planning frecency or ranking interleaving"
---
# Archival recall — frecency and query-aware decay

Status: lookup path shipped 2026-10-17 · frecency measured 2026-12-28, not ranked · interleaving open

A browse ("what was I doing") wants recency. A lookup (a name plus "feedback", a
commit hash, three odd words from a decision) does not. One decay curve cannot
serve both. The shipped split is: exponential decay stays the browse curve, and
a query that names a handful of records skips decay for those records.

Measurements and the tables that chose the curve live in
[SCORING.md](SCORING.md) ("The age curve", "Choosing the browse curve",
"Lifting named records"). The 2026-09-24 plan, the original evidence, and the
dated measurement diary are in
[archive/ARCHIVAL_RECALL_2026-09-24.md](archive/ARCHIVAL_RECALL_2026-09-24.md).

## Shipped

Both engines apply the same steps, in this order: salience, noise trim at 10%
of the top score, promote-on-reuse and time decay, then the lookup exemption
and lift. The trim runs before decay, so an old record is dropped for
relevance, not for age.

- **Browse curve.** `exp(-λ · hours)` with `CARTOGRAPHER_DECAY_LAMBDA` default
  0.001 (~30-day half-life). Power-law and ACT-R forms were measured on
  2026-10-17 and lost topical precision on the as-of `demo/truth` snapshot.
- **Lookup exemption.** When 1 to `CARTOGRAPHER_DECAY_LOOKUP_MAX` (default 10)
  candidates contain every query token, those candidates skip decay. Wildcard
  queries are never lookups. Set the variable to 0 to turn the exemption off.
- **Lookup lift.** Named candidates are then multiplied by
  `CARTOGRAPHER_DECAY_LOOKUP_LIFT` (default 3). Skipping decay keeps a named
  record on the page; the lift puts it first.

`scripts/age-curve.js` is the gate. `tests/unit/age-curve-gate.test.js` runs it
in CI on a synthetic corpus.

A decay floor was tried in September 2026 and reverted: at 0.02 it left a 50×
age handicap and did not change the observed outcome.

## Still open

### Frecency: what later work keeps returning to

A visit is later *work* touching an entity, never retrieval exposure. Serving a
result records nothing; counting it would recreate the rich-get-richer loop
promote-on-reuse already has.

| Entity | A visit is |
|---|---|
| File | edited in a later session |
| URL / paper | fetched or cited in a later session |
| Decision / wrapup | its distinctive terms recurring in later sessions (later) |

Commit shas were tested and dropped: in the probe, one commit in the whole
corpus was ever mentioned by a later session.

Visit weight, strongest first: explicit use (`--touch`, Explorer open) >
cited by a wrapup or decision > revisited in later work > shown (weight 0).

Rules the probe established:

- **Own activity only.** Count the owner's edits, fetches, and commits under
  `ownership.js`. Imported history from cloned repositories is excluded.
- **Distinct sessions, not events.** Forty edits in one session are one visit.
  The same-session wrapup is not a revisit.
- **Chores and hubs are not memories.** Release manifests (`package*.json`,
  `latest-mac.yml`, changelogs, `MEMORY.md`) and files touched by most of their
  project's sessions are excluded or damped.
- **Dormant, not live.** Frecency lifts entities whose last touch is old. A
  file edited this week is already served by recency. The target is the
  2026-09-24 dormant list: the March vision-science reading (FOVI, castleCSF,
  chromatic eccentricity, Visual Clutter), `lorenz-attractor.js`,
  `motion-primitives.js`, `adserp.tex`, `paper-v4.md`. Andy reviewed that list
  and confirmed it as valuable.
- **Events inherit from entities** (max over the entities an event names),
  and frecency multiplies onto relevance with a ceiling; it never ranks alone.

Form: ACT-R base-level activation over session-visits,
`B = ln Σ_j t_j^-d`, d = 0.5 (Anderson & Schooler 1991). Reuse adds a term
instead of resetting age.

Storage: a derived, regenerable sidecar `.carto/frecency.json`, built from the
logs like `profile.md`, updated incrementally with the facts delta cursor, held
in memory by Turbo and read from disk by the portable path.

**Limit.** Frecency cannot rescue material that was important once and never
revisited (the January prompt in the archived evidence). That case is what the
lookup exemption now covers.

`scripts/build-frecency.js` builds the visits and activation
(`--dormant 30` lists what work returned to and then left; `--write` saves the
sidecar). Nothing ranks by it.

#### Measured 2026-12-28: not enough signal for a ranking arm

`scripts/eval-frecency.js` takes each recall with an explicitly used result and
asks whether frecency, as of the call, scores the used records above the unused
ones on the same page. 458 calls, 830 used records. AUC 0.5 is no signal;
intervals are 95%, resampled by call.

| Entities a record has | Used records with a returned-to entity | All pairs | Both records over 30 days old |
|---|---|---|---|
| The file it edited or page it fetched (the table above) | 12 (1.4%) | 0.497 [0.492, 0.502] | 0.484 [0.470, 0.496] |
| Also files its text mentions | 191 (23%) | 0.542 [0.523, 0.561] | 0.576 [0.509, 0.640] |
| Page order, for scale | | 0.715 | 0.654 |

- **As specified, frecency reaches almost nothing.** Used records are mostly
  turns, commits and wrapups, which edit no file and fetch no page.
- **Mentions add reach and a weak signal.** Among records that all name an
  entity it is 0.525 [0.488, 0.560], so part of the 0.542 is only that records
  naming a file are used more. The over-30-days column rests on 55 calls.
- **It does not surface the target list.** Of 1,596 dormant returned-to
  entities, `lorenz-attractor.js` is 161st, `motion-primitives.js` 499th,
  `adserp.tex` 677th, `paper-v4.md` 687th and the FOVI and castleCSF
  repositories 951st and 954th. Heavily edited application code comes first.
- **Limit of the test.** Only served records can be used, so it cannot show
  what frecency would lift from below the page.

### Interleaving

The lookup exemption shipped as the default without an interleaving run,
because the recency cases are its guard and browse-query behaviour is
unchanged. After a frecency arm passes the offline gate, serve team-draft
interleavings of the current and candidate rankings and credit whichever
contributed an explicitly used result (`--touch`, Explorer opens). Calls with
explicit use are usable as training pairs but not as the judge: they are
biased toward what the current ranker showed.

## Reference

Anderson, J. R., & Schooler, L. J. (1991). Reflections of the environment in
memory. *Psychological Science*, 2(6), 396–408.
