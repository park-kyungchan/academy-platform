# Working in academy-platform

Shared host rules: `/root/.agents/AGENTS.md`. Repo overview: `README.md`. Classroom practice locators: `docs/academy-practical-entry.md`.

## What this is

Tooling for Academy lesson operations. Live route: `edu-ops` CLI (`modules/academy-workbench/tools/edu-ops`, bundled into `/opt/edu-ops/current/` by `scripts/install-worker.sh`, paired with `modules/academy-workbench/tools/edu-ops-pdf`) + `edu-academy-memory` (`ontology/academy-memory.schema.json`, `academy_memory@5`: SQL functions `sql_roster_overview`, `sql_student_brief`, `sql_observation_coverage`, `sql_student_grades`; `observations`/`counselings` views; set `ONT_ROLE=academy` for direct `ont fn`). The legacy TypeScript MCP server (`academy_operations` / `modules/academy-workbench/tools/academy-mcp`) has been retired. The Rust workspace is the active migration; host delivery runs via `scripts/deliver-host.sh` (Apollo Plan/HealthGate/Rollback).

## The check & parallel CI

Run targeted checks locally before pushing (`./check` takes the build lock and fixture dir automatically; do not wrap in `flock` or point `CHECK_FIXTURE_BASE` under `/tmp`):
- `./check python` — fast Python checks (~15s, no Rust lock).
- `./check typescript` — Bun/TypeScript checks (`apps/academy` + `modules/academy-workbench`, including `edu-ops` and `edu-ops-pdf`).
- `./check rust` — Rust format, clippy, unit/ledger tests (`cargo` workspace).
- `./check` (or `./check all`) — full suite.

GitHub Actions runs `rust`, `typescript`, and `python` in parallel.

## Contracts you can break

| Contract | Where | Relied on by |
| --- | --- | --- |
| Record store, ledger, bounds, refusal codes | `docs/academy-record-cutover.md` | `edu-academy-core`, `edu-academy-teacher`, live driver |
| `academy` & `academy_memory` schemas | `ontology/academy.schema.json`, `ontology/academy-memory.schema.json` | Store files & `edu-academy-memory` |
| Engine pin (`ont*` `rev` in `Cargo.toml`) | `lifecycle-platform` (`engine/`) | `edu-academy-ontology` ledger tests |
| Shared LMS account lock | `docs/academy-account-lock.md` | `edu-ops` worker & lesson sessions |
| Live driver & `edu-academy-memory` CLIs | `crates/edu-academy-sources/README.md`, `crates/edu-academy-memory/README.md` | Lesson sessions & skills |
| Crate-owned fixtures & hashes | `docs/fixture-ownership.md` | Workspace tests |

Any contract change must state so in the PR and include a test that fails on the old behavior.

## Frozen & Imported boundaries

- **Frozen**: `crates/edu-academy-mcp` was removed in PR #167. Keep `modules/`, `apps/`, `migration/` until retirement conditions hold; do not restore retired Bun harnesses or custom gates.
- **Imported**: Never edit, format, or copy files from `imported/` (`imported/README.md`); it is excluded from Cargo and CI. Live entrypoints use `apps/academy/dc-gang-a/`.

## Public repo safety & effects

- **Public repository**: Never commit credentials, tokens, student names, or real student payloads into source, tests, fixtures, or commits (synthetic fixtures only).
- **Host effects**: Do not mutate installed bundles, host configs, or LMS state as a side effect of source edits. DailyRecord authoring separates drafts, review, save, and transmission (`apps/academy/dc-gang-a/docs/daily-record-authoring-policy.md`).

## Pull request

One mergeable PR per unit of work (description = plan + verification). Never force-push. Review policy: `REVIEW.md`.
