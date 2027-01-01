import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { findR } from "../src/r/locate.ts";
import { RSessionManager, rString } from "../src/r/session.ts";

const haveR = findR(undefined).length > 0;

describe("R session", { skip: haveR ? false : "no R installation found" }, () => {
  const cwd = mkdtempSync(join(tmpdir(), "ridge-test-"));
  const r = new RSessionManager({ cwd, vanilla: true });

  before(async () => {
    await r.get();
  });
  after(async () => {
    await r.dispose();
  });

  test("starts and reports the R version", async () => {
    const session = await r.get();
    assert.match(session.hello.r, /^R version \d/);
    assert.equal(session.hello.utf8, true);
  });

  test("prints every visible top-level value and keeps state between calls", async () => {
    const first = await r.eval("x <- 41\nx + 1\n'two'");
    assert.equal(first.status, "ok");
    assert.equal(first.output, '[1] 42\n[1] "two"\n');
    const second = await r.eval("x * 2");
    assert.equal(second.output, "[1] 82\n");
  });

  test("invisible results print nothing", async () => {
    const result = await r.eval("y <- 1; invisible(y)");
    assert.equal(result.status, "ok");
    assert.equal(result.output, "");
  });

  test("keeps output, messages and warnings in order", async () => {
    const result = await r.eval('cat("a\\n"); message("b"); warning("c"); cat("d\\n")');
    assert.equal(result.status, "ok");
    assert.equal(result.output, "a\nb\nWarning: c\nd\n");
  });

  test("reports errors with the call and a traceback, and survives", async () => {
    const result = await r.eval('f <- function(n) g(n)\ng <- function(n) stop("boom ", n)\ncat("before\\n")\nf(7)\ncat("after\\n")');
    assert.equal(result.status, "error");
    assert.equal(result.error, "Error in g(n): boom 7");
    assert.equal(result.output, "before\n");
    assert.deepEqual(result.traceback, ["f(7)", "g(n)", 'stop("boom ", n)']);
    assert.equal((await r.eval("1 + 1")).output, "[1] 2\n");
  });

  test("labels top-level errors without an internal call", async () => {
    const result = await r.eval('stop("plain")');
    assert.equal(result.error, "Error: plain");
    assert.deepEqual(result.traceback, ['stop("plain")']);
  });

  test("reports parse errors without running anything", async () => {
    const result = await r.eval("z_never <- 1\nif (");
    assert.equal(result.status, "parse_error");
    assert.match(result.error ?? "", /unexpected/);
    assert.equal((await r.eval('exists("z_never")')).output, "[1] FALSE\n");
  });

  test("round-trips non-ASCII text", async () => {
    const result = await r.eval(`s <- ${rString("æøå 日本語 😀")}; cat(s, nchar(s), "\\n")`);
    assert.equal(result.output, "æøå 日本語 😀 9 \n");
  });

  test("captures plots as PNG files", async () => {
    const result = await r.eval("plot(cars); hist(cars$speed)");
    assert.equal(result.status, "ok");
    assert.equal(result.plots.length, 2);
    for (const plot of result.plots) assert.ok(existsSync(plot), plot);
    assert.equal((await r.eval("1")).plots.length, 0);
  });

  test("stops code that runs past its time limit and keeps the session", async () => {
    const result = await r.eval("kept <- 1; Sys.sleep(30)", { timeoutSec: 1 });
    assert.equal(result.status, "timeout");
    assert.ok(result.elapsedSec < 10);
    assert.equal((await r.eval("kept")).output, "[1] 1\n");
  });

  test("attributes output written outside the R console to the call", async () => {
    const result = await r.eval('system2(file.path(R.home("bin"), "Rscript"), c("-e", shQuote("cat(123)")))');
    assert.equal(result.status, "ok");
    assert.match(result.stray, /123/);
  });

  test("lists the names code refers to without running it", async () => {
    const result = await r.eval(`.ridge_calls(${rString('never_run <- unlink("x"); pak::pkg_install("a"); lapply(f, file.remove)')})`);
    const names = result.output.trim().split("\n").sort();
    assert.deepEqual(names, [
      "call\tlapply",
      "call\tpak::pkg_install",
      "call\tunlink",
      "string\ta",
      "string\tx",
      "symbol\tf",
      "symbol\tfile.remove",
      "symbol\tnever_run",
    ]);
    assert.equal((await r.eval('exists("never_run")')).output, "[1] FALSE\n");
  });

  test("renders help from the installed version", async () => {
    const result = await r.eval('.ridge_help("median")');
    assert.match(result.output, /Documentation from package 'stats' version \d/);
    assert.match(result.output, /Median Value/);
    const missing = await r.eval('.ridge_help("no_such_topic_zzz")');
    assert.match(missing.output, /No documentation for 'no_such_topic_zzz'/);
  });

  test("does not leave helpers or temporaries in the global environment", async () => {
    await r.eval("rm(list = ls())");
    assert.equal((await r.eval("ls()")).output, "character(0)\n");
  });

  test("an interrupt ends a running call, and a new session starts on demand", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const result = await r.eval("Sys.sleep(30)", { signal: controller.signal });
    assert.ok(result.status === "interrupted" || result.status === "killed", result.status);
    assert.equal((await r.eval("1 + 1")).output, "[1] 2\n");
  });

  test("a session that quits is replaced", async () => {
    const result = await r.eval('quit(save = "no")');
    assert.equal(result.status, "exited");
    assert.equal(r.lostState, "exited");
    assert.equal((await r.eval("2 + 2")).output, "[1] 4\n");
  });
});
