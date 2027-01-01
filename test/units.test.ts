import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ApprovalPolicy } from "../src/approval.ts";
import { banner, logoLines, LOGO_WIDTH } from "../src/banner.ts";
import { resolveConfig } from "../src/config.ts";
import { buildSystemPrompt } from "../src/prompt.ts";
import { credentialProblem } from "../src/provider.ts";
import { classifyRCode } from "../src/r/risk.ts";
import type { RSessionManager } from "../src/r/session.ts";
import { editFileTool, globToRegExp, listFilesTool, readFileTool, resolveInProject, searchFilesTool } from "../src/tools/files.ts";
import { clip, validateInput, type Assessment, type ToolContext } from "../src/tools/types.ts";

describe("configuration", () => {
  test("uses Foundry and its declared deployment when the environment points there", () => {
    const config = resolveConfig({}, { ANTHROPIC_FOUNDRY_RESOURCE: "res", ANTHROPIC_DEFAULT_OPUS_MODEL: "my-opus" }, "/p");
    assert.equal(config.provider, "foundry");
    assert.equal(config.model, "my-opus");
    assert.equal(credentialProblem(config, { ANTHROPIC_FOUNDRY_RESOURCE: "res" }), "Microsoft Foundry needs ANTHROPIC_FOUNDRY_API_KEY.");
    assert.equal(credentialProblem(config, { ANTHROPIC_FOUNDRY_RESOURCE: "res", ANTHROPIC_FOUNDRY_API_KEY: "k" }), undefined);
  });

  test("defaults to the first-party API, and flags win over the environment", () => {
    assert.equal(resolveConfig({}, {}, "/p").provider, "anthropic");
    assert.equal(resolveConfig({}, {}, "/p").model, "claude-opus-5-6");
    const config = resolveConfig({ model: "flag-model", approval: "ask" }, { RIDGE_MODEL: "env-model", RIDGE_APPROVAL: "full", RIDGE_TIMEOUT: "30" }, "/p");
    assert.deepEqual([config.model, config.approval, config.timeoutSec], ["flag-model", "ask", 30]);
  });

  test("rejects invalid settings with a clear message", () => {
    assert.throws(() => resolveConfig({ approval: "yolo" }, {}, "/p"), /Invalid approval mode "yolo"/);
    assert.throws(() => resolveConfig({ timeout: "-1" }, {}, "/p"), /positive whole number/);
  });

  test("the system prompt states the approval mode and the R facts", () => {
    const config = resolveConfig({ approval: "full" }, {}, "/proj");
    const prompt = buildSystemPrompt(config, { r: { version: "R version 4.4.2" }, projectInstructions: { file: "AGENTS.md", text: "Use data.table." } });
    assert.match(prompt, /Nothing is confirmed by the user/);
    assert.match(prompt, /R version 4\.4\.2/);
    assert.match(prompt, /Use data\.table\./);
    assert.match(buildSystemPrompt(config, { rProblem: "No R installation found." }), /R: not available \(No R installation found\.\)/);
  });
});

describe("approval policy", () => {
  const action = (kind: Assessment["kind"], risk: Assessment["risk"]): Assessment => ({ kind, risk, title: "t" });

  test("auto confirms only dangerous actions", () => {
    const policy = new ApprovalPolicy("auto");
    assert.equal(policy.needsApproval(action("write", "caution")), false);
    assert.equal(policy.needsApproval(action("r", "caution")), false);
    assert.equal(policy.needsApproval(action("r", "danger")), true);
    assert.equal(policy.needsApproval(action("shell", "danger")), true);
  });

  test("ask confirms everything except reading and risk-free R", () => {
    const policy = new ApprovalPolicy("ask");
    assert.equal(policy.needsApproval(action("read", "safe")), false);
    assert.equal(policy.needsApproval(action("r", "safe")), false);
    assert.equal(policy.needsApproval(action("r", "caution")), true);
    assert.equal(policy.needsApproval(action("write", "safe")), true);
  });

  test("an 'always' answer covers that kind up to the approved risk", () => {
    const policy = new ApprovalPolicy("ask");
    policy.grant(action("r", "caution"));
    assert.equal(policy.needsApproval(action("r", "caution")), false);
    assert.equal(policy.needsApproval(action("r", "danger")), true);
    assert.equal(policy.needsApproval(action("shell", "danger")), true);
  });

  test("full confirms nothing", () => {
    assert.equal(new ApprovalPolicy("full").needsApproval(action("shell", "danger")), false);
  });
});

describe("R risk classification", () => {
  test("plain computation is safe", () => {
    assert.deepEqual(classifyRCode("call\tmean\nsymbol\tx\ncall\tdplyr::filter"), { risk: "safe", reasons: [], parseError: undefined });
  });

  test("dangerous names count even when only passed around", () => {
    const verdict = classifyRCode("call\tlapply\nsymbol\tfile.remove");
    assert.equal(verdict.risk, "danger");
    assert.match(verdict.reasons[0] ?? "", /deletes or moves files \(file\.remove\)/);
  });

  test("short names count only as calls, and qualified names fall back to the bare name", () => {
    assert.equal(classifyRCode("symbol\tq\nsymbol\turl\nsymbol\tsave").risk, "safe");
    assert.equal(classifyRCode("call\tq").risk, "danger");
    assert.equal(classifyRCode("call\tbase::unlink").risk, "danger");
    assert.equal(classifyRCode("call\treadr::write_csv").risk, "caution");
  });

  test("danger outranks caution and is listed first", () => {
    const verdict = classifyRCode("call\twrite.csv\ncall\tinstall.packages");
    assert.equal(verdict.risk, "danger");
    assert.match(verdict.reasons[0] ?? "", /installs/);
    assert.match(verdict.reasons[1] ?? "", /writes files/);
  });

  test("reports parse errors", () => {
    assert.equal(classifyRCode("PARSE_ERROR\tunexpected end of input").parseError, "unexpected end of input");
  });
});

describe("file tools", () => {
  const root = mkdtempSync(join(tmpdir(), "ridge-files-"));
  mkdirSync(join(root, "R"));
  mkdirSync(join(root, "renv", "library"), { recursive: true });
  writeFileSync(join(root, "R", "clean.R"), "clean <- function(x) {\r\n  x[!is.na(x)]\r\n}\r\n");
  writeFileSync(join(root, "R", "model.R"), "fit <- function(d) lm(y ~ x, d)\nfit2 <- function(d) lm(y ~ x, d)\n");
  writeFileSync(join(root, "renv", "library", "pkg.R"), "lm(hidden)\n");
  writeFileSync(join(root, "data.rds"), Buffer.from([0x1f, 0x8b, 0, 0, 1, 2]));
  const context: ToolContext = { config: resolveConfig({}, {}, root), r: undefined as unknown as RSessionManager, signal: new AbortController().signal };

  test("globs match the way R users write them", () => {
    assert.ok(globToRegExp("R/*.R").test("R/clean.R"));
    assert.ok(!globToRegExp("R/*.R").test("R/sub/clean.R"));
    assert.ok(globToRegExp("**/*.qmd").test("report.qmd"));
    assert.ok(globToRegExp("**/*.qmd").test("docs/a/report.qmd"));
    assert.ok(globToRegExp("tests/**").test("tests/testthat/test-a.R"));
  });

  test("lists and searches the project but not package libraries", async () => {
    assert.equal((await listFilesTool.run({ pattern: "*.R" }, context)).content, "R/clean.R\nR/model.R");
    assert.equal((await searchFilesTool.run({ pattern: "lm\\(" }, context)).content, "R/model.R:1: fit <- function(d) lm(y ~ x, d)\nR/model.R:2: fit2 <- function(d) lm(y ~ x, d)");
  });

  test("reads with line numbers and refuses binary files", async () => {
    assert.equal((await readFileTool.run({ path: "R/clean.R", start_line: 2, line_count: 1 }, context)).content, "2    x[!is.na(x)]\n[lines 2-2 of 3]");
    assert.equal((await readFileTool.run({ path: "data.rds" }, context)).isError, true);
  });

  test("edits keep the file's line endings and insist on a unique match", async () => {
    const edited = await editFileTool.run({ path: "R/clean.R", old_text: "  x[!is.na(x)]\n", new_text: "  x <- x[!is.na(x)]\n  unique(x)\n" }, context);
    assert.equal(edited.isError, undefined);
    assert.equal(readFileSync(join(root, "R", "clean.R"), "utf8"), "clean <- function(x) {\r\n  x <- x[!is.na(x)]\r\n  unique(x)\r\n}\r\n");
    const ambiguous = await editFileTool.run({ path: "R/model.R", old_text: "lm(y ~ x, d)", new_text: "glm(y ~ x, data = d)" }, context);
    assert.match(String(ambiguous.content), /occurs 2 times/);
    const all = await editFileTool.run({ path: "R/model.R", old_text: "lm(y ~ x, d)", new_text: "glm(y ~ x, data = d)", replace_all: true }, context);
    assert.match(String(all.content), /2 replacements/);
  });

  test("paths must stay inside the project", async () => {
    await assert.rejects(resolveInProject(root, "../outside.R"), /outside the project folder/);
    await assert.rejects(resolveInProject(root, join(tmpdir(), "elsewhere.R")), /outside the project folder/);
    assert.equal(await resolveInProject(root, "R/new/deep.R"), join(root, "R", "new", "deep.R"));
  });
});

describe("tool input checks", () => {
  const schema = readFileTool.inputSchema;

  test("accepts valid input and names each problem otherwise", () => {
    assert.deepEqual(validateInput(schema, { path: "a.R", start_line: 3 }), []);
    assert.deepEqual(validateInput(schema, { start_line: 1.5, extra: true }), [
      'missing required property "path"',
      'property "start_line" must be an integer',
      'unknown property "extra"',
    ]);
    assert.deepEqual(validateInput(schema, "path"), ["input must be an object"]);
  });

  test("clip keeps the start and the end", () => {
    const clipped = clip("a".repeat(50) + "b".repeat(50), 20);
    assert.ok(clipped.startsWith("a".repeat(12)) && clipped.endsWith("b".repeat(8)));
    assert.match(clipped, /80 characters omitted/);
  });
});

describe("banner", () => {
  test("the logo is plain text without colour and keeps its shape with colour", () => {
    const plain = logoLines(1);
    assert.equal(plain.length, 9);
    assert.ok(plain.every((line) => line.length === LOGO_WIDTH && !line.includes("\x1b")));
    for (const depth of [8, 24]) {
      const stripped = logoLines(depth).map((line) => line.replace(/\x1b\[[\d;]*m/g, ""));
      assert.deepEqual(stripped.map((line) => line.replace(/\S/g, "#")), plain.map((line) => line.replace(/\S/g, "#")));
    }
    assert.match(logoLines(24).join(""), /\x1b\[38;2;39;109;195/);
    assert.match(logoLines(8).join(""), /\x1b\[38;5;\d+/);
  });

  test("facts sit beside the logo", () => {
    const lines = banner(1, ["one", "two"]);
    assert.equal(lines.length, 9);
    assert.ok(lines[3]?.endsWith("   one") && lines[4]?.endsWith("   two"));
  });
});
