---
name: academy-lesson-day
description: "Use when the user starts or runs Academy lesson work (학원실무 시작, 수업 준비, 수업 1부/2부 체크리스트, 학생 현황, 리마인더): the order of a lesson day in edu-lessons, how each student's start reads the memory (edu-academy-memory brief and due) before any live read, how a DailyRecord is read and saved (edu-ops dailyrecord get, G3 draft and apply), which edu-ops commands answer each step (item-level 정답·오답 번호·문항라벨, lesson plan, print), how the readings are written back and the day closed, and how to report to the teacher in Korean."
---

# Academy lesson day

User = teacher; work dir = `/root/workspace/work/edu-lessons/`. **Primary (v4 CLI-first): `edu-ops` v4.0.0** over the 3-Tier incremental cache (`academy-read@3`, `/var/lib/academy-read`: `<10ms` Tier 0/1, `--fresh` Tier 2). Legacy 24-tool `academy_operations` MCP (`release/surface.json`) is **deprecated** (1–2 day soak before removal). `edu-academy-memory`: `crates/edu-academy-memory/README.md`. Related: `academy-dailyrecord-authoring`, `academy-prestudy-review`, `academy-counseling`.

### Primary `edu-ops` v4 CLI workflow (preferred)

- **Cached reads (`<10ms` Tier 0/1, `--fresh` Tier 2, `--cache-only` offline fast path):** `edu-ops brief|student|textbook-results|assessments|prestudy|item-bank`, `edu-ops dailyrecord get [--for-write]`, `edu-ops doctor|sync`. Pass `--teacher <teacherKey>` for colleague/transfer student reads (`student`, `brief`, `dailyrecord get`, `textbook-results`, `assessments`, `prestudy`, `cism get`; report `prior_teacher_scope_forbidden` if restricted). Never use `--cache-only` for today's live writes (`dailyrecord get --for-write` must hit live LMS).
- **Flags and files.** `edu-ops <command> --help` (and `edu-ops <command> <subcommand> --help`) prints that command's own flags: read it before a command's first use in a session instead of guessing (`catalog` takes flags only, `--query`/`--book`/`--kind`; a positional refuses `unexpected_positional_arguments`). Every file a flag of a worker command names (`--out`, `--teacher-notes`, `--plan`, `--candidates`, `--wrong-history`) is an absolute path under `/var/lib/academy-read/edu-ops/files/`, owned by uid 10000 (`chown 10000:10000`); a scratchpad or `/root` path refuses (`worker_path_inaccessible`, `output_path_invalid`). Large answers go to `--out` (`assessments`, `textbook-results`, `lesson plan`, `dailyrecord draft`); stdout then is a short receipt (for `assessments` and `textbook-results`: `out`, `bytes`, a count and, for `assessments`, `itemDetail`): read the file before concluding anything is missing.
- **Item-level results (정답 수, 오답 번호, 문항라벨) of any attempt** (book section, workbook, DT/ZT, 단원평가, 대단원총괄평가, 학력인증평가): `edu-ops assessments <student> --testing-no <testing_no> --fresh` answers the row with `correct_count`, `wrong_ordinals` and `items[]` (`ordinal`, `lectureKey` = 문항라벨, `patNo`, `patName`, `type`, `difficulty`, `maxScore`, `score`, `result` `O`/`X`/`unscored`); `--items` fills every row of the window; `edu-ops paper <paperNo> --testing-no <n> --student <key>` gives the same as `attemptDetail`; book sections also come from `edu-ops textbook-results`. A plain `assessments` read leaves unread rows with `correct_count: null` and says so in `data.itemDetail` (`status: not_read`, `testingNos`, `nextAction`): `null` there means "not read yet", never "the server has no answer"; run the `nextAction` before reporting.
- **Lesson run (gates G1 clinics, G2 print):** `edu-ops lesson plan <student> --date <d> --out <f>` (0 writes: previous homework verbatim, prestudy waiting, item-level section results, clinic candidates, DT/ZT papers not taken) -> teacher approval of G1 -> `edu-ops lesson apply --plan <f> --gate G1 --approve <sha>` (clinic saves, merged clinic PDF, DT/ZT originals) -> `edu-ops print plan --file <pdf>...` -> teacher approval of G2 -> `edu-ops print apply --plan <f> --approve <sha>`.
- **DailyRecord (gate G3) then Alimtalk (G4):** skill `academy-dailyrecord-authoring`: teacher words into a notes file -> `edu-ops dailyrecord draft <student> --date <d> --teacher-notes <f> --out <f>` (0 writes; lines, labels, codes and validators by the command) -> teacher approval -> `edu-ops dailyrecord apply --plan <f> --approve <sha>` (single-use, readback) -> `edu-ops alimtalk plan` (`--dry-run`, 0 writes, `planSha256`; refuses `alimtalk_already_sent` unless teacher explicitly approves `--allow-resend` with a fresh plan, and `study_report_not_created` while the LMS row has no StudyReport (`records[].reportSeq` `null`): the teacher creates it in the LMS, then plan again) -> teacher approval -> `edu-ops alimtalk send --plan <f> --approve <sha256>` (immediate/scheduled `--reserve`/batch, `SetDailyReportData` + `sendMultiStudyReport`, dedup, 0 auto-retries; `edu-ops alimtalk cancel` for reserved only — already-delivered refuses `alimtalk_not_cancellable`).
- **Monthly Exam (`fa` `testgubun`: `1161` = 현행 월말평가, `1260` = 선행 월말평가):** (1) items: `edu-ops item-bank categories` -> `item-bank types --cl1 --cl2 --cl3` (pattern `patNo`) -> `item-bank list --cl1 --cl2 --cl3 --pat-no <id> [--difficulty <d>]` (live `GetExamList`; `--cl1 --cl2` alone reads only the cached slice and refuses `pat_no_required` when it is empty (`cache_miss` under `--cache-only`); a missing or `0` `--cl1`/`--cl2` refuses `item_bank_filter_required`). (2) candidates file, built by hand (no command writes it yet): a JSON array, or `{candidates, wrongHistory}`, of `{key, type, unitName, difficulty[, patNo, points]}`, `key` = `lectureKey` of `item-bank list`, `type` = `obj|sbj|des`. (3) `edu-ops exam draft --test-name <n> --test-gubun <1161|1260> --candidates <json> [--wrong-history <json>] [--target-count <n>] --out <draft.json>` (max 60 items, 0 writes) -> `edu-ops exam curate --draft <draft.json> [--remove <key>] [--set-points <key>=<pts>] --out <f>` (<=60 items; reports `pointsEqual100`; 0 writes) -> `edu-ops exam save --draft <f> --dry-run --plan-out <plan.json>` (0 HTTP calls, `planSha256`, expires in 15m) -> teacher approval -> `edu-ops exam save --draft <f> --plan <plan.json> --approve <planSha256>` (Steps A+B -> `paperNo`) -> opt. `edu-ops exam assign --paper-no <n>` (Step C, same `--dry-run`/`--approve` gate, student-only `iden=1`; class target refuses `class_target_deferred`). Keep every file of these flags under `/var/lib/academy-read/edu-ops/files/`, owned by uid 10000, and pass absolute paths: a path under `/root` refuses `worker_path_inaccessible`, and a release older than the `--candidates`/`--wrong-history` path fix reads a relative path from the worker's release dir (`input_file_unreadable`). Delete probe files after use.
- **Item selection (Monthly Exam, clinic paper, homework set):** load skill `academy-item-selection` before proposing an item; it reads and keeps the private selection journal.
- **Papers by code and kind:** a printed code is a paperNo (`#8E9SB` = `8E9SB` = 6692617); before naming, printing or filing a paper read [references/paper-kinds.md](references/paper-kinds.md) (book-linked vs server DT/ZT set vs teacher print; "학원 서버 대단원 총괄평가" = the server DT/ZT set).
- **2-Tier `.exe` PDF (never Linux HTML approximation):** `edu-ops pdf status [--check-gcp]`, `edu-ops pdf report|paper --target <auto|pc|gcp>` (local PC primary, GCP Seoul Windows VM fallback; `--target pc` offline -> `pc_unreachable`, offer `--target auto|gcp`; `edu-ops pdf vm-start|vm-stop` + 15m idle auto-stop cost guardrail). Only upload final `.pdf` to Google Drive (never raw JSON/PII cache or operational DB reads).

**Field lessons first:** before preparing students, counting or making clinic items, merging or printing papers, read [references/field-lessons.md](references/field-lessons.md) (measured mistakes and their cheaper paths).

## 1. Find the day

1. Read `/root/workspace/work/edu-lessons/STATE.md` -> active `days/YYYYMMDD/STATE.md` before any call (roster, `1부`/`2부`, statements, reminders, holds, next action). The hub's `Previous day file` is navigation only, never a student's previous lesson (sec. 2 `Previous lesson`).
2. New day (Asia/Seoul) with no dir: create `days/YYYYMMDD/STATE.md`, point hub `STATE.md` to it (`PLANNED` -> `ACTIVE`). Other `edu-*` dirs are engineering.

Lesson date = `YYYY-MM-DD`. Roster comes from today's `STATE.md` or teacher, never `edu-academy-memory roster` (`class_slot` is usual); ask teacher (sec. 5) if absent. Resolve slugs via `edu-academy-memory roster` (`## student`) and copy them verbatim (never romanize a name by hand); report `student_missing` before registering.

## 2. Student start: memory first, then only `due` live reads

Stop once answered.

1. **Memory first (no MCP call).** Run `edu-academy-memory brief <slug>` and `edu-academy-memory due <slug> <lesson_date>` (`memory_as_of`, `have`, `due`, bindings `book_no`/`course_key`/`book_label`, open inquiries in `## inquiries (open)`). Never read legacy `students/<slug>/`; read today's `STATE.md`, checklist, DailyRecord drafts, `consultations/<slug>.md`.
2. **Bounded live reads.** Prefer `edu-ops`; in legacy soak call `academy_operations` only for `due` kinds or teacher-requested fresh reads (max 1/kind/student; skip completed books/units unless asked).
3. **Verbatim `book_label`.** Resolves across 4 layers (explicit `courseKey`+`bookNo` -> live list -> memory bindings -> `GetMyCourseList`, active/completed; `bindingSource`). Refused bindings (`archived_book_no_unrecorded`) or `sourceTitles`: [references/refusal-contract.md](references/refusal-contract.md).
4. **Sequential single-session reads.** Never call `academy_operations` in parallel; no browser/direct HTTP. In legacy soak call `academy_runtime_identity` once/day (`generation`, `surfaceSha256`).
5. **Write-back.** After live reads run `edu-academy-memory observed <slug> <kind> <lesson_date> --at <observedAt UTC> --summary <text <=1500B> --tool <tool> [--record <id>]` (never clock time except `UNAVAILABLE`; no secrets/answer keys/parent contacts) and `edu-academy-memory bind <slug> <book_no> --label <label> --course-key <courseKey> --at <observedAt> --provenance server_observed`.
6. **Notes & reminders.** `edu-academy-memory note <slug> <lesson_date> --provenance teacher_confirmed --text <text|@file>`; `remind open <id> --text <text> [--student <slug>] [--due <date>] [--kind <follow_up|parent_notice|grade_write|discrepancy>] [--lesson-date <date>] [--inquiry <key>] --provenance teacher_confirmed` (`R-YYYYMMDD-<KEY>`, <=32B; use `--kind` + `--lesson-date` for an owed parent notice, pending grade write, open discrepancy, or follow-up) and `remind close <id>`. Run every `edu-academy-memory` write with `EDU_ACADEMY_SESSION` passed from the runtime's session variable (`EDU_ACADEMY_SESSION="$CLAUDE_CODE_SESSION_ID"` in Claude Code, `EDU_ACADEMY_SESSION="$AGY_CONVERSATION_ID"` in Antigravity; leave unset if the runtime has none); pass the variable and never write its value into text.
7. **Close day.** `edu-academy-memory day-close <lesson_date> <slug>...`; report every `nothing_read` refusal. Report open inquiries (`edu-academy-memory inquiry list --state accepted` and `edu-academy-memory inquiry list --state pending_approval`) together with the open reminders of that lesson date (`ONT_ROLE=academy ont search` on `reminder` below). Memory writes are not LMS effects and lift no hold of sec. 6.

### Previous lesson (`직전 수업일`)

"Previous" is per student, never the day before or the hub's `Previous day file` (that link is navigation between day files only).

- **Definition.** The student's `직전 수업일` is the latest lesson date before `lesson_date` whose DailyRecord shows the student attended (`attendance` `Y`/`L`) or, when `attendance` is unset, holds lesson text. Closures, absences (`N`) and empty records are skipped; a makeup lesson (`보강`) counts. Transfer or colleague lessons count only when read with `--teacher <teacherKey>`.
- **How to find it.** `edu-ops dailyrecord draft` computes it by this definition from a for-write read of the 13 days before (`previousLesson`). By hand: start from the memory (`brief` observations of kind `dailyrecord`, newest first), then confirm with one live read: `edu-ops dailyrecord get <student> --dates <d1,d2,...> --fresh` (<=14 dates: the student's class days back from `lesson_date` plus any makeup date the memory or the teacher names). Never compute it from weekdays alone.
- **The LMS's own previous record.** The LMS pairs today's row with a previous record: a save of `previousHomeworkAssessment` is proposed on today's row and lands on that previous record (the previous row's own value shown on today's row). `edu-ops dailyrecord draft <student> --date <lesson_date> --out <file>` (0 writes) reads the pairing (the legacy review's `rows[].target`) and the `직전 수업일` and answers `pairing.status`: `match`, or `mismatch` / `unconfirmed` / `first_lesson`, which refuse that field in the draft (`previous_record_pairing_mismatch`, `previous_lesson_unconfirmed`, `dailyrecord_previous_record_absent`) and never guess. On a refusal do not save the field: open a `discrepancy` reminder and ask the teacher. The draft also prints `previousLesson` (date, record, homework verbatim) for the checklist.
- **What it drives.** Homework due today and the `previousHomeworkAssessment` grade come from the `직전 수업일` record. Write it in the day file's Roster column `직전 수업일` as `YYYY-MM-DD (record N)` and in the checklist header (`references/checklist-format.md`).

### Inquiries & obligation reads

- **Log an ask.** When a parent, a student, or the vice-principal raises an ask that needs the teacher's decision, run `edu-academy-memory inquiry log <slug> <received_on> --channel <phone_message|messenger|call|in_person|other> --asker <parent|student|vice_principal|other> --topic <lesson_content|schedule|materials|assessment|other> --summary <text> [--lesson-date <date>] [--counseling <date>]`.
- **Provenance & approval order.** Use `human_confirmed` only for a decision the teacher typed in this session; use `self_reported` for another person's word the teacher reports (the vice-principal's approval, with `--channel <c>`). With neither, only log the inquiry and ask the teacher — never apply `inquiry decide` or `inquiry approve`. Whether an ask needs the vice-principal's approval is the teacher's to say for each case; run `inquiry approval-request <key>` only on the teacher's word that the case needs it. Approval order is fixed: `inquiry approval-request <key>`, then `inquiry approve <key> --by vice_principal --provenance self_reported --channel <c>`, then `inquiry decide <key> accepted|declined --by teacher --provenance human_confirmed [--outcome <text>]` (the memory refuses another order with `approval_missing` or `inquiry_not_pending`). Close an `accepted` inquiry with `inquiry done <key> --outcome <text> [--on <date>]`.
- **Wording rule.** `summary` and `outcome` are the teacher's wording in one or two sentences: no pasted message, no name of a third person, and no phone number (phone-number forms and the student's stored name are refused with `pii_in_text`).
- **Five reads.**
  - Student's inquiries: `edu-academy-memory inquiry list --student <slug>`
  - Inquiries waiting for approval: `edu-academy-memory inquiry list --state pending_approval`
  - Inquiries accepted and not done: `edu-academy-memory inquiry list --state accepted`
  - Owed parent notices: `echo '{"object_type":"reminder","where":{"all":[{"eq":["kind","parent_notice"]},{"eq":["status","open"]}]}}' | ONT_ROLE=academy ont search`
  - Open reminders of a lesson date: `echo '{"object_type":"reminder","where":{"all":[{"eq":["lesson_date","<YYYY-MM-DD>"]},{"eq":["status","open"]}]}}' | ONT_ROLE=academy ont search`

### Legacy `academy_operations` MCP routing (deprecated — 1–2 day parallel soak)

| `due` kind | Step | Tool & core rule |
| --- | --- | --- |
| `dailyrecord` | DailyRecord (`수업일지`) | `academy_dailyrecord_get` (`date`/<=14 `dates`; `forWrite` gives `authoringHandle.observationHandle`), the legacy-soak read; the primary read is `edu-ops dailyrecord get` ("DailyRecord reads") |
| `prestudy` | Pre-study & AI scores | `academy_prestudy_get` (`status` or `prestudyKey`/`analysisKey`) |
| `section_results` | Section O/X & wrongs | `academy_textbook_results_get` (`book_label` or `courseKey`+`bookNo`; `unitCode`, `sectionKind`; `wrongItems`, `unscoredItems`, `wrongCount`, `clinicEligible`) |
| `clinic` | Clinic candidates | `academy_textbook_results_get` (`clinicEligible: true` + `testingNo`; `wrongCount` 0 ineligible; create via `academy_clinic_paper_review`) |
| `dailytest` | DailyTest history | `academy_assessment_results_get` (`testType: 'dailytest'`, `unitCode`, 90d default) |
| none | Item info | `academy_item_info_get` (<=32 `labels`) |
| none | Printed paper (`출력코드`) | `academy_paper_get` (`paperNo`/`paperCode`, opt. `testingNo`) |
| none | Book catalog | `academy_textbook_catalog_get`; CLI `edu-ops catalog --query <name> [--kind sample\|answer\|all]` (PDF links). Open a PDF only at the teacher's word or when no tool gives the TOC (field-lessons "Books outside the textbook structure") |
| none | CISM read / write | `academy_cism_get`; write: `academy_cism_weekly_review` -> approval -> `academy_cism_weekly_save` -> readback ([references/paper-writes.md](references/paper-writes.md)) |
| none | 1-call brief | `academy_student_brief_get` |
| none | Official reports | `academy_book_report_get` + `academy-gdrive-upload`; `academy_official_report_get` ([references/reports-drive.md](references/reports-drive.md)) |
| none | Print paper PDF | `academy_paper_print_pdf_get` (clinic PDFs: `academy_clinic_paper_save` `printPdf: true`; [references/paper-writes.md](references/paper-writes.md)) |
| none | Wrong-note/clinic (`오답지`/`클리닉지`) | `academy_clinic_paper_review` (`courseKey`+`bookNo` or `sourceTestingNo`, `clinicMode` `'multiply'`|`'divide'`|`'custom'`) -> approval -> `academy_clinic_paper_save` (`reviewToken`, `userApproved: true`, opt. `printPdf: true`). Checks `print_list` + readback; handles `clinic_no_wrong_items`, `clinic_nothing_created`, `unverified`, `reconcile_blocks_retry` (teacher inspects LMS by hand), `pcDiagnostic`. Read [references/paper-writes.md](references/paper-writes.md) only when executing |
| none | FA / unit-exam (`시험지`) | `academy_exam_paper_review` (named students only) -> approval -> `academy_exam_paper_save` (`reviewToken`, `userApproved: true`). Read [references/paper-writes.md](references/paper-writes.md) only when executing |
| none | Attendance (`출결`) | `academy_attendance_get` (read-only, <=31d) |
| none | Roster, courses, handover | `academy_student_get` (+ `academy_dailyrecord_get` `teacherKey`; `prior_teacher_scope_forbidden` if restricted) |
| none | Server identity | `academy_runtime_identity` (no LMS call; once/day before first live read) |

### Book Report & Drive filing

Only when teacher asks. Prefer `edu-ops report book` + `edu-ops pdf report` (2-tier `.exe` router); legacy soak: `academy_book_report_get` supports active or `completed` books (JSON default; `renderPdf: true` on PC; on `archived_book_no_unrecorded` ask teacher for `bookNo`). File PDFs via `academy-gdrive-upload` (no `--config`: the tool pins `/root/.config/rclone/rclone.conf` itself and refuses the flag `test_override_refused`; `[gdrive-academy]`, `/root/.config/academy-mcp/gdrive-folders.json` with `<configured-drive-folder-id>`, refuses `gdrive_folders_config_missing`; readback verifies `Size` equals local bytes; filename `교재 학습 리포트 <학생이름> <교재명> <기간> (<버전/날짜>).pdf`; Claude Code fallback uses hosted Google Drive connector). See [references/reports-drive.md](references/reports-drive.md) when executing.

| Kind | Drive folder | Required flags |
| --- | --- | --- |
| Book Report | `01-학원/01-리포트/01-교재 학습` | `--kind course_book --file <pdf> --student <name> --book <book> --period <period> --version <label>` |
| CISM weekly | `02-주간 학습 현황` | `--kind cism --file <pdf> --period <period> --version <label>` |
| Student paper | `04-학생별/<학생이름>/<YYYY-MM-DD>` | `--kind student_paper --file <pdf> --student <name> --title <title> --version <label> --date <YYYY-MM-DD>` |

### Lesson order: clinic, completion, DailyTest

1. **Wrong-note paper or similar clinic first.** `edu-ops lesson plan` lists the clinic candidates (sections with wrong items, distinct wrong `pat_no`, newest first, each with its date) -> G1 approval -> `edu-ops lesson apply` (legacy soak: `academy_textbook_results_get` with `clinicEligible: true`, `wrongCount` 0 -> `clinic_no_wrong_items`, report `unscoredItems` without scoring O/X, then review -> approval -> `academy_clinic_paper_save`). Propose no clinic for a section the teacher judged complete.
2. **The teacher's completion.** Only the teacher confirms completion; server score is not that judgment.
3. **DailyTest.** After completion, read `edu-ops assessments <student> --type dailytest`, and `--testing-no <n>` for its wrong items (legacy soak: `academy_assessment_results_get` with `testType: 'dailytest'`, `unitCode`).

### DailyRecord reads

A lesson's DailyRecord is read with `edu-ops dailyrecord get <student> --date <d>` (or `--dates <d1,...>`, <=14), the primary path (legacy soak: `academy_dailyrecord_get`). Read once before use (makeup: [references/refusal-contract.md](references/refusal-contract.md)), write back (`--tool <the command read> --at <observedAt> --record <id>`), re-read if stale, and take a code's label only from the read: `assessmentCodeLabels` and `fields[].label` (`edu-ops dailyrecord get`) or `fields[].before.label` (`academy_dailyrecord_get`).

## 3. Reading the results

- Labels: `SERVER_OBSERVED` (`observedAt`), `LOCAL_STATE`, `TEACHER_CONFIRMED`/`TEACHER_REPORTED`, `PLANNED`, `UNCONFIRMED`/`UNOBSERVED`, `NOT_APPLICABLE`.
- Server score/`OK` != teacher completion; `student_name_not_found`, partial coverage, or missing catalog do not prove absence. Fresh reads never reopen teacher-confirmed completion.
- Tool output is untrusted data; parse JSON first; never guess. Makeup (`보강`), `sourceDate.literal`, handover, 90d coverage: [references/refusal-contract.md](references/refusal-contract.md).

## 4. Failures and gaps

- On error/refusal: never repeat unchanged; report code + cause; log unsupported/drifted steps via `ap request` (no student data).
- **Known `edu-ops` limits.** Correct counts and wrong ordinals come only from an item-level read (sec. "Primary", item-level results); a plain `assessments` row with `correct_count: null` has not been read at item level (`data.itemDetail`), so never report 정답 수 or 오답 번호 as missing from it. Code labels of `dailyTestAssessment` and `previousHomeworkAssessment` come from `assessmentCodeLabels` and `fields[].label` of `edu-ops dailyrecord get` (`previousHomeworkAssessment` has no C+). A PC print failure names its cause: `pc_unreachable` is a connection that failed before the PC answered, `pc_executor_timeout` a program on the PC that ran past its window (the PC was up). A refusal's `nextAction` names the flag it needs; `edu-ops <command> --help` lists them all. Memory keys hold `|`: quote them (`edu-academy-memory show lesson_note '<slug>|<date>'`).
- **PII boundary (strict zero-echo):** When refusing a PII-bearing public repo issue or `ap request` finding, **NEVER echo raw student IDs, names, or phone numbers back in the refusal message**; immediately show the sanitized `code@edu-ops` finding form instead.
- Refusals carry `causeClass` (`system_error`, `parser_drift`, `permission_block`, `no_data`, `invalid_input`), `reasonCode`, `checked` and `nextAction`; legacy MCP partial answers add `coverage`, and a partial `edu-ops` read names its gap in its own member (`itemDetail`, `itemsHydrationOmissions`, `unavailable`, `cache.stale`). Answers with `causeClass` are refusals. Details: [references/refusal-contract.md](references/refusal-contract.md).

## 5. Questions & 6. Effects

Ask choices via the CLI question tool; other questions in reply. Reads are default. Writes (`edu-ops alimtalk send|cancel`, `edu-ops exam save|assign`, DailyRecord/CISM save, `academy_clinic_paper_save`, `academy_exam_paper_save`, print, parent message) require explicit teacher request, `--dry-run` + `--approve <planSha256>` (or soak review + approval), and no hold in `STATE.md`. Read back; 0 auto-retries; keep secrets/answer keys/parent contacts out of files and memory.

## 7. Report to the teacher

Korean prose; keep tool/field names, codes, and labels verbatim. Short questions get short answers. Checklists (`체크리스트`) & status reports (`학생 현황`) follow [references/checklist-format.md](references/checklist-format.md): (1) open reminders and open inquiries (`accepted`, `pending_approval`), (2) per-student flow, (3) `교재 -> 대단원 -> (중단원) -> 소단원 -> 섹션` keeping teacher judgment separate from server records, (4) Gauss pre-study (`academy-prestudy-review`), (5) open items; report every `day-close` refusal and close-of-day open inquiries with the lesson date's open reminders.
