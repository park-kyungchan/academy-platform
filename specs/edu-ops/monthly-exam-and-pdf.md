# `[draft]` Interactive Monthly Exam (`월말평가`) curation, decoupled Save/Assign, and 2-Tier exact `.exe` PDF router

## Purpose

Creating a Monthly Exam (`월말평가`) requires browsing the Academy item bank alongside a student's wrong-answer history, curating and swapping items interactively, inspecting an official pixel-identical PDF before assigning, and keeping paper creation (`Steps A+B`) strictly decoupled from student assignment (`Step C`). Furthermore, official StudyQ PDFs must stay 100% pixel-identical 24/7 even when the teacher's local Windows PC is powered off. This contract specifies the `fa` `testgubun=1161|1260` curation/save/assign workflow and the 2-Tier automatic Windows `.exe` PDF router (`kcpalantir` primary -> on-demand GCP Seoul Windows VM fallback).

## Requirements

Monthly Exam curation and decoupled Save/Assign

- R1: Monthly Exam operations target LMS family `fa` (`ass_no=1001`, `/servlet/controller.tutor.fa.TestPageRegServlet`) with validated `testgubun` IDs from the pinned set (`1161` 월말평가, `1260` 월말평가(선행), `1180` 단원평가, `1261` 단원평가(선행), `1162` 중간고사대비, `1163` 기말고사대비, `1550` 교재 마무리 평가, `1190` 총괄평가, `2030` 누적 테스트). Any unknown `testgubun`, missing `private_chk=1`, or grade/academy-wide/public scope refuses with `invalid_test_gubun` or `public_scope_forbidden` and 0 HTTP requests. Tests: modules/academy-workbench/tools/edu-ops/tests/spec-exam-curate.test.ts (`monthly_exam_r1_validates_fa_testgubun_and_forbids_public_scope`).
- R2: `edu-ops exam curate` builds and edits a local JSON draft using Tier 0 `item_bank_entry` + `sql_student_wrong_bank` (refreshing via read-only `CategoryList`, `GetTypeTotal`, `GetExamList`, `GetLectureList`, `GetLectureListLog` as needed), attaches item-card preview URLs (`storage.studyq.net/data/contents/exam/...-examcard-<type>.png`), and supports deterministic `add`, `remove`, `swap`, and `reorder` operations with 0 LMS write requests. Tests: modules/academy-workbench/tools/edu-ops/tests/spec-exam-curate.test.ts (`monthly_exam_r2_interactive_curate_zero_writes`).
- R3 [draft]: `edu-ops exam save --draft <file>` performs Steps A+B ONLY (`TestPageRegServlet?p_process=Auto` -> `SaveMunhang` -> `CheckMunhang` -> `Save`): `--dry-run` emits `planSha256` and `items_sha256` with 0 writes; live execution requires `--approve <id>`, pins the `fa` creation `wireSha256`, records `begin_exam_attempt(phase="save_ab")` in `academy` v2 before the allocating GET, reads back the saved paper, settles `saved_unassigned` with the allocated `test_no`, and sends 0 requests to `TestHangServlet`. Tests: modules/academy-workbench/tools/edu-ops/tests/spec-exam-save-assign.test.ts (`monthly_exam_r3_decoupled_save_ab_zero_assign_calls`).
- R4 [draft]: `edu-ops exam assign --test-no <n> --students <ids...>` performs Step C ONLY (`TestHangServlet`): accepts only individual student targets (`iden=1`; class targets refuse `class_target_deferred`, grade/public targets refuse `public_scope_forbidden` with 0 HTTP requests), requires `--dry-run` preview + `--approve <id>`, pins the `fa` assignment `wireSha256`, records `begin_exam_attempt(phase="assign_c")` in `academy` v2, executes `Main` -> `Validate` -> `Save` -> readback, settles `assigned_confirmed`, and sends 0 requests to `TestPageRegServlet`. Tests: modules/academy-workbench/tools/edu-ops/tests/spec-exam-save-assign.test.ts (`monthly_exam_r4_decoupled_assign_c_student_only_zero_create_calls`).
- R5 [draft]: An unresolved `exam_paper_attempt` (`allocating_or_staging` or `dispatch_outcome_unknown`) blocks overlapping saves or assignments (`reconcile_blocks_retry`) until read-only readback (`CheckMunhang`, `AutoModify`, or `TestHangServlet?p_process=Main`) reconciles it to `reconciled_saved_unassigned`, `reconciled_assigned`, or `reconciled_absent`; a `reconciled_saved_unassigned` attempt resumes cleanly at Step C (`exam assign --test-no <n>`) without creating a second paper. Tests: (no test yet: `monthly_exam_r5_crash_reconciliation_resumes_at_step_c`).

2-Tier automatic exact `.exe` PDF router

- R6: `edu-ops pdf report` and `edu-ops pdf paper` render PDFs EXCLUSIVELY using unmodified vendor Windows executables (`StudyQReport.exe`, `StudyQPdfManager.exe`, `ETestMaker.exe`). Linux PDF re-implementation is forbidden. Every returned PDF must begin with `%PDF-`, declare a Producer that begins with `Haru Free PDF Library` (string escapes decoded; `StudyQReport.exe` writes `Haru Free PDF Library 2.0.8`, which the exact match before 2026-12-10 refused), stay at or under 64 MiB, and match the streamed SHA-256 digest (`pc_output_invalid` otherwise). A `formative` report input that lacks what `StudyQReport.exe` reads (a first row in `block1` to `block13`, `block1` columns `2` to `4`; the rule of [pc-executor.md](../academy-mcp/pc-executor.md) R13) is refused with `formative_source_incomplete` (`invalid_input`) before any probe, VM start or PC run. Tests: modules/academy-workbench/tools/edu-ops-pdf/tests/router.test.ts (a StudyQReport PDF whose producer carries the library version is accepted (Haru Free PDF Library 2.0.8); a formative input without what StudyQReport reads is refused before any probe or PC run).
- R7: Automatic 2-Tier routing probes Tier 1 local Windows PC (`kcpalantir`, `packr@100.95.252.75`, SSH connect timeout at most 3 seconds, strict host-key checking) first; if Tier 1 is online and idle (`0` second startup, `$0`), the job runs on Tier 1. If Tier 1 is unreachable (or `--backend gcp` is explicitly specified), the router automatically falls back to Tier 2 on-demand GCP Seoul (`asia-northeast3`) Windows Server VM. If Tier 1 returns `pc_busy`, the call either fails with `pc_busy` (when `--no-fallback-on-busy`) or routes to Tier 2 per policy without interrupting the teacher's active print. Tests: modules/academy-workbench/tools/edu-ops-pdf/tests/spec-router.test.ts (`pdf_router_r7_pc_primary_and_gcp_fallback_selection`).
- R8: Tier 2 GCP Seoul (`asia-northeast3`) Windows Server VM has no public IP address and is reachable exclusively over Tailscale SSH with pinned host keys (`pc_host_key_mismatch` on drift). When stopped, the router calls GCP Compute Engine API (`instances.start`) using host ADC, waits up to 120 seconds for Tailscale SSH readiness (typical startup ~35 seconds), updates an activity heartbeat on each render, and ensures the VM auto-stops after 15 minutes of idle inactivity. Tests: modules/academy-workbench/tools/edu-ops-pdf/tests/spec-router.test.ts (`pdf_router_r8_gcp_vm_tailscale_only_autostart_and_idle_stop`).
- R9: PDF rendering runs inside a credential-free `uid 10000` worker holding ONLY `pc-executor.lock` (0 seconds of `native-academy-account.lock`, zero `DC_ACADEMY_HTTP_PASSWORD` in environment), passes CP949-escaped (`cp949JsonText`) payloads over stdin pipe (up to 32 MiB, 0 disk job files), and streams `48 KiB` (`49,152 B`) base64 chunks over `ssh -T` (`ServerAliveInterval=15`, `ServerAliveCountMax=3`) in 1 happy-path SSH call (at most 2 SSH calls with stdin `$before` cleanup recovery, 0 `scp` calls). Tests: modules/academy-workbench/tools/edu-ops-pdf/tests/spec-router.test.ts (`pdf_router_r9_zero_lms_flock_and_streaming_two_ssh_bound`).
- R10: Rendered PDFs are written via `.pc-executor-<hex>.tmp` and atomic `link()` to `outputPath` (refusing overwrite with `output_exists`), temporary `.info` files and ONLY verified new `^\d{17}\.pdf$` files are deleted on the Windows executor (preserving vendor caches `exam\`, `examtext\`, `examset\theme\`), and diagnostics/errors carry structural metadata only (zero student names or remote output text). A failure answers, like academy-mcp, `executor`, `pcCleanup` (`done` when the PC holds no file of the call, also after a run that wrote no result), `pcDiagnostic` (fixed words and counts: `detailCode` such as `pc_result_not_ok`, `pc_stream_invalid` or `pc_pdf_header_or_producer_invalid`, `resultStatus`, `pdfListCount`, `pdfTypes`) and `evidenceLocator` (`edu-ops-pdf/src/<file>.ts:<function>`), and `edu-ops pdf` passes these four members through to its refusal, `pcDiagnostic` reduced to those known members (each `pdf_type` and `resultStatus` a word of `^[A-Za-z0-9_]{1,40}$` or else the value's type name, counts as integers, other members dropped). A refusal of the local check after the transport answered (producer, checksum, size, `output_exists`) keeps the transport's `pcCleanup`; an empty or oversized streamed temp file names `edu-ops-pdf/src/pdf-verify.ts:commitVerifiedTempPdfAtomically`. Tests: modules/academy-workbench/tools/edu-ops-pdf/tests/router.test.ts (a PdfRouterError with a pcDiagnostic carries an evidenceLocator into the CLI answer), modules/academy-workbench/tools/edu-ops/tests/unified-dispatch.test.ts (pdf report failures keep the router detail: executor, pcCleanup, pcDiagnostic and evidenceLocator (TASK-3)).
- R11 [draft]: `edu-ops pdf paper` accepts multi-PDF paper renders (`1..8` verified new `^\d{17}\.pdf$` entries, e.g., `create_answer: 1` yielding `similar` + `answer`), streaming and committing them atomically to `<output>.pdf`, `<output>-2.pdf`, ... (a refusal of any PDF, such as a checksum or producer mismatch, unlinks the PDFs already linked by that call) (pre-checking `<output>-2.pdf` before PC execution when `create_answer === 1`), deleting all generated PDFs and `.info` files on the PC (`pcCleanup: 'done'`), and exposing native `ETestMaker.exe` print-option overrides (`exam_dispose_type: line|d2|d4|d6`, `exam_spacer: 0..20`, `add_answer`, `add_explain`, `add_pat`, `add_code`, `add_difficulty`, `add_part`, `create_answer`). Tests: modules/academy-workbench/tools/edu-ops-pdf/tests/router.test.ts (`pdf_router_r11_multi_pdf_paper_atomic_commit`, `pdf_router_r11_native_print_option_overrides`).
- R12 [draft]: `edu-ops pdf merge` merges saved clinic reprints (read-only `academy.clinic-reprint/1`, skipping `paper_type: 'answer'`) and/or existing papers (`--paper-no`, Tier 0 cache or read-only `getTestExamList` isolated before PC render; as root `pdf merge` opens no SQLite store and reads `--paper-no` only through a read-only `paper <n> --print-case student_paper` in the uid 10000 worker against the worker's own store `/var/lib/academy-read/edu-ops` (a different `--store-dir` refuses `pdf_merge_store_dir_unsupported`), finished before any PC render) in exact caller order, renumbering `exam_no: 1..N`; automatically derives and stamps per-item section labels across all books (Gauss, Davinci, Gauss Plus workbook, Euler, DT/ZT, 단원평가, 학력인증평가) via `ETestMaker.exe`'s dedicated `exam_part` + `add_part: 1` badge with automatic `pat_name` prefix fallback on `sel_type === 'des'` items (where `ETestMaker.exe` overwrites `exam_part` with `"서술형"`); supports `--variant student|answer|both` (`--answer-output`; under `both` a failed answer render removes the student PDF of that call); and reports a count preview documenting that similar clinic `multiply` x1 creates 1 similar item per distinct wrong pattern (`pat_no`), not 1 per wrong item. Tests: modules/academy-workbench/tools/edu-ops/tests/spec-paper-merge.test.ts (`monthly_exam_r12_pdf_merge_ordered_sources_section_labels_and_multiply_preview`, `monthly_exam_r12_pdf_merge_root_opens_no_sqlite_and_reads_papers_in_worker_store`, `monthly_exam_r12_pdf_merge_variant_both_all_or_nothing`, `monthly_exam_r12_pdf_merge_tests_never_open_the_host_store`).

## Interface

### Pinned `fa` `testgubun` table (`ass_no=1001`)

| `testgubun` | Meaning |
| --- | --- |
| `1161` | 월말평가 (Monthly Exam — regular) |
| `1260` | 월말평가(선행) (Monthly Exam — advanced) |
| `1180` | 단원평가 (Unit Exam) |
| `1261` | 단원평가(선행) (Unit Exam — advanced) |
| `1162` | 중간고사대비 (Midterm Prep) |
| `1163` | 기말고사대비 (Final Prep) |
| `1550` | 교재 마무리 평가 (Textbook Completion Exam) |
| `1190` | 총괄평가 (Comprehensive Exam) |
| `2030` | 누적 테스트 (Cumulative Test) |

### 2-Tier PDF Router backends

| Tier | Host / Region | Network | Startup | Idle Cost Control | Executables |
| --- | --- | --- | --- | --- | --- |
| Tier 1 (Primary) | `kcpalantir` (`packr@100.95.252.75`) | Tailscale SSH (pinned host key) | `0 s` | `$0` (teacher PC) | `StudyQReport.exe`, `StudyQPdfManager.exe`, `ETestMaker.exe` |
| Tier 2 (Fallback) | GCP `asia-northeast3` Windows Server VM | Tailscale-only SSH (no public IP, pinned host key) | `~35 s` (`instances.start` via ADC, bound `120 s`) | Auto-stop after 15 minutes idle | Identical pinned SHA-256 vendor `.exe` suite |

### Refusal codes

| Code | When |
| --- | --- |
| `invalid_test_gubun`, `public_scope_forbidden`, `class_target_deferred` | R1, R4 |
| `wire_hash_mismatch`, `reconcile_blocks_retry`, `user_approval_required` | R3, R4, R5 |
| `pc_busy`, `pc_unreachable`, `gcp_vm_start_timeout`, `pc_host_key_mismatch` | R7, R8 |
| `pc_executor_timeout`, `pc_executor_failed`, `pc_output_invalid`, `pc_input_unencodable`, `output_exists` | R6, R9, R10 |
| `formative_source_incomplete` | R6: a formative input without what the exe reads |

- Example commands with invented values:
  - `edu-ops exam curate --student 77001 --test-gubun 1161 --out /tmp/draft-77001.json`
  - `edu-ops exam save --draft /tmp/draft-77001.json --dry-run`
  - `edu-ops pdf paper --paper-no 88123 --print-case student_paper --backend auto`
  - `edu-ops exam assign --test-no 88123 --students 77001 --dry-run`
- Planned test files: `modules/academy-workbench/tools/edu-ops/tests/monthly-exam.test.ts`, `modules/academy-workbench/tools/edu-ops/tests/pdf-router.test.ts`.

## Not included

- Linux PDF rendering or browser print-to-PDF approximations.
- Class-wide (`iden=2`), grade-wide (`iden=3`), or public pool exam assignments.
- Storing rendered PDF payloads inside `ont-sql` (PDFs write to local output paths and optionally upload to Google Drive).
