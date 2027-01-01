import { readFile, stat, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Agent, type AgentEvents, type TurnOutcome } from "./agent.ts";
import { ApprovalPolicy } from "./approval.ts";
import { banner } from "./banner.ts";
import { ScriptBuffer } from "./editor.ts";
import { resolveConfig, type ApprovalMode, type Config, type Effort } from "./config.ts";
import { ScriptPane, askRequest, distillRequest } from "./pane.ts";
import { PRODUCT, envName } from "./product.ts";
import { buildSystemPrompt, loadProjectInstructions, type PromptFacts } from "./prompt.ts";
import { createClient, credentialProblem, describeApiError } from "./provider.ts";
import { findR } from "./r/locate.ts";
import { RSessionManager } from "./r/session.ts";
import { Screen } from "./screen.ts";
import { editFileTool, listFilesTool, readFileTool, searchFilesTool, writeFileTool } from "./tools/files.ts";
import { describeSession, rHelp, rRestart, runR } from "./tools/r.ts";
import { scriptTools } from "./tools/script.ts";
import { shellTool } from "./tools/shell.ts";
import { CodeTrail } from "./trail.ts";
import { clip, type Tool } from "./tools/types.ts";
import { LineReader, Terminal, type InputSource } from "./ui.ts";
import { Viewer, type ViewerOrigin } from "./viewer.ts";

const TOOLS: Tool[] = [runR, rHelp, rRestart, readFileTool, listFilesTool, searchFilesTool, editFileTool, writeFileTool, shellTool];

const HELP = `${PRODUCT.name} ${PRODUCT.version} - a coding agent for R with a live R session
by ${PRODUCT.author}, ${PRODUCT.authorTitle}

Usage
  ${PRODUCT.name}                     start an interactive session in the current folder
  ${PRODUCT.name} "question or task"  run one task and exit (also: -p, or pipe the task on stdin)
  ${PRODUCT.name} doctor              check the R installation and provider settings (add --live to send one test request)

Options
  --model <name>         model to use (on Foundry: the name of your deployment)
  --provider <name>      anthropic or foundry (default: detected from the environment)
  --effort <level>       low, medium, high, xhigh, max or default (default: high)
  --approval <mode>      ask, auto or full (default: auto)
                           ask   confirm everything that changes something
                           auto  confirm only risky actions
                           full  never confirm
  --r <path>             R home folder, Rscript or Rterm to use (default: newest R found)
  --vanilla              start R with --vanilla (no profiles, no renv activation)
  --cwd <folder>         project folder (default: current folder)
  --timeout <seconds>    time limit for one R evaluation or shell command (default: 120)
  --max-tokens <n>       output limit per model reply (default: 64000)
  --thinking <mode>      adaptive or off (off is only for older models that reject adaptive thinking)
  --no-viewer            do not start the plot viewer
  --script <file>        open this R script in the script pane
  --plain                a plain line prompt instead of the full-screen layout with the script pane
  -p, --print            run the given task and exit, even in a terminal
  -h, --help             show this help
  -v, --version          show the version

Every option can also be set as an environment variable: ${envName("MODEL")}, ${envName("PROVIDER")}, ${envName("EFFORT")},
${envName("APPROVAL")}, ${envName("R")}, ${envName("R_VANILLA")}, ${envName("TIMEOUT")}, ${envName("MAX_TOKENS")}, ${envName("THINKING")}.

In a session
  /help      this list                 /status    model, R session and token use
  /clear     start a new conversation  /restart   restart the R session
  /plots     open the viewer: plots, View() tables and HTML widgets from the session, in your browser
  /open <file>   edit an R script in the script pane (a new file if it does not exist)
  /save [file]   save the script (also Ctrl+S)
  /keep [all]    put the code from the model's last reply into the script, below the cursor's line
                 (all: everything it ran successfully in that reply)
  /script [what] have the model turn this conversation into a script that runs from top to bottom
  /approval <mode>   /model <name>   /effort <level>   change a setting
  /exit      leave (also Ctrl+D)
  !<R code>  run R code yourself in the shared session, for example: !ls()
  A line ending in \\ continues on the next line. Ctrl+C stops the current reply.

Script pane (the top of the screen)
  Ctrl+R     run the current line in the R session and move to the next; an unfinished expression takes
             the lines that complete it. With text selected, runs the selection. Works from either pane.
  Ctrl+G     ask the model about the script where the cursor is: on a comment, it writes the code the
             comment asks for beneath it; on code (or selected lines), it runs it and fixes what is wrong.
  The model sees the script, your cursor and your selection: select lines, then type what you want done
  with them. What it writes is marked in the margin; Ctrl+Z in the script takes it back.
  F6         switch between the script and the command line (also Ctrl+Up, Ctrl+Down)
  Shift+arrows select   Ctrl+A select all   Ctrl+Z/Ctrl+Y undo/redo   Ctrl+X cut   Ctrl+C copy (with a selection)
  PgUp/PgDn  scroll the output (from the command line)`;

const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max", "default"];
const APPROVALS: readonly ApprovalMode[] = ["ask", "auto", "full"];

interface Session {
  config: Config;
  r: RSessionManager;
  facts: PromptFacts;
}

async function prepare(config: Config, viewDir?: string): Promise<Session> {
  const r = new RSessionManager({ cwd: config.cwd, rPath: config.rPath, vanilla: config.rVanilla, viewDir });
  const facts: PromptFacts = { projectInstructions: await loadProjectInstructions(config.cwd) };
  try {
    await r.get();
    facts.r = await describeSession({ r });
  } catch (error) {
    facts.rProblem = error instanceof Error ? error.message : String(error);
  }
  return { config, r, facts };
}

function tokens(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n);
}

async function doctor(config: Config, live: boolean): Promise<number> {
  const out = (label: string, value: string) => console.log(`${label.padEnd(14)}${value}`);
  let failures = 0;
  out("Node", process.version);
  out("Project", config.cwd);

  const installs = findR(config.rPath);
  if (installs.length === 0) {
    out("R", "NOT FOUND - install R, or point to it with --r or R_HOME");
    failures++;
  } else {
    installs.forEach((install, i) => out(i === 0 ? "R (in use)" : "R (other)", `${install.executable}  [${install.source}]`));
    const r = new RSessionManager({ cwd: config.cwd, rPath: config.rPath, vanilla: config.rVanilla });
    try {
      const started = performance.now();
      const session = await r.get();
      const info = await describeSession({ r });
      out("R session", `${session.hello.r}, started in ${((performance.now() - started) / 1000).toFixed(1)} s`);
      out("  UTF-8", session.hello.utf8 ? "yes" : "NO - non-ASCII text may be garbled");
      out("  plots", session.hello.png ? "PNG" : "PDF only (plots cannot be shown to the model)");
      out("  renv", info.renv ?? "inactive");
      out("  library", info.libpaths ?? "unknown");
    } catch (error) {
      out("R session", `FAILED - ${error instanceof Error ? error.message : String(error)}`);
      failures++;
    } finally {
      await r.dispose();
    }
  }

  out("Provider", config.provider);
  out("Model", config.model);
  out("Effort", config.effort);
  out("Approval", config.approval);
  const problem = credentialProblem(config);
  if (problem) {
    out("Credentials", `MISSING - ${problem}`);
    failures++;
  } else if (config.provider === "foundry") {
    out("Credentials", "Foundry resource and API key are set");
  } else {
    out("Credentials", process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ? "API key or token is set" : "no key in the environment; a signed-in profile will be used if there is one");
  }

  if (live && !problem) {
    try {
      const stream = createClient(config).messages.stream({
        model: config.model,
        max_tokens: 2000,
        tools: [{ name: "ping", description: "Reply to a ping.", input_schema: { type: "object", properties: {}, required: [] }, eager_input_streaming: true }],
        messages: [{ role: "user", content: "Reply with the single word: ready" }],
        ...(config.adaptiveThinking ? { thinking: { type: "adaptive" as const } } : {}),
        ...(config.effort !== "default" ? { output_config: { effort: "low" as const } } : {}),
      });
      const message = await stream.finalMessage();
      const text = message.content.map((block) => (block.type === "text" ? block.text : "")).join("").trim();
      out("Live request", `ok - the model replied "${text}" (${message.usage.input_tokens} in, ${message.usage.output_tokens} out)`);
    } catch (error) {
      out("Live request", `FAILED - ${describeApiError(error, config)}`);
      failures++;
    }
  } else if (!live) {
    out("Live request", "not sent (add --live to send one small test request)");
  }
  return failures === 0 ? 0 : 1;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

const OUTCOME_EXIT: Record<TurnOutcome, number> = { done: 0, interrupted: 130, truncated: 1, refused: 1, context_full: 1 };

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      provider: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      thinking: { type: "string" },
      "max-tokens": { type: "string" },
      approval: { type: "string" },
      cwd: { type: "string" },
      r: { type: "string" },
      vanilla: { type: "boolean" },
      timeout: { type: "string" },
      print: { type: "boolean", short: "p" },
      live: { type: "boolean" },
      "no-viewer": { type: "boolean" },
      script: { type: "string" },
      plain: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });

  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (values.version) {
    console.log(`${PRODUCT.name} ${PRODUCT.version}\nCopyright (c) 2026-2027 ${PRODUCT.author}`);
    return 0;
  }

  const config = resolveConfig({ ...values, maxTokens: values["max-tokens"], cwd: values.cwd ? resolve(values.cwd) : undefined });

  if (positionals[0] === "doctor" && positionals.length === 1) return doctor(config, values.live === true);

  let task = positionals.join(" ").trim();
  if (!task && !process.stdin.isTTY) task = await readStdin();
  const oneShot = values.print === true || task !== "";
  if (values.print && !task) throw new Error("--print needs a task, as an argument or on stdin.");

  const client = createClient(config);
  // The viewer belongs to an interactive session; a one-task run has nobody watching a browser.
  const viewer = !oneShot && values["no-viewer"] !== true ? await Viewer.start() : undefined;
  const session = await prepare(config, viewer?.dir);
  const policy = new ApprovalPolicy(config.approval);

  // An interactive session fills the terminal: script pane, output, command line. --plain, a small window or an
  // output that is not a terminal give the line prompt instead, where one readline interface serves both the
  // prompt and approval questions.
  const interactiveInput = process.stdin.isTTY === true;
  const fullScreen =
    !oneShot && interactiveInput && process.stdout.isTTY === true && values.plain !== true && (process.stdout.rows ?? 0) >= MIN_ROWS && (process.stdout.columns ?? 0) >= MIN_COLUMNS;
  const script = new ScriptBuffer();
  if (values.script) {
    if (!fullScreen) throw new Error("--script needs the full-screen layout: an interactive terminal of at least 50 by 16, without --plain.");
    await openScript(script, resolve(config.cwd, values.script));
  }
  let onInterrupt = () => undefined as void;
  let onSave = () => undefined as void;
  const screen = fullScreen
    ? new Screen({ input: process.stdin, output: process.stdout, script, cwd: config.cwd, onInterrupt: () => onInterrupt(), onSave: () => onSave() })
    : undefined;
  const rl = interactiveInput && !screen ? createInterface({ input: process.stdin, output: oneShot ? process.stderr : process.stdout }) : undefined;
  const reader: InputSource | undefined = screen ?? (rl ? new LineReader(rl) : undefined);
  const chrome = screen?.sink ?? (oneShot ? process.stderr : process.stdout);
  const ui = new Terminal({ out: screen?.sink ?? process.stdout, chrome, reader });
  // With the script pane on screen, the model can read and change it, and is told how it is meant to be used.
  const pane = screen ? new ScriptPane(script, config.cwd) : undefined;
  if (pane && screen) pane.focused = () => screen.scriptFocused;
  session.facts.scriptPane = pane !== undefined;
  /** The code of the latest reply from the model, for /keep. */
  const trail = new CodeTrail();
  const events: AgentEvents = {
    text: (delta) => (trail.text(delta), ui.text(delta)),
    textEnd: () => (trail.textEnd(), ui.textEnd()),
    thinking: () => ui.thinking(),
    toolStart: (tool, assessment) => ui.toolStart(tool, assessment),
    toolEnd: (tool, assessment, output) => {
      if (tool.name === runR.name && !output.isError && assessment.detail) trail.ran(assessment.detail);
      ui.toolEnd(tool, assessment, output);
    },
    notice: (message) => ui.notice(message),
    approve: (tool, assessment) => ui.approve(tool, assessment),
  };
  const agent = new Agent({
    client,
    config,
    system: buildSystemPrompt(config, session.facts),
    tools: pane ? [...TOOLS, ...scriptTools(pane)] : TOOLS,
    r: session.r,
    policy,
    events,
  });

  /** Who is running R code right now, for the viewer's captions. */
  let origin: ViewerOrigin = "model";
  session.r.onResult = (code, result) => {
    if (!viewer || viewer.add(code, result, origin).length === 0 || viewer.opened) return;
    viewer.open();
    ui.line(ui.paint("green", "  ▣ viewer opened in your browser") + ui.paint("gray", "  (/plots opens it again)"));
  };

  let turn: AbortController | undefined;
  let lastInterrupt = 0;
  onInterrupt = () => {
    if (turn && !turn.signal.aborted) {
      ui.line(ui.paint("yellow", "Stopping..."));
      turn.abort();
    } else if (!turn && Date.now() - lastInterrupt < 2000) {
      if (screen) screen.requestExit();
      else reader?.close();
    } else if (!turn) {
      lastInterrupt = Date.now();
      ui.line(ui.paint("dim", "(press Ctrl+C again, or type /exit, to leave)"));
      rl?.prompt();
    }
  };
  rl?.on("SIGINT", onInterrupt);
  process.on("SIGINT", onInterrupt);

  const runTurn = async (text: string): Promise<TurnOutcome | "failed"> => {
    turn = new AbortController();
    screen?.setBusy("working");
    trail.begin();
    // The marks in the margin of the script show what the latest reply wrote.
    script.clearMarks();
    const changesBefore = pane?.changes ?? 0;
    if (pane) pane.firstChange = undefined;
    try {
      const outcome = await agent.runTurn(text, turn.signal);
      if (outcome === "interrupted") ui.line(ui.paint("yellow", "Interrupted."));
      return outcome;
    } catch (error) {
      ui.line(ui.paint("red", `Error: ${describeApiError(error, config)}`));
      return "failed";
    } finally {
      trail.end();
      if (pane && pane.changes > changesBefore) {
        const at = pane.firstChange === undefined ? "" : ` from line ${pane.firstChange + 1}`;
        ui.line(ui.paint("green", `  ✎ script changed${at}`) + ui.paint("gray", "  Ctrl+R runs it line by line · Ctrl+Z in the script (F6) takes a change back · Ctrl+S saves"));
      }
      turn = undefined;
      screen?.setBusy(undefined);
    }
  };

  /** Saves the script to its file, or to `target` (which becomes its file). */
  const saveScript = async (target?: string): Promise<void> => {
    const file = target ? resolve(config.cwd, target) : script.file;
    if (!file) {
      ui.line("The script has no file yet: name one with /save <file>, for example /save analysis.R");
      return;
    }
    try {
      await writeFile(file, script.fileText, "utf8");
      script.file = file;
      script.dirty = false;
      script.diskTime = (await stat(file)).mtimeMs;
      screen?.flash(`Saved ${relative(config.cwd, file) || file}.`);
    } catch (error) {
      ui.line(ui.paint("red", `Could not save the script: ${error instanceof Error ? error.message : String(error)}`));
    }
  };
  onSave = () => void saveScript();

  /** Picks up changes made to the script's file elsewhere (by the model, or another editor). */
  const syncScript = async (): Promise<void> => {
    if (!script.file) return;
    const time = await stat(script.file).then((info) => info.mtimeMs, () => undefined);
    if (time === undefined || time === script.diskTime) return;
    if (script.dirty) {
      script.diskTime = time;
      ui.notice(`${relative(config.cwd, script.file)} changed on disk. The script pane keeps your unsaved version; /open it again to load the file.`);
      return;
    }
    const { row } = script.cursor;
    await openScript(script, script.file);
    script.cursor = { row: Math.min(row, script.lines.length - 1), col: 0 };
    screen?.flash(`Reloaded ${relative(config.cwd, script.file)}: it changed on disk.`);
  };

  try {
    if (session.facts.rProblem) ui.notice(`R is not available: ${session.facts.rProblem}`);

    if (oneShot) {
      const outcome = await runTurn(task);
      return outcome === "failed" ? 1 : OUTCOME_EXIT[outcome];
    }
    if (!reader) throw new Error("No task given and input is not a terminal.");

    const label = (name: string) => ui.paint("gray", name.padEnd(9));
    const approvalColour = ({ ask: "green", auto: "yellow", full: "red" } as const)[config.approval];
    const rVersion = /R version [\d.]+/.exec(session.facts.r?.version ?? "")?.[0];
    ui.line();
    for (const line of banner(ui.colorDepth, [
      `${ui.paint(["bold", "blueBright"], PRODUCT.name)} ${ui.paint("gray", `v${PRODUCT.version}`)}  the R coding agent with a live session`,
      ui.paint("gray", "by ") + ui.paint("yellow", PRODUCT.author) + ui.paint("gray", `, ${PRODUCT.authorTitle}`),
      "",
      label("model") + ui.paint("magenta", config.model) + ui.paint("gray", ` via ${config.provider}`),
      label("R") + (rVersion ? ui.paint("blueBright", rVersion) : ui.paint("red", "not available")) + (session.facts.r?.renv === "active" ? ui.paint("green", "  renv active") : ""),
      label("approval") + ui.paint(approvalColour, config.approval),
      label("project") + ui.paint("cyan", config.cwd) + (session.facts.projectInstructions ? ui.paint("gray", ` + ${session.facts.projectInstructions.file}`) : ""),
    ])) ui.line(line);
    ui.line();
    ui.line(`  ${ui.paint("gray", "Type a task,")} ${ui.paint("cyan", "/help")} ${ui.paint("gray", "for commands,")} ${ui.paint("blueBright", "!code")} ${ui.paint("gray", "to run R yourself,")} ${ui.paint("green", "/plots")} ${ui.paint("gray", "for the viewer.")}`);

    if (screen) {
      ui.line(`  ${ui.paint("gray", "The script pane is above:")} ${ui.paint("cyan", "F6")} ${ui.paint("gray", "to edit it,")} ${ui.paint("blueBright", "Ctrl+R")} ${ui.paint("gray", "to run it line by line,")} ${ui.paint("cyan", "/open file.R")} ${ui.paint("gray", "to load a script.")}`);
      ui.line(`  ${ui.paint("gray", "The model sees it and writes into it. Write a comment saying what you want and press")} ${ui.paint("blueBright", "Ctrl+G")}${ui.paint("gray", ";")}`);
      ui.line(`  ${ui.paint("gray", "select lines and say what to do with them;")} ${ui.paint("cyan", "/keep")} ${ui.paint("gray", "takes the code of a reply,")} ${ui.paint("cyan", "/script")} ${ui.paint("gray", "the whole conversation.")}`);
    }

    /** R code the user ran themselves since their last message; told to the model with the next one. */
    const ownRuns: string[] = [];
    /** Set after a reply, so the next prompt is set apart; script runs follow each other directly, like R's console. */
    let spacer = true;
    /** Set when /exit was refused once because the script has unsaved changes. */
    let exitWarned = false;

    /** Runs R code the user wrote (!code or a script line) and shows what R printed. */
    const runOwnR = async (code: string, fromScript: boolean): Promise<void> => {
      turn = new AbortController();
      origin = "you";
      screen?.setBusy("running R");
      try {
        const output = await runR.run({ code }, { config, r: session.r, signal: turn.signal });
        const shown = typeof output.content === "string" ? output.content : output.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
        // Line-by-line runs of assignments would otherwise fill the output with "(no output)".
        if (!(fromScript && shown === "(no output)")) ui.line(output.isError ? ui.paint("red", shown) : shown);
        ownRuns.push(`\`\`\`r\n${code}\n\`\`\`\nOutput:\n\`\`\`\n${clip(shown, 4000)}\n\`\`\``);
      } catch (error) {
        ui.line(ui.paint("red", error instanceof Error ? error.message : String(error)));
      } finally {
        origin = "model";
        turn = undefined;
        screen?.setBusy(undefined);
      }
    };

    /** Sends a message to the model, with what it has not been told yet: what the user ran, and the script pane. */
    const say = async (text: string): Promise<void> => {
      const preface = ownRuns.length ? `Since my last message I ran this myself in the R session:\n\n${ownRuns.join("\n\n")}\n\n` : "";
      ownRuns.length = 0;
      // A refused request is removed from the conversation, and the script that went with it is forgotten too.
      if ((await runTurn(preface + (pane?.note() ?? "") + text)) === "refused") pane?.forget();
      spacer = true;
    };

    /** /keep: puts the code of the latest reply from the model into the script, below the line the cursor is on. */
    const keep = (all: boolean): void => {
      const code = trail.latest(all);
      if (!code) {
        ui.line(all ? "The model ran no code successfully in its last reply with code." : "There is no code from the model to keep yet.");
        return;
      }
      const lines = code.split("\n");
      const { row } = script.cursor;
      const onBlank = script.line.trim() === "";
      script.replaceRows(onBlank ? row : row + 1, row + 1, lines, true);
      const from = script.cursor.row + 1;
      ui.line(
        ui.paint("green", `  ✎ kept ${lines.length} line${lines.length === 1 ? "" : "s"} in the script at line ${from}`) +
          ui.paint("gray", "  Ctrl+R runs it line by line · Ctrl+Z in the script (F6) takes it back"),
      );
    };

    for (;;) {
      if (!screen || spacer) ui.line();
      spacer = false;
      await syncScript();
      const next = await reader.next(ui.paint(["bold", "blueBright"], "R> "));
      if (next?.kind === "script") {
        await runOwnR(next.code, true);
        continue;
      }
      if (next?.kind === "ask") {
        // The script may have changed while the request waited its turn; ask about the lines as they are now.
        const now = script.lines.slice(next.target.from, next.target.to + 1).join("\n");
        if (now === next.target.text) await say(askRequest(next.target));
        else ui.line("The script changed before the model could look at those lines. Press Ctrl+G on them again.");
        continue;
      }
      let input = next === null ? null : next.text;
      while (input !== null && input.endsWith("\\")) {
        const more = await reader.ask(ui.paint("blue", " +  "));
        input = more === null ? input.slice(0, -1) : `${input.slice(0, -1)}\n${more}`;
      }
      if (input === null) break;
      const text = input.trim();
      if (!text) continue;

      if (text.startsWith("!")) {
        const code = text.slice(1).trim();
        if (code) await runOwnR(code, false);
        continue;
      }

      if (text.startsWith("/")) {
        const [command = "", ...rest] = text.split(/\s+/);
        const arg = rest.join(" ");
        if (command === "/exit" || command === "/quit") {
          if (!script.dirty || exitWarned) break;
          exitWarned = true;
          ui.notice("The script has unsaved changes. Save them with /save (or Ctrl+S), or /exit again to leave without saving.");
          continue;
        } else if (command === "/open") {
          if (!screen) ui.line("The script pane is not shown in this session (--plain).");
          else if (!arg) ui.line("Name the script to open: /open <file>");
          else if (script.dirty && !exitWarned) {
            exitWarned = true;
            ui.notice("The script has unsaved changes. Save them with /save (or Ctrl+S), or /open again to discard them.");
          } else {
            try {
              const created = await openScript(script, resolve(config.cwd, arg));
              ui.line(`${created ? "New script" : "Opened"} ${ui.paint("cyan", arg)}. ${ui.paint("gray", "F6 edits it; Ctrl+R runs it line by line.")}`);
              exitWarned = false;
            } catch (error) {
              ui.line(ui.paint("red", `Could not open ${arg}: ${error instanceof Error ? error.message : String(error)}`));
            }
          }
        } else if (command === "/save") {
          if (!screen) ui.line("The script pane is not shown in this session (--plain).");
          else await saveScript(arg || undefined);
        } else if (command === "/keep") {
          if (!screen) ui.line("The script pane is not shown in this session (--plain).");
          else if (arg && arg !== "all") ui.line("Use /keep for the code of the last reply, or /keep all for everything the model ran in it.");
          else keep(arg === "all");
        } else if (command === "/script") {
          if (!screen) ui.line("The script pane is not shown in this session (--plain).");
          else if (agent.messageCount === 0 && ownRuns.length === 0) ui.line("There is no conversation to turn into a script yet. Work something out first, then /script.");
          else await say(distillRequest(arg));
        } else if (command === "/help") ui.line(HELP.slice(HELP.indexOf("In a session")));
        else if (command === "/plots" || command === "/viewer") {
          if (viewer) {
            viewer.open();
            ui.line(`Viewer opened in your browser: ${ui.paint("cyan", viewer.url)}  ${ui.paint("gray", `(${viewer.items.length} item${viewer.items.length === 1 ? "" : "s"})`)}`);
          } else ui.line("The viewer is off for this session (--no-viewer).");
        }
        else if (command === "/clear") {
          agent.clear();
          ownRuns.length = 0;
          trail.clear();
          pane?.forget();
          ui.line("New conversation started. The R session keeps its objects; use /restart to reset it too.");
        } else if (command === "/restart") {
          try {
            const fresh = await session.r.restart();
            ui.line(`${ui.paint("blueBright", "R ")}restarted: ${fresh.hello.r}.`);
            ownRuns.push("(I restarted the R session; all objects and loaded packages from before are gone.)");
          } catch (error) {
            ui.line(ui.paint("red", `Could not restart R: ${error instanceof Error ? error.message : String(error)}`));
          }
        } else if (command === "/status") {
          const current = session.r.current;
          ui.line(`${ui.paint("blueBright", "Model      ")}${config.model} via ${config.provider}, effort ${config.effort}`);
          ui.line(`${ui.paint("blueBright", "Approval   ")}${policy.mode}`);
          ui.line(`R          ${current ? `${current.hello.r} (pid ${current.hello.pid})` : "not running; starts on next use"}`);
          ui.line(`${ui.paint("blueBright", "Project    ")}${config.cwd}`);
          ui.line(`${ui.paint("blueBright", "Context    ")}${tokens(agent.contextTokens)} tokens in the last request, ${agent.messageCount} messages`);
          ui.line(`${ui.paint("blueBright", "Used       ")}${tokens(agent.usage.input + agent.usage.cacheRead + agent.usage.cacheWrite)} in (${tokens(agent.usage.cacheRead)} from cache), ${tokens(agent.usage.output)} out`);
        } else if (command === "/approval") {
          if ((APPROVALS as readonly string[]).includes(arg)) {
            config.approval = policy.mode = arg as ApprovalMode;
            agent.system = buildSystemPrompt(config, session.facts);
            ui.line(`Approval mode is now ${arg}.`);
          } else ui.line(`Approval mode is ${policy.mode}. Change it with /approval ${APPROVALS.join("|")}.`);
        } else if (command === "/effort") {
          if ((EFFORTS as readonly string[]).includes(arg)) {
            config.effort = arg as Effort;
            ui.line(`Effort is now ${arg}.`);
          } else ui.line(`Effort is ${config.effort}. Change it with /effort ${EFFORTS.join("|")}.`);
        } else if (command === "/model") {
          if (arg) {
            config.model = arg;
            ui.line(`Model is now ${arg}.`);
          } else ui.line(`Model is ${config.model}. Change it with /model <name>.`);
        } else ui.line(`Unknown command ${command}. Type /help for the list.`);
        continue;
      }

      await say(text);
    }
    return 0;
  } finally {
    reader?.close();
    await session.r.dispose();
    await viewer?.close();
  }
}

const MIN_ROWS = 16;
const MIN_COLUMNS = 50;

/** Loads a script into the pane; a file that does not exist yet starts empty. Returns true for a new file. */
async function openScript(script: ScriptBuffer, file: string): Promise<boolean> {
  const info = await stat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (info && !info.isFile()) throw new Error("not a file");
  if (info && info.size > 5_000_000) throw new Error("the file is larger than 5 MB");
  script.load(info ? await readFile(file, "utf8") : "", file, info?.mtimeMs);
  return !info;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`${PRODUCT.name}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);
