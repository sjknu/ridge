// Classifies R code by the names it refers to, as listed by R's own parser (see .ridge_calls in sidecar.R).
// This guides approval prompts. It is not a sandbox: R can reach any function indirectly, so code that
// sets out to hide what it does will not be caught here.

export type Risk = "safe" | "caution" | "danger";

export interface CodeRisk {
  risk: Risk;
  /** Human-readable reasons, most serious first. */
  reasons: string[];
  parseError?: string;
}

interface Rule {
  risk: Exclude<Risk, "safe">;
  why: string;
  names: string[];
  /** Match only real calls, for short names that are also common variable names. */
  callOnly?: boolean;
}

const RULES: Rule[] = [
  {
    risk: "danger",
    why: "runs an operating-system command",
    names: ["system", "system2", "shell", "shell.exec", "pipe", "processx::run", "processx::process", "sys::exec_wait", "sys::exec_internal", "sys::exec_background"],
  },
  {
    risk: "danger",
    why: "deletes or moves files",
    names: ["unlink", "file.remove", "file.rename", "fs::file_delete", "fs::dir_delete", "fs::file_move", "fs::link_delete", "file_delete", "dir_delete"],
  },
  {
    risk: "danger",
    why: "installs, updates or removes packages",
    names: [
      "install.packages", "remove.packages", "update.packages", "pkg_install", "pkg_remove", "install_github", "install_version",
      "install_local", "install_url", "install_git", "install_cran", "install_bioc", "pak::pak", "renv::install", "renv::restore",
      "renv::remove", "renv::update", "renv::upgrade", "renv::init", "BiocManager::install", "devtools::install", "remotes::install_deps",
    ],
  },
  {
    risk: "danger",
    why: "downloads from or sends data over the network",
    names: ["download.file", "curl_download", "curl::curl_fetch_memory", "curl_fetch_disk", "url", "GET", "POST", "PUT", "DELETE", "req_perform", "source_url", "source_gist"],
    callOnly: true,
  },
  { risk: "danger", why: "ends the R session", names: ["q", "quit"], callOnly: true },
  {
    risk: "danger",
    why: "compiles and loads native code",
    names: ["sourceCpp", "cppFunction", "evalCpp", "dyn.load", "cpp_source", "cpp_function"],
  },
  {
    risk: "danger",
    why: "runs code in another interpreter or process",
    names: ["py_run_string", "py_run_file", "source_python", "callr::r", "callr::rscript", "callr::r_bg", "callr::rcmd"],
  },
  { risk: "danger", why: "changes environment variables or file permissions", names: ["Sys.setenv", "Sys.unsetenv", "Sys.chmod", "Sys.umask"] },
  {
    risk: "caution",
    why: "writes files",
    names: [
      "write", "writeLines", "writeBin", "writeChar", "write.csv", "write.csv2", "write.table", "write.dcf", "saveRDS", "save", "save.image",
      "dput", "dump", "sink", "file.create", "file.copy", "file.append", "dir.create", "pdf", "png", "jpeg", "tiff", "bmp", "svg", "ggsave",
      "write_csv", "write_tsv", "write_delim", "write_rds", "write_lines", "write_file", "write_parquet", "write_feather", "write_xlsx",
      "write_json", "fwrite", "saveWidget", "file_create", "dir_create", "file_copy", "render", "quarto_render", "knit", "document",
      "use_r", "use_test", "use_package", "use_data", "download.packages",
    ],
    callOnly: true,
  },
  { risk: "caution", why: "changes the working directory", names: ["setwd"], callOnly: true },
  { risk: "caution", why: "runs code from another file", names: ["source", "sys.source"], callOnly: true },
  { risk: "caution", why: "builds and runs code from text", names: ["parse", "str2lang", "str2expression", "eval_tidy", "parse_expr"], callOnly: true },
  { risk: "caution", why: "modifies a database", names: ["dbExecute", "dbWriteTable", "dbRemoveTable", "dbAppendTable", "dbSendStatement"], callOnly: true },
];

const bareName = (name: string) => name.slice(name.lastIndexOf(":") + 1);

interface Indexed {
  rule: Rule;
  qualified: boolean;
}

const INDEX = new Map<string, Indexed[]>();
for (const rule of RULES) {
  for (const name of rule.names) {
    const list = INDEX.get(name) ?? [];
    list.push({ rule, qualified: name.includes("::") });
    INDEX.set(name, list);
  }
}

/** `listing` is the output of .ridge_calls: one "<kind> TAB <name>" per line, or a PARSE_ERROR line. */
export function classifyRCode(listing: string): CodeRisk {
  const found = new Map<string, { risk: Exclude<Risk, "safe">; names: Set<string> }>();
  let parseError: string | undefined;

  for (const line of listing.split(/\r?\n/)) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const kind = line.slice(0, tab);
    const name = line.slice(tab + 1).trim();
    if (kind === "PARSE_ERROR") {
      parseError = name;
      continue;
    }
    // A qualified name matches its exact rule; otherwise fall back to the function's bare name.
    const candidates = INDEX.get(name) ?? (name.includes("::") ? INDEX.get(bareName(name))?.filter((c) => !c.qualified) : undefined);
    for (const { rule } of candidates ?? []) {
      if (rule.callOnly && kind !== "call") continue;
      const entry = found.get(rule.why) ?? { risk: rule.risk, names: new Set<string>() };
      entry.names.add(name);
      found.set(rule.why, entry);
    }
  }

  const entries = [...found.entries()].sort((a, b) => Number(b[1].risk === "danger") - Number(a[1].risk === "danger"));
  const risk: Risk = entries.some(([, e]) => e.risk === "danger") ? "danger" : entries.length ? "caution" : "safe";
  return {
    risk,
    reasons: entries.map(([why, e]) => `${why} (${[...e.names].join(", ")})`),
    parseError,
  };
}
