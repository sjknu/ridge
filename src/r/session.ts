import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { open, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { findR, type RInstall } from "./locate.ts";

const MARK = "\x1eRIDGE\x1e";
const SIDECAR = join(dirname(fileURLToPath(import.meta.url)), "sidecar.R");
const OUTPUT_READ_LIMIT = 400_000; // bytes of captured console output read back per evaluation
const isWindows = process.platform === "win32";

export type REvalStatus =
  | "ok"
  | "error"
  | "parse_error"
  | "timeout"
  | "interrupted"
  | "internal_error"
  /** The R process was stopped by the host (hard timeout or user interrupt). All session state is gone. */
  | "killed"
  /** The R process ended by itself (quit() or a crash). All session state is gone. */
  | "exited";

export interface REvalResult {
  status: REvalStatus;
  /** Console output in order: printed values, cat(), messages and warnings. */
  output: string;
  /** True when `output` is only the head and tail of a larger output. */
  outputTruncated: boolean;
  /** Text written directly to the process's stderr or stdout, outside R's console. */
  stray: string;
  error?: string;
  traceback: string[];
  plots: string[];
  /** Tables and HTML output written for the viewer during this evaluation. */
  views: RView[];
  elapsedSec: number;
}

export interface RView {
  kind: "table" | "widget" | "html";
  path: string;
  title: string;
}

export interface RHello {
  r: string;
  version: string;
  pid: number;
  utf8: boolean;
  png: boolean;
  wd: string;
}

export interface REvalOptions {
  /** Cooperative limit enforced inside R; the process is stopped a little later if R does not yield. */
  timeoutSec?: number;
  signal?: AbortSignal;
}

export interface RSessionOptions {
  cwd: string;
  rPath?: string;
  vanilla?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Folder for plots and views that should outlive the R process: the folder the viewer serves. */
  viewDir?: string;
}

interface Pending {
  id: string;
  resolve: (reply: Record<string, unknown> | { dead: REvalStatus }) => void;
  stray: string[];
}

const hex = (text: string) => Buffer.from(text, "utf8").toString("hex");

/** Encodes a JavaScript string as an R string literal. */
export function rString(text: string): string {
  if (text.includes("\0")) throw new Error("R strings cannot contain NUL characters");
  return JSON.stringify(text.toWellFormed());
}

/** One live R process. Evaluations run one at a time, in order. */
export class RSession {
  readonly hello: RHello;
  readonly install: RInstall;
  #child: ChildProcessWithoutNullStreams;
  #pending: Pending | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #nextId = 0;
  #dead: REvalStatus | undefined;
  #stderrTail = "";

  private constructor(child: ChildProcessWithoutNullStreams, install: RInstall, hello: RHello) {
    this.#child = child;
    this.install = install;
    this.hello = hello;
  }

  static async start(options: RSessionOptions): Promise<RSession> {
    const env = options.env ?? process.env;
    const install = findR(options.rPath, env)[0];
    if (!install) {
      throw new Error(
        "No R installation found. Install R, or point to it with --r <path to R home or Rscript> or the R_HOME environment variable.",
      );
    }
    const child = spawn(install.executable, install.scriptArgs(SIDECAR, options.vanilla ?? false), {
      cwd: options.cwd,
      env: options.viewDir ? { ...env, RIDGE_VIEW_DIR: options.viewDir } : env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let session: RSession | undefined;
    let pendingHello: ((value: RHello | Error) => void) | undefined;
    const helloPromise = new Promise<RHello | Error>((resolve) => (pendingHello = resolve));
    let startupStderr = "";

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (session) session.#onStderr(chunk);
      else startupStderr = (startupStderr + chunk).slice(-4000);
    });

    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      if (session) return session.#onLine(line);
      const at = line.indexOf(MARK);
      if (at < 0) return; // startup noise from profiles
      try {
        const message = JSON.parse(line.slice(at + MARK.length)) as RHello & { id: string };
        if (message.id === "hello") pendingHello?.(message);
      } catch {
        /* not ours */
      }
    });

    child.on("error", (error) => pendingHello?.(error));
    child.on("exit", (code) => {
      pendingHello?.(new Error(`R exited during startup (code ${code}). ${startupStderr.trim()}`));
      if (session) session.#onExit();
    });

    const timer = setTimeout(() => pendingHello?.(new Error("R did not start within 60 seconds")), 60_000);
    const hello = await helloPromise;
    clearTimeout(timer);
    if (hello instanceof Error) {
      killTree(child);
      throw hello;
    }
    session = new RSession(child, install, hello);
    return session;
  }

  get alive(): boolean {
    return this.#dead === undefined;
  }

  #onLine(line: string): void {
    const at = line.indexOf(MARK);
    if (at < 0) {
      this.#pending?.stray.push(line);
      return;
    }
    if (at > 0) this.#pending?.stray.push(line.slice(0, at));
    try {
      const message = JSON.parse(line.slice(at + MARK.length)) as Record<string, unknown>;
      if (this.#pending && message.id === this.#pending.id) {
        const pending = this.#pending;
        this.#pending = undefined;
        pending.resolve(message);
      }
    } catch {
      this.#pending?.stray.push(line);
    }
  }

  #onStderr(chunk: string): void {
    if (this.#pending) this.#pending.stray.push(chunk.replace(/\r?\n$/, ""));
    else this.#stderrTail = (this.#stderrTail + chunk).slice(-2000);
  }

  #onExit(): void {
    this.#dead ??= "exited";
    const pending = this.#pending;
    this.#pending = undefined;
    pending?.resolve({ dead: this.#dead });
  }

  /** Stops the process. Session state is lost. */
  kill(reason: REvalStatus = "killed"): void {
    if (this.#dead) return;
    this.#dead = reason;
    killTree(this.#child);
  }

  /** Ends the session normally by closing its input. */
  async close(): Promise<void> {
    if (this.#dead) return;
    const exited = new Promise<void>((resolve) => this.#child.once("exit", () => resolve()));
    this.#child.stdin.end();
    const timer = setTimeout(() => this.kill(), 3000);
    await exited;
    clearTimeout(timer);
  }

  eval(code: string, options: REvalOptions = {}): Promise<REvalResult> {
    const run = this.#queue.then(() => this.#evalNow(code, options));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #evalNow(code: string, options: REvalOptions): Promise<REvalResult> {
    const dead = (status: REvalStatus): REvalResult => ({
      status,
      output: "",
      outputTruncated: false,
      stray: "",
      traceback: [],
      plots: [],
      views: [],
      elapsedSec: 0,
    });
    if (this.#dead) return dead(this.#dead);
    if (options.signal?.aborted) return dead("interrupted");

    const id = `q${++this.#nextId}`;
    const timeoutSec = options.timeoutSec && options.timeoutSec > 0 ? options.timeoutSec : 0;
    const started = performance.now();
    const pending: Pending = { id, resolve: () => undefined, stray: [] };
    const replyPromise = new Promise<Record<string, unknown> | { dead: REvalStatus }>((resolve) => {
      pending.resolve = resolve;
    });
    this.#pending = pending;

    // R enforces the limit cooperatively; if it cannot (a long native call), stop the process.
    const hardTimer = timeoutSec ? setTimeout(() => this.kill("killed"), (timeoutSec + 10) * 1000) : undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      if (isWindows) {
        // No signal on Windows can interrupt R without ending it.
        this.kill("killed");
      } else {
        this.#child.kill("SIGINT");
        graceTimer = setTimeout(() => this.kill("killed"), 3000);
      }
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    this.#child.stdin.write(`${id}\t${timeoutSec}\t${hex(code)}\n`);
    const reply = await replyPromise;

    clearTimeout(hardTimer);
    clearTimeout(graceTimer);
    options.signal?.removeEventListener("abort", onAbort);

    const stray = pending.stray.join("\n").trim();
    if ("dead" in reply) {
      return { ...dead(reply.dead as REvalStatus), stray, elapsedSec: (performance.now() - started) / 1000 };
    }

    const { text, truncated } = await readCaptured(typeof reply.output_file === "string" ? reply.output_file : undefined);
    return {
      status: (reply.status as REvalStatus) ?? "internal_error",
      output: text,
      outputTruncated: truncated,
      stray,
      error: typeof reply.error === "string" ? reply.error : undefined,
      traceback: Array.isArray(reply.traceback) ? (reply.traceback as string[]) : [],
      plots: Array.isArray(reply.plots) ? (reply.plots as string[]) : [],
      views: Array.isArray(reply.views) ? (reply.views as string[]).map(parseView).filter((view) => view !== undefined) : [],
      elapsedSec: typeof reply.elapsed === "number" ? reply.elapsed : (performance.now() - started) / 1000,
    };
  }
}

function killTree(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (isWindows) {
    // Rscript.exe starts Rterm.exe as a child; take the whole tree down.
    const result = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    if (result.status === 0) return;
  }
  child.kill("SIGKILL");
}

async function readCaptured(path: string | undefined): Promise<{ text: string; truncated: boolean }> {
  if (!path) return { text: "", truncated: false };
  try {
    const { size } = await stat(path);
    const handle = await open(path, "r");
    try {
      if (size <= OUTPUT_READ_LIMIT) {
        return { text: normalize(await handle.readFile("utf8")), truncated: false };
      }
      const half = OUTPUT_READ_LIMIT / 2;
      const head = Buffer.alloc(half);
      const tail = Buffer.alloc(half);
      await handle.read(head, 0, half, 0);
      await handle.read(tail, 0, half, size - half);
      const text = `${head.toString("utf8")}\n[... ${size - OUTPUT_READ_LIMIT} bytes of output omitted ...]\n${tail.toString("utf8")}`;
      return { text: normalize(text), truncated: true };
    } finally {
      await handle.close();
    }
  } catch {
    return { text: "", truncated: false };
  } finally {
    await unlink(path).catch(() => undefined);
  }
}

const normalize = (text: string) => text.replace(/\r\n/g, "\n");

function parseView(line: string): RView | undefined {
  const [kind, path, ...title] = line.split("\t");
  if ((kind !== "table" && kind !== "widget" && kind !== "html") || !path) return undefined;
  return { kind, path, title: title.join(" ") };
}

/** Owns the current session: starts it on first use and replaces it after it dies. */
export class RSessionManager {
  #options: RSessionOptions;
  #session: RSession | undefined;
  #starting: Promise<RSession> | undefined;
  /** Set when the previous session died; cleared when the caller has been told. */
  lostState: REvalStatus | undefined;
  /** Called after every evaluation, for observers such as the viewer. */
  onResult: ((code: string, result: REvalResult) => void) | undefined;

  constructor(options: RSessionOptions) {
    this.#options = options;
  }

  get current(): RSession | undefined {
    return this.#session?.alive ? this.#session : undefined;
  }

  async get(): Promise<RSession> {
    if (this.#session?.alive) return this.#session;
    this.#starting ??= RSession.start(this.#options).finally(() => (this.#starting = undefined));
    this.#session = await this.#starting;
    return this.#session;
  }

  async eval(code: string, options?: REvalOptions): Promise<REvalResult> {
    const session = await this.get();
    const result = await session.eval(code, options);
    if (result.status === "killed" || result.status === "exited") this.lostState = result.status;
    this.onResult?.(code, result);
    return result;
  }

  async restart(): Promise<RSession> {
    this.#session?.kill();
    this.#session = undefined;
    this.lostState = undefined;
    return this.get();
  }

  async dispose(): Promise<void> {
    await this.#session?.close();
    this.#session = undefined;
  }
}
