# ./check

## Purpose

`./check` at the root of the repository is its one check: an agent runs it before a push, the
stage check of a unit runs it (or one part of it), and the CI job `rust` runs it unchanged. This
contract states its modes, the parts each mode runs, the lines it prints, the skips and quarantined
tests it allows and how the TypeScript part uses a package cache. Callers rely on the lines to tell
which lock, project or package failed, and on the exit status to gate a push or a merge. The check
runs the same steps on the host and in CI: no step depends on `CI`.

## Requirements

- R1: When `./check` is run with no argument or with `all`, it shall run every part: the python
  part first, then the typescript part, then the rust part; with `all` the rust part's Cargo steps
  cover the whole workspace, with no argument the default members (which equal the workspace
  members). (no test yet; observed by the CI job `rust`, which runs `./check`)
- R2: When `./check rust` is run, it shall run, in this order: `cargo fmt --check`,
  `cargo clippy -D warnings`, the privacy scan I6 (scans `specs/`,
  `modules/academy-workbench/tools/edu-ops/src`, `modules/academy-workbench/tools/edu-ops-pdf/src`,
  and `apps/academy/dc-gang-a/src` for secret-value patterns and, when `CHECK_STUDYQ_ROSTER` is set,
  roster names, printing only file/line paths and exiting 5 on match),
  the host delivery-script test (`scripts/test-deliver-host.sh`), `cargo build` and
  `cargo test`, over the default members. The offline teacher harness, lesson eval and content tests
  run in the python part (R16), and the `edu-ops` / `edu-ops-pdf` / `dc-gang-a` TypeScript tests run
  in the typescript part (R12). (no test yet)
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
- R11: If `./check` is given an argument other than `all`, `rust`, `typescript` or `python`, or more
  than one argument, it shall print `usage: ./check [all|rust|typescript|python]` on standard error
  and end with status 2. (no test yet)
- R12: When the projects have compiled, the typescript part shall run `bun test --no-install` once
  per package that holds test files outside `imported/`, in the package's directory, over exactly
  that package's test files less the quarantined ones (R13), and print, per package, the line
  `check: bun test <package dir>: ok` or `check: bun test <package dir>: exit <n>`, with bun's output
  on standard error when it fails. A test file is a file bun names a test (`*.test.*`, `*_test.*`,
  `*.spec.*`, `*_spec.*` with a JavaScript or TypeScript extension) outside `imported/`, `target/`,
  `node_modules/` and hidden directories; its package is the outermost directory below the root
  that holds a `package.json`, else the root (`.`). So each test file runs once, in one package, on
  the host and in CI alike. (no test yet; observed by the stage check of a TypeScript unit)
- R13: Where a test is quarantined, `./check` shall name it in its list `bun_test_quarantine` with
  its package, its file, its describe names and title (or `*` for the whole file) and the key of
  its finding in the section Quarantine below; it shall not run that test, and shall print
  `check: quarantined <package dir>/<file>: <full test name, or "the whole file"> (<finding key>)`.
  A test is quarantined only when it fails on the host or in CI for a reason that no fix of its code
  or setup within the repository's rules removes, and never deleted. (no test yet)
- R14: If an entry of `bun_test_quarantine` names a file its package no longer holds, a title that
  no longer stands in that file, or a package that holds no test files, the typescript part shall
  fail with `quarantine_stale@check: <what> (<finding key>): <reason>` on standard error. (no test
  yet)
- R15: While the tests run, a package missing from a package's `node_modules` shall fail the test
  file that imports it with bun's message naming it; bun does not install it (`--no-install`). (no
  test yet)
- R16: When `./check python` is run, it shall run the python part only (`python3 -B -m unittest
  discover -s crates/edu-academy-teacher/harness`, `python3 -B -m unittest discover -s
  evals/lesson/tests`, and `python3 -B -m unittest discover -s content/tests`), without the host's
  build lock, the disk floor, a fixture directory, Cargo or Bun, printing
  `check: python <suite>: ok` or `check: python <suite>: exit <n>` per suite; if any
  suite fails it shall print `check: python: failed` on standard error and exit 1. (no test yet)
- R17: If `python3` is not on `PATH` when the python part runs, `./check` shall end non-zero with
  `python_missing@check:<line>` on standard error. (no test yet)
- R18: When a push to `refs/heads/main` runs `.github/workflows/rust.yml`, each of the jobs
  `python`, `typescript` and `cargo` (never the aggregate job `rust`, the required check) shall
  run, as its first step after checkout with `if: github.event_name == 'push' && github.ref == 'refs/heads/main'`
  and the workflow's own read-only `${{ github.token }}` (no `secrets.*`), a cover check that
  reads whether the pushed commit has a passed `rust` check run of `github-actions` (the latest
  completed run of that name, filtering `status=completed` first so the push's own unfinished run
  is never taken) or is a two-parent commit whose tree equals its second parent's tree and that
  second parent has one; when covered, the step sets an output and the job's scope step writes
  `run_<job>=false`, so the build steps skip through their existing `if:` lines unchanged byte for
  byte and the job ends with success. A failed read, or a read that finds no passed check, falls
  through to the job's path scope against `github.event.before`. The cover read is skipped (keeping
  the job's path scope) on a push to `main` that changed `Cargo.lock`, `rust-toolchain.toml`, any
  `Cargo.toml` or `.cargo/**` (the `cargo` job's path list gains `.cargo/**`), and on a `schedule`
  every fifth day (only runs of `main` save the caches every pull request restores). (no test yet)
- R19: When a push to `refs/heads/train/**` (a train merge candidate) runs
  `.github/workflows/rust.yml`, the workflow shall keep the push concurrency group (no
  `cancel-in-progress`) and each of the jobs `python`, `typescript` and `cargo` shall take its path
  scope against the candidate's first parent (`HEAD^1`, the tip of `main` the candidate was built
  on) instead of `github.event.before`. A pull request's jobs and the draft rule stay unchanged,
  permissions stay `contents: read` and `checks: read` and gain nothing, the required check `rust`
  keeps its name and creator, and the build steps (`./check`, the toolchain, the cache) do not
  change. (no test yet)
- R20: Every run of `.github/workflows/rust.yml` that runs jobs (not a draft pull request's) shall run
  the privacy scan I6 in a job `pii` of its own, whatever paths the change touched (a docs-only or
  content-only change included): `CHECK_I6_ROOTS` names the text directories `docs`, `content`,
  `specs`, `evals`, `ontology`, `provenance`, `releases` and `scripts`, and the aggregate `rust`
  requires `pii` to succeed. The roster-name part of I6 needs `CHECK_STUDYQ_ROSTER`, which CI never
  holds: it stays a check of the host. (no test yet; observed by the job `pii` of every run)


## Interface

- Forms: `./check`, `./check all`, `./check rust`, `./check typescript`, `./check python`; callable
  from any directory or as `bash <path>`.
- Lines on standard output: `check: python <suite>: ok|exit <n>`, `check: bun install <dir>: ok|exit <n>`,
  `check: tsc <path>: ok|exit <n>`, `check: tsc <path>: skipped (<reason>)`,
  `check: bun test <package dir>: ok|exit <n>`,
  `check: quarantined <package dir>/<file>: <name> (<finding key>)`, `check: ok`. `<dir>`, `<path>`
  and `<package dir>` are relative to the root of the repository; the root itself is `.`.
- The quarantine list: the array `bun_test_quarantine` in `check`, one entry
  `<package dir>|<file>|<describe names>|<title or *>|<finding key>` per test or whole file.
- Environment: `BUN_INSTALL_CACHE_DIR` (R5); `CI` (the fixture parent of the rust part only),
  `CHECK_FIXTURE_BASE`, `HOST_CARGO_LOCK`, `CHECK_I6_ROOTS`, `CHECK_STUDYQ_ROSTER` as the header of
  `check` states.
- Exit status: 0 on success, 1 when the python or typescript part fails, 2 on a usage error, 3 under
  the disk floor, 5 when I6 fails; a failing rust step ends with that step's status.
- Test file: none yet; the stage check of a unit observes the lines.

## Not included

- Which CI job runs `./check` and with which runner is not part of this contract; CI runs it
  unchanged, except R18 and R19, which say when CI runs or skips the jobs for a train candidate and for a push to main.
- The lifecycle scripts of packages do not run (`--ignore-scripts`).
- Nothing under `imported/` is installed or compiled; no line is printed for a lock there.
- The check does not fill or change the package cache, and does not decide which CI job runs which
  mode, except R18 and R19, which say when CI runs or skips the jobs for a train candidate and for a push to main.

## Quarantine

Each finding below is the reason one entry of `bun_test_quarantine` does not run. It is closed by the
change that makes the test pass, which removes the entry in the same pull request.

- check-F1: `apps/academy/dc-gang-a/docs/textbook-sample-schema.test.ts` (whole file) imports
  `textbook-sample-manifest.json` and `textbook-sample-catalog.json`, which the repository holds only
  under `imported/dc-gang-a/docs/`. No test may read `imported/`, and no file may be copied from it
  (AGENTS.md, Imported), so the file cannot load. Closed when the Rust migration decides what of
  `imported/` survives and the two records get an owned place, or the test is retired with them.
- check-F2: (closed) The quarantined `MCP C2` test in `apps/academy/dc-gang-a/tests/lms/academyFollowupComposition.test.ts` exercised the retired `academy-mcp` server boundary and was removed when `academy-mcp` was retired.
- check-F3: `modules/academy-workbench/context/academy-inquiry/context.test.ts` (whole file) builds
  its validator from a checkout of agent-platform at the commit pinned in
  `modules/academy-workbench/harness/agent-platform.lock.json`, found at `AGENT_PLATFORM_ROOT` or
  `.harness-deps/agent-platform`. Neither the repository nor the check provides that checkout, and
  the check fetches nothing, so the file's `beforeAll` fails. Closed when the module vendors the
  pinned files as a fixture or the context is retired.
