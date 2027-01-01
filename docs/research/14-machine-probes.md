# Machine probes: what was verified on the owner's workstation

> Scope: hands-on checks run on the owner's Windows 11 Enterprise laptop on 2026-12-28, before any design work.
> These are facts about one real, locked-down enterprise machine. Treat them as hard constraints for the first release
> and as a preview of what many R users in large organisations will face.

## 1. Environment

| Item | Finding |
|---|---|
| OS / shell | Windows 11 Enterprise; Git Bash available; single NTFS `C:` drive (no Dev Drive) |
| Node / npm | Node v26.15.0, npm 11.19.0 |
| R | 4.3.1, 4.3.2 and 4.4.2 under `C:\Program Files\R\`; **none on `PATH`**; Rtools43 at `C:\rtools43` |
| R editors | RStudio and Positron installed; Quarto 1.9.37 |
| Other | Python 3.13 + uv, git 2.53, GitHub CLI, Codex CLI 0.150.1; WSL2 with Ubuntu; no Docker |
| Rust | rustc/cargo 1.93.1 (MSVC host) with Visual Studio 2022 — unusable here, see section 2 |
| Network | GitHub, crates.io index, CRAN, npm registry and the Posit doc sites are all reachable |
| Model access | Claude is reached through Microsoft Foundry (`ANTHROPIC_FOUNDRY_*` environment variables are set) |

`C:\Program Files\R\R-4.4.2\bin\` holds only `R.exe` and `Rscript.exe`; `bin\x64\` holds `Rterm.exe`, `Rscript.exe`,
`Rcmd.exe`, `Rgui.exe`, `R.dll` and friends.

**Name clash.** R for Windows ships `Rcmd.exe` in `bin\x64`. Windows file names are case-insensitive, so a tool binary
or shim called `rcmd` collides with it whenever that folder is on `PATH`. "rcmd" is therefore only a working name;
the product name must stay a one-line change until the owner picks one.

## 2. Freshly compiled native code is blocked

- Microsoft Defender attack-surface-reduction rule `01443614-cd74-433a-b99e-2ecdc07bfc25`
  ("Block executable files from running unless they meet a prevalence, age, or trusted list criterion")
  is in **block** mode. Tamper protection is on and exclusions are not visible to a normal user: the policy is IT-managed.
- Observed: `cargo build` of a hello-world with one dependency compiled and linked, then failed with
  `Access is denied. (os error 5)` when cargo tried to run the build scripts it had just produced. The failure repeats.
- Observed: a plain `rustc` hello-world `.exe` could not be executed (exit 126) and could not even be opened for
  copying. The file is locked the moment it is written.
- Well-known, widely distributed binaries (node, git, Rscript, rustc itself, codex) run normally.

Consequences:

1. No native build step may exist anywhere in development or installation (no Rust, Go, C/C++, no `node-gyp`).
2. Dependencies that download prebuilt native binaries (`.node` addons, helper `.exe` files) are a risk: each must be
   proven to load on a machine like this, be optional with a pure-JavaScript fallback, or be avoided.
3. Pure JavaScript and WebAssembly are unaffected.
4. A self-contained executable build of the product would be blocked on machines like this one, so the Node-run
   distribution is the primary one.
5. Never design a workaround for the policy. A blocked dependency is simply not used.

## 3. Node runs TypeScript with no build step

`node file.ts` works on Node 26 through native type stripping (erasable TypeScript syntax only). A child process
driven over stdin/stdout pipes works as expected. Development therefore needs no compiler or bundler; publishing
still needs emitted JavaScript because Node does not strip types inside `node_modules`.

## 4. A live R session over pipes works (base R only)

Probe: Node spawned `C:\Program Files\R\R-4.4.2\bin\Rscript.exe --vanilla <script>` with piped stdio. The script was
about 50 lines of base R: read one request per line from `file("stdin")`, evaluate in `globalenv()`, write one JSON
object per line to stdout and flush.

| Check | Result |
|---|---|
| R build | `R version 4.4.2 (2024-10-31 ucrt)`; `interactive()` is `FALSE` under Rscript |
| Locale / encoding | `English_United Kingdom.utf8`; `l10n_info()$"UTF-8"` is `TRUE` |
| Startup to first reply | 0.9 s warm, 2.3 s cold (with `--vanilla`) |
| Round trip, trivial expression | 1–3 ms; the first evaluation took 70–160 ms |
| State between requests | kept (`y <- 41`, then `y + 1` returned 42) |
| UTF-8 in code and output | `æøå`, `日本語`, `😀` round-tripped intact in both directions |
| stdout versus stderr | `cat()` captured as output; `message()` arrived on the child's stderr |
| Warnings and errors | caught with calling handlers / `tryCatch`; session survived an error |
| Multi-line code | a function definition followed by a call evaluated correctly |
| Data-frame printing | `head(mtcars, 3)` captured as text in 10 ms |
| `capabilities()` | `jpeg png tiff tcltk http/ftp sockets fifo iconv NLS Rprof profmem cairo ICU long.double libcurl` |
| Plot to PNG, headless | `png(800x600)`; `plot(cars)` produced a 3.6 kB file in 47 ms |
| Plot to SVG, headless | `svg()` produced a 42 kB file in 25 ms |
| Static call detection | `getParseData(parse(text = ...))` listed `unlink` and `system` as `SYMBOL_FUNCTION_CALL` tokens |
| Help from the installed version | `tools::Rd2txt()` on `help("mean")` rendered 56 lines; first call took 0.27–0.95 s |
| Shutdown | closing stdin ended the loop; exit code 0 |

Notes for the design:

- Line-delimited JSON written by a small hand-rolled base-R encoder is enough for replies. Requests were sent as
  `<id>\t<percent-encoded code>` and decoded with `utils::URLdecode()`, which avoids needing a JSON parser in base R.
  The real protocol should make a deliberate choice here (length-prefixed raw payloads, a small base-R JSON reader,
  or `jsonlite` when installed).
- R writes `\r\n` line endings on Windows pipes; the reader must accept both.
- R's own parser gives function-call tokens with zero dependencies. That is a cheap, exact basis for classifying the
  risk of R code before it runs, and it works on any machine that has R.
- Only `--vanilla` Rscript was tried. Still to test: `Rterm.exe`, an interactive-flagged session, user and project
  profiles (`.Rprofile`, renv activation), a local socket as the transport, and large outputs.

## 5. Not yet verified

| Question | Why it matters |
|---|---|
| Graceful interrupt of a busy R child on Windows without native code | Node's `kill('SIGINT')` terminates the process on Windows. Candidates: the `interrupt` helper that the `processx` package ships (when installed), a pseudo-terminal package if a prebuilt one loads here, cooperative time limits via `setTimeLimit()`, and kill-and-restart as the fallback. |
| Which prebuilt native npm packages load under the Defender rule | Decides whether pseudo-terminals, bundled ripgrep, native file watchers or native-binary linters can be used at all. |
| Terminal UI behaviour in Windows Terminal and the legacy console | Scrollback, resize, paste and key handling have to be checked in a real terminal, not through pipes. |
| A real request to Claude through Foundry | Not run: it would use the owner's credentials and cost money, so it waits for explicit approval. |
| Which R packages are installed | Deliberately not inspected. The design must work with base R alone and use installed packages opportunistically. |
