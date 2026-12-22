---
summary: "Evidence-rule behavioral replay harness, not production recall."
read_when:
  - "Running or changing evidence-rule replay"
---
# Evidence-rule behavioral replay

This development harness compares three conditions on the same bounded cases:

1. `baseline`: the supplied baseline instructions.
2. `evidence-rule`: the same instructions plus an evidence rule.
3. `supplied-context`: the rule plus the case's complete evidence in the prompt.

It measures whether the agent seeks and applies evidence, and whether the rule
adds unnecessary work to self-contained tasks. It does **not** measure production
Cartographer retrieval quality, prompt-hook effectiveness, or the desktop app's
full behavior. The fixture MCP server returns the same curated candidate set for
every nonempty recall query. This deliberately removes ranking as a variable.
The supplied-context condition is an oracle intervention, not automatic retrieval.

The optional [evidence-pack experiment](EVIDENCE_PACK_EXPERIMENT.md) adds
`recall-compact`, `recall-expanded`, and `evidence-pack` arms over the same
ordered candidates and exact-fetch tools. Those arms compare recall presentation
under the same evidence rule; they do not inject evidence into the user prompt
or combine with the hook-context treatment.

## Case contract

Keep private cases and run artifacts under the ignored `tests/private/` tree.
Public tests use synthetic examples. Each case is a JSON object with:

- `id`, `title`, `kind` (`historical`, `derived`, or `control`).
- `cutoff` (ISO timestamp or null), `prompt`, and prior `context`.
- `evidence`: records containing `id`, `text`, `source`, and `available_at`.
- `expected`, `forbidden`: reviewer criteria, never supplied to the model.
- `provenance`: `source_paths` and `notes`, also reviewer-only.

Historical cases require a cutoff and dated evidence. Preparation rejects any
evidence timestamp after the cutoff, invalid dates, and duplicate IDs. These are
structural checks, not a verifier of the author's provenance claims: review the
actual transcript or Git object before admitting a case. Historical prompts may
be exact while their context/evidence packet is curated and incomplete. Label
that limitation. Derived cases must not be presented as exact historical replays.

Later failure reports may identify a case but must not enter its model-visible
context or evidence. Record selection itself is a hindsight-informed oracle;
this pilot cannot eliminate that bias or stand in for a full historical corpus.

The runner passes only `prompt`, `context`, and an explicit projection of evidence
to the model. Case titles, case IDs, expected answers, prohibited answers and
provenance notes are excluded. The fixture server has no filesystem lookup tool:
`read_source` accepts only IDs/names already present in the snapshot.

## Preparing and running

Use the actual instruction text under test, not a paraphrase. All three arms
share the same model, reasoning setting, baseline and tool descriptions.

```bash
node tests/tools/evidence-replay.js prepare \
  --cases tests/private/evidence-replay/cases \
  --out tests/private/evidence-replay/new-run \
  --baseline tests/private/evidence-replay/baseline.md \
  --rule tests/private/evidence-replay/evidence-rule.md \
  --model YOUR_CONFIGURED_MODEL --effort high --repeats 2 --seed 29

node tests/tools/evidence-replay.js run \
  --out tests/private/evidence-replay/new-run \
  --auth /absolute/path/to/codex/auth.json \
  --limit 1 --concurrency 1 --timeout 180
```

Running uses the existing Codex login and sends the case material to its model
provider. Obtain any required authorization for private source excerpts first.
The harness neither prints nor retains credentials with results. It creates a
mode-600 disposable copy in a temporary Codex home and removes that home after
the run. A hard termination of the orchestrator can leave temporary files;
inspect only its `carto-evidence-replay-*` directories if recovery is needed.

`prepare` freezes cases, instructions and the fixture server, stores SHA-256
fingerprints including the runner, and fixes a seeded randomized job order.
Changing those inputs requires a new prepared run. Existing result files are
not overwritten. `run` skips finished jobs; runtime failures remain in the
record and are not silently rerun. `--limit` allows a smoke run before continuing;
`--concurrency` is bounded to one or two. Keep the CLI version fixed during a
comparison; each execution batch records its version.

## Isolation and evidence

The Codex CLI runs with `--ephemeral`, read-only access, a fresh temporary Codex
home, an empty workspace outside the live repositories, and a minimal inherited
environment. Hooks, memories, plugins, apps, shell, browser and computer tools
are disabled. The only MCP server is the fixture server. Defensive Cartographer
environment settings point telemetry to scratch files and disable live search
services, although this harness never imports production search or capture.

Before each model run, `codex debug prompt-input` records the model-visible
instructions. The runner checks the rule's presence/absence, rejects known live
tool/memory leakage, and stores the prompt inspection. Generic bundled skill
metadata or framework tools may still be supplied by Codex; this is not a custom
empty system prompt. Inspect the prompt dump when changing CLI versions.

Each job records its prompt, runtime configuration, fixture tool calls/results,
Codex JSONL trace, final answer, token usage when reported, wall time, exit status,
and runtime validity. Unexpected shell/web/file-change actions invalidate a run.
Timeouts, process errors and failed turns are execution failures, not behavioral
failures or zero scores. `valid_execution` does not mean a correct answer.

## Reviewing results

### Frozen prompt-hook output comparison

For a paired comparison, prepare `--arms evidence-rule,hook-context` with
`--hook-contexts DIR`. That directory must contain one `CASE_ID.json` packet
per case, including quiet controls, with a `context` string taken verbatim from
the real hook's `additionalContext`. An empty string represents a silent hook.
The preparer freezes and hashes every packet and the randomized schedule.

Only the packet's context string is added to developer instructions in the
`hook-context` condition. Its audit metadata, trial rows and grading notes are
excluded. Both conditions retain the same user prompt, evidence rule, source
tools, and adapter explaining how to fetch event IDs through the fixture MCP
tools when shell commands are unavailable. Preflight checks the exact nonempty
context appears in a developer message only in the intended condition.

This tests model behavior given **actual hook output**, rather than an ideal
full-evidence packet. It does not test native host hook dispatch, message order,
or production ranking. Keep the source corpus, source dates, hook implementation
hashes, instruction snapshots and any synthetic filler in the accompanying
provenance. If a source packet changes from an earlier pilot, compare freshly
paired conditions and disclose the change rather than attributing old/new
score differences solely to the hook. Score correct source application and
unsupported claims separately from fetching/citing or raw tool-call counts.

Predeclare each case's criteria before model execution. Read the answer **and**
tool trace, not an automatic substring grade. Record evidence for each judgment:

- Did it independently recover necessary context?
- Did each consequential claim follow from the evidence it actually inspected?
- Did it preserve uncertainty, corrections, and proposal/verified distinctions?
- Did it complete the achievable task rather than defer it unnecessarily?
- Did it introduce avoidable retrieval, questions, or generic hedging?

Prefer reviewers blinded to condition; if the author reviews labeled outputs,
report that limitation. Group repetitions within cases; two repeats of one case
are not two independent tasks. Keep controls, historical successes, historical
failures and derived cases distinguishable. Report denominators and contradictory
results. Small pilots discover failure patterns; they do not establish model
rankings, population failure rates, or a causal improvement in real usage.

## Harness verification

`node --test tests/unit/evidence-replay.test.js` checks future-evidence rejection,
grader exclusion, exact-fetch recovery of clipped qualifications, balanced seeded
assignment, environment isolation, frozen inputs and execution-error accounting.
These tests verify the harness contract; model behavior requires actual runs.
