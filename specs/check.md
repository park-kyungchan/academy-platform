# ./check

## Purpose

`./check` at the root of the repository is its one check: an agent runs it before a push, the
stage check of a unit runs it (or one part of it), and the CI job `rust` runs it unchanged. This
contract states its modes, the parts each mode runs, the lines it prints, the skips it allows and
how the TypeScript part uses a package cache. Callers rely on the lines to tell which lock or
project failed, and on the exit status to gate a push or a merge.

## Requirements

- R1: When `./check` is run with no argument or with `all`, it shall run every part: the
  typescript part first, then the rust part; with `all` the rust part's Cargo steps cover the whole
  workspace, with no argument the default members (which equal the workspace members). (no test
  yet; observed by the CI job `rust`, which runs `./check`)
- R2: When `./check rust` is run, it shall run the steps the rust part had before the modes existed,
  in this order: `cargo fmt --check`, `cargo clippy -D warnings`, the offline teacher harness, the
  privacy scan I6 (specs/academy-mcp/pc-paper-executor.md#R18), the academy-mcp install-script
  test, the academy-mcp `bun test` step (in CI, or with `CHECK_BUN=1`), `cargo build` and
  `cargo test`, over the default members. (no test yet)
- R3: When `./check typescript` is run, it shall run the typescript part only, without the host's
  build lock, the disk floor or a fixture directory. (no test yet; observed by the stage check of
  a TypeScript unit)
- R4: When the typescript part runs, it shall run `bun install --frozen-lockfile --ignore-scripts`
  in the directory of every `bun.lock` outside `imported/` and print, per lock, the line
  `check: bun install <dir>: ok` or `check: bun install <dir>: exit <n>`. (no test yet)
- R5: While `BUN_INSTALL_CACHE_DIR` is set, the typescript part shall install from that cache only
  (`--offline`), and a package missing from the cache shall fail that lock's install with bun's
  message naming the package; a missing package is never skipped. (no test yet)
- R6: When the installs have run, the typescript part shall run `tsc --noEmit -p <path>` with the
  repository's pinned TypeScript (the `typescript` of the root `package.json`) for every
  `tsconfig*.json` outside `imported/` and print, per project, the line `check: tsc <path>: ok` or
  `check: tsc <path>: exit <n>`. (no test yet)
- R7: When the typescript part finds a `tsconfig*.json` under `imported/`, it shall not compile it
  and shall print `check: tsc <path>: skipped (<reason>)`, the reason naming the repository's rule
  that `imported/` is never built or tested (AGENTS.md, the scope step of `.github/workflows/rust.yml`).
  No other lock or project is skipped. (no test yet)
- R8: If any install or project of the typescript part fails, `./check` shall print every lock's
  and every project's line, the output of each failed command on standard error, then
  `check: typescript: failed` and end with a non-zero status before the rust part. (no test yet)
- R9: If bun is not on `PATH` when the typescript part runs, `./check` shall end non-zero with
  `bun_missing@check:<line>` on standard error. (no test yet)
- R10: When every part the mode runs has passed, `./check` shall print `check: ok` as its last line
  and end with status 0. (no test yet)
- R11: If `./check` is given an argument other than `all`, `rust` or `typescript`, or more than one
  argument, it shall print `usage: ./check [all|rust|typescript]` on standard error and end with
  status 2. (no test yet)

## Interface

- Forms: `./check`, `./check all`, `./check rust`, `./check typescript`; callable from any
  directory or as `bash <path>`. A later part (python) adds its own mode and joins every part.
- Lines on standard output: `check: bun install <dir>: ok|exit <n>`, `check: tsc <path>: ok|exit <n>`,
  `check: tsc <path>: skipped (<reason>)`, `check: ok`. `<dir>` and `<path>` are relative to the
  root of the repository; the root's own lock is `.`.
- Environment: `BUN_INSTALL_CACHE_DIR` (R5); `CI`, `CHECK_BUN`, `CHECK_FIXTURE_BASE`,
  `HOST_CARGO_LOCK`, `CHECK_I6_ROOTS`, `CHECK_STUDYQ_ROSTER` as the header of `check` states.
- Exit status: 0 on success, 1 when the typescript part fails, 2 on a usage error, 3 under the disk
  floor, 4 when bun is missing for the rust part's `bun test` step, 5 when I6 fails; a failing
  rust step ends with that step's status.
- Test file: none yet; the stage check of a unit observes the lines.

## Not included

- The rust part's `bun test` step is unchanged here; which tests it runs and where is not part of
  this contract.
- The lifecycle scripts of the packages do not run: the one script of the repository's own
  packages installs a directory whose lock already has its own line.
- Nothing under `imported/` is installed or compiled; no line is printed for a lock there.
- The check does not fill or change the package cache, and does not decide which CI job runs which
  mode.
