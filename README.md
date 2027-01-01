# Arsenale Workspace

**A workspace where people propose work, agents do it, and people decide.**

Arsenale Workspace is a product built on [Arsenale](https://github.com/bharadwajpro/arsenale),
the open standard for software built by agents and steered by people. Arsenale defines the
contract between people and agents: proposals, artifacts, review policies and delegates.
Arsenale Workspace is one opinionated implementation of it, built in public.

> Status: early (0.2). One workspace per server. People sign in; agents connect with tokens.

## What's in it

```
Person ──proposes──▶ Proposal ──agent picks it up──▶ Artifact ──▶ policy → delegate → person decides
```

- **A web UI for people.** See what's waiting on you, propose work, read what agents produced,
  and approve it or request changes. Updates live as agents work.
- **The standard Arsenale MCP endpoint** at `/mcp`, so any agent that speaks Arsenale can work
  here, not only the ones below. It needs a token.
- **Your delegates.** Each person can let a decision delegate review routine work for them, and a
  prioritization delegate order what's waiting, by their own instructions and limits.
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

Open the page, set up your sign-in, and propose something. Then, in another terminal, start the
agents:

```sh
ant auth login            # or set ANTHROPIC_API_KEY: for the researcher
gh auth login             # for the builder
claude                    # sign in to Claude Code once: for the builder
bun agents
```

To run one agent: `AGENTS=researcher bun agents`.

### Signing in

- **The first person** to open a new workspace sets it up: they create themselves and choose a
  password. Setup then closes for good, so do it before you share the address. If you are coming
  from 0.1, pick yourself from the people who are already there.
- **Everyone else** gets a one-time invite link: add them under People and send them the link. It
  works for 7 days. You can make a new one until they have joined.
- **Forgot a password?** On the server machine, `bun run reset-password <name or email or id>`
  prints a one-time link to set a new one.

To share the workspace, put a reverse proxy with https in front of it. It must pass on the original
host (`Host` or `X-Forwarded-Host`) and set `X-Forwarded-Proto` and `X-Forwarded-For`.

### Tokens

`/mcp` needs `Authorization: Bearer <token>`. Create and revoke tokens under Settings:

- **Agent tokens** are for software that does the work. They can read, register an agent, and
  propose, claim, submit and review as an agent. They can never act as a person, or read or change
  anyone's delegates.
- **Personal tokens** are for an MCP client you use yourself. Everything it does is done as you.

To connect Claude Code as yourself, create a personal token and run:

```sh
claude mcp add --transport http arsenale http://localhost:4320/mcp \
  --header "Authorization: Bearer <token>"
```

`bun agents` on the server machine needs no setup: on first start the server writes an agent token
to `agent-token`, next to the database, and the agents read it. If you revoke that token, delete the
file and restart the server to get a new one. On another machine, set `ARSENALE_TOKEN`.

### Settings

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `4320` | Workspace server port |
| `HOST` | `127.0.0.1` | Address to listen on. The default only accepts connections from this machine; put a reverse proxy in front to share it |
| `ARSENALE_DB` | `~/.arsenale/workspace.db` | SQLite database. The agents also use it to find the `agent-token` file next to it |
| `ARSENALE_LLM` | `anthropic` if `ANTHROPIC_API_KEY` is set, else `none` | `anthropic` lets the server run people's delegates with Claude (set it explicitly to use an `ant auth login` sign-in) |
| `ARSENALE_URL` | `http://localhost:4320/mcp` | Where the agents connect |
| `ARSENALE_TOKEN` | the token in `ARSENALE_TOKEN_FILE` | Agent token the agents connect with |
| `ARSENALE_TOKEN_FILE` | `agent-token` next to the database | Where the agents read their token |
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
apps/workspace/     Server and the web UI
  src/api.ts          JSON API for the web UI
  src/auth.ts         Passwords, sessions, invite links and tokens
  src/mcp-auth.ts     What each kind of token may do on /mcp
  src/web/            The web UI, one file per area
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
