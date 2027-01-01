# R sidecar: a long-lived R process driven over stdin/stdout by the Node host.
# Base R only. Nothing here may depend on an installed package.
#
# Request  (one line on stdin):  <id> TAB <timeout seconds> TAB <hex of UTF-8 R code>
# Reply    (one line on stdout): <MARK><json object>
# Captured console output goes to a temp file named in the reply, so the reply line stays small.
# Any stdout line without MARK (child processes, C-level writes) is stray output the host attributes
# to the request in flight.

local({
  MARK <- "\036RIDGE\036"
  real_stdout <- stdout()

  to_utf8 <- function(s) {
    s <- enc2utf8(as.character(s))
    bad <- !validUTF8(s)
    if (any(bad)) s[bad] <- iconv(s[bad], "UTF-8", "UTF-8", sub = "?")
    s[is.na(s)] <- "NA"
    s
  }

  esc <- function(s) {
    s <- to_utf8(s)
    s <- gsub("\\", "\\\\", s, fixed = TRUE)
    s <- gsub("\"", "\\\"", s, fixed = TRUE)
    s <- gsub("\n", "\\n", s, fixed = TRUE)
    s <- gsub("\r", "\\r", s, fixed = TRUE)
    s <- gsub("\t", "\\t", s, fixed = TRUE)
    s <- gsub("[\\x01-\\x1f\\x7f]", " ", s, perl = TRUE)
    paste0("\"", s, "\"")
  }

  json_value <- function(v) {
    if (is.null(v)) return("null")
    if (is.list(v)) {
      return(paste0("{", paste0(esc(names(v)), ":", vapply(v, json_value, ""), collapse = ","), "}"))
    }
    if (is.character(v)) {
      if (!is.null(attr(v, "scalar"))) return(esc(v[1]))
      if (!length(v)) return("[]")
      return(paste0("[", paste(esc(v), collapse = ","), "]"))
    }
    if (is.logical(v)) return(if (isTRUE(v[1])) "true" else "false")
    if (is.numeric(v)) return(if (is.finite(v[1])) format(v[1], scientific = FALSE, digits = 15) else "null")
    esc(as.character(v)[1])
  }

  scalar <- function(s) structure(as.character(s)[1], scalar = TRUE)

  reply <- function(fields) {
    # A request may leave sinks behind; protocol lines must reach the real stdout.
    while (sink.number() > 0L) sink()
    writeLines(paste0(MARK, json_value(fields)), con = real_stdout, useBytes = TRUE)
    flush(real_stdout)
  }

  unhex <- function(h) {
    n <- nchar(h)
    if (is.na(n) || n == 0L) return("")
    idx <- seq.int(1L, n, 2L)
    s <- rawToChar(as.raw(strtoi(substring(h, idx, idx + 1L), 16L)))
    Encoding(s) <- "UTF-8"
    s
  }

  # ---- plots -------------------------------------------------------------------------------
  # With a viewer, plots and views go to a folder the host owns, so they outlive this R process.
  # Each process gets its own subfolder, so file names never collide after a restart.
  view_root <- Sys.getenv("RIDGE_VIEW_DIR")
  plot_dir <- if (nzchar(view_root)) file.path(view_root, paste0("s", Sys.getpid())) else file.path(tempdir(), "ridge-plots")
  dir.create(plot_dir, showWarnings = FALSE, recursive = TRUE)
  plot_seq <- 0L
  plots_seen <- character()
  can_png <- isTRUE(capabilities("png")) || isTRUE(capabilities("cairo"))
  options(device = function(...) {
    plot_seq <<- plot_seq + 1L
    if (can_png) {
      grDevices::png(
        filename = file.path(plot_dir, sprintf("plot-%04d-%%03d.png", plot_seq)),
        width = 1000, height = 700, res = 110
      )
    } else {
      grDevices::pdf(file = file.path(plot_dir, sprintf("plot-%04d.pdf", plot_seq)))
    }
  })

  new_plots <- function() {
    try(grDevices::graphics.off(), silent = TRUE)
    files <- list.files(plot_dir, pattern = "^plot-", full.names = TRUE)
    files <- files[!(files %in% plots_seen)]
    plots_seen <<- c(plots_seen, files)
    size <- file.size(files)
    normalizePath(files[!is.na(size) & size > 0], winslash = "/", mustWork = FALSE)
  }

  # ---- views: tables and HTML output for the viewer --------------------------------------------
  view_seq <- 0L
  views_new <- character()
  view_file <- function() {
    view_seq <<- view_seq + 1L
    file.path(plot_dir, sprintf("view-%04d.html", view_seq))
  }
  add_view <- function(kind, path, title) {
    title <- gsub("[\t\r\n]+", " ", paste(title, collapse = " "))
    views_new <<- c(views_new, paste(kind, normalizePath(path, winslash = "/", mustWork = FALSE), title, sep = "\t"))
  }

  # ---- evaluation ---------------------------------------------------------------------------
  show_value <- function(v) {
    # An HTML widget prints nothing in a session without a viewer of its own; give it to ours instead.
    if (inherits(v, "htmlwidget") && requireNamespace("htmlwidgets", quietly = TRUE)) {
      f <- view_file()
      saved <- tryCatch({
        htmlwidgets::saveWidget(v, f, selfcontained = FALSE, libdir = "lib")
        TRUE
      }, error = function(e) FALSE)
      if (saved) {
        add_view("widget", f, class(v)[1])
        cat("[", class(v)[1], " widget shown in the viewer, saved at ", normalizePath(f, winslash = "/", mustWork = FALSE), "]\n", sep = "")
        return(invisible(NULL))
      }
    }
    # Other HTML output (tags, gt tables) is shown in the viewer as well as printed as usual.
    if (inherits(v, c("shiny.tag", "shiny.tag.list", "gt_tbl")) && requireNamespace("htmltools", quietly = TRUE)) {
      f <- view_file()
      saved <- tryCatch({
        htmltools::save_html(htmltools::as.tags(v), f, libdir = "lib")
        TRUE
      }, error = function(e) FALSE)
      if (saved) add_view("html", f, class(v)[1])
    }
    if (isS4(v)) methods::show(v) else print(v)
    invisible(NULL)
  }

  call_label <- function(call) {
    if (is.null(call)) return("")
    paste(deparse(call, width.cutoff = 120L, nlines = 1L), collapse = " ")
  }

  # Where a condition was raised; empty for code at the top level of the request.
  where_label <- function(call) {
    label <- call_label(call)
    if (startsWith(label, "eval(exprs[[i]], envir = globalenv())")) "" else label
  }

  trim_traceback <- function(calls) {
    labels <- vapply(calls, call_label, "")
    start <- which(startsWith(labels, "eval(exprs[[i]], envir = globalenv())"))
    if (length(start)) labels <- labels[-seq_len(start[length(start)])]
    drop <- grepl("^(\\.handleSimpleError|h|\\.signalSimpleWarning|doWithOneRestart|withOneRestart|withRestarts)\\(", labels)
    labels <- labels[!drop]
    utils::tail(labels, 20L)
  }

  evaluate <- function(code, timeout) {
    out_file <- tempfile("ridge-out-", fileext = ".txt")
    con <- file(out_file, open = "wt", encoding = "UTF-8")
    status <- "ok"
    error <- NULL
    traceback <- character()
    started <- proc.time()[["elapsed"]]
    views_new <<- character()

    exprs <- tryCatch(parse(text = code, keep.source = TRUE, encoding = "UTF-8"), error = function(e) e)
    if (inherits(exprs, "error")) {
      close(con)
      return(list(
        status = scalar("parse_error"), error = scalar(conditionMessage(exprs)),
        output_file = scalar(normalizePath(out_file, winslash = "/", mustWork = FALSE)),
        traceback = character(), plots = character(), elapsed = 0
      ))
    }

    sink(con)
    if (is.finite(timeout) && timeout > 0) setTimeLimit(elapsed = timeout, transient = FALSE)
    status <- tryCatch(
      withCallingHandlers(
        {
          for (i in seq_along(exprs)) {
            v <- withVisible(eval(exprs[[i]], envir = globalenv()))
            if (isTRUE(v$visible)) show_value(v$value)
          }
          "ok"
        },
        message = function(m) {
          cat(conditionMessage(m), sep = "")
          tryCatch(invokeRestart("muffleMessage"), error = function(e) NULL)
        },
        warning = function(w) {
          where <- where_label(conditionCall(w))
          cat("Warning", if (nzchar(where)) paste0(" in ", where), ": ", conditionMessage(w), "\n", sep = "")
          tryCatch(invokeRestart("muffleWarning"), error = function(e) NULL)
        },
        error = function(e) {
          traceback <<- tryCatch(trim_traceback(sys.calls()), error = function(e2) character())
        }
      ),
      error = function(e) {
        error <<- e
        "error"
      },
      interrupt = function(i) "interrupted"
    )
    setTimeLimit(elapsed = Inf)
    while (sink.number() > 0L) sink()
    try(close(con), silent = TRUE)

    message_text <- NULL
    if (!is.null(error)) {
      msg <- conditionMessage(error)
      if (grepl("reached (elapsed|CPU) time limit", msg)) {
        status <- "timeout"
        traceback <- character()
      }
      where <- where_label(conditionCall(error))
      message_text <- if (nzchar(where)) paste0("Error in ", where, ": ", msg) else paste0("Error: ", msg)
    }

    list(
      status = scalar(status),
      error = if (is.null(message_text)) NULL else scalar(message_text),
      output_file = scalar(normalizePath(out_file, winslash = "/", mustWork = FALSE)),
      traceback = to_utf8(traceback),
      plots = new_plots(),
      views = to_utf8(views_new),
      elapsed = proc.time()[["elapsed"]] - started
    )
  }

  # ---- helpers the host calls through ordinary evaluation --------------------------------------
  helpers <- new.env(parent = baseenv())

  # Lists the names a piece of code refers to, without running it: "<kind> TAB <name>" per line.
  helpers$.ridge_calls <- function(code) {
    exprs <- tryCatch(parse(text = code, keep.source = TRUE, encoding = "UTF-8"), error = function(e) e)
    if (inherits(exprs, "error")) {
      cat("PARSE_ERROR\t", gsub("[\r\n]+", " ", conditionMessage(exprs)), "\n", sep = "")
      return(invisible(NULL))
    }
    pd <- utils::getParseData(exprs)
    if (is.null(pd) || !nrow(pd)) return(invisible(NULL))
    pd <- pd[pd$terminal, , drop = FALSE]
    pd <- pd[order(pd$line1, pd$col1), , drop = FALSE]
    token <- pd$token
    text <- pd$text
    n <- length(token)
    kind <- character()
    name <- character()
    skip <- rep(FALSE, n)
    for (i in which(token == "SYMBOL_PACKAGE")) {
      if (i + 2L <= n && token[i + 1L] %in% c("NS_GET", "NS_GET_INT")) {
        kind <- c(kind, if (token[i + 2L] == "SYMBOL_FUNCTION_CALL") "call" else "symbol")
        name <- c(name, paste0(text[i], "::", text[i + 2L]))
        skip[i + 2L] <- TRUE
      }
    }
    keep <- !skip & token == "SYMBOL_FUNCTION_CALL"
    kind <- c(kind, rep("call", sum(keep)))
    name <- c(name, text[keep])
    keep <- !skip & token == "SYMBOL"
    kind <- c(kind, rep("symbol", sum(keep)))
    name <- c(name, text[keep])
    strings <- text[token == "STR_CONST"]
    strings <- gsub("^[\"']|[\"']$", "", strings)
    strings <- strings[nchar(strings) <= 40L & grepl("^[A-Za-z.][A-Za-z0-9._:]*$", strings)]
    kind <- c(kind, rep("string", length(strings)))
    name <- c(name, strings)
    out <- unique(paste0(kind, "\t", name))
    if (length(out)) cat(out, sep = "\n")
    invisible(NULL)
  }

  # Renders documentation from the packages installed in this library.
  helpers$.ridge_help <- function(topic, package = NULL) {
    args <- list(topic = topic, help_type = "text")
    if (!is.null(package)) args$package <- package
    found <- tryCatch(do.call(utils::help, args), error = function(e) e)
    if (inherits(found, "error")) {
      cat("Help lookup failed: ", conditionMessage(found), "\n", sep = "")
      return(invisible(NULL))
    }
    paths <- as.character(found)
    if (!length(paths)) {
      cat("No documentation for '", topic, "'", if (!is.null(package)) paste0(" in package '", package, "'"),
        " among the loaded and installed packages.\n", sep = "")
      matches <- tryCatch(utils::help.search(topic, fields = c("alias", "title"))$matches, error = function(e) NULL)
      if (!is.null(matches) && nrow(matches)) {
        matches <- utils::head(unique(matches[, c("Package", "Topic", "Title")]), 20L)
        cat("\nRelated topics:\n")
        cat(paste0("  ", matches$Package, "::", matches$Topic, " - ", matches$Title), sep = "\n")
      }
      return(invisible(NULL))
    }
    pkg_of <- function(p) basename(dirname(dirname(p)))
    if (length(paths) > 1L) {
      cat("Topic found in several packages: ", paste(pkg_of(paths), collapse = ", "),
        ". Showing the first; pass `package` to pick another.\n\n", sep = "")
    }
    pkg <- pkg_of(paths[1])
    version <- tryCatch(as.character(utils::packageVersion(pkg)), error = function(e) "unknown")
    cat("Documentation from package '", pkg, "' version ", version, " (installed)\n\n", sep = "")
    rd <- utils:::.getHelpFile(paths[1])
    tools::Rd2txt(rd, out = stdout(), options = list(underline_titles = FALSE))
    invisible(NULL)
  }

  # View() for a session without a data viewer of its own: the table goes to the viewer page.
  helpers$View <- function(x, title) {
    if (missing(title)) title <- paste(deparse(substitute(x), nlines = 1L), collapse = "")
    d <- tryCatch(as.data.frame(x, stringsAsFactors = FALSE), error = function(e) NULL)
    if (is.null(d)) stop("View() needs something that can be shown as a table; as.data.frame() failed for this object", call. = FALSE)
    limit <- 1000L
    shown <- utils::head(d, limit)
    html <- function(s) {
      s <- to_utf8(s)
      s <- gsub("&", "&amp;", s, fixed = TRUE)
      s <- gsub("<", "&lt;", s, fixed = TRUE)
      gsub(">", "&gt;", s, fixed = TRUE)
    }
    cell <- function(col) {
      text <- if (is.list(col)) vapply(col, function(e) paste(format(e), collapse = ", "), "") else format(col)
      paste0(if (is.numeric(col)) "<td class=\"n\">" else "<td>", html(text), "</td>")
    }
    rows <- if (ncol(shown)) do.call(paste0, unname(lapply(shown, cell))) else rep("", nrow(shown))
    rows <- paste0("<tr><th>", html(rownames(shown)), "</th>", rows, "</tr>")
    head_cells <- paste0("<th>", html(names(shown)), "<small>", html(vapply(shown, function(col) class(col)[1], "")), "</small></th>", collapse = "")
    note <- paste0(nrow(d), " rows, ", ncol(d), " columns", if (nrow(d) > limit) paste0(" (first ", limit, " shown)"))
    page <- c(
      "<!doctype html><html><head><meta charset=\"utf-8\"><title>", html(title), "</title><style>",
      "body{font:13px/1.4 system-ui,sans-serif;margin:0;color:#1d2433;background:#fff}",
      "p{margin:10px 14px;color:#5b6475}table{border-collapse:collapse;margin:0 14px 14px}",
      "th,td{padding:3px 10px;border-bottom:1px solid #e4e7ee;text-align:left;white-space:nowrap}",
      "thead th{position:sticky;top:0;background:#276dc3;color:#fff;border:0}small{display:block;font-weight:400;opacity:.75}",
      "tbody th{color:#8a93a6;font-weight:400}td.n{text-align:right;font-variant-numeric:tabular-nums}tbody tr:hover{background:#f2f6fc}",
      "@media(prefers-color-scheme:dark){body{background:#14171f;color:#e3e7f0}th,td{border-color:#2a2f3c}tbody tr:hover{background:#1c2130}}",
      "</style></head><body><p><b>", html(title), "</b> &middot; ", note, "</p><table><thead><tr><th></th>", head_cells,
      "</tr></thead><tbody>", rows, "</tbody></table></body></html>"
    )
    f <- view_file()
    con <- file(f, open = "wt", encoding = "UTF-8")
    writeLines(page, con, sep = "")
    close(con)
    add_view("table", f, title)
    cat("[table ", title, " shown in the viewer: ", note, "]\n", sep = "")
    invisible(x)
  }

  helpers$.ridge_info <- function() {
    attached <- sub("^package:", "", grep("^package:", search(), value = TRUE))
    cat("version\t", R.version.string, "\n", sep = "")
    cat("platform\t", R.version$platform, "\n", sep = "")
    cat("wd\t", getwd(), "\n", sep = "")
    cat("libpaths\t", paste(.libPaths(), collapse = " | "), "\n", sep = "")
    cat("attached\t", paste(attached, collapse = " "), "\n", sep = "")
    cat("renv\t", if (nzchar(Sys.getenv("RENV_PROJECT"))) "active" else "inactive", "\n", sep = "")
    cat("objects\t", length(ls(globalenv())), "\n", sep = "")
    invisible(NULL)
  }

  attach(helpers, name = "tools:ridge", warn.conflicts = FALSE)

  # ---- main loop ---------------------------------------------------------------------------
  input <- file("stdin", open = "r", encoding = "UTF-8")
  reply(list(
    id = scalar("hello"),
    r = scalar(R.version.string),
    version = scalar(paste(R.version$major, R.version$minor, sep = ".")),
    pid = Sys.getpid(),
    utf8 = isTRUE(l10n_info()[["UTF-8"]]),
    png = can_png,
    wd = scalar(getwd())
  ))

  repeat {
    line <- tryCatch(readLines(input, n = 1L, warn = FALSE), interrupt = function(i) NA_character_)
    if (length(line) == 0L) break
    if (is.na(line) || !nzchar(line)) next
    parts <- strsplit(line, "\t", fixed = TRUE)[[1]]
    if (length(parts) < 3L) next
    id <- parts[1]
    timeout <- suppressWarnings(as.numeric(parts[2]))
    result <- tryCatch(
      evaluate(unhex(parts[3]), timeout),
      error = function(e) list(status = scalar("internal_error"), error = scalar(conditionMessage(e))),
      interrupt = function(i) list(status = scalar("interrupted"))
    )
    result$id <- scalar(id)
    reply(result)
  }
})
