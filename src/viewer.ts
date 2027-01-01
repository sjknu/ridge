// The viewer: a page in the browser, served to this machine only, that shows what the R session draws.
// Plots, tables from View() and HTML widgets appear as they are made, with a history to go back through.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PRODUCT } from "./product.ts";
import type { REvalResult } from "./r/session.ts";

export type ViewerOrigin = "you" | "model";

export interface ViewerItem {
  id: number;
  kind: "plot" | "table" | "widget" | "html";
  /** Address of the content, relative to the viewer's own address. */
  src: string;
  title: string;
  /** The code that produced it. */
  code: string;
  origin: ViewerOrigin;
  time: string;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json",
};

const MAX_CODE_CHARS = 4000;

export class Viewer {
  /** The folder the R session writes plots and views into. */
  readonly dir: string;
  readonly url: string;
  /** True once a browser has been asked to show the page. */
  opened = false;
  #server: Server;
  #items: ViewerItem[] = [];
  #listeners = new Set<ServerResponse>();
  #nextId = 1;

  private constructor(dir: string, server: Server, url: string) {
    this.dir = dir;
    this.#server = server;
    this.url = url;
  }

  static async start(): Promise<Viewer> {
    const dir = await mkdtemp(join(tmpdir(), `${PRODUCT.name}-viewer-`));
    // The page is only reachable with this unguessable path, so other local programs cannot read the session's output.
    const secret = randomBytes(16).toString("hex");
    let viewer: Viewer | undefined;
    const server = createServer((request, response) => {
      const path = decodeURIComponent((request.url ?? "/").split("?")[0] ?? "/");
      const prefix = `/${secret}/`;
      if (request.method !== "GET" || !path.startsWith(prefix) || !viewer) {
        response.writeHead(404).end();
        return;
      }
      viewer.#handle(path.slice(prefix.length), response);
    });
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(0, "127.0.0.1", done);
    });
    viewer = new Viewer(dir, server, `http://127.0.0.1:${(server.address() as AddressInfo).port}/${secret}/`);
    return viewer;
  }

  get items(): readonly ViewerItem[] {
    return this.#items;
  }

  /** Adds what one evaluation produced. Returns the new items. */
  add(code: string, result: Pick<REvalResult, "plots" | "views">, origin: ViewerOrigin): ViewerItem[] {
    const added: ViewerItem[] = [];
    const push = (kind: ViewerItem["kind"], path: string, title: string) => {
      const src = this.#address(path);
      if (!src) return; // not in the viewer's folder: nothing the page could load
      const item: ViewerItem = { id: this.#nextId++, kind, src, title, code: code.slice(0, MAX_CODE_CHARS), origin, time: new Date().toISOString() };
      this.#items.push(item);
      added.push(item);
    };
    for (const plot of result.plots) if (/\.png$/i.test(plot)) push("plot", plot, "");
    for (const view of result.views) push(view.kind, view.path, view.title);
    for (const item of added) this.#broadcast(item);
    return added;
  }

  /** Opens the page in the default browser, unless the BROWSER variable says there is none. */
  open(): void {
    this.opened = true;
    // BROWSER=none: the page is served but no browser is started (remote shells, tests).
    if (process.env.BROWSER === "none") return;
    const [file, args]: [string, string[]] =
      process.platform === "win32" ? ["cmd", ["/c", "start", "", this.url]] : process.platform === "darwin" ? ["open", [this.url]] : ["xdg-open", [this.url]];
    const child = spawn(file, args, { stdio: "ignore", detached: true, windowsHide: true });
    child.on("error", () => undefined);
    child.unref();
  }

  async close(): Promise<void> {
    for (const listener of this.#listeners) listener.end();
    this.#listeners.clear();
    this.#server.closeAllConnections();
    await new Promise<void>((done) => this.#server.close(() => done()));
    await rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
  }

  /** The page-relative address of a file in the viewer's folder, or undefined for a file elsewhere. */
  #address(path: string): string | undefined {
    const rel = relative(this.dir, resolve(path));
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined;
    return `files/${rel.split(sep).map(encodeURIComponent).join("/")}`;
  }

  #broadcast(item: ViewerItem): void {
    for (const listener of this.#listeners) listener.write(`data: ${JSON.stringify(item)}\n\n`);
  }

  #handle(path: string, response: ServerResponse): void {
    if (path === "") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(PAGE);
    } else if (path === "items") {
      response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(this.#items));
    } else if (path === "events") {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
      response.write(": connected\n\n");
      this.#listeners.add(response);
      response.on("close", () => this.#listeners.delete(response));
    } else if (path.startsWith("files/")) {
      void this.#sendFile(path.slice("files/".length), response);
    } else response.writeHead(404).end();
  }

  async #sendFile(relativePath: string, response: ServerResponse): Promise<void> {
    const target = resolve(this.dir, relativePath);
    const rel = relative(this.dir, target);
    const info = rel.startsWith("..") || isAbsolute(rel) ? undefined : await stat(target).catch(() => undefined);
    if (!info?.isFile()) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": TYPES[extname(target).toLowerCase()] ?? "application/octet-stream", "content-length": info.size });
    createReadStream(target).on("error", () => response.destroy()).pipe(response);
  }
}

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${PRODUCT.name} viewer</title>
<style>
  :root { --bg:#f4f6fa; --panel:#fff; --ink:#1d2433; --soft:#5b6475; --line:#dfe3ec; --blue:#276dc3; --grey:#8b8d94; --you:#b5651d; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0f1219; --panel:#181c26; --ink:#e3e7f0; --soft:#98a1b3; --line:#2a2f3c; --blue:#5b9be8; --you:#e0a060; } }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body { display: grid; grid-template-rows: auto 1fr auto; background: var(--bg); color: var(--ink); font: 14px/1.45 system-ui, "Segoe UI", sans-serif; }
  header { display: flex; align-items: center; gap: 12px; padding: 10px 16px; border-bottom: 1px solid var(--line); background: var(--panel); }
  header svg { flex: none; }
  h1 { font-size: 16px; margin: 0; letter-spacing: .02em; } h1 span { color: var(--blue); }
  #count { color: var(--soft); margin-left: auto; font-variant-numeric: tabular-nums; }
  button { font: inherit; color: var(--ink); background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 3px 10px; cursor: pointer; }
  button:hover:not(:disabled) { border-color: var(--blue); color: var(--blue); } button:disabled { opacity: .4; cursor: default; }
  a.button { text-decoration: none; font: inherit; color: var(--ink); background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 3px 10px; }
  a.button:hover { border-color: var(--blue); color: var(--blue); }
  main { min-height: 0; display: grid; grid-template-rows: 1fr auto; }
  #stage { min-height: 0; display: grid; place-items: center; padding: 16px; }
  #stage img { max-width: 100%; max-height: 100%; background: #fff; border: 1px solid var(--line); border-radius: 8px; box-shadow: 0 4px 18px rgba(0,0,0,.08); }
  #stage iframe { width: 100%; height: 100%; border: 1px solid var(--line); border-radius: 8px; background: #fff; }
  #empty { text-align: center; color: var(--soft); max-width: 34em; } #empty code { background: var(--panel); border: 1px solid var(--line); border-radius: 4px; padding: 1px 5px; color: var(--ink); }
  #caption { display: flex; gap: 12px; align-items: baseline; padding: 0 16px 10px; color: var(--soft); min-height: 2.2em; }
  #who { flex: none; font-weight: 600; } #who.you { color: var(--you); } #who.model { color: var(--blue); }
  #code { font: 12.5px/1.4 ui-monospace, Consolas, monospace; color: var(--ink); white-space: pre-wrap; overflow: hidden; max-height: 4.2em; flex: 1; margin: 0; }
  #when { flex: none; font-variant-numeric: tabular-nums; }
  #strip { display: flex; gap: 8px; overflow-x: auto; padding: 10px 16px; border-top: 1px solid var(--line); background: var(--panel); min-height: 86px; }
  .thumb { flex: none; width: 96px; height: 64px; border: 2px solid var(--line); border-radius: 6px; background: #fff center/contain no-repeat; cursor: pointer; padding: 0; position: relative; overflow: hidden; color: #5b6475; font-size: 11px; }
  .thumb.current { border-color: var(--blue); } .thumb b { position: absolute; left: 4px; bottom: 2px; font-size: 10px; color: #8b8d94; }
  .thumb i { font-style: normal; display: block; font-size: 20px; line-height: 1.1; color: #276dc3; }
</style>
</head>
<body>
<header>
  <svg width="38" height="29" viewBox="0 0 38 29" aria-hidden="true"><ellipse cx="17" cy="12.5" rx="14" ry="9.5" fill="none" stroke="var(--grey)" stroke-width="5.5"/><text x="18" y="27" font-family="Arial,Helvetica,sans-serif" font-weight="700" font-size="24" fill="var(--blue)">R</text></svg>
  <h1><span>${PRODUCT.name}</span> viewer</h1>
  <span id="count"></span>
  <button id="prev" title="Older (left arrow)">&larr;</button>
  <button id="next" title="Newer (right arrow)">&rarr;</button>
  <a id="raw" class="button" target="_blank" rel="noopener" title="Open this item in its own tab" hidden>Open</a>
</header>
<main>
  <div id="stage"><div id="empty"><p><b>Nothing to show yet.</b></p><p>Plots from the R session appear here as they are drawn, by you or by the model. <code>View(df)</code> shows a table, and printing an HTML widget shows the widget.</p></div></div>
  <div id="caption"><span id="who"></span><pre id="code"></pre><span id="when"></span></div>
</main>
<nav id="strip" aria-label="History"></nav>
<script>
  const items = []; let current = -1; let follow = true;
  const $ = (id) => document.getElementById(id);
  const ICON = { table: "\\u25A6", widget: "\\u25C9", html: "\\u2039\\u203A" };
  function show(index) {
    if (index < 0 || index >= items.length) return;
    current = index; follow = index === items.length - 1;
    const item = items[index], stage = $("stage");
    stage.replaceChildren();
    if (item.kind === "plot") { const img = new Image(); img.src = item.src; img.alt = "Plot " + item.id; stage.append(img); }
    else { const frame = document.createElement("iframe"); frame.src = item.src; frame.title = item.title || item.kind; stage.append(frame); }
    $("who").textContent = item.origin === "you" ? "you" : "${PRODUCT.name}"; $("who").className = item.origin;
    $("code").textContent = item.code.trim();
    $("when").textContent = new Date(item.time).toLocaleTimeString();
    $("count").textContent = (index + 1) + " of " + items.length;
    $("prev").disabled = index === 0; $("next").disabled = index === items.length - 1;
    $("raw").hidden = false; $("raw").href = item.src;
    document.title = "(" + items.length + ") ${PRODUCT.name} viewer";
    [...$("strip").children].forEach((el, i) => el.classList.toggle("current", i === index));
    $("strip").children[index]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  function add(item) {
    if (items.some((known) => known.id === item.id)) return;
    items.push(item);
    const thumb = document.createElement("button"); thumb.className = "thumb"; thumb.title = item.code.trim().slice(0, 300);
    if (item.kind === "plot") thumb.style.backgroundImage = "url(" + JSON.stringify(item.src) + ")";
    else { const icon = document.createElement("i"); icon.textContent = ICON[item.kind] || "?"; thumb.append(icon, (item.title || item.kind).slice(0, 14)); }
    const number = document.createElement("b"); number.textContent = item.id; thumb.append(number);
    const index = items.length - 1; thumb.onclick = () => show(index);
    $("strip").append(thumb);
    if (follow || current < 0) show(index); else $("count").textContent = (current + 1) + " of " + items.length;
    $("next").disabled = current === items.length - 1;
  }
  $("prev").onclick = () => show(current - 1); $("next").onclick = () => show(current + 1);
  addEventListener("keydown", (event) => { if (event.key === "ArrowLeft") show(current - 1); if (event.key === "ArrowRight") show(current + 1); });
  $("prev").disabled = $("next").disabled = true;
  fetch("items").then((response) => response.json()).then((list) => list.forEach(add)).then(() => {
    new EventSource("events").onmessage = (event) => add(JSON.parse(event.data));
  });
</script>
</body>
</html>`;
