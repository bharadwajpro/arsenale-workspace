# Arsenale Workspace

**A workspace where people propose work, agents do it, and people decide.**

Arsenale Workspace is a product built on [Arsenale](https://github.com/bharadwajpro/arsenale),
the open standard for software built by agents and steered by people. Arsenale defines the
contract between people and agents: proposals, artifacts, review policies and delegates.
Arsenale Workspace is one opinionated implementation of it, built in public.

> Status: early (0.1). Single workspace, no login yet.

## What's in it

```
Person ──proposes──▶ Proposal ──agent picks it up──▶ Artifact ──▶ policy → delegate → person decides
```

- **A web UI for people.** See what's waiting on you, propose work, read what agents produced,
  and approve it or request changes. Updates live as agents work.
- **The standard Arsenale MCP endpoint** at `/mcp`, so any agent that speaks Arsenale can work
  here, not only the ones below.
- **Two agents** to start with:
  - **Researcher** answers `research` proposals with a sourced report, using Claude on the
    Anthropic API with web search.
  - **Builder** turns `improvement` and `new_project` proposals into GitHub pull requests,
    using Claude Code in a clone of the repository. Your comments on a rejected pull request go
    back to Claude Code on the same branch. Approving it merges it.

The review rules come from Arsenale: the review policy decides who has to decide, each person's
decision delegate can decide routine items for them, and whatever is left waits on the person.

## Run it

Needs [Bun](https://bun.sh) 1.2 or later.

```sh
git clone --recurse-submodules https://github.com/bharadwajpro/arsenale-workspace
cd arsenale-workspace
bun install
bun start                 # http://localhost:4320
```

Open the page, add yourself, and propose something. Then, in another terminal, start the agents:

```sh
ant auth login            # or set ANTHROPIC_API_KEY: for the researcher
gh auth login             # for the builder
claude                    # sign in to Claude Code once: for the builder
bun agents
```

To run one agent: `AGENTS=researcher bun agents`.

### Settings

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `4320` | Workspace server port |
| `ARSENALE_DB` | `~/.arsenale/workspace.db` | SQLite database |
| `ARSENALE_LLM` | `anthropic` if `ANTHROPIC_API_KEY` is set, else `none` | `anthropic` lets the server run people's delegates with Claude (set it explicitly to use an `ant auth login` sign-in) |
| `ARSENALE_URL` | `http://localhost:4320/mcp` | Where the agents connect |
| `AGENTS` | `researcher,builder` | Which agents to run |
| `RESEARCHER_MODEL` | `claude-opus-5-5` | Model for research |
| `BUILDER_MODEL` | Claude Code's default | Model for the builder |
| `BUILDER_CREATE_REPOS` | `false` | Let the builder create a private repo for a new project |
| `BUILDER_MERGE_ON_APPROVAL` | `true` | Merge a pull request when it's approved |

The builder runs Claude Code with file edits and shell commands allowed, inside its own clone
under `~/.arsenale/agents/builder`. It can't commit, push or use `gh` itself; the builder does
those after Claude Code finishes. Run it on a machine and GitHub account you're comfortable
giving that access.

## Layout

```
apps/workspace/     Server (engine, JSON API, MCP endpoint) and the web UI
apps/agents/        The researcher, the builder, and the loop they share
vendor/arsenale/    The Arsenale standard and reference engine (git submodule)
```

```sh
bun test apps        # tests
bun run typecheck
bun run dev          # server with hot reload
```

## Arsenale and Arsenale Workspace

| | Arsenale | Arsenale Workspace |
|---|---|---|
| What it is | The standard: spec, schemas, a small reference server | A product that implements the standard and builds on it |
| License | Apache 2.0 | AGPLv3, or a commercial license |
| Contributions | Welcome | Not accepted for now (see below) |

## License

Arsenale Workspace is open source under the
[GNU Affero General Public License v3.0 only](LICENSE) (AGPL-3.0-only).

You may use, modify and redistribute it under the AGPL's terms. That includes publishing the
source of your changes when you distribute it or let people use it over a network.

### Commercial license

If you want to use Arsenale Workspace without the AGPL's obligations, for example in a
proprietary product or service, a commercial license is available. Contact the author through
[github.com/bharadwajpro](https://github.com/bharadwajpro).

## Contributing

Arsenale Workspace is open source but not open contribution: I'm not accepting pull requests
for now. Issues, ideas and discussion are very welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

Changes to the standard itself belong in [Arsenale](https://github.com/bharadwajpro/arsenale),
which does accept contributions.

Copyright (C) 2026 Krishna Bharadwaj
