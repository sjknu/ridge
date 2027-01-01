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
- **A script pane.** The terminal shows an R script above the conversation. Ctrl+R runs it line by line in the shared
  session, as in R's own script editor, and the model sees what you ran.
- **From conversation to script.** The model sees the script as you see it, unsaved changes, cursor and selection
  included, and writes code it has run into it, so what you work out together ends up as a script that runs. Its
  lines are marked in the margin and Ctrl+Z takes them back.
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

In a session the terminal is split in three: the **script pane** at the top, the conversation and R output in the
middle, and the `R>` command line at the bottom.

| Input | Effect |
|---|---|
| Ctrl+R | run the script's current line in the R session and move to the next line with code. A line that starts an unfinished expression (`function(x) {`, a trailing `\|>` or `+`, an open bracket) takes the lines that complete it. With text selected, runs the selection. Works from either pane |
| Ctrl+G | ask the model about the script where the cursor is. On a comment (`# boxplot of mpg by cyl`), it writes the code the comment asks for beneath it. On code, or on selected lines, it runs it and fixes what is wrong. Works from either pane |
| F6, Ctrl+Up, Ctrl+Down | switch between the script and the command line |
| Ctrl+S, `/save [file]` | save the script |
| `/open <file>` | open an R script in the pane (a new one if the file does not exist); `--script <file>` does this at start |
| `/keep`, `/keep all` | put the code of the model's last reply into the script, below the cursor's line: the code blocks it showed, or else the last code it ran. `all` takes everything it ran successfully in that reply. No request is sent to the model |
| `/script [what]` | have the model turn the conversation into a script that runs from top to bottom: the steps that worked, in order, without the dead ends. `what` narrows it, as in `/script only the model comparison` |
| PgUp, PgDn | scroll the output (from the command line) |

In the script: Shift+arrows select, Ctrl+A selects all, Ctrl+Z and Ctrl+Y undo and redo, Ctrl+X cuts (the line,
when nothing is selected), Ctrl+C copies a selection, Tab and Shift+Tab indent. Copied text also goes to the system
clipboard in terminals that accept it (OSC 52, as Windows Terminal does). `--plain` keeps the single line prompt
without the script pane, and so does a terminal smaller than 50 by 16.

#### Working on the script with the model

The conversation is where things are worked out; the script is what you keep. The two are connected in both
directions:

- **The model sees the pane.** With each message it is shown the script if it has changed since it last saw it,
  unsaved changes included. Select lines (Shift+arrows), go to the command line and type `make this a function` or
  `why is this slow?`: the message is about the selection, and the status line says so while lines are selected.
- **The model writes into the pane.** When you ask for something you will keep, it tries the code in the session
  and then puts it in the script, in the place it belongs. It changes the text in the editor, not the file: a green
  bar in the margin marks its lines, the cursor moves to the first of them so Ctrl+R steps through what it wrote,
  each change is one Ctrl+Z, and nothing is saved until you press Ctrl+S. While you are typing in the script, its
  changes leave your cursor where it is.
- **Ctrl+G asks from the script**, without a trip to the command line: write a comment saying what you want and
  press Ctrl+G on it, or press it on a line that fails to have it fixed.
- **`/keep` and `/script` move code the other way.** After an answer with code in it, `/keep` drops that code into
  the script at once. After a longer exploration, `/script` asks the model to write up what worked.

If the script's file changes on disk (another editor, or a tool), the pane reloads it, unless you have unsaved
changes.


| Input | Effect |
|---|---|
| `!<R code>` | run R code yourself in the shared session |
| `/status` | model, R session, context size and token use |
| `/clear` | start a new conversation (the R session keeps its objects) |
| `/restart` | restart the R session |
| `/plots` | open the viewer in your browser |
| `/open <file>`, `/save [file]` | open or save the script in the script pane |
| `/keep [all]`, `/script [what]` | take the code of the last reply, or the whole conversation, into the script |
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
`--timeout`, `--max-tokens`, `--thinking`, `--no-viewer`, `--script`, `--plain`. Each can also be set as an environment variable (`RIDGE_MODEL`,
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
src/screen.ts       the full-screen layout: script pane, output, command line
src/editor.ts       the script pane's text, selection, undo and line-by-line running
src/pane.ts         what the model is told about the script, and the requests of Ctrl+G and /script
src/trail.ts        the code of the model's last reply, for /keep
src/rsyntax.ts      where R statements end, and colouring
src/banner.ts       the start screen's R logo
src/viewer.ts       the plot, table and widget viewer page
src/r/              locating R, the session process, the base-R sidecar, risk classification
src/tools/          run_r, r_help, r_restart, file tools, shell, and the script pane's read_script, edit_script, write_script
docs/research/      notes from probing the development machine
```

The tests need no credentials and send nothing to a model provider.

## Author and licence

ridge is written by Sven Jesper Knudsen, Recovering Statistician.
Copyright (c) 2026-2027 Sven Jesper Knudsen. Licensed under the MIT licence, the permissive
licence most commonly used for R packages, and compatible with R's GPL; see [LICENSE](LICENSE).
