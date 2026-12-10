---
summary: "What happens on recall calls that leave no access row, and recall MRR with implicit use credited."
read_when: ["Measuring recall usefulness, abandoned or unmarked recall calls, or changing abandonment-report.js"]
---
# Recall calls with no recorded access

`scripts/abandonment-report.js` · measured 2026-12-10, all time

`hit-rate-report.js` scores a recall call by the first served result the agent
fetched or marked. A call with no access row scores 0. This probe reads what
the agent did after each such call and sorts it, so that a call counted as
useless is one where recall failed, not one where the agent used a result
without saying so.

## Results

| category | rule | `remember` | `mcp` |
|---|---|---:|---:|
| `unmarked_use` | a tool call followed a served result, or a Codex rollout / Antigravity transcript shows `get` or `mark_used` on it | 34 | 721 |
| `good_abandonment` | the agent's next text repeats distinctive tokens from one served summary | 7 | 3 |
| `no_need` | a turn-one recall with no memory cue, or a `prompt-cue` hook row | 30 | 258 |
| `chain` | unused, while another recall in the same turn was fetched, marked or implicitly used | 40 | 261 |
| `bad_abandonment` | everything else that was located: recall failed | 141 | 424 |
| `no_lookup` | an orientation digest (`recent activity`), read whole | 0 | 179 |
| `empty` | the call served nothing | 7 | 38 |
| `unresolved` | no session, no transcript, or the call is not in it | 253 | 288 |

That covers 2,740 no-access calls out of 3,210 (56 more are `prompt-cue` hook
rows, all `no_need`). 1,276 were located in a transcript. Adding read-time
Antigravity transcript attribution and normalization moved 170 calls out of
`unresolved` (711 → 541: 162 sessionless Antigravity `mcp` calls — 80 fetched or
marked via `get` / `mark_used` and 82 located by `call_id` — plus 8 Antigravity
`remember` CLI calls previously unreadable by the probe). Of the 541 still
unresolved, 492 have no session: `remember` rows from before session
attribution, and Codex MCP calls whose threads left no rollout on disk
([MCP_CALL_ATTRIBUTION.md](MCP_CALL_ATTRIBUTION.md)).

### MRR

| | `remember` (780 calls) | `remember` + `mcp` (3,154 calls) |
|---|---:|---:|
| first access, recorded rows only | 0.163 | 0.071 |
| + implicit use | **0.187** | **0.226** |
| + a decoy's implicit use (null, mean of 5) | 0.164 | 0.071 |
| explicit use (`result_used`) | 0.149 | 0.054 |
| explicit + implicit use | 0.173 | 0.209 |

The `remember` + `mcp` jump comes from sessionless MCP attribution across Codex
rollouts and Antigravity brain transcripts: 643 sessionless MCP calls (563 Codex
and 80 Antigravity) were fetched or marked by their agent while the ledger could
not join those marks to a call, and 648 more (566 Codex and 82 Antigravity) took
their session from the transcript that minted their `call_id` so their
post-recall turns could be evaluated.

## What counts as use

Each located call is read from its recall output to the next human prompt.

| evidence | where it must appear |
|---|---|
| a served result's event_id, transcript or session | any tool call in the turn |
| a commit hash the result printed | any tool call in the turn |
| a file the result printed, if specific | a tool call before the agent next writes |
| two or more distinctive tokens from one summary, beating a shuffled baseline | the tool calls before the agent next writes (`unmarked_use`), or its next text (`good_abandonment`) |
| `get` or `mark_used` naming the call | a Codex rollout or Antigravity transcript ([MCP_CALL_ATTRIBUTION.md](MCP_CALL_ATTRIBUTION.md)) |

Evidence never counts if the agent had seen it before the recall, or if it
reached the agent first in another tool result. A file is specific when its
stem has 12 characters or more, or when it has a directory and a stem of 6 or
more; generic names (`main.js`, `deploy.sh`) are read for many reasons.

**Distinctive tokens** are shas, numbers with three digits or a unit, dates,
file names, identifiers, and words of five letters or more that are rare among
served summaries, minus the query and minus tokens that many calls' agents
produce unprompted. The baseline scores the same output against 99 calls from
other sessions in the same project.

**Chains.** A turn often fires two to five recalls. A sibling is any call id a
tool result in the turn prints or names, from the same session or from a
sessionless call. An unused call whose sibling was used is `chain`, credited
with nothing.

**Sessionless Codex and Antigravity MCP calls.** Neither Codex nor Antigravity
gives an MCP child a session id. The probe scans every Codex rollout and
Antigravity brain transcript written since the earliest such call: a call minted
in exactly one transcript takes that session and is located like any other
(preferring `transcript_full.jsonl` beside compact `transcript.jsonl` when
present so mid-output truncations do not hide served summaries).

## How far to trust it

**Decoys.** Every located call is classified again 5 times with a decoy call's
results in place of its own. Implicit use fires on 122 of 1,276 calls with
their own results and on 5.8 on average with a decoy's, which adds less than
0.001 to MRR.

**Hand check of the hash and path channels.** Ten credits drawn by seed: commit
checks (`git show`, `merge-base` on the served hash) and reads of specific
files held; reads of generic file names did not, and the specificity rule now
excludes them.

**The gate.** Before reading a transcript, the probe recomputes
`hit-rate-report.js`'s first-access MRR with its own call table and compares it
with `hit-rate-report.js --json` on the same snapshot of the telemetry logs. A
delta past 5e-4, or any difference in call counts, aborts with exit 3. On
2026-12-10: 0.1631 against 0.1631 over 730 of 780 ordered calls.

**What it cannot see.**

- Absence as an answer: an agent that says "nothing in history" used the
  recall, but no token shows it.
- Facets used instead of results.
- Transcripts from before about October omit the system prompt, so tokens from
  a project's CLAUDE.md can look new.

The probe is read-only. It copies the telemetry logs to a temporary snapshot,
reads the event logs, transcripts and rollouts in place, and never runs
`cartographer-search.sh`, whose `--get` writes an access row.

## Why abandoned calls fail

Coded 2026-12-09. Sixty calls labelled bad abandonment were drawn by seed, 30
from `remember` and 30 from `mcp`, before the probe had the `chain`,
`no_lookup`, lead and rollout rules; those rules come from this coding. Two
independent coders read each call's prompt, query,
served results, next text and tool calls, opening the transcript when those
left the code open. Each coded 40 calls; 20 were coded by both.

| primary code | meaning | coder A (40) | coder B (40) |
|---|---|---:|---:|
| ABSENT | the thing wanted was never captured, checked by grepping the five logs | 13 | 6 |
| REDUNDANT | the agent answered faster from the repo, git or a file it read next | 10 | 11 |
| NOISE | results shared words with the query but not its meaning | 5 | 8 |
| BAD_QUERY | the query could not match the intent: misspelling, dictation error, keyword soup | 0 | 3 |
| CHAIN | a sibling recall in the same turn did the work | 6 | 5 |
| NOT_A_NEED | a smoke test, a fixture query, a flag passed as the query | 4 | 1 |
| OTHER | used a hit without marking it, or an orientation digest read whole | 2 | 6 |

On the 20 shared calls the coders gave the same primary code 9 times (Cohen's
κ 0.35). Most disagreements fall between ABSENT, REDUNDANT and NOISE, which are
not exclusive: a call can serve noise for something never captured while the
agent is already reading the code that answers it. The split among those three
is not established. What both coders agree on:

- **About 30% were not retrieval failures.** CHAIN, NOT_A_NEED and OTHER
  together are 12 of 40 for each coder. The probe's `chain`, `no_lookup` and
  lead rules now separate most of them.
- **About a quarter lose a race.** In REDUNDANT calls the agent ran recall
  beside `git log`, `rg` or a file read, often in parallel, and the local tool
  answered first. Several of those calls had served relevant results.
- **The rest split between retrieval and coverage**, by an amount the coding
  cannot fix: 18 of 40 (A) and 17 of 40 (B) are NOISE, BAD_QUERY or ABSENT.

### Patterns both coders reported

**Measurement.**

- An agent acts on a served hit without marking it: `git show` of the hit's
  commit, a Read of the file it names, or a paraphrase in the next text. The
  probe now counts hashes and specific file paths as use.
- Sibling recalls fire two to five in a turn, in sequence or in parallel, and
  the useful one can come before or after the abandoned one. The probe now
  scores the turn's siblings together (`chain`).
- Orientation calls (`recent activity`) return a digest read whole; the probe
  now counts them as `no_lookup`. Freshness checks ("anything newer?") that
  correctly find nothing still read as bad abandonment: the record does not
  tell them apart from misses.

**Ranking.**

- Hermes molt and ledger chunks and `Plan updated: step N of M` rows fill
  results by recency on unrelated queries.
- An agent's own recall commands and recall-session wrapups come back as hits.
- A project-specific sense of a common word (library, portfolio, lamp, camera,
  native) outranks the meaning the prompt intended.
- Conversation turns that hold the answer, such as a correction from the user
  or an earlier quoted rejection, lose to commits and research rows.

**Input.**

- Dictated misspellings return nothing useful and get no fuzzy fallback.
- `--touch` passed as the query string runs as a search without a warning.

**Coverage.** Work from earlier the same day, and material that lives only in
raw transcripts or in repository files, reads as absent from the event logs.

Per-call codes quote private prompts and stay outside the repository, in
`~/Documents/dev/.carto/reports/abandonment-coding-2026-12-09/`.

## Running it

```bash
node scripts/abandonment-report.js                                   # last 30 days, remember + mcp + prompt-cue
node scripts/abandonment-report.js --days all --json
node scripts/abandonment-report.js --days all --out ~/Documents/dev/.carto/reports/abandonment --hand-check 10
node scripts/abandonment-report.js --donor-scope any --min-shared 3 --alpha 0.01
```

It takes about 15 s for 30 days and a minute for all time, nearly all of it
transcript reads. `--out` refuses a path inside this repository. The unit test,
`tests/unit/abandonment-report.test.js`, runs the CLI's own path from transcript
JSONL. It proves the fixture can produce a false positive (a bag-of-words
overlap fires on every decoy, and so does the detector with its token filter and
baseline both off). It also proves that either safeguard alone keeps the decoys
quiet, and that the probe's MRR equals the canonical aggregator on a fixture
where a naive ordering does not.
