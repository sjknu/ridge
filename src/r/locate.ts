import { existsSync, readdirSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";

export interface RInstall {
  /** Executable to launch for a script-driven session (Rterm.exe on Windows, Rscript elsewhere). */
  executable: string;
  /** Arguments that make `executable` run a script file. */
  scriptArgs: (script: string, vanilla: boolean) => string[];
  /** Where it was found, for status output. */
  source: string;
}

const isWindows = process.platform === "win32";

const baseArgs = (vanilla: boolean) => (vanilla ? ["--vanilla"] : ["--no-save", "--no-restore"]);

function rterm(executable: string, source: string): RInstall {
  return { executable, scriptArgs: (script, vanilla) => [...baseArgs(vanilla), "--no-echo", `--file=${script}`], source };
}

function fromRscript(rscript: string, source: string): RInstall {
  return { executable: rscript, scriptArgs: (script, vanilla) => [...baseArgs(vanilla), script], source };
}

function fromHome(home: string, source: string): RInstall | undefined {
  if (isWindows) {
    for (const arch of ["x64", "arm64", ""]) {
      const candidate = join(home, "bin", arch, "Rterm.exe");
      if (existsSync(candidate)) return rterm(candidate, source);
    }
    return undefined;
  }
  const rscript = join(home, "bin", "Rscript");
  return existsSync(rscript) ? fromRscript(rscript, source) : undefined;
}

/** R home for a binary in <home>/bin or <home>/bin/<arch>. */
function homeOfBinary(binary: string): string {
  let dir = dirname(binary);
  if (/^(x64|arm64|i386)$/i.test(basename(dir))) dir = dirname(dir);
  return dirname(dir);
}

/** On Windows prefer Rterm from the same install, so the session is one process that can be stopped cleanly. */
function fromBinary(binary: string, source: string): RInstall {
  if (isWindows) return fromHome(homeOfBinary(binary), source) ?? fromRscript(binary, source);
  return fromRscript(binary, source);
}

function versionKey(name: string): number[] {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(name);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : [0, 0, 0];
}

function compareVersions(a: string, b: string): number {
  const ka = versionKey(a);
  const kb = versionKey(b);
  for (let i = 0; i < 3; i++) {
    const diff = (kb[i] ?? 0) - (ka[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function windowsInstallRoots(env: NodeJS.ProcessEnv): string[] {
  const roots = [env.ProgramFiles, env.ProgramW6432, env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Programs")]
    .filter((p): p is string => Boolean(p))
    .map((p) => join(p, "R"));
  return [...new Set(roots)];
}

function onPath(env: NodeJS.ProcessEnv): string | undefined {
  const names = isWindows ? ["Rscript.exe"] : ["Rscript"];
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * Finds R installations, best first: an explicit setting, R_HOME, PATH, then the usual install places
 * (newest version first). R for Windows is normally not on PATH, so the folder scan matters there.
 */
export function findR(explicit: string | undefined, env: NodeJS.ProcessEnv = process.env): RInstall[] {
  const found: RInstall[] = [];
  const add = (install: RInstall | undefined) => {
    if (install && !found.some((f) => f.executable === install.executable)) found.push(install);
  };

  if (explicit && existsSync(explicit)) {
    if (/rterm\.exe$/i.test(explicit)) add(rterm(explicit, "setting"));
    else if (/rscript(\.exe)?$/i.test(explicit)) add(fromBinary(explicit, "setting"));
    else add(fromHome(explicit, "setting"));
  }

  if (env.R_HOME) add(fromHome(env.R_HOME, "R_HOME"));

  const pathRscript = onPath(env);
  if (pathRscript) add(fromBinary(pathRscript, "PATH"));

  if (isWindows) {
    for (const root of windowsInstallRoots(env)) {
      if (!existsSync(root)) continue;
      const versions = readdirSync(root).filter((name) => /^R-\d/.test(name)).sort(compareVersions);
      for (const name of versions) add(fromHome(join(root, name), root));
    }
  } else {
    for (const candidate of [
      "/Library/Frameworks/R.framework/Resources/bin/Rscript",
      "/opt/homebrew/bin/Rscript",
      "/usr/local/bin/Rscript",
      "/usr/bin/Rscript",
    ]) {
      if (existsSync(candidate)) add(fromRscript(candidate, "default location"));
    }
  }

  return found;
}
