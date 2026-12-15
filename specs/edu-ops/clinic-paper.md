# `[draft]` `edu-ops clinic plan|save|reconcile`: gated clinic (`multiply`/`divide`/`custom`) and wrong-note paper writes

## Purpose

Replaces the retired legacy MCP tools `academy_clinic_paper_review` and `academy_clinic_paper_save` with the unified `edu-ops` write gate (`plan` -> teacher approval -> `save`, plus read-only `reconcile`). Unlocks all clinic modes (`multiply`, `divide`, `custom` with per-pattern `patList`, `advance`) and book wrong-note papers (`book_incorrect`) alongside `edu-ops lesson plan --clinic-mode multiply|divide`. Relied on by lesson-day agents (`academy-lesson-day`) and the teacher.

## Requirements

- R1: `edu-ops clinic plan <student> (--testing-no <n> [--mode multiply|divide|custom] [--similar-count <n>] [--pat-list <json-file>|--pat-list-json <json>] [--advance] [--advance-count <n>] [--no-similar] | --course-key <k> --book-no <n> [--testing-nos <n1,n2,...>]) [--out <plan.json>]` runs strictly read-only (0 write-classed HTTP requests, guarded transport), qualifies scope/mode/patterns (`public_scope_forbidden` for non-numeric or academy-wide targets, `clinic_input_invalid` for malformed modes/counts/patterns, `clinic_no_wrong_items` for 100-point attempts with 0 wrong items), honours open attempts in the shared gated-write ledger (`/var/lib/academy-gated-writes/ledger.jsonl`, reconciling `before_write`/`response_received` or refusing `reconcile_blocks_retry`), observes the pinned UI wire hash when reachable (refusing `wire_hash_mismatch` on observed drift), and writes `--out` exclusively (`0600`) with `planSha256` bound to the canonical `ClinicChange`, `studentKey`, `scopeKey`, `wireSha256`, `reviewToken`, `createdAt`, and 15-minute `expiresAt`. Tests: `modules/academy-workbench/tools/edu-ops/tests/spec-clinic-write.test.ts` (`edu_ops_clinic_r1_plan_supports_multiply_divide_custom_and_book_incorrect`).
- R2: `edu-ops clinic save --plan <plan.json> --approve <planSha256>` verifies `--approve` format (`user_approval_required`), recomputed `planSha256` including `expiresAt` (`approval_plan_mismatch`), `now <= expiresAt` (`approval_expired`), and `qualifyClinicChange` offline with 0 HTTP calls before claiming a single-use approval record (`<store>/edu-ops-clinic/approvals/<planSha256>.json`, `O_EXCL`, `0600`). A second save of a `saved` plan replays the recorded outcome with `approval.replay: true` and 0 LMS writes; a second save of an unsettled approval refuses `approval_already_used` with 0 HTTP calls. Tests: `modules/academy-workbench/tools/edu-ops/tests/spec-clinic-write.test.ts` (`edu_ops_clinic_r2_approval_expiry_single_use_and_legacy_ledger_guard`).
- R3: Live `edu-ops clinic save` opens a fresh write-mode session (0 automatic retries), writes `before_write` -> observes wire hash -> read-only pre-write scope check -> `write_dispatched` -> sends ONE `POST /servlet/controller.common.TestpageSelectExServlet` (`getStudyResultSingleTestingSingleUser` or `getStudyResultMultiTestingMultiUser`) -> parses response (closing absent on `clinic_nothing_created` when `print_list: []`, or recording raw private evidence in `/opt/data/profiles/dc-gang-a-dev/artifacts/clinic-write/http-ack/<attemptId>.json` and `response_unparsed` on unparseable responses) -> writes `response_received` -> performs read-only scope readback -> writes `reconciled: persisted` -> caches `print_list` permanently in `/opt/data/profiles/dc-gang-a-dev/artifacts/clinic-write/reprint/<attemptId>.json` (`academy.clinic-reprint/1`, `0700`/`0600`), and returns confirmed item counts from the reprint cache. Unverified responses or post-dispatch transport exceptions exit `3` (`status: "unverified"`, `effectStatus: "unknown"`, `automaticRetryAllowed: false`) with read-first guidance (`edu-ops clinic reconcile --plan <file>`). Tests: `modules/academy-workbench/tools/edu-ops/tests/spec-clinic-write.test.ts` (`edu_ops_clinic_r3_save_wire_payload_reprint_cache_evidence_and_unverified`).
- R4: `edu-ops clinic reconcile --plan <plan.json>` runs strictly read-only (0 writes) over the shared gated-write ledger, settling `before_write` (`clear`) or `response_received` (`persisted`) and refusing `reconcile_blocks_retry` for indeterminate `write_dispatched`/`response_unparsed` attempts left by `edu-ops` or the retired legacy MCP server. `edu-ops lesson plan` also accepts `--clinic-mode multiply|divide` and `--clinic-count <n>` (default `multiply` x1, preserving exact default hashes), and `edu-ops lesson apply` validates `review.change` against each planned entry's actual approved mode/counts/patterns rather than hardcoding `multiply` x1. Tests: `modules/academy-workbench/tools/edu-ops/tests/spec-clinic-write.test.ts` (`edu_ops_clinic_r4_reconcile_and_lesson_divide_custom_modes`).

## Interface

| Command | Runs as root | LMS | Effect |
| --- | --- | --- | --- |
| `clinic plan <student> ... [--out p]` | delegated to uid 10000 worker | read-only wire + scope read (0 writes) | ledger `reviewed`, plan file (`0600`) |
| `clinic save --plan p --approve <sha>` | delegated to uid 10000 worker | pre-write read, 1 POST, scope readback | clinic/wrong-note paper, ledger, reprint cache |
| `clinic reconcile --plan p` | delegated to uid 10000 worker | read-only scope read (0 writes) | ledger settlement (`absent`/`persisted`) |

- Shared host paths (unchanged from legacy server):
  - Ledger: `/var/lib/academy-gated-writes/ledger.jsonl`
  - Permanent reprint cache: `/opt/data/profiles/dc-gang-a-dev/artifacts/clinic-write/reprint`
  - Unparsed write evidence: `/opt/data/profiles/dc-gang-a-dev/artifacts/clinic-write/http-ack`
- Example commands with invented values:
  - `edu-ops clinic plan 77001 --testing-no 88001 --mode divide --similar-count 12 --out /var/lib/academy-read/edu-ops/files/clinic-plan.json`
  - `edu-ops clinic plan 77001 --testing-no 88001 --mode custom --pat-list /var/lib/academy-read/edu-ops/files/pats.json --out /var/lib/academy-read/edu-ops/files/clinic-custom.json`
  - `edu-ops clinic plan 77001 --course-key 501 --book-no 12 --out /var/lib/academy-read/edu-ops/files/wrong-note.json`
  - `edu-ops clinic save --plan /var/lib/academy-read/edu-ops/files/clinic-custom.json --approve <planSha256>`
  - `edu-ops clinic reconcile --plan /var/lib/academy-read/edu-ops/files/clinic-custom.json`
- Test file: `modules/academy-workbench/tools/edu-ops/tests/spec-clinic-write.test.ts`.

## Not included

- Automatic retry of failed or unverified clinic POSTs.
- Inline PDF rendering inside the LMS write lock (`edu-ops pdf merge --clinic <attemptId>` renders credential-free after save).
- Academy-wide, grade-wide, or public-pool clinic generation (`public_scope_forbidden`).
