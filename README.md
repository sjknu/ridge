# ridge

A coding agent for R that lives in your terminal and works in a **live R session**.

Created by **Sven Jesper Knudsen**, Recovering Statistician.

Most coding agents read and write files and guess at the rest. ridge keeps a real R process running beside the
conversation. The model inspects your data, reads the documentation of the package versions you actually have
installed, runs the code it writes and sees the plots it draws, so what it tells you rests on what R did, not on what
it remembers.

## What it does

- **Live R session.** Objects, loaded packages and options persist between the model's calls. You share the session:
  type `!ls()` or any other R code at the prompt and the model is told what you ran and what it printed.
- **Installed-version help.** The model reads help pages rendered from your library, so arguments and defaults match
  your versions.
- **Plots as images.** Plots drawn in the session are sent to the model, so it can check its own figures.
- **A viewer in your browser.** Every plot from the session, yours or the model's, appears live on a local page with
  a history to step back through. `View(df)` shows a data frame there as a table, and printing an HTML widget
  (plotly, leaflet, DT) shows the widget.
- **Risk-aware approvals.** Before R code runs, R's own parser lists the functions it refers to. Code that deletes
  files, installs packages, uses the network, runs system commands or quits R is confirmed with you first, with the
  reason shown. Ordinary analysis code runs without interruption.
- **Project tools.** Read, search, edit and create files inside the project folder (never outside it), and run shell
  commands for git, Quarto and the like.
- **Base R only on the R side.** Nothing needs to be installed into your R library, and renv projects work as they are.
- **Claude through the Claude API or Microsoft Foundry.**

## Requirements

- Node.js 22.18 or newer (runs the TypeScript sources directly; there is no build step)
- R 4.1 or newer. It does not need to be on `PATH`: the newest installation in the usual places is found
  automatically. Developed and tested with R 4.4.2 on Windows 11.

## Set up

```sh
npm install
npm link            # makes the `ridge` command
ridge doctor        # checks R and the provider settings without sending a request
```

Credentials, one of:

- **Microsoft Foundry:** set `ANTHROPIC_FOUNDRY_RESOURCE` and `ANTHROPIC_FOUNDRY_API_KEY`. The model is the name of a
  deployment in your resource: `ANTHROPIC_DEFAULT_OPUS_MODEL` is used when set, otherwise pass `--model`.
- **Claude API:** `ant auth login`, or set `ANTHROPIC_API_KEY`
  ([ant CLI](https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart)).

`ridge doctor --live` sends one small test request to confirm the model answers.

## Use

```sh
ridge                                   # interactive session in the current folder
ridge "why does test-clean.R fail?"     # one task, then exit; the answer goes to stdout
git diff | ridge -p "review this diff"  # the task can come from stdin
```

In a session:

| Input | Effect |
|---|---|
| `!<R code>` | run R code yourself in the shared session |
| `/status` | model, R session, context size and token use |
| `/clear` | start a new conversation (the R session keeps its objects) |
| `/restart` | restart the R session |
| `/plots` | open the viewer in your browser |
| `/approval ask\|auto\|full`, `/model <name>`, `/effort <level>` | change a setting |
| `/exit`, Ctrl+D | leave |
| Ctrl+C | stop the current reply |

The viewer opens by itself the first time something is drawn; `--no-viewer` turns it off, and `BROWSER=none` keeps
it from starting a browser (`/plots` then prints the address). The page is served to this machine only, at an address
that cannot be guessed, and its files are removed when ridge exits.

A line ending in `\` continues on the next line. If the project has an `AGENTS.md` (or `RIDGE.md`), its content is
given to the model as project instructions.

### Approval modes

| Mode | Confirms |
|---|---|
| `ask` | everything that changes something: file writes, shell commands, R code that does more than compute and print |
| `auto` (default) | only risky actions: shell commands, and R code classed as dangerous |
| `full` | nothing |

When asked, answer `y`, `a` (always, for that kind of action in this session), `n`, or type what the model should do
instead. In a run without a terminal, actions that need confirmation are declined unless `--approval full` is set.

The classification guides the prompts; it is **not a sandbox**. R can reach any function indirectly, so code that sets
out to hide what it does is not caught. Use `ask` mode, or a disposable environment, for code you do not trust.

### Options

`ridge --help` lists them all: `--model`, `--provider`, `--effort`, `--approval`, `--r`, `--vanilla`, `--cwd`,
`--timeout`, `--max-tokens`, `--thinking`, `--no-viewer`. Each can also be set as an environment variable (`RIDGE_MODEL`,
`RIDGE_APPROVAL`, and so on).

## Known limits

- **Interrupting R on Windows restarts it.** Windows has no signal that stops a computation and keeps the process, so
  Ctrl+C during a long R call ends the session and a new one starts on the next call (objects are lost, and the model
  is told). The per-call time limit (`--timeout`) is cooperative and keeps the session when R is able to yield.
- **Git Bash's default terminal (mintty)** does not present a real terminal to Node. Use Windows Terminal, PowerShell
  or `winpty` for the interactive session; one-task runs work everywhere.
- Very long conversations are not compacted yet; `/clear` starts a new one when the context fills up.
- No model fallback after a refusal: the request is removed from the conversation and you are told.

## Development

```sh
npm test            # unit tests, a live R session, and the CLI against a local stand-in for the provider
npm run typecheck
```

Layout:

```
bin/ridge.mjs       launcher
src/cli.ts          arguments, interactive session, doctor
src/agent.ts        conversation and the model/tool loop
src/provider.ts     Claude API and Foundry clients, error messages
src/prompt.ts       system prompt
src/approval.ts     approval policy
src/ui.ts           terminal output and prompts
src/banner.ts       the start screen's R logo
src/viewer.ts       the plot, table and widget viewer page
src/r/              locating R, the session process, the base-R sidecar, risk classification
src/tools/          run_r, r_help, r_restart, file tools, shell
docs/research/      notes from probing the development machine
```

The tests need no credentials and send nothing to a model provider.

## Author and licence

ridge is written by Sven Jesper Knudsen, Recovering Statistician.
Copyright (c) 2026-2027 Sven Jesper Knudsen. Licensed under the GNU General Public License,
version 3 or later, the same family of licences as R itself; see [LICENSE](LICENSE).
