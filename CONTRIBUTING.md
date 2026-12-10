# Contributing to Session Cartographer

Session Cartographer records what coding agents do (Claude Code, Codex, Hermes)
as JSONL event logs and lets agents and people search that history. Pull
requests are welcome. This page covers setup, the checks to run, and where
outside help is most useful.

## Set up and run the tests

You need Node 22 or newer, Bash and `jq`. On Windows, Git for Windows supplies
Bash.

```bash
git clone https://github.com/andyed/session-cartographer.git
cd session-cartographer
npm run setup   # installs the Explorer's dependencies, which some unit tests import
npm test        # the unit suite, about 170 files
```

`npm test` never touches your own session history: the tests build their
corpora in temporary directories. Some tests skip themselves when an optional
program is missing (Qdrant, `zstd`); a skip is not a failure.

Other checks:

| Command | What it covers |
|---|---|
| `npm test -- tests/unit/<file>.test.js` | One test file |
| `npm run test:docs` | Routing metadata of the files under `docs/` |
| `bash tests/source-marketplace-smoke.sh` | Installing the plugin from this checkout |
| `node tests/browser/<name>.cjs` | Explorer browser checks; needs `npm ci`, `npx playwright install chromium` and `npm run build --prefix explorer` first |

CI runs the unit suite on Ubuntu and macOS and the hook launcher on Windows.

## Where things are

| Path | What it holds |
|---|---|
| `plugins/session-cartographer/` | The plugin as agents install it: hooks, skills, MCP server |
| `scripts/` | Search (`cartographer-search.sh`), facts, backfills and other command-line tools |
| `explorer/` | The web app (`server/` is the Express API, `src/` is the React UI) |
| `tests/unit/` | Unit tests, run by `npm test` |
| `tests/browser/` | Playwright checks of the Explorer |
| `docs/` | Design notes and contracts; `node scripts/docs-list.mjs "<topic>"` finds the right one |

Several files under `scripts/` have a copy under `plugins/session-cartographer/`.
Change both; a test fails when they drift. The same holds for `AGENTS.md` and
`CLAUDE.md`, which must stay identical.

Read these before changing the matching area:

- Search and ranking: [docs/agent/RETRIEVAL.md](docs/agent/RETRIEVAL.md) and [docs/SCORING.md](docs/SCORING.md)
- Hooks and log writers: [docs/agent/INGESTION.md](docs/agent/INGESTION.md) and [docs/LOG_SCHEMAS.md](docs/LOG_SCHEMAS.md)
- The Explorer: [docs/agent/EXPLORER.md](docs/agent/EXPLORER.md)
- Tests: [docs/TESTING.md](docs/TESTING.md)

[AGENTS.md](AGENTS.md) lists the invariants in full. It is written for coding
agents, and it applies to people too.

## What a good change looks like

- **A test that fails without the change.** The defects this project has had
  returned well-formed, wrong answers without an error. Assert on what the
  result is made of: which sources contributed, whether a count matches an
  independent scan, whether an id can be fetched back.
- **Works on macOS's Bash 3.2 and on Linux.** No associative arrays, no
  GNU-only flags without a fallback. Shell that handles bytes sets `LC_ALL=C`.
- **Keyword search stays dependency-free.** The command-line search path is
  Bash, awk and `jq`. Qdrant and the embedding server are optional.
- **Log writes go through the shared helpers** (`cartographer_append` in shell,
  `appendJsonl` in Node), one line per event.
- **The Explorer listens on 127.0.0.1 only**, and readable text meets a
  contrast ratio of at least 8:1.
- **No personal data in fixtures.** Use invented project names, paths and
  prompts.

Ranking changes (decay, fusion weights, scoring) need an evaluation run, not
only a passing test. Open an issue to discuss one before writing it.

## Where help is wanted

Issues labelled `help wanted` or `good first issue` are scoped for someone
outside the project: they can be checked from a fresh clone and need none of
the maintainer's data. The most useful contributions come from setups the
maintainer does not run day to day:

- Linux, where `date`, `sed` and `stat` differ from macOS
- Windows with Git Bash
- embedding servers other than llama.cpp, such as Ollama or LM Studio
- agents other than Claude Code and Codex

Found a bug? Open an issue with the command you ran, what you expected and
what you got. Remove private prompts and paths from pasted output first.

The project's plan lives in [`roadmap.toml`](roadmap.toml), not in GitHub
issues. An issue is the right place for a bug report or a proposal; planned
work is tracked in that file.

## Pull requests

- Branch from `main` and keep one topic per pull request.
- Commit messages follow Conventional Commits: `type(scope): message`, for
  example `fix(search): keep the time window ahead of the result limit`.
- Run `npm test` before you push, and `npm run test:docs` if you touched `docs/`.
- Say in the description what you ran and on which operating system.

## License

Contributions are released under the [MIT license](LICENSE), like the rest of
the project.
