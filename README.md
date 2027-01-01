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
  prioritization delegate order what's waiting, by their own instructions and limits. They can run as
  Claude Code in a Rex tab too.
- **Two agents** to start with:
  - **Researcher** answers `research` proposals with a sourced report, using Claude Code with web
    search. It can read the project's code, but not change it.
  - **Builder** turns `improvement` and `new_project` proposals into GitHub pull requests,
    using Claude Code in the project's directory. Your comments on a rejected pull request go
    back to Claude Code on the same branch. Approving it merges it.
- **Work you can watch.** Each job runs Claude Code in its own terminal tab in
  [Rex](https://superlogical.com), and the tab closes when the job is done.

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

Open the page, set up your sign-in, add a project, and propose something. Then, in another
terminal, start the agents. They need a running [Rex](https://superlogical.com) server:

```sh
gh auth login             # for the builder
claude                    # sign in to Claude Code once
bun agents
```

To run one agent: `AGENTS=researcher bun agents`.

### Projects

Under Projects, give each project a name and its directory on this machine, then pick it when you
propose. Type the path, or use Browse to pick the directory from a tree. Agents only ever work in
directories added there.

- **An existing directory** needs a git repository with a GitHub remote named `origin` for the
  builder. The researcher can read any directory.
- **A new directory:** tick "Create this directory", or pick where it goes under Browse and choose
  "Start a new directory". Then make a "New project" proposal. The builder creates the directory and
  a private GitHub repository for it.

The builder works on a branch in the directory itself, and switches back to your branch when it's
done. If you have uncommitted changes there, it tells you and waits until you commit or stash them.
Don't edit files in the directory while it works: everything in it goes into its commit.

### Watching the agents

The tabs open in a Rex session called `arsenale`, without taking your focus. You can type in them
like in any Claude Code session. If Claude Code needs an answer, such as whether you trust a folder
it hasn't seen before, the agent says so on the proposal. When a job fails, its tab is closed too,
and the note on the proposal has the command that reopens the conversation.

### Running your delegates

Your delegates are private, so the agents can only run them with a personal token of yours. Create one
under Settings, and put it on the machine where the agents run:

```sh
install -m 600 /dev/null ~/.arsenale/delegate-tokens
$EDITOR ~/.arsenale/delegate-tokens       # one token per line, for everyone whose delegates run here
```

Then write their instructions and turn them on under "Your delegates". The agents notice by themselves.

- **The decision delegate** opens a tab for each artifact waiting on you. It reads the artifact, a
  pull request's whole diff (with your `gh` sign-in), and the project's code. It only recommends: you
  see what it would do and why, and you decide. It skips what is above the risk you allow, so raise
  "Highest risk it may decide on" to get recommendations on bigger changes.
- **The prioritization delegate** opens a tab when something new is waiting, and orders it.

After you change a delegate it looks again at everything that is still waiting. The first time a
delegate works outside a project, Claude Code asks in the tab whether you trust
`~/.arsenale/agents/delegates`, an empty folder. Until you answer, that delegate waits.

If the server has a model of its own (`ARSENALE_LLM`), it runs the delegates itself, and its decision
delegate does approve within your limits. Leave the token file out then.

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
| `AGENTS` | `researcher,builder,delegates` | Which agents to run |
| `ARSENALE_DELEGATE_TOKENS_FILE` | `delegate-tokens` next to the database | Personal tokens of the people whose delegates the agents run, one per line |
| `ARSENALE_PROJECTS` | `projects.json` next to the database | Where the agents read the projects and their directories |
| `ARSENALE_PRIVATE` | `private.txt` next to the database | What the builder must never send to GitHub, one per line |
| `REX_SESSION_NAME` | `arsenale` | Rex session the agents open their tabs in |
| `RESEARCHER_MODEL` | Claude Code's default | Model for research |
| `BUILDER_MODEL` | Claude Code's default | Model for the builder |
| `DELEGATES_MODEL` | Claude Code's default | Model for the delegates |
| `BUILDER_CREATE_REPOS` | `true` | Let the builder create a private repo for a new project |
| `BUILDER_MERGE_ON_APPROVAL` | `true` | Merge a pull request when it's approved |

### What the agents can reach

Claude Code is confined to the project's directory. On Linux this needs `bubblewrap` and `socat`;
without a working sandbox the agents refuse to run.

- **Shell commands** (builder only) run in
  [Claude Code's sandbox](https://code.claude.com/docs/en/sandboxing). They can write only to the
  directory, a temporary folder and a download cache in `~/.arsenale/agents/cache`. In your home
  directory they can read only the project and installed toolchains. They can connect only to package
  registries. To allow another host, add it to `sandbox.network.allowedDomains` in
  `~/.claude/settings.json`.
- **File tools** can't read or change anything outside the directory either, nor its `.git` and
  `.claude` folders. Your MCP servers aren't loaded.
- **Delegates** can read the project and what they were given to judge. Reading is all they can do: they
  can't run commands, change files or go online, and the token isn't within their reach. A token in `delegate-tokens` can do
  everything its person can, so the file must be readable only by you.
- **Web search and fetch** work for the researcher and the builder, so what they read in a project could end up in a
  request to a website.

Claude Code doesn't commit, push or use `gh`. The builder does, outside the sandbox and with your
sign-in, and without running the repository's git hooks. This guards against mistakes more than
against a determined attacker: review a pull request before you run its code yourself, and remember
that everyone who can sign in can add projects and propose work on them.

### What reaches GitHub

Before the builder pushes anything, it checks every new commit, its message and the pull request's
text. It stops, with nothing sent, when it finds:

- **Secrets:** private keys, tokens of well-known services, passwords in database URLs, and files such
  as `.env`.
- **Personal information:** the path of your home directory, the email addresses in your git
  configuration, and anything you list in `~/.arsenale/private.txt`. Put your other addresses, phone
  number or anything else there, one per line; lines starting with `#` are ignored.

The note on the proposal says where it found something, not what. The work stays on its local branch.
Names, and secrets without a recognizable form, are only caught if you list them. Claude Code is also
told to look for security problems in its change, but that is no guarantee: you still have to review it.

## Layout

```
apps/workspace/     Server and the web UI
  src/api.ts          JSON API for the web UI
  src/auth.ts         Passwords, sessions, invite links and tokens
  src/mcp-auth.ts     What each kind of token may do on /mcp
  src/projects.ts     Projects and their directories
  src/web/            The web UI, one file per area
apps/agents/        The researcher, the builder, and the loop they share
  src/delegates.ts    Runs people's delegates, with their own tokens
  src/terminal.ts     Runs Claude Code in a Rex tab
  src/confine.ts      Keeps it inside the project's directory
  src/sweep.ts        Checks for secrets and personal information before a push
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
