# `[draft]` `edu-ops cism plan|save|reconcile`: gated CISM weekly writes

## Purpose

Replaces the retired legacy MCP tools `academy_cism_weekly_review` and `academy_cism_weekly_save` with the unified `edu-ops` write gate (`plan` -> teacher approval -> `save`, plus read-only `reconcile`). Relied on by lesson-day agents (`academy-lesson-day`) and the teacher when updating the weekly deputy-director CISM report (`/servlet/controller.cct.common.CourseCommonServlet`, `CismChartMain`, `SetCismContentData`, `SetCismChartData`).

## Requirements

- R1: `edu-ops cism plan --date <YYYY-MM-DD> --input <changes.json> [--out <plan.json>]` runs strictly read-only (0 write-classed HTTP requests, guarded transport), validates the teacher-authored changes (`instruction`, `evidenceRefs`, 1..80 changes, no duplicate `fieldRef`), reads the live CISM report for the signed-in teacher principal (`CismChartMain`, verifying pinned `CISM_WIRE_SHA256`), enforces existing-value preservation (only empty fields, `class_mode === "0"`, or `narrative` fields with `edit: "complete_existing_narrative"`), checks the owner-private CISM store (`/opt/data/profiles/dc-gang-a-dev/artifacts/cism-weekly`) for any unsettled legacy (`<key>.dispatch.json`) or v4 (`<key>.<sha>.dispatch.json`) dispatch (settling only when live value already equals `after`, otherwise refusing `cism_uncertain_dispatch`), and writes `--out` exclusively (`0600`) with `planSha256` bound to the canonical changes, report digest, wire digest, `createdAt`, and 15-minute `expiresAt`. Tests: `modules/academy-workbench/tools/edu-ops/tests/spec-cism-write.test.ts` (`edu_ops_cism_r1_plan_zero_writes_validation_and_legacy_guard`).
- R2: `edu-ops cism save --plan <plan.json> --approve <planSha256>` verifies `--approve` format (`user_approval_required`), recomputed `planSha256` including `expiresAt` (`approval_plan_mismatch`), `now <= expiresAt` (`approval_expired`), and principal ownership (`prior_teacher_scope_forbidden`) offline with 0 HTTP calls before claiming a single-use approval record (`<store>/approvals/<planSha256>.json`, `O_EXCL`, `0600`). A second save of an already-`persisted` plan replays the recorded outcome with `approval.replay: true` and 0 LMS writes; a second save of an unsettled approval refuses `approval_already_used` with 0 HTTP calls. Tests: `modules/academy-workbench/tools/edu-ops/tests/spec-cism-write.test.ts` (`edu_ops_cism_r2_approval_expiry_single_use_and_drift_gates`).
- R3: Live `edu-ops cism save` opens a fresh write-mode session (ignoring cached read sessions, 0 automatic retries), re-reads live `CismChartMain` and refuses `cism_report_drift` or `cism_wire_drift` (releasing the approval with 0 writes) if anything changed, checks all legacy and v4 dispatches for every target field before writing, re-checks `now <= expiresAt` before each field, records `<key>.<planSha256>.dispatch.json` (`O_EXCL`, `0600`, `fsync` + dir `fsync`) before each single POST (`SetCismContentData` or `SetCismChartData`), captures the raw HTTP acknowledgement under `<store>/http-ack/`, confirms exact live readback (`readCismReport`), and writes `<key>.<planSha256>.persisted.json`. Any failure, `FAIL` acknowledgement, or readback mismatch after dispatch stops the batch immediately (remaining fields `not_attempted`, 0 auto-retries) and exits `3` (`status: "unverified"`, `effectStatus: "uncertain"`, `automaticRetryAllowed: false`) with read-first guidance. Tests: `modules/academy-workbench/tools/edu-ops/tests/spec-cism-write.test.ts` (`edu_ops_cism_r3_save_dispatch_readback_ack_and_unverified_stop`).
- R4: `edu-ops cism reconcile (--plan <plan.json> | --date <YYYY-MM-DD>)` runs strictly read-only (0 LMS writes), inspects every legacy and v4 dispatch in the CISM store for the target week/plan against live `CismChartMain`, settles dispatches whose live value matches `after` by writing `.persisted.json`, and keeps non-matching dispatches `uncertain` (never silently clearing them). Tests: `modules/academy-workbench/tools/edu-ops/tests/spec-cism-write.test.ts` (`edu_ops_cism_r4_reconcile_settles_legacy_and_v4_dispatches`).
- R5: A `requestRef` names one teacher request. `cism save` binds it to its instruction in `<cismHash([teacherKey, requestRef])>.request.json` (the file the retired MCP wrote) before the first POST, and refuses `cism_request_rebound` when the same requestRef comes with another instruction or already dispatched on the same field.
- R6: One `cism save` runs at a time per store: a kernel advisory lock (flock, non-blocking) on `.save.lock`, never unlinked and released by the kernel when its holder exits; a held lock refuses `cism_save_busy` before the approval is claimed.
- R7: An uncertain dispatch the LMS never took (or a field the teacher edited by hand) is closed only at the teacher's word: `cism reconcile` prints its `abandonSha256` (bound to the dispatch file, its record, the live value and the week); `cism reconcile --date <d> --abandon <dispatchFile> --approve <abandonSha256>` writes `<dispatch>.abandoned.json` (0 LMS writes), after which the field may be planned again. A wrong or missing digest refuses `cism_abandon_target_invalid`.

## Interface

| Command | Runs as root | LMS | Effect |
| --- | --- | --- | --- |
| `cism get [--date d \| --month m] [--teacher k]` | delegated to uid 10000 worker | read-only (Tier 1 cache) | cache update |
| `cism plan --date d --input f [--out p]` | delegated to uid 10000 worker | live `CismChartMain` GET (0 writes) | plan file (`0600`) |
| `cism save --plan p --approve <sha>` | delegated to uid 10000 worker | live read, 1 POST/field, live readback | CISM fields, dispatch/persisted receipts, `http-ack/` |
| `cism reconcile (--plan p \| --date d)` | delegated to uid 10000 worker | live `CismChartMain` GET (0 writes) | `.persisted.json` when live matches |
| `cism reconcile --date d --abandon f --approve s` | delegated to uid 10000 worker | live `CismChartMain` GET (0 writes) | `.abandoned.json` for the one approved dispatch |

- Store root: `/opt/data/profiles/dc-gang-a-dev/artifacts/cism-weekly` (mode `0700`, files `0600`, shared layout with the retired legacy MCP server).
- Refusal codes: `cism_date_rejected`, `cism_input_invalid`, `cism_plan_invalid`, `cism_duplicate_field`, `cism_fields_unqualified`, `cism_value_rejected`, `cism_stale_before`, `cism_existing_value_preserved`, `cism_report_drift`, `cism_wire_drift`, `cism_uncertain_dispatch`, `cism_store_unqualified`, `user_approval_required`, `approval_plan_mismatch`, `approval_expired`, `approval_already_used`, `prior_teacher_scope_forbidden`, `cism_ack_rejected`, `cism_readback_mismatch`, `cism_save_unverified`, `cism_request_rebound`, `cism_save_busy`, `cism_abandon_target_invalid`.
- Example commands with invented values:
  - `edu-ops cism plan --date 2031-03-11 --input /var/lib/academy-read/edu-ops/files/cism-in.json --out /var/lib/academy-read/edu-ops/files/cism-plan.json`
  - `edu-ops cism save --plan /var/lib/academy-read/edu-ops/files/cism-plan.json --approve <planSha256>`
  - `edu-ops cism reconcile --plan /var/lib/academy-read/edu-ops/files/cism-plan.json`
- Test file: `modules/academy-workbench/tools/edu-ops/tests/spec-cism-write.test.ts`.

## Not included

- Colleague (`--teacher`) CISM writes (`prior_teacher_scope_forbidden`).
- Automatic retry of failed or unverified CISM POSTs.
- Automatic CISM PDF rendering or Google Drive upload (`edu-ops report official` + `edu-ops pdf report` + `academy-gdrive-upload` stay separate).
