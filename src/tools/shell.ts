import { spawn, spawnSync } from "node:child_process";
import { clip, type Tool } from "./types.ts";

const isWindows = process.platform === "win32";

/** The shell commands run in, named in the system prompt so the model writes the right syntax. */
export const SHELL_NAME = isWindows ? "Windows PowerShell" : "sh";

function shellCommand(command: string): { file: string; args: string[] } {
  if (isWindows) {
    return { file: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command] };
  }
  return { file: "/bin/sh", args: ["-c", command] };
}

export const shellTool: Tool = {
  name: "shell",
  description:
    `Run a command in ${SHELL_NAME} from the project root and return its output and exit code. Use it for things R is the ` +
    "wrong tool for, such as git, quarto, or build and system tools. For anything about R code, data or packages, use run_r, " +
    "which keeps state and shows results the way R does. Each call starts a new shell, so nothing carries over between calls.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: `The command line to run, in ${SHELL_NAME} syntax.` },
      timeout_seconds: { type: "integer", description: "Time limit in seconds. Defaults to the session's limit." },
    },
    required: ["command"],
    additionalProperties: false,
  },
  async assess(input) {
    return { kind: "shell", risk: "danger", title: "Run a shell command", detail: String(input.command) };
  },
  run(input, context) {
    const timeoutSec = typeof input.timeout_seconds === "number" ? input.timeout_seconds : context.config.timeoutSec;
    const { file, args } = shellCommand(String(input.command));
    return new Promise((resolve) => {
      const child = spawn(file, args, { cwd: context.config.cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      const chunks: string[] = [];
      let size = 0;
      const collect = (chunk: Buffer) => {
        if (size < 2_000_000) chunks.push(chunk.toString("utf8"));
        size += chunk.length;
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);

      let stopped: string | undefined;
      const stop = (why: string) => {
        if (child.exitCode !== null || stopped) return;
        stopped = why;
        if (isWindows && child.pid !== undefined) spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        else child.kill("SIGKILL");
      };
      const timer = setTimeout(() => stop(`Stopped after the ${timeoutSec} second time limit.`), timeoutSec * 1000);
      const onAbort = () => stop("Interrupted by the user.");
      context.signal.addEventListener("abort", onAbort, { once: true });

      const finish = (tail: string, isError: boolean) => {
        clearTimeout(timer);
        context.signal.removeEventListener("abort", onAbort);
        const output = clip(chunks.join("").replace(/\r\n/g, "\n").trimEnd());
        resolve({ content: [output, tail].filter(Boolean).join("\n\n") || "(no output)", isError });
      };
      child.on("error", (error) => finish(`Could not start the shell: ${error.message}`, true));
      child.on("close", (code) => {
        if (stopped) finish(stopped, true);
        else finish(code === 0 ? "" : `Exit code ${code}.`, code !== 0);
      });
    });
  },
};
