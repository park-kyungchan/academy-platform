# `[draft]` DailyRecord 6-field save, StudyReport upsert, and Parent KakaoTalk/Alimtalk dispatch

## Purpose

Teachers author a student's 6 DailyRecord fields, generate the corresponding StudyReport (`report_seq`), and send or schedule the Parent KakaoTalk/Alimtalk notification directly through the LMS backend. Previously this required split `*_review` / `*_save` MCP calls plus manual browser clicks for parent Alimtalk. This specification defines one unified `--dry-run` preview + single teacher approval gate covering DailyRecord save, `SetDailyReportData`, `sendMultiStudyReport`, and `cancelAlimtalk`, backed by `academy` v2 ledger fencing, triple-layer idempotency (`AlimtalkList` + `sent_alim_key`), fresh authentication, and 0 auto-retries. The save of the six DailyRecord fields is gate G3 of [dailyrecord-g3.md](dailyrecord-g3.md) (`edu-ops dailyrecord draft|apply`); R1 and R3 below stay the draft of a combined command that G3 replaced for the field save.

## Requirements

Preview and single approval gate

- R1 [draft]: `edu-ops dailyrecord apply --dry-run` and `edu-ops dailyrecord send --dry-run` (the default when `--approve` is omitted) send 0 write-classed HTTP requests: they perform a forced live read of the student's DailyRecord row, compute the exact 6-field diff and `#dailyForm` StudyReport payload, query `send_studyreport_alimtalk.jsp` and `sql_alimtalk_dedup_check` for prior send status, and output a human-readable preview together with `planSha256` (SHA-256 of the canonical change, target keys, and 15-minute expiry). Tests: (no test yet: `dailyrecord_alimtalk_r1_dry_run_sends_zero_writes_and_emits_plan_sha256`).
- R2 [draft]: Any live mutation (`apply`, `send`, `cancel-send`) requires an explicit `--approve <approval-id>` referencing an accepted teacher approval bound to the exact `planSha256` and valid within 15 minutes; missing, unknown, foreign, mismatched, or expired approvals refuse with `user_approval_required`, `approval_plan_mismatch`, or `approval_expired` and send 0 HTTP requests. Tests: (no test yet: `dailyrecord_alimtalk_r2_approval_gate_refuses_with_zero_http`).

DailyRecord 6-field save and StudyReport upsert

- R3 [draft]: DailyRecord 6-field persistence executes `DayRecordServlet` (`udtPrg`, `udtHw`, `udtMemo`, `udtAttn`) and `CourseCommonServlet` (`SetDailyTest`, `SetHomeWorkRate`) fenced per field by `academy` v2 `save_attempt` (`begin_attempt` durable before POST -> write -> live readback -> `settle_outcome`), using fresh authentication (ignoring cached read sessions) and 0 auto-retries. Tests: (no test yet: `dailyrecord_alimtalk_r3_six_field_save_fenced_fresh_auth_zero_retry`).
- R4 [draft]: StudyReport upsert sends `POST /servlet/controller.cct.common.CourseCommonServlet` with `reqCmd=SetDailyReportData` and exact `#dailyForm` fields (`tutor_pri_no`, `the_date`, `report_seq`, `stu_pri_no`, `record_seq`, `cm_seq`, `clg_name_out`, `progress_class`, `homework_rate`, `daily_test`, `today_homework`, `word_delivere`, `total_eval`), requires JSON `{result: "OK", report_seq}` with a positive numeric `report_seq`, and confirms read-only preview (`GET /servlet/controller.cct.common.CourseCommonServlet?reqCmd=DailyReportView&report_seq=<r>&clg_name_out=<c>`) before proceeding to Alimtalk dispatch. Tests: (no test yet: `dailyrecord_alimtalk_r4_set_daily_report_data_and_view_verify`).

Parent KakaoTalk/Alimtalk idempotency, fencing, send, and cancel

- R5: Before any Alimtalk send POST, `edu-ops` fetches `GET /alimtalk/send_studyreport_alimtalk.jsp?all_report_seq_list=...&target_report_seq_list=...&report_date=YYYY-MM-DD` and live `GET /servlet/controller.appui.alimtalk.AlimtalkServlet?p_process=AlimtalkList`; if `allList` reports `sent_alim_key > 0` or `AlimtalkList` shows an active sent/scheduled record for that `(student_id, report_date, report_seq)`, the command refuses with `alimtalk_already_sent` and sends 0 send POSTs. Tests: `modules/academy-workbench/tools/edu-ops/tests/spec-alimtalk-presend.test.ts` (`dailyrecord_alimtalk_r5_pre_send_dedup_blocks_duplicate_post`).
- R6: Immediately before dispatching `sendMultiStudyReport`, `edu-ops` applies `begin_alimtalk_dispatch` in `academy` v2 (durable on disk before HTTP dispatch). An open `alimtalk_dispatch_attempt` for the same `(student_id, report_date, report_seq)` refuses with `dispatch_fenced` / `reconcile_blocks_retry` with 0 HTTP POSTs until reconciled against live `AlimtalkList` (`reconcile_alimtalk_dispatch`). Tests: `modules/academy-workbench/tools/edu-ops/tests/spec-alimtalk-presend.test.ts` (`dailyrecord_alimtalk_r6_ontology_ledger_fences_and_reconciles`).
- R7: Immediate or scheduled send submits `POST /servlet/controller.appui.alimtalk.AlimtalkServlet?p_process=sendMultiStudyReport` with `Content-Type: application/json; charset=utf-8` and body `{schoolKey, sendUserKey, targetData, reserveDateTime, reportDate}` (`reserveDateTime` is `""` for immediate send or `"yyyy-MM-dd HH:mm"` in KST for scheduled send) over a freshly authenticated session with 0 auto-retries; `{result: "OK"}` advances to readback, while `{fail_message}` or transport failure leaves the attempt open (`dispatch_outcome_unknown`) without retrying. Tests: `modules/academy-workbench/tools/edu-ops/tests/spec-alimtalk-send.test.ts` (`dailyrecord_alimtalk_r7_send_multi_study_report_immediate_and_scheduled`).
- R8 [draft]: `edu-ops alimtalk cancel --alim-key <k> --approve <id>` verifies via `send_studyreport_alimtalk.jsp` / `AlimtalkList` that `<k>` is a scheduled (`sent_is_reserve`) dispatch owned by the principal before sending `POST /servlet/controller.appui.alimtalk.AlimtalkServlet?p_process=cancelAlimtalk` (`{alim_key}`), checks `{result: "OK"}`, verifies cancellation in `AlimtalkList`, and settles `cancelled_confirmed`. Already-delivered dispatches refuse with `alimtalk_not_cancellable` and 0 POSTs. Tests: `modules/academy-workbench/tools/edu-ops/tests/spec-alimtalk-send.test.ts` (`dailyrecord_alimtalk_r8_cancel_scheduled_alimtalk_only`).

Post-send readback and privacy

- R9: After `sendMultiStudyReport` returns `{result: "OK"}`, `edu-ops` queries live `AlimtalkList` and `send_studyreport_alimtalk.jsp` to confirm the server-assigned `sent_alim_key` and delivery/schedule state; only a confirmed readback settles `sent_confirmed` or `scheduled_confirmed` in `academy` v2 and updates Tier 1 `alimtalk_dispatch` in `academy_read` v3. An unconfirmed readback answers `status: "unverified"`, keeps the ledger attempt open, and performs 0 auto-retries. Tests: `modules/academy-workbench/tools/edu-ops/tests/spec-alimtalk-readback.test.ts` (`dailyrecord_alimtalk_r9_post_send_readback_settles_or_stays_unverified`).
- R11: The `report_seq` of a DailyRecord row is the first argument of the row's `onDailyReport(report_seq, stu_pri_no, record_seq, cm_seq)` control on the `DayRecordServlet` `Main` page (`0` while the StudyReport is not created); `edu-ops dailyrecord get` returns it as `records[].reportSeq` (`null` for `0`), and `edu-ops alimtalk plan --student <name|key> --date <d>` plans exactly that report (rows of one student and date may share it), refusing `no_record_on_date`, `report_target_ambiguous` (rows with different reports), `study_report_not_created`, `report_control_missing` or `report_target_drift` with 0 Alimtalk reads, and `report_target_student_mismatch` when the send page names another student. A report control that does not match its row marks only that row (`reportState: drift`) and never fails the DayRecord page. A `--target` that the send page does not list refuses `alimtalk_target_not_found` (`invalid_input`). CLI output never carries `parent_phone`; only the 0600 `--out` plan file keeps the raw target. Tests: `modules/academy-workbench/tools/edu-ops/tests/cli-and-cache.test.ts` (`alimtalk plan --student resolves report_seq from the DailyRecord row`).
- R10 [draft]: Neither `academy` v2 (`alimtalk_dispatch_attempt`), `academy_read` v3 (`alimtalk_dispatch`), CLI errors, nor audit logs ever store student names, parent phone numbers, or Alimtalk message text — only numeric keys (`student_id`, `report_seq`, `alim_key`), ISO dates/timestamps, state enums, and SHA-256 digests. Tests: (no test yet: `dailyrecord_alimtalk_r10_zero_pii_in_ledger_and_logs`).

Standalone StudyReport creation gate (`edu-ops studyreport plan|save`, sends nothing to parents)

- R12 [draft]: `edu-ops studyreport plan --date <YYYY-MM-DD> --student <name|key> [--report-input <file>] [--out <file>]` performs a forced live `DailyRecord` read (`forWrite: true`) with 0 write HTTP requests, builds and validates the exact 14 `#dailyForm` fields with `report_seq: "0"` (`SetDailyReportData`), shows them, writes `--out` with mode `0600` only after all checks pass, and emits a deterministic `planSha256` valid for 15 minutes. It refuses `no_record_on_date`, `report_target_ambiguous`, `study_report_already_created` (updating an existing StudyReport is out of scope), `dailyrecord_not_saved` (blank `attendance` or `progress`), `report_control_missing`, `report_target_drift`, `prior_teacher_scope_forbidden`, `daily_report_form_invalid`, and `report_field_needs_teacher` for any `[unverified]` `#dailyForm` field not supplied via `--report-input`. Tests: `modules/academy-workbench/tools/edu-ops/tests/spec-studyreport-save.test.ts` (`dailyrecord_alimtalk_r12_studyreport_plan_zero_writes_deterministic_and_refusals`).
- R13 [draft]: `edu-ops studyreport save --plan <file> --approve <planSha256>` verifies `--approve` matches the recomputed `planSha256`, the plan is untampered (`report_seq: "0"`), and `now <= expiresAt` before any HTTP call (refusing `user_approval_required`, `approval_plan_mismatch`, `approval_expired`, or `studyreport_plan_invalid` with 0 HTTP calls), then re-reads the live `DailyRecord` row and refuses `report_target_drift` (row keys or any of the 6 DailyRecord fields changed since `plan`) or `study_report_already_created` with 0 write POSTs. Tests: `modules/academy-workbench/tools/edu-ops/tests/spec-studyreport-save.test.ts` (`dailyrecord_alimtalk_r13_studyreport_save_approval_and_drift_gates`).
- R14 [draft]: After approval and drift checks pass, `edu-ops studyreport save` opens a fresh write session (`withAlimtalkTransport(..., 'write', ...)`), dispatches `POST /servlet/controller.cct.common.CourseCommonServlet` (`reqCmd=SetDailyReportData`) at most once with 0 automatic retries, confirms both read-only `DailyReportView` preview and a live `DailyRecord` readback showing `reportState: "created"` and the matching positive `reportSeq`, sends nothing to parents (`postJson` / Alimtalk routes forbidden), omits student name, parent phone, and credentials (R10), and prints `edu-ops alimtalk plan --date <d> --student <key> --out <file>` as the separate next approval gate. Tests: `modules/academy-workbench/tools/edu-ops/tests/spec-studyreport-save.test.ts` (`dailyrecord_alimtalk_r14_studyreport_save_one_post_readback_and_next_step`).
- R15 [draft]: On transport failure (`transport_uncertain`), unreadable or non-OK `SetDailyReportData` response (`daily_report_response_unreadable`, `daily_report_save_failed`), failed `DailyReportView` preview (`daily_report_view_unverified`), or unconfirmed live `DailyRecord` readback (`studyreport_readback_unconfirmed`), `edu-ops studyreport save` exits `3` (`status: "unverified"`, `effectStatus: "uncertain"`, `automaticRetryAllowed: false`) with 0 retries and instructs the caller to read the row first (`edu-ops dailyrecord get <key> --date <d> --for-write`). Limitation: no durable attempt ledger is recorded because `ontology/academy.schema.json` (`academy` v2) has no StudyReport attempt object (`save_attempt.field` is limited to the 6 DailyRecord fields and `alimtalk_dispatch_attempt` fences Alimtalk dispatch only); safety relies on the pre-write live re-read, 0 automatic retries, and `unverified` + read-first until an additive schema version adds a StudyReport attempt type. Tests: `modules/academy-workbench/tools/edu-ops/tests/spec-studyreport-save.test.ts` (`dailyrecord_alimtalk_r15_studyreport_save_unverified_zero_retries`).

## Interface

### Pinned LMS routes

| Step | Method & Route | Class | Expected OK response |
| --- | --- | --- | --- |
| DailyRecord save | `POST /servlet/controller.cct.dayrecord.DayRecordServlet` (`udtPrg`, `udtHw`, `udtMemo`, `udtAttn`) & `CourseCommonServlet` (`SetDailyTest`, `SetHomeWorkRate`) | write | Per-field readback match |
| StudyReport upsert | `POST /servlet/controller.cct.common.CourseCommonServlet` (`reqCmd=SetDailyReportData`) | write | JSON `{result: "OK", report_seq}` |
| StudyReport preview | `GET /servlet/controller.cct.common.CourseCommonServlet?reqCmd=DailyReportView&report_seq=<r>&clg_name_out=<c>` | read | HTTP 200 HTML preview |
| Dedup & target discovery | `GET /alimtalk/send_studyreport_alimtalk.jsp?all_report_seq_list=...&target_report_seq_list=...&report_date=YYYY-MM-DD` | read | `allList` with `sent_alim_key`, `sent_is_reserve`, `sent_datetime` |
| Send / schedule Alimtalk | `POST /servlet/controller.appui.alimtalk.AlimtalkServlet?p_process=sendMultiStudyReport` (JSON UTF-8) | write | JSON `{result: "OK"}` |
| Cancel scheduled Alimtalk | `POST /servlet/controller.appui.alimtalk.AlimtalkServlet?p_process=cancelAlimtalk` (JSON `{alim_key}`) | write | JSON `{result: "OK"}` |
| Readback & dedup list | `GET /servlet/controller.appui.alimtalk.AlimtalkServlet?p_process=AlimtalkList` | read | HTML table parsed into dispatch rows |

### `#dailyForm` 14-field provenance (`SetDailyReportData`, R12)

| `#dailyForm` field | Status | Source & citation |
| --- | --- | --- |
| `reqCmd` | proven | Fixed `'SetDailyReportData'` (`apps/academy/dc-gang-a/src/lms/dailyReportAlimtalkProtocol.ts:21,34,242`) |
| `tutor_pri_no` | proven | Signed-in principal `teacherKey`, matched against DayRecord row `teacherKey` (`apps/academy/dc-gang-a/src/lms/academyHttpClient.ts:1698`, `dayRecordReadProtocol.ts:281`, `dailyReportAlimtalkProtocol.ts:223,243`) |
| `the_date` | proven | Resolved ISO `lessonDate` from `DayRecordServlet` `input[name="std_date"]` (`apps/academy/dc-gang-a/src/lms/dayRecordReadProtocol.ts:282`, `modules/academy-workbench/tools/edu-ops/src/readers.ts:2438,2474`) |
| `report_seq` | proven | `'0'` on create, from `onDailyReport(0, stu_pri_no, record_seq, cm_seq)` (`apps/academy/dc-gang-a/src/lms/dayRecordDomBinding.ts:14`, `dayRecordReadProtocol.ts:128-132,270-277`, `dailyReportAlimtalkProtocol.ts:238-240`) |
| `stu_pri_no` | proven | Student numeric key, 2nd arg of `onDailyReport` (`apps/academy/dc-gang-a/src/lms/dayRecordDomBinding.ts:14,210`, `dayRecordReadProtocol.ts:196,239,271`) |
| `record_seq` | proven | Row numeric `recordKey`, 3rd arg of `onDailyReport` (`apps/academy/dc-gang-a/src/lms/dayRecordDomBinding.ts:14,210`, `dayRecordReadProtocol.ts:196,206,268`) |
| `cm_seq` | proven | Row numeric `membershipKey`, 4th arg of `onDailyReport` (`apps/academy/dc-gang-a/src/lms/dayRecordDomBinding.ts:14,210`, `dayRecordReadProtocol.ts:196,206,268`) |
| `clg_name_out` | `[unverified]` | Non-empty text <= 120 chars (`dailyReportAlimtalkProtocol.ts:249`); no repo parser or principal field supplies college display name — must come from `--report-input` |
| `progress_class` | `[unverified]` | No captured LMS StudyReport popup HTML/JS proves exact mapping/formatting from `progress` (`onFoPrg`) — must come from `--report-input` |
| `homework_rate` | `[unverified]` | `lessonJournalHttp.ts:16` codes `-1..5` & labels (`숙제 수행도 A⁺`) differ from synthetic fixtures (`A`, `A+`); exact wire text unproven — must come from `--report-input` |
| `daily_test` | `[unverified]` | `lessonJournalHttp.ts:17` codes `-1..10` & labels (`일일 테스트 90점`) differ from synthetic fixtures (`90`); exact wire text unproven — must come from `--report-input` |
| `today_homework` | `[unverified]` | No captured LMS StudyReport popup HTML/JS proves exact mapping/formatting from `homework` (`onFoHw`) — must come from `--report-input` |
| `word_delivere` | `[unverified]` | Unproven whether `lessonMemo` (`onFoMm`), `persistentMemo` (`onFoStuMemo`), or popup-only text feeds this field — must come from `--report-input` |
| `total_eval` | `[unverified]` | No corresponding column on `DayRecordServlet`; unproven whether teacher-authored or blank — must come from `--report-input` |

### Refusal codes

| Code | When |
| --- | --- |
| `user_approval_required`, `approval_plan_mismatch`, `approval_expired` | R2, R13 |
| `study_report_already_created` | R12, R13 (row already has `reportState: "created"`; updating existing reports is out of scope) |
| `dailyrecord_not_saved` | R12 (DailyRecord row has blank required fields `attendance` or `progress`) |
| `report_field_needs_teacher` | R12 (one or more `[unverified]` `#dailyForm` fields omitted from `--report-input`) |
| `report_control_missing`, `report_target_drift`, `report_target_ambiguous` | R11, R12, R13 (missing/drifted `onDailyReport` control, row drift since plan, or multiple rows) |
| `studyreport_plan_invalid` | R12, R13 (missing flags or malformed/non-create StudyReport plan file) |
| `alimtalk_already_sent` | R5 (`sent_alim_key > 0` or live `AlimtalkList` match) |
| `dispatch_fenced`, `reconcile_blocks_retry` | R6 (open ledger attempt) |
| `alimtalk_not_cancellable` | R8 (attempt to cancel non-scheduled or already delivered Alimtalk) |
| `owner_account_busy`, `authentication_required` | Lock wait > 45 seconds or failed fresh login |

- Example invocation with invented values:
  - `edu-ops studyreport plan --date 2031-03-03 --student 77001 --report-input /var/lib/academy-read/edu-ops/files/sr-in.json --out /var/lib/academy-read/edu-ops/files/sr-plan.json`
  - `edu-ops studyreport save --plan /var/lib/academy-read/edu-ops/files/sr-plan.json --approve <planSha256>`
  - `edu-ops dailyrecord send --student 77001 --date 2031-03-03 --reserve "2031-03-03 21:00" --dry-run`.
- Test files: `modules/academy-workbench/tools/edu-ops/tests/spec-studyreport-save.test.ts`, `modules/academy-workbench/tools/edu-ops/tests/spec-alimtalk-send.test.ts`, `modules/academy-workbench/tools/edu-ops/tests/spec-alimtalk-presend.test.ts`, `modules/academy-workbench/tools/edu-ops/tests/spec-alimtalk-readback.test.ts`.

## Not included

- Automatic retry of failed or timed-out `SetDailyReportData`, `sendMultiStudyReport`, or `cancelAlimtalk` POSTs.
- Updating an already-created StudyReport (`report_seq > 0`) via `edu-ops studyreport save` (refuses `study_report_already_created`).
- Cross-teacher DailyRecord saves, StudyReport saves, or Alimtalk sends (strictly scoped to the signed-in principal).
- Free-form KakaoTalk messages outside the LMS StudyReport Alimtalk template.
