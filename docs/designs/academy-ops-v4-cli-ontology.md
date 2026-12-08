# DESIGN: `academy-ops-v4-cli-ontology`

> **Repository:** `park-kyungchan/academy-platform` (base `origin/main` `ac5e113d`)
> **Intent:** `academy-ops-v4-cli-ontology` (`confirmed` in `work@32`, 5 criteria)
> **Specs:** [cli-and-cache.md](../../specs/edu-ops/cli-and-cache.md), [dailyrecord-alimtalk.md](../../specs/edu-ops/dailyrecord-alimtalk.md), [monthly-exam-and-pdf.md](../../specs/edu-ops/monthly-exam-and-pdf.md)
> **Schemas:** [academy-read.schema.json](../../ontology/academy-read.schema.json) (`v2 -> v3`, additive), [academy.schema.json](../../ontology/academy.schema.json) (`v1 -> v2`, additive)
> **Privacy & Safety:** Zero credentials, zero cookies/tokens, zero student PII. All examples use invented IDs.

---

## 0. Verified facts; confirmed intent criteria; departures

### 0.1 Ground-truth pinned wire contracts (2026-12-08)

1. **DailyRecord -> StudyReport -> KakaoTalk/Alimtalk Backend Wire Contract (pinned live):**
   - **DailyRecord 6-field save:** `DayRecordServlet` (`udtPrg`, `udtHw`, `udtMemo`, `udtAttn`) + `CourseCommonServlet` (`SetDailyTest`, `SetHomeWorkRate`).
   - **StudyReport creation/update (`report_seq`):**
     - `POST /servlet/controller.cct.common.CourseCommonServlet` with `reqCmd=SetDailyReportData` and `#dailyForm` fields (`tutor_pri_no`, `the_date`, `report_seq`, `stu_pri_no`, `record_seq`, `cm_seq`, `clg_name_out`, `progress_class`, `homework_rate`, `daily_test`, `today_homework`, `word_delivere`, `total_eval`) -> JSON `{result: "OK", report_seq}`.
     - Read-only preview: `GET /servlet/controller.cct.common.CourseCommonServlet?reqCmd=DailyReportView&report_seq=<r>&clg_name_out=<c>`.
   - **Parent KakaoTalk/Alimtalk send / schedule / cancel:**
     - Target discovery & built-in dedup state (`allList` carrying `sent_alim_key`, `sent_is_reserve`, `sent_datetime`): `GET /alimtalk/send_studyreport_alimtalk.jsp?all_report_seq_list=...&target_report_seq_list=...&report_date=YYYY-MM-DD`.
     - Send (immediate or scheduled, single or batch): `POST /servlet/controller.appui.alimtalk.AlimtalkServlet?p_process=sendMultiStudyReport` (`Content-Type: application/json; charset=utf-8`, body `{schoolKey, sendUserKey, targetData, reserveDateTime: "" | "yyyy-MM-dd HH:mm", reportDate: "yyyy-MM-dd"}`) -> JSON `{result: "OK"}` or `{fail_message}`.
     - Cancel scheduled send: `POST /servlet/controller.appui.alimtalk.AlimtalkServlet?p_process=cancelAlimtalk` (`{alim_key: sent_alim_key}`) -> JSON `{result: "OK"}`.
     - Pre-send idempotency & post-send readback: `GET /servlet/controller.appui.alimtalk.AlimtalkServlet?p_process=AlimtalkList` + `sent_alim_key > 0` check.
2. **Monthly Exam (`월말평가`) Wire Contract (pinned live):**
   - Family: **`fa`** (`ass_no=1001`, `/servlet/controller.tutor.fa.TestPageRegServlet`).
   - Exact `testgubun` IDs: **`1161`** (`월말평가`), **`1260`** (`월말평가(선행)`), plus `1180` (`단원평가`), `1261` (`단원평가(선행)`), `1162` (`중간고사대비`), `1163` (`기말고사대비`), `1550` (`교재 마무리 평가`), `1190` (`총괄평가`), `2030` (`누적 테스트`).
   - Direct-DB item-bank endpoints (already present in `apps/academy/dc-gang-a/src/lms/academyHttpClient.ts`): `CategoryList`, `GetTypeTotal`, `GetExamList` (50/page), `GetLectureList`, `GetLectureListLog`, plus direct item-card PNGs (`storage.studyq.net/data/contents/exam/...-examcard-<type>.png`).
   - Decoupled Save (`Steps A+B`: `Auto` -> `SaveMunhang` -> `CheckMunhang` -> `Save`) vs Assign (`Step C`: `TestHangServlet`).
3. **Official Pixel-Identical PDF Strategy (user confirmed):**
   - Unmodified vendor Windows `.exe` binaries (`StudyQReport.exe`, `StudyQPdfManager.exe`, `ETestMaker.exe`) ONLY — zero Linux approximation drift.
   - 2-Tier Automatic Router: Tier 1 local Windows PC (`kcpalantir`, `packr@100.95.252.75`) primary (`0 s` startup, `<= 2` SSH streaming, `$0`); Tier 2 on-demand GCP Seoul (`asia-northeast3`) Windows Server VM fallback (no public IP, Tailscale-only, auto-start via GCP Compute API ADC `~35 s`, auto-stop after 15m idle, `~$2-4/mo` from GCP credits).
4. **3-Tier Incremental Palantir Ontology Cache & Drive Role:**
   - `academy_read` on `ont-sql` provides local `< 10 ms` reads across Tier 0 (immutable catalogs), Tier 1 (watermark-synced historical records), and Tier 2 (10m-TTL live state with `--fresh` / pre-write forced read).
   - Google Drive (30 TB) stores PDF deliverables and 90-day cold archives (`ap-store-archive`), never operational DB tables.

### 0.2 Confirmed intent criteria (`work@32`, `academy-ops-v4-cli-ontology`)

| # | Criterion | Verification target |
| --- | --- | --- |
| C1 | CLI-agnostic `edu-ops` direct-API reads (12 existing read tools + `item-bank`) backed by 3-Tier `academy_read` cache; 24-tool MCP bridge/release harness retired | `./check` + live parity across Claude/Codex/AGY; Tier 0/1 local reads `< 10 ms`, 0 LMS calls |
| C2 | DailyRecord 6-field save + backend Parent KakaoTalk/Alimtalk send via single `--dry-run` preview + Ontology Action teacher approval gate + `AlimtalkList` pre-send dedup & post-send readback (0 auto-retries) | Pinned `SetDailyReportData` / `sendMultiStudyReport` / `cancelAlimtalk` tests + live teacher-approved readback |
| C3 | Interactive Monthly Exam (`월말평가`) workflow: DB item bank + wrong-history curation, PDF preview, decoupled Save (`Steps A+B`) vs Assign (`Step C`) | `edu-ops item-bank` + `exam curate/save/assign` unit/contract tests against `fa` `testgubun=1161\|1260` |
| C4 | 2-Tier PDF router: local PC (`kcpalantir`) primary + GCP Seoul Windows VM on-demand fallback running unmodified vendor `.exe` binaries | Router unit tests + live PC/GCP verified `Haru Free PDF Library` PDFs |
| C5 | Skills (`edu-lessons/AGENTS.md`, `academy-lesson-day`, `academy-dailyrecord-authoring`) updated to CLI-first `edu-ops` with zero split `*_review` boilerplate | Full `./check` green + recorded `haiku` / `gpt-6-luna` `eval_run` at `10000 bps` in `work@32` |

---

## 1. Use: first user, route, and real run proving use

- **First user:** Teacher and lesson-day CLI agents (Claude Code, Codex, AGY) running in `/root/workspace/work/edu-lessons/`.
- **Route:** Agent invokes `edu-ops <domain> <verb>` directly over shell -> (a) local `< 10 ms` `ont-sql` reads/SQL functions on `academy_read` v3 + `academy_memory` v3 (0 LMS calls for Tier 0/1 hits), (b) isolated `uid 10000` LMS worker under `flock /var/lib/academy-read/native-academy-account.lock` for Tier 2 refreshes, `item-bank` misses, and teacher-approved writes fenced by `academy` v2, (c) credential-free `uid 10000` PDF router under `pc-executor.lock` (`0 s` LMS `flock`) dispatching to `kcpalantir` or on-demand GCP Seoul Windows VM.
- **Real run proving use:** Outside lesson window: `edu-ops sync --tier 0,1` populates `academy_read` v3; repeated `edu-ops brief` / `edu-ops assessments` / `edu-ops item-bank` answer in `< 10 ms` with 0 LMS HTTP calls; `edu-ops dailyrecord preview` -> single teacher approval -> `edu-ops dailyrecord apply --send` persists 6 fields + StudyReport + Alimtalk and confirms `AlimtalkList` readback; `edu-ops exam curate` -> `edu-ops exam save` -> `edu-ops pdf paper` -> `edu-ops exam assign` completes cleanly; `edu-ops pdf report` succeeds on both `kcpalantir` and GCP fallback; `haiku` and `gpt-6-luna` score `10000 bps` on the CLI-first eval suite.

---

## 2. Decision

### 2.1 Architecture

```mermaid
flowchart TD
    Agent["CLI Agents (Claude / Codex / AGY)"] --> CLI["edu-ops CLI (single binary / entrypoint)"]

    CLI --> OntRead["ont-sql: academy_read v3 (3-Tier Cache + 4 SQL Fns, <10ms)"]
    CLI --> OntWrite["ont-sql: academy v2 (Write & Dispatch Ledger)"]
    CLI --> OntMem["ont-sql: academy_memory v3 (Student Memory)"]

    CLI -->|"Tier 2 miss / --fresh / approved write"| LmsLock["flock native-academy-account.lock"]
    LmsLock --> LmsWorker["uid 10000 LMS Worker (direct servlets, credentials isolated)"]
    LmsWorker --> LMS["StudyQ LMS (DayRecord, CourseCommon, Alimtalk, TestPageReg, TestHang)"]
    LmsWorker -->|"atomic JSONL spool + ont index"| OntRead

    CLI -->|"0s LMS flock, no LMS password"| PdfLock["flock pc-executor.lock"]
    PdfLock --> PdfRouter["2-Tier PDF Router (48 KiB streaming, <=2 SSH)"]
    PdfRouter -->|"Tier 1 Primary (SSH probe <=3s, 0s start, $0)"| PC["Local Windows PC (kcpalantir, Tailscale)"]
    PdfRouter -->|"Tier 2 Fallback (GCP ADC start ~35s, 15m idle stop)"| GCP["GCP Seoul Windows VM (no public IP, Tailscale-only)"]
    PC --> Exe["Unmodified StudyQReport.exe / StudyQPdfManager.exe / ETestMaker.exe"]
    GCP --> Exe

    CLI -.->|"PDF deliverables + 90d cold archives only"| Drive["Google Drive (30 TB)"]
```

### 2.2 CLI Command Matrix (replacing all 24 MCP tools + adding v4 capabilities)

Every retired MCP tool maps 1:1 to a deterministic `edu-ops` subcommand. All split `*_review` / `*_save` boilerplate collapses into `--dry-run` (default for mutations) + `--approve <approval-id>`.

| Retired MCP Tool(s) (24 total) | v4 `edu-ops` Command | Cache Tier / Write Gate |
| --- | --- | --- |
| `academy_runtime_identity` | `edu-ops status` | Local `ont-sql` (`sql_cache_tier_health`, `sql_pending_writes_summary`) + PDF tier probe |
| `academy_student_brief_get` | `edu-ops brief <student>` | Tier 0/1/2 via `sql_student_cache_brief` (`< 10 ms`); `--fresh` refreshes Tier 2 |
| `academy_student_get` | `edu-ops student list\|show` | Tier 1 + `--fresh` (`--teacher`, `--branch-wide`, `--reserved`) |
| `academy_textbook_results_get` | `edu-ops textbook results` | Tier 1 (`section_attempt` + chunked batch O/X refresh) |
| `academy_assessment_results_get` | `edu-ops assessments` | Tier 1 (`assessment_result` `ass_no=1000,1001,1002,1005` + `--answers`) |
| `academy_paper_get` | `edu-ops paper show` | Tier 0/1 (`getTestExamList`, `--print-case`) |
| `academy_item_info_get` | `edu-ops item info` | Tier 0 (pinned `textbook-structure.json` / `item_bank_entry`) |
| `academy_textbook_catalog_get` | `edu-ops catalog` | Tier 0 local `textbook_unit_catalog` (`0` LMS calls; `--download` persists PDF) |
| `academy_prestudy_get` | `edu-ops prestudy` | Tier 2 (`10 m` TTL `prestudy_snapshot`, expired video + AI report, `--fresh`) |
| `academy_dailyrecord_get` | `edu-ops dailyrecord get` | Tier 1 (past dates) / Tier 2 (today, `--fresh`) |
| `academy_dailyrecord_review` + `_save` | `edu-ops dailyrecord apply [--dry-run\|--approve <id>]` | Pre-write forced read + single approval gate + `academy` v2 `save_attempt` |
| *(NEW v4)* | `edu-ops dailyrecord send\|cancel-send [--dry-run\|--approve <id>]` | StudyReport (`SetDailyReportData`) + `sendMultiStudyReport` / `cancelAlimtalk` + `AlimtalkList` dedup & readback |
| `academy_cism_get` | `edu-ops cism get` | Tier 1 (`cism_weekly_record`, colleague `--teacher` allowed) |
| `academy_cism_weekly_review` + `_save` | `edu-ops cism apply [--dry-run\|--approve <id>]` | Principal-only, single approval gate |
| `academy_attendance_get` | `edu-ops attendance` | Tier 2 (`10 m` TTL `attendance_snapshot`, `--fresh`) |
| `academy_alimtalk_get` | `edu-ops alimtalk list` | Tier 1 (`alimtalk_dispatch`, `--fresh` reads `AlimtalkList`) |
| `academy_book_report_get` | `edu-ops report book [--pdf]` | JSON `block1..12` direct + optional 2-Tier PDF router |
| `academy_official_report_get` | `edu-ops report official [--pdf]` | 6 `ReportViewServlet` views + optional 2-Tier PDF router |
| `academy_paper_print_pdf_get` | `edu-ops pdf paper` | 2-Tier PC/GCP PDF router (`StudyQPdfManager.exe` + `ETestMaker.exe`) |
| *(NEW v4 alias)* | `edu-ops pdf report` | 2-Tier PC/GCP PDF router (`StudyQReport.exe`) |
| `academy_clinic_paper_review` + `_save` | `edu-ops clinic create [--dry-run\|--approve <id>] [--pdf]` | Single approval gate + isolated post-commit PDF render |
| `academy_exam_paper_review` + `_save` | `edu-ops exam curate\|save\|assign [--dry-run\|--approve <id>]` | Decoupled Save (`Steps A+B`) vs Assign (`Step C`) + `exam_paper_attempt` ledger |
| *(NEW v4)* | `edu-ops item-bank categories\|totals\|list\|lectures\|usage` | Tier 0 `item_bank_entry` + direct-DB read servlets (`0` writes) |
| *(NEW v4)* | `edu-ops sync [--tier 0\|1\|2]` | Incremental watermark sync into `academy_read` v3 (`ont index` + `record_cache_watermark`) |

### 2.3 3-Tier Incremental Palantir Ontology Cache (`academy_read` v2 -> v3)

| Tier | Objects (`academy_read` v3) | `fresh_for_s` | `complete_listing` | Sync Strategy | Local Latency |
| --- | --- | --- | --- | --- | --- |
| **Tier 0** (Immutable catalogs) | `textbook_unit_catalog`, `item_bank_entry` | `31536000` (365 d) | `false` | Seed once + on-demand unit fetch; append-only JSONL partitions | `< 10 ms` (`0` LMS calls) |
| **Tier 1** (Append-only history) | `registered_book`, `section_attempt`, `lesson_record` (past), `lesson_day`, `assessment_result`, `alimtalk_dispatch`, `cism_weekly_record` | `2592000` (30 d; existing 4 keep `129600`) | `false` (new); `true` (existing 4) | Incremental watermark (`cache_watermark` object + `record_cache_watermark` action); only fetch dates `> watermark` | `< 10 ms` (`0` LMS calls) |
| **Tier 2** (Live mutable today) | `prestudy_snapshot`, `attendance_snapshot`, today's `lesson_record` | `600` (10 m) | `false` | Short TTL; auto-refresh past 10 m, on `--fresh`, or unconditionally before any write | `< 10 ms` warm / `~400 ms` refresh |
| **Cold Archive (Drive)** | Rendered PDFs + 90-day `ap-store-archive` bundles | n/a | n/a | Never queried on hot read path | Offline |

Native in-engine SQL functions (`kind: "sql"`, evaluated in one DEFERRED snapshot under `ont-sql` read-only authorizer):
- `sql_student_cache_brief(student_id)`: one-shot counts and latest dates across all cached entities for `edu-ops brief`.
- `sql_student_wrong_bank(student_id, since?)`: recent wrong-item rows from `assessment_result` to seed Monthly Exam curation.
- `sql_alimtalk_dedup_check(student_id, report_date, report_seq?)`: local pre-flight dedup check before live `send_studyreport_alimtalk.jsp` verification.
- `sql_cache_tier_health()`: all `cache_watermark` rows for `edu-ops status`.

### 2.4 DailyRecord -> StudyReport -> KakaoTalk/Alimtalk Backend State Machine

```mermaid
stateDiagram-v2
    [*] --> DryRun: edu-ops dailyrecord apply/send --dry-run
    DryRun --> ApprovalGate: emit planSha256 + 6-field diff + StudyReport preview + dedup check (0 writes)
    ApprovalGate --> DailyRecordSave: --approve <id> matches planSha256 + fresh auth
    DailyRecordSave --> StudyReportUpsert: 6 fields settled in academy v2 save_attempt
    StudyReportUpsert --> PreSendDedup: SetDailyReportData -> {result OK, report_seq} + DailyReportView verified
    PreSendDedup --> RefusedAlreadySent: sent_alim_key > 0 OR AlimtalkList match
    PreSendDedup --> LedgerFence: clean -> begin_alimtalk_dispatch (academy v2)
    LedgerFence --> SendMultiStudyReport: POST sendMultiStudyReport (immediate or reserveDateTime)
    SendMultiStudyReport --> PostSendReadback: {result OK} (0 auto-retries)
    PostSendReadback --> Settled: AlimtalkList confirms sent/scheduled -> settle_alimtalk_dispatch + cache sync
    PostSendReadback --> UnverifiedOpen: readback inconclusive -> stays open (reconcile_blocks_retry)
    Settled --> CancelScheduled: optional edu-ops dailyrecord cancel-send --alim-key <k> --approve <id>
    CancelScheduled --> Settled: POST cancelAlimtalk -> AlimtalkList confirms -> cancelled_confirmed
```

- **Zero split `*_review` boilerplate:** `--dry-run` produces the full preview + `planSha256`; a single teacher approval authorizes the exact `planSha256` for 15 minutes.
- **Idempotency & fencing:** Every Alimtalk dispatch is checked against three layers before any POST: (1) local `sql_alimtalk_dedup_check`, (2) live `send_studyreport_alimtalk.jsp` (`sent_alim_key > 0`), and (3) live `AlimtalkList` plus `academy` v2 `begin_alimtalk_dispatch` (`dispatch_fenced` on `(student_id, report_date, report_seq)`).
- **Fresh auth & 0 auto-retries:** Every write step authenticates freshly (ignoring warm read session cookies) and never retries an ambiguous POST.

### 2.5 Monthly Exam (`월말평가`) Interactive Curation & Decoupled Save/Assign

1. **Candidate discovery (`edu-ops item-bank`):** Queries local Tier 0 `item_bank_entry` + `sql_student_wrong_bank`, refreshing from direct-DB servlets (`CategoryList`, `GetTypeTotal`, `GetExamList` 50/page, `GetLectureList`, `GetLectureListLog`) on miss, returning item-card PNG URLs (`storage.studyq.net/data/contents/exam/...-examcard-<type>.png`) for visual inspection.
2. **Interactive local curation (`edu-ops exam curate`):** Manipulates a local JSON draft (filter by `cl1..cl4`, difficulty, wrong-history priority; add/remove/swap/reorder items; set `family: "fa"`, `testgubun: "1161" | "1260"`). Zero LMS writes.
3. **Decoupled Save (`edu-ops exam save` — Steps A+B):** `--dry-run` computes `planSha256` + `items_sha256`. With `--approve <id>`, records `begin_exam_attempt(phase="save_ab")` in `academy` v2, verifies pinned `fa` creation `wireSha256`, runs `TestPageRegServlet?p_process=Auto` -> `SaveMunhang` -> `CheckMunhang` -> `Save`, reads back the saved paper, and settles `saved_unassigned` with `test_no`. Zero calls to `TestHangServlet`.
4. **Official PDF preview (`edu-ops pdf paper --paper-no <test_no>`):** Renders the saved paper through the 2-Tier PDF router before any student ever sees it.
5. **Decoupled Assign (`edu-ops exam assign --test-no <test_no>` — Step C):** Strictly student-only targets (`iden=1`; class/grade/public refused). With `--approve <id>`, records `begin_exam_attempt(phase="assign_c")`, verifies pinned `fa` assignment `wireSha256`, runs `TestHangServlet` (`Validate` -> `Save` -> readback), and settles `assigned_confirmed`. Never creates a second paper.

### 2.6 2-Tier Automatic Official PDF Router (`edu-ops pdf report|paper`)

- **Unmodified vendor binaries only:** `StudyQReport.exe` (`edu-ops pdf report`), `StudyQPdfManager.exe` + `ETestMaker.exe` (`edu-ops pdf paper` / `clinic create --pdf`).
- **Routing policy:**
  1. **Tier 1 (Primary — Local Windows PC `kcpalantir`, `packr@100.95.252.75`):** Fast SSH reachability probe (`ConnectTimeout=3`, strict host-key checking). If reachable and not `pc_busy`, executes immediately (`0 s` startup, `$0`).
  2. **Tier 2 (Fallback — On-demand GCP Seoul `asia-northeast3` Windows Server VM):** Triggered automatically when Tier 1 is unreachable (or `--backend gcp` is explicit). Zero public IP (Tailscale-only SSH). Host invokes GCP Compute Engine API via ADC (`instances.start`), waits for Tailscale SSH readiness (`~35 s`, bounded `120 s`), streams the exact same `48 KiB` CP949-escaped payload (`<= 2` SSH calls, `0` `scp`), writes a heartbeat timestamp, and a VM-side/host idle watchdog stops the VM after `15 minutes` of inactivity (`~$2-4/mo` from GCP credits).
- **Isolation:** Runs in a credential-free `uid 10000` worker holding only `pc-executor.lock` (`0 s` LMS `flock`, zero access to `DC_ACADEMY_HTTP_PASSWORD`, stdin pipe `<= 32 MiB`, zero disk job files).

### 2.7 MCP Bridge & Release Harness Retirement Checklist

After Wave 1-3 parity and Wave 4 live verification pass, retire the 24-tool MCP plumbing while retaining the proven LMS HTTP/protocol and streaming PC-executor library code:
- **Retire:** `neutral-server.ts`, `stable-launcher.ts`, `consolidated-tools.ts`, `entity-surface-tools.ts`, `release/surface.json`, `academy.mcp-release/2` pointer/installers (`install/endpoint_install.py`, `loop_install.py`, `registry_surface_install.py`, `policy_install.py`), `scripts/build-surface.ts`, and MCP server registrations in Claude/Codex/AGY configs.
- **Keep & refactor into `edu-ops`:** `apps/academy/dc-gang-a/src/lms/*` (direct servlet clients, route registry, wire-hash pins), `pc-executor.ts` / `pc-paper-executor.ts` streaming core, `uid 10000` launcher, and `edu-academy-ontology` (`academy_read` v3 + `academy` v2).

### 2.8 Additive Ontology Schema Changes (Verified Non-Breaking)

Both schema upgrades are strictly additive (`breaking: false`, `uncovered: 0` in `ont schema plan`):
- **`academy_read` (`v2 -> v3`):** Adds `textbook_unit_catalog`, `item_bank_entry` (Tier 0), `assessment_result`, `alimtalk_dispatch`, `cism_weekly_record` (Tier 1), `prestudy_snapshot`, `attendance_snapshot` (Tier 2), `cache_watermark` + `record_cache_watermark` action, 5 views (`student_assessments`, `student_alimtalk_history`, `student_prestudy_live`, `item_bank_by_unit`, `cache_watermarks`), and 4 native SQL functions (`sql_student_cache_brief`, `sql_student_wrong_bank`, `sql_alimtalk_dedup_check`, `sql_cache_tier_health`). Verified against `[academy_memory, work]` with zero type/view collisions.
- **`academy` (`v1 -> v2`):** Adds `alimtalk_dispatch_attempt` + `dispatch_student`/`dispatch_open_in` links + `begin_alimtalk_dispatch`/`settle_alimtalk_dispatch`/`reconcile_alimtalk_dispatch`, `exam_paper_attempt` + `begin_exam_attempt`/`settle_exam_attempt`, 2 views (`pending_alimtalk_dispatches`, `open_exam_attempts`), and `sql_pending_writes_summary`. Keeps all v1 `student` and `save_attempt` contracts intact.

### 2.9 Rejected alternatives & non-goals

- **Rejected:** Linux HTML/Chromium PDF re-implementation (pixel/layout drift vs vendor Haru PDF); keeping a 24-tool MCP JSON-RPC surface alongside `edu-ops` (context bloat and split `*_review` boilerplate); storing operational cache tables on Google Drive (latency and no SQLite transactionality); auto-retrying failed LMS/Alimtalk POSTs (duplicate parent KakaoTalk risk).
- **Non-goals:** Editing `lifecycle-platform` engine code; granting class/grade/academy-wide exam targets (`class_target_deferred` / `public_scope_forbidden` stay enforced); exposing unconfirmed `GetClinicResult`/`TestListView` endpoints.

---

## 3. Invariants and Crash-Walks

### 3.1 Core invariants

| # | Invariant | Executable check |
| --- | --- | --- |
| I1 | **Read/Write Route Separation (`write_forbidden`):** Read, `item-bank`, `curate`, `sync`, and `--dry-run` commands send 0 write-class HTTP requests; `incorrect/similar/advance/report.create === 0`. | `edu-ops` route-guard & dry-run contract tests |
| I2 | **Single Approval Gate, Fresh Auth & 0 Auto-Retries:** Every write (`dailyrecord apply/send/cancel-send`, `exam save/assign`, `clinic create`, `cism apply`) requires valid `--approve <id>` matching `planSha256`, runs fresh authentication, and never retries an ambiguous POST. | `dailyrecord-alimtalk` & `exam-write` unit tests |
| I3 | **Triple-Layer Alimtalk Idempotency:** No `sendMultiStudyReport` POST leaves when `sql_alimtalk_dedup_check`, `send_studyreport_alimtalk.jsp` (`sent_alim_key > 0`), `AlimtalkList`, or `academy` v2 `open_dispatches` indicates an existing/open dispatch. | `dailyrecord-alimtalk` idempotency tests |
| I4 | **Decoupled Exam Phases:** `exam save` sends 0 `TestHangServlet` calls; `exam assign` sends 0 `TestPageRegServlet` calls and enforces student-only (`iden=1`) targets. | `monthly-exam` contract tests |
| I5 | **3-Tier Local Cache Performance:** Repeated Tier 0/1 reads answer in `< 10 ms` from `ont-sql` with 0 external LMS calls; pre-write reads always hit live LMS. | `cli-and-cache` benchmark & mock-LMS tests |
| I6 | **Zero PII / Credentials:** Zero secrets, passwords, student names, or parent message text in Git, specs, `academy` v2 ledger, `alimtalk_dispatch`, or error payloads. | `./check` (`i6_scan`) + privacy tests |
| I7 | **Unmodified `.exe` PDF & `0 s` LMS `flock`:** PDF workers hold no LMS lock or password, route PC-primary -> GCP-fallback over Tailscale-only strict host-key SSH (`<= 2` SSH, `48 KiB` chunks), and verify `%PDF-` + `Haru Free PDF Library` + SHA-256. | `pdf-router` + `pc-executor` tests + live PC/GCP run |
| I8 | **Additive Ontology Compatibility:** `academy_read` v3 and `academy` v2 pass `ont schema check`, `ont schema plan` (`breaking: false`), `ont scenario`, and `cargo test -p edu-academy-ontology`. | `ont schema check/plan/scenario` + `cargo test` |

### 3.2 Effect crash-walks

1. **DailyRecord + Alimtalk Crash:** Crash before `SetDailyReportData` -> DailyRecord `save_attempt` settled/reconciled, 0 Alimtalk sent. Crash after `sendMultiStudyReport` POST before response -> `alimtalk_dispatch_attempt` remains open (`dispatch_outcome_unknown`, `open_in` set), blocking retries (`reconcile_blocks_retry`) until read-only `AlimtalkList` reconciliation resolves `reconciled_sent` or `reconciled_not_sent`.
2. **Decoupled Monthly Exam Crash:** Crash after `TestPageRegServlet?p_process=Auto` + `Save` before local settle -> `exam_paper_attempt(phase="save_ab")` stays open with `test_no`; next read-only check reconciles to `reconciled_saved_unassigned`, allowing `edu-ops exam assign --test-no <n>` to run Step C alone without creating a duplicate paper.
3. **2-Tier PDF Router Crash / Timeout:** Tier 1 PC drops mid-stream -> Invocation #2 cleans up via stdin `$before` (`<= 2` SSH total) and does not silently double-render on Tier 2 unless before exe launch; Tier 2 GCP VM crash or abandoned idle session -> 15-minute idle watchdog stops VM automatically, bounding monthly cost.
4. **Incremental Cache Sync Crash:** Crash mid-spool write -> temporary `.tmp` file unlinked or ignored; `ont index` runs per-source atomically; `record_cache_watermark` runs ONLY after `ont index` returns exit 0, so a failed sync never advances a watermark past unindexed data.

---

## 4. Four-Wave Rollout Plan

| Wave | Scope & Deliverables | Verification Gate |
| --- | --- | --- |
| **Wave 1: CLI Core, 3-Tier Cache & `item-bank`** | Implement `edu-ops` CLI entrypoint, `uid 10000` LMS worker wrapper, all 12 read commands, `edu-ops item-bank` (`CategoryList`/`GetTypeTotal`/`GetExamList`/`GetLectureList`/`GetLectureListLog`), `edu-ops sync` + `academy_read` v3 spool/indexer + 4 SQL functions. | `./check` green; live parity vs v3 MCP across Claude/Codex/AGY; Tier 0/1 reads `< 10 ms` locally (`0` LMS calls). |
| **Wave 2: DailyRecord->Alimtalk & Monthly Exam** | Implement unified `--dry-run` + `--approve` gate, `academy` v2 ledger wiring, `SetDailyReportData` + `sendMultiStudyReport` + `cancelAlimtalk` + `AlimtalkList` dedup/readback, and `edu-ops exam curate/save/assign` (`fa` `testgubun=1161\|1260`). | Unit/contract tests for all wire routes, fencing, and crash reconciliation; live dry-run + single teacher-approved Alimtalk readback test. |
| **Wave 3: 2-Tier PC + GCP Windows VM PDF Router** | Provision private Tailscale-only GCP Seoul (`asia-northeast3`) Windows Server VM with pinned vendor `.exe` binaries + 15m idle auto-stop; implement `edu-ops pdf report\|paper` router (`kcpalantir` primary -> GCP fallback) with `0 s` LMS `flock` and `<= 2` SSH `48 KiB` streaming. | Router unit tests + live PC-online (`0 s` start) and PC-offline GCP fallback (`~35 s` start, auto-stop verified) producing identical `Haru Free PDF Library` PDFs. |
| **Wave 4: Skill Migration, MCP Retirement & Low-Cost Eval** | Migrate `edu-lessons/AGENTS.md`, `academy-lesson-day`, `academy-dailyrecord-authoring`, `academy-prestudy-review`, `academy-counseling` to CLI-first `edu-ops` (zero split `*_review` boilerplate); retire 24-tool MCP bridge/release harness & installers; run full eval suite. | Full `./check` green in CI; recorded `haiku` and `gpt-6-luna` `eval_run` at `10000 bps` in `work@32`. |

---

## 5. Undo and Rollback

- **Design/Spec/Schema stage (this branch):** Standard Git revert; both schema upgrades (`academy_read` v3, `academy` v2) are strictly additive (`breaking: false`), so existing v2/v1 callers continue working untouched.
- **Waves 1-3:** `edu-ops` runs side-by-side with the deployed v3 MCP host release until Wave 4 cutover; rollback simply keeps invoking `academy_operations` MCP tools.
- **Wave 4 cutover:** Tag pre-retirement commit before deleting `neutral-server.ts` and `install/*_install.py`; GCP Windows VM can be stopped or deleted independently without affecting Tier 1 `kcpalantir` rendering.

---

## 6. Least sure of: what the reviewer should break first

1. **GCP Seoul Windows VM cold-start & Tailscale readiness budget (`~35 s`):** Confirm Windows OpenSSH + Tailscale daemon come up reliably within `60 s` from `instances.start` and that the 15-minute idle watchdog never stops the VM mid-render (lock/heartbeat check before shutdown).
2. **`sendMultiStudyReport` batch vs single `targetData` exact JSON shape:** Verify in Wave 2 contract fixtures that single-student and multi-student `targetData` objects match the live `send_studyreport_alimtalk.jsp` `allList` schema without dropping required numeric/string fields.
3. **`academy_read` v3 spool partition sizing:** Ensure `item_bank_entry` partitions stay well under `ont index`'s 50,000-record / 200-file per-run bounds by partitioning per `(cl1, cl2)` and syncing on demand rather than crawling the entire item bank upfront.
