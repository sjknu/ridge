// Just enough of R's lexical structure for the script editor: deciding whether a chunk of code is an unfinished
// expression (so running one line takes in the lines that complete it, as R's console would wait for them), and
// colouring a line. R's own parser remains the judge of what is valid; this only has to agree on where statements end.

export type TokenKind = "plain" | "comment" | "string" | "number" | "keyword" | "constant" | "operator";

const KEYWORDS = new Set(["if", "else", "repeat", "while", "function", "for", "in", "next", "break", "return"]);
const CONSTANTS = new Set(["TRUE", "FALSE", "NULL", "NA", "NA_integer_", "NA_real_", "NA_character_", "NA_complex_", "Inf", "NaN", "T", "F"]);
/** Keywords whose parenthesised part must be followed by a body. */
const NEEDS_BODY_AFTER_PARENS = new Set(["if", "for", "while", "function", "\\"]);
const OPERATORS = ["<<-", "->>", ":::", "|>", "<-", "->", "<=", ">=", "==", "!=", "&&", "||", "::", "=", "+", "-", "*", "/", "^", "<", ">", "!", "&", "|", "~", "?", ":", "$", "@"];
const CLOSER: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

const IDENTIFIER = /^(?:[\p{L}.][\p{L}\p{N}._]*)/u;
const NUMBER = /^(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)[Li]?/;

interface Token {
  kind: TokenKind | "open" | "close" | "separator";
  text: string;
  start: number;
  /** For an unterminated string or raw string: the code ends inside it. */
  open?: boolean;
}

/** The end of a raw string starting at `start` (r"(...)", R'[...]', r"--{...}--"), or undefined if it is not one. */
function rawStringEnd(code: string, start: number): number | undefined | "unterminated" {
  const quote = code[start + 1];
  if (!/[rR]/.test(code[start] ?? "") || (quote !== '"' && quote !== "'")) return undefined;
  let i = start + 2;
  while (code[i] === "-") i++;
  const dashes = i - start - 2;
  const opener = code[i];
  const closer = opener === "(" ? ")" : opener === "[" ? "]" : opener === "{" ? "}" : undefined;
  if (!closer) return undefined;
  const end = code.indexOf(`${closer}${"-".repeat(dashes)}${quote}`, i + 1);
  return end < 0 ? "unterminated" : end + dashes + 2;
}

function* tokens(code: string): Generator<Token> {
  let i = 0;
  while (i < code.length) {
    const c = code[i] as string;
    const rest = code.slice(i, i + 3);
    if (c === "#") {
      const end = code.indexOf("\n", i);
      const stop = end < 0 ? code.length : end;
      yield { kind: "comment", text: code.slice(i, stop), start: i };
      i = stop;
    } else if (c === "\n" || c === " " || c === "\t" || c === "\r" || c === "\f") {
      i++;
    } else if (c === ";") {
      yield { kind: "separator", text: c, start: i++ };
    } else if (c === '"' || c === "'" || c === "`" || rawStringEnd(code, i) !== undefined) {
      const raw = c === '"' || c === "'" || c === "`" ? undefined : rawStringEnd(code, i);
      let end: number;
      let open = false;
      if (raw === "unterminated") [end, open] = [code.length, true];
      else if (typeof raw === "number") end = raw;
      else {
        let j = i + 1;
        while (j < code.length && code[j] !== c) j += code[j] === "\\" ? 2 : 1;
        open = j >= code.length;
        end = Math.min(j + 1, code.length);
      }
      // A backquoted name is a name, not a string.
      yield { kind: c === "`" ? "plain" : "string", text: code.slice(i, end), start: i, open };
      i = end;
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(code[i + 1] ?? ""))) {
      const match = NUMBER.exec(code.slice(i))?.[0] ?? c;
      yield { kind: "number", text: match, start: i };
      i += match.length;
    } else if (IDENTIFIER.test(code.slice(i, i + 2))) {
      const word = IDENTIFIER.exec(code.slice(i))?.[0] ?? c;
      yield { kind: KEYWORDS.has(word) ? "keyword" : CONSTANTS.has(word) ? "constant" : "plain", text: word, start: i };
      i += word.length;
    } else if (c === "(" || c === "[" || c === "{") {
      yield { kind: "open", text: c, start: i++ };
    } else if (c === ")" || c === "]" || c === "}") {
      yield { kind: "close", text: c, start: i++ };
    } else if (c === ",") {
      yield { kind: "operator", text: c, start: i++ };
    } else if (c === "%") {
      const end = code.indexOf("%", i + 1);
      const newline = code.indexOf("\n", i + 1);
      const stop = end < 0 || (newline >= 0 && newline < end) ? i + 1 : end + 1;
      yield { kind: "operator", text: code.slice(i, stop), start: i };
      i = stop;
    } else if (c === "\\") {
      yield { kind: "keyword", text: c, start: i++ }; // the lambda shorthand \(x)
    } else {
      const op = OPERATORS.find((candidate) => rest.startsWith(candidate)) ?? c;
      yield { kind: "operator", text: op, start: i };
      i += op.length;
    }
  }
}

/**
 * True when `code` is an unfinished R expression: an open bracket or string, a trailing operator, or a
 * `function(...)`, `if (...)`, `for (...)`, `while (...)` or `else` still waiting for its body.
 * Code with a syntax error is reported as finished, so that R gets to say what is wrong with it.
 */
export function incompleteR(code: string): boolean {
  const stack: { closer: string; needsBody: boolean }[] = [];
  let pendingKeyword = false;
  let trailing: "value" | "operator" | "body" = "value";
  for (const token of tokens(code)) {
    if (token.kind === "comment") continue;
    if (token.open) return true;
    const opensBody = pendingKeyword;
    pendingKeyword = false;
    switch (token.kind) {
      case "open":
        stack.push({ closer: CLOSER[token.text] as string, needsBody: token.text === "(" && opensBody });
        trailing = "operator";
        break;
      case "close": {
        const top = stack.pop();
        if (!top || top.closer !== token.text) return false;
        trailing = top.needsBody ? "body" : "value";
        break;
      }
      case "separator":
        trailing = "value";
        break;
      case "keyword":
        if (NEEDS_BODY_AFTER_PARENS.has(token.text)) pendingKeyword = true;
        trailing = token.text === "else" || token.text === "repeat" || token.text === "in" ? "body" : NEEDS_BODY_AFTER_PARENS.has(token.text) ? "body" : "value";
        break;
      case "operator":
        // A comma is only legal inside brackets, which already keep the expression open.
        trailing = token.text === "," ? "value" : "operator";
        break;
      default:
        trailing = "value";
    }
  }
  return stack.length > 0 || trailing !== "value";
}

/** True when a line holds no code: blank, or only a comment. */
export function isBlankOrComment(line: string): boolean {
  return /^\s*(#.*)?$/.test(line);
}

/** The kind of each character of one line, for colouring. Strings that span lines are coloured on their first line only. */
export function highlightR(line: string): TokenKind[] {
  const kinds: TokenKind[] = new Array(line.length).fill("plain");
  for (const token of tokens(line)) {
    const kind: TokenKind = token.kind === "open" || token.kind === "close" || token.kind === "separator" ? "plain" : token.kind;
    if (kind === "plain") continue;
    kinds.fill(kind, token.start, token.start + token.text.length);
  }
  return kinds;
}
