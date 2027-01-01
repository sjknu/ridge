// Preloaded into a child process by the session test: makes stdin and stdout look like a terminal of a fixed size,
// so the full-screen layout starts without one. Keys arrive on the real stdin pipe.
import { PassThrough } from "node:stream";

const keys = new PassThrough();
process.stdin.pipe(keys);
Object.assign(keys, { isTTY: true, setRawMode: () => keys });
Object.defineProperty(process, "stdin", { value: keys, configurable: true });
Object.assign(process.stdout, { isTTY: true, rows: 40, columns: 120, getColorDepth: () => 1 });
