import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { findR } from "../src/r/locate.ts";
import { RSessionManager } from "../src/r/session.ts";
import { Viewer, type ViewerItem } from "../src/viewer.ts";

const fetchText = async (url: string) => {
  const response = await fetch(url);
  return { status: response.status, type: response.headers.get("content-type") ?? "", body: await response.text() };
};

/** Resolves with the first item announced on the viewer's event stream. */
function nextEvent(url: string): Promise<ViewerItem> {
  return new Promise((resolve, reject) => {
    const request = get(`${url}events`, (response) => {
      response.setEncoding("utf8");
      let buffer = "";
      response.on("data", (chunk: string) => {
        buffer += chunk;
        const match = /^data: (.*)$/m.exec(buffer);
        if (match?.[1] && buffer.includes(`${match[1]}\n\n`)) {
          request.destroy();
          resolve(JSON.parse(match[1]) as ViewerItem);
        }
      });
    });
    request.on("error", (error) => {
      if (!request.destroyed) reject(error);
    });
  });
}

describe("viewer", { skip: findR(undefined).length ? false : "no R installation found" }, () => {
  let viewer: Viewer;
  let r: RSessionManager;

  before(async () => {
    viewer = await Viewer.start();
    r = new RSessionManager({ cwd: mkdtempSync(join(tmpdir(), "ridge-viewer-test-")), vanilla: true, viewDir: viewer.dir });
    r.onResult = (code, result) => viewer.add(code, result, code.includes("by_you") ? "you" : "model");
    await r.get();
  });
  after(async () => {
    await r.dispose();
    await viewer.close();
    assert.equal(existsSync(viewer.dir), false, "the viewer removes its folder");
  });

  test("serves the page only at its secret address", async () => {
    const page = await fetchText(viewer.url);
    assert.equal(page.status, 200);
    assert.match(page.body, /<title>ridge viewer<\/title>/);
    assert.deepEqual(JSON.parse((await fetchText(`${viewer.url}items`)).body), []);
    const origin = new URL(viewer.url).origin;
    assert.equal((await fetchText(`${origin}/`)).status, 404);
    assert.equal((await fetchText(`${origin}/wrong-secret/items`)).status, 404);
  });

  test("a plot appears as an item, is announced live and can be loaded", async () => {
    const announced = nextEvent(viewer.url);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const result = await r.eval("plot(cars)  # by_you");
    assert.equal(result.plots.length, 1);
    const item = await announced;
    assert.equal(item.kind, "plot");
    assert.equal(item.origin, "you");
    assert.equal(item.code, "plot(cars)  # by_you");
    assert.match(item.src, /^files\/s\d+\/plot-0001-001\.png$/);
    const image = await fetch(viewer.url + item.src);
    assert.equal(image.headers.get("content-type"), "image/png");
    assert.deepEqual([...new Uint8Array(await image.arrayBuffer()).slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  });

  test("View() shows a data frame as a table and tells the caller what it showed", async () => {
    const result = await r.eval('odd <- data.frame(name = c("a<b", "æøå"), value = c(1.5, NA)); View(odd)');
    assert.equal(result.status, "ok");
    assert.equal(result.output, "[table odd shown in the viewer: 2 rows, 2 columns]\n");
    assert.deepEqual(result.views.map((view) => [view.kind, view.title]), [["table", "odd"]]);
    const item = viewer.items.at(-1);
    assert.equal(item?.kind, "table");
    assert.equal(item?.origin, "model");
    const table = await fetchText(viewer.url + item?.src);
    assert.match(table.type, /text\/html/);
    assert.match(table.body, /<td>a&lt;b<\/td><td class="n">1\.5<\/td>/);
    assert.match(table.body, /æøå/);
    assert.match(table.body, /name<small>character<\/small>/);
  });

  test("View() takes a title, shortens long tables and rejects what is not a table", async () => {
    const long = await r.eval('View(data.frame(i = 1:2500), "long one")');
    assert.equal(long.output, "[table long one shown in the viewer: 2500 rows, 1 columns (first 1000 shown)]\n");
    const failed = await r.eval("View(function(x) x)");
    assert.equal(failed.status, "error");
    assert.match(failed.error ?? "", /needs something that can be shown as a table/);
  });

  test("items keep their order and survive an R restart", async () => {
    const before = viewer.items.length;
    await r.restart();
    await r.eval("hist(rnorm(50)); plot(1:3)");
    assert.equal(viewer.items.length, before + 2);
    assert.deepEqual(viewer.items.map((item) => item.id), viewer.items.map((_, index) => index + 1));
    for (const item of viewer.items) assert.equal((await fetch(viewer.url + item.src)).status, 200, item.src);
  });

  test("files outside the viewer's folder are neither listed nor served", async () => {
    assert.deepEqual(viewer.add("x", { plots: [join(tmpdir(), "elsewhere.png")], views: [] }, "model"), []);
    assert.equal((await fetchText(`${viewer.url}files/..%2F..%2Fsecret.txt`)).status, 404);
    assert.equal((await fetchText(`${viewer.url}files/nothing-here.png`)).status, 404);
  });

  test("an HTML widget is shown in the viewer when htmlwidgets is installed", async (t) => {
    const available = await r.eval('cat(requireNamespace("htmlwidgets", quietly = TRUE) && requireNamespace("htmltools", quietly = TRUE))');
    if (available.output.trim() !== "TRUE") return t.skip("htmlwidgets is not installed in this R library");
    const result = await r.eval('htmlwidgets::createWidget("demo", list(a = 1), package = "htmlwidgets")');
    assert.equal(result.status, "ok", result.error);
    assert.match(result.output, /widget shown in the viewer/);
    const item = viewer.items.at(-1);
    assert.equal(item?.kind, "widget");
    assert.match((await fetchText(viewer.url + item?.src)).body, /htmlwidget/);
  });
});
