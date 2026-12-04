# DESIGN — `edu-academy-tools-rebuild` (`academy_operations` Direct-API & Entity-Centric Rebuild)

> **Status:** Phase 2 Design Revision 2 (addressing all 5 `@design-reviewer` blocking points; read-only against `academy-platform` `origin/main` `ff099247`).
> **Privacy & Safety:** Zero credentials, zero cookies/tokens, and zero student PII. Student cases use placeholders (`S1`, `S2`).
> **Inputs:** [HANDOFF-INTERVIEW-BRIEF.md](../HANDOFF-INTERVIEW-BRIEF.md), [phase1-apk-re.md](phase1-apk-re.md), [phase1-web-servlets.md](phase1-web-servlets.md), [phase1-live-probe.md](phase1-live-probe.md), [phase1-report-audit.md](phase1-report-audit.md).

---

## 1. Executive Summary & Confirmed Architecture Decisions

`academy_operations` (currently 23 tools, `24,731 B` in `release/surface.json`, host release `host-20261203-ff09924-native`) fails weaker models (Claude Sonnet, Claude Haiku, AGY Hydrogen) and mass-handover workflows for three proven reasons:
1. **Broken Gateway & HTML Scraping:** 15 of 21 `responseFormat` entries in `lmsRouteRegistry.ts` scrape HTML (`13 HTML`, `2 EXTERN_DIALOG_HTML`), while all 14 mobile direct-read commands target `/servlet/controller.common.MobileRedirectServlet` — which rejects web LMS sessions (`c_login.jsp` -> `LoginServlet`) with HTTP 200 `text/xml` `"SERVER_RET_SESSION_INVALID"` (26 B), causing **F01** (`direct_scope_refused` on every student).
2. **Multiplexed XOR Argument Traps:** Consolidating 39 tools into 23 packed up to 13 properties and 1,527-char descriptions into flat schemas enforced by `planConsolidatedCall` / `.superRefine` XOR rules (`member_not_for_selector`, `reports_pairing`, `direct_keys_together_required`).
3. **82.7% Login Latency Overhead & Host Permission/Config Gaps:** Every tool call spawns `flock ... native-endpoint-v2.py ... dailyrecord-server.mjs` and performs a fresh 3–4 request web login (`1,937.9 ms` median vs `406.6 ms` median direct API call). Separately, active host `endpoints.json` omits `--memory-bindings` (and `/var/lib/academy-read/store.sqlite` is `0600 root:root`, unreadable by `uid 10000`), disabling archived-book lookup (**F14**), and AGY lacks a configured Google Drive upload path.

### Binding Decisions Reflected in This Design
1. **s5 Safety Boundary:** Remove read-side friction (XML-failing `getStudentList` roster pre-gate, arbitrary field stripping in the teacher's live session) and return complete direct-API fields losslessly; **keep** (a) read/write endpoint & route separation (`write_forbidden` on all read tools/probes) and (b) zero credentials or student PII in Git, store findings, and public logs (`i6` scan).
2. **Direct-API Replacement & Legacy Deletion:** Delete legacy HTML-scraping read tools and `paper1`/`paper2`/`saved` pool multiplexers wherever verified direct APIs exist (`RegAppCommandServlet`, `CourseDManageServlet`, `TestpageSelectExServlet`, `TextBookManageServlet`, `ObjectSelectServlet`, `TestPageShowExServlet`, `ReportViewServlet`). Keep only proven HTML-only endpoints (`DayRecordServlet` fixed for F03, `CismChartMain`, `AttendanceServlet`, `prestudy_ai_report.jsp`, `GaStudyAnswer`, `DiagnostManageServlet?reqCmd=TestResultList`) with RE evidence.
3. **Minimal Entity-Centric Zero-XOR Tool Surface:** Rebuild into **22 single-purpose entity tools** (strictly `< 23`, `~16.8 KB` compact JSON, well under `30,000 B`) with **zero** `view`/`scope`/`kind`/`family`/`include` selector traps and **no** strict `forbids` rejections for benign extra optional params, targeting **0%** routing and argument error on Claude Sonnet, Claude Haiku, and AGY Hydrogen.
4. **Universal Book Report PDF -> Google Drive:** Support any student's active OR completed textbook (`academy_book_report_pdf_get` dedicated 6-param tool + bridge-side `edu-academy-memory` reader + owner-private `uid 10000` `book-keys-cache.json` + pre-U5 `book_no` RE probe) and standardize verified upload via `academy-gdrive-upload` (`--config /root/.config/rclone/rclone.conf` `[gdrive-academy]`) to the teacher's Drive (folder IDs only in the host-owned `0600` file `/root/.config/academy-mcp/gdrive-folders.json`, `<configured-drive-folder-id>`) for both Claude and AGY.
5. **Owner-Side Session Reuse:** Cache the owner-side `JSESSIONID` privately under `uid 10000` (`O_NOFOLLOW`, `0600`) for read calls within the existing `flock` lifecycle, cutting single-call read latency by **~82.7%** (`~2,345 ms` -> `~407 ms`), while writes (`*_save`) and `direct_probe` always run fresh `authenticate()`.

---

## 2. Direct-API Transport & Owner-Side Session Reuse Architecture

### 2.1 Direct Servlet Transport (Bypassing `MobileRedirectServlet`)
Live verification (`phase1-live-probe.md` §§1–4) proved that `MobileRedirectServlet` requires a mobile-app login (`certificateLogin`/`getDeviceLoginCheckJsonData`), whereas calling the target servlets directly on `https://dc.gang-a.kr` succeeds immediately with HTTP 200 JSON under the existing web LMS session (or form POST).

| Servlet Path (`https://dc.gang-a.kr`) | Method & Content-Type | Response Format | Verified Read Operations | Cookie Required? |
|---|---|---|---|---|
| `/servlet/controller.first.RegAppCommandServlet` | `POST` `application/x-www-form-urlencoded; charset=UTF-8` | `text/x-json` JSON (`{"result":"OK",...}`) | `getStudentList`, `getStudentExamResult`, `actTestingSearchList`, `actTestingResultDetail`, `appTestingList`, `getUserWorkBookList`, `actTestTypeList`, `actExamofScoreList`, `getCourseLastInfo` | Send web session cookie (keep authenticated on `dc.gang-a.kr`) |
| `/servlet/controller.coursemanage.CourseDManageServlet` | `POST` `application/x-www-form-urlencoded; charset=UTF-8` | `text/x-json` JSON (`{"result":"OK",...}` / `grade_list`) | `GetTodayClassStudentList`, `GetMyCourseList`, `GetStudentClassStatusList`, `GetMyCourseUnitList`, `GetMyPreStudyList`, `GetCtPreStudyListInfo`, `GetUnPreStudyListInfo`, `GetPreStudyInfo`, `GetReservedStudentList`, `getGradeInfo` | Send web session cookie |
| `/servlet/controller.common.TestpageSelectExServlet` | `POST` form (`GET` for `getTestOption`) | `text/x-json` JSON (`result: "OK" \| "ok"`) | `getWrongAnswerNoteResult`, `getStudyResultSingleTestingSingleUser` (`create:0` flags only!), `getStudyResultSingleTestingMultiUser` (`create:0`), `getStudyResultMultiTestingMultiUser` (`create:0`), `getTestExamList`, `getTestOption` | Send web session cookie |
| `/servlet/controller.coursemanage.TextBookManageServlet` | `POST` `application/x-www-form-urlencoded; charset=UTF-8` | `text/html` Enveloped JSON (`SERVER_RET = OK<BR>{...}<END_DATA>`) / HTML (`getTextBookProgress`) | `getCourseBookReport`, `getTextBookProgress` (active-book `bookNo` supplement only) | **Required** for `getTextBookProgress` (no cookie -> `0 B` HTML); send for both |
| `/servlet/controller.common.ObjectSelectServlet` | `POST` `application/x-www-form-urlencoded; charset=UTF-8` | `text/x-json` JSON (`{"result":"OK","student_list":[...]}`) | `getStudentList` (`studentName` -> `pri_no`, `grade_no`, `cls_no`, `cls_name`, `mem_id`) | **Required** (no cookie -> `200 text/html` 162 B inline JS redirect script) |
| `/servlet/controller.common.ReportViewServlet` | `POST` `application/x-www-form-urlencoded; charset=UTF-8` | `text/html` Enveloped JSON (`SERVER_RET = OK<BR>{...}<END_DATA>`) | `DiagReportView`, `FaView`, `GaReportView`, `NaScoreResultView`, `NewStudentReportView`, `SmartBookReportView` | Send web session cookie |
| `/servlet/controller.common.TestPageShowServlet` & `TestPageShowExServlet` | `GET` | `text/x-json` / `##START_DATA##...##END_DATA##` | `CategoryList`, `GetTypeTotal`, `GetExamList`, `GetLectureList` | Send web session cookie |
| `/servlet/controller.tutor.etest.TestPoolServlet` & `diag.DiagnostManageServlet` | `GET` / `POST` | `text/x-json` JSON | `getPool` (`TestPoolServlet`), `GetPaperNo` (`DiagnostManageServlet`) | Send web session cookie |

**Strict Wire & Stale-Session Detection Rules:**
- **Origin & TLS:** Hard-pinned `https://dc.gang-a.kr`; reject plain `http:`, non-same-origin redirects, and credentials in URLs.
- **Request Body:** Always `application/x-www-form-urlencoded; charset=UTF-8` (never `application/json`, which returns `200 text/html 0 B`).
- **Response Parsing:** Accept `text/x-json` and `application/json` for JSON servlets; parse `SERVER_RET = OK<BR>{...}<END_DATA>` for `getCourseBookReport` and `ReportViewServlet`; parse `##START_DATA##{...}##END_DATA##` for `GetTypeTotal`.
- **Comprehensive Auth/Session-Invalid Detection (fixes `ObjectSelectServlet` 162 B JS redirect & `getTextBookProgress` 0 B traps):** Treat ANY of the following as `session_invalid`:
  1. HTTP `401` / `403`, or `3xx` redirect to login/foreign URL;
  2. `text/html` returned by a JSON-expected servlet (such as `ObjectSelectServlet` returning `200 text/html` 162 B inline JS redirect script);
  3. Empty `0 B` body on a cookie-required route (such as `getTextBookProgress`);
  4. Login/session-error markers in HTML/text: `loginForm`, `<input type="password">`, `normal_session_error.jsp`, `popup_session_error.jsp`, `webUserPass`, `세션이 만료`, `SERVER_RET_SESSION_INVALID`, `SERVER_RET_SESSION_INACTIVE`, or inline JS redirect/alert to login (`location.href`, `top.location`, `c_login.jsp`).

### 2.2 `direct-reads-allowlist.json` Amendments
Update `modules/academy-workbench/tools/academy-mcp/release/direct-reads-allowlist.json` (`academy.direct-reads-allowlist/2`):
1. **`via`: `null`** (direct servlet path `/servlet/controller.first.RegAppCommandServlet` and `/servlet/controller.coursemanage.CourseDManageServlet`) instead of `"MobileRedirectServlet"`. Reject `"via": "MobileRedirectServlet"` for web-session tools so F01 can never recur.
2. **`contentType`**: Allow `["text/x-json", "application/json"]` (and `"text/html"` for enveloped `getCourseBookReport` / `ReportViewServlet`).
3. **Fix `actTestingSearchList` parameter classification:** Move `"pri_no"` from `studentKeyParams` to `teacherKeyParams` (`TestResultActivity.java:543` and `phase1-live-probe.md:25`).
4. **Confirm all 14 existing entries + add 5 bonus verified direct reads** (`actTestTypeList`, `actExamofScoreList`, `getCourseLastInfo`, `GetReservedStudentList`, `getGradeInfo`) plus verified direct web JSON servlets (`ObjectSelectServlet?reqCmd=getStudentList`, `TestpageSelectExServlet` read modes, `TextBookManageServlet?reqCmd=getCourseBookReport`), setting `"confirmed"` (`reportAt`, `httpStatus: 200`, `contentType: "text/x-json"`).

### 2.3 Owner-Side Session Reuse Design (Eliminating 82.7% Login Latency)
**Problem:** In `neutral-server.ts`, each tool call spawns `flock --wait 45 --conflict-exit-code 75 <account.lock> python3 native-endpoint-v2.py ... dailyrecord-server.mjs`. Inside `dailyrecord-server.mjs`, `AcademyHttpClient.authenticate()` runs `c_login.jsp` + `LoginServlet` + `StudyCourse` (`1,937.9 ms` median = **82.7%** of a `2,344.5 ms` single-call cycle), then exits and drops `#cookies`.

**Selected Design: Owner-Private `0600` Session Cookie Cache under Existing Per-Call `flock`**
1. **Location & Strict File Security (`clinic-write-tools.ts:56-74` pattern):** `/opt/data/profiles/dc-gang-a-dev/artifacts/session/lms-session.json` inside `0700` dir owned by `uid 10000` (`academy-mcp`). Both read and write verify `O_NOFOLLOW` + `lstat`: regular file (`!isSymbolicLink()`), `uid === 10000`, `(mode & 0o777) === 0o600`, `nlink === 1`. Unqualified files are unlinked/refused without use. Never readable by caller, bridge logs, or Git.
2. **Schema (`academy.owner-session/1`):**
   ```json
   {
     "schemaVersion": "academy.owner-session/1",
     "origin": "https://dc.gang-a.kr",
     "principalHash": "<sha256(teacherKey + ':' + collegeKey)>",
     "jsessionId": "<opaque cookie value>",
     "issuedAt": "<UTC ISO>",
     "lastUsedAt": "<UTC ISO>",
     "ttlMs": 1200000
   }
   ```
   *(Stores zero username, zero password, zero student PII. Never logged or serialized to MCP output.)*
3. **`AcademyHttpClient.hydrateSession(...)` Contract:**
   `academyHttpClient.ts:386` enforces `if (this.#loginAttempted) throw Error('fresh_authentication_attempt_required')`. To support 1 bounded re-auth on stale cache while guaranteeing `<= 1` login per process:
   - Add `hydrateSession(cookies: Map<string, {value: string; path: string}>)`: populates `#cookies` and sets `#authenticated = true` **without** setting `#loginAttempted = true`.
   - `authenticate(credential)` still sets `#loginAttempted = true` and permits at most **1** login exchange in the process lifetime.
4. **Lifecycle per Call (inside `flock`):**
   - **Read tools & `*_review` (read-only):**
     1. Validate `lms-session.json` (`O_NOFOLLOW`, `lstat`, matching `principalHash`, `Date.now() - Date.parse(lastUsedAt) < 20 * 60 * 1000`).
     2. **Cache Hit:** Call `client.hydrateSession(...)`, skipping `c_login.jsp` + `LoginServlet` + `StudyCourse` (`-1,938 ms`). Execute read request(s), then refresh `lastUsedAt` atomically (`tmp + fsync + rename`, `0600`).
     3. **Stale Cache Detection & Single Bounded Re-Auth:** If the hydrated session triggers any `session_invalid` condition (§2.1), close/clear cookies, unlink `lms-session.json`, call `authenticate(credential)` **once** (guarded by `#loginAttempted`), persist the new `lms-session.json` atomically, and retry the **read-only** request once. If `authenticate()` or the second attempt fails -> unlink `lms-session.json` and fail closed with `authentication_required`.
     4. **Cache Miss:** Run `authenticate(credential)`, write `lms-session.json` atomically, run read(s).
   - **Write tools (`*_save`) & `direct_probe`:**
     - **`*_save` calls NEVER use cached cookies and NEVER auto-retry writes:** Every `*_save` call MUST execute a fresh `authenticate(credential)` under `flock` (verifying principal & session live on `StudyCourse`) before issuing any write request.
     - **`direct_probe`:** Runs with `--no-session-cache` so `direct-reads.md` R9 (1 login per probe run, 0 retries) and `loginMs` measurements remain exact.
5. **Expected Latency Impact:** Cold read `~2,345 ms`; warm read within 20 min **`~407 ms`** (**-82.7% latency**).

---

## 3. Redesigned Entity-Centric MCP Tool Surface (22 Tools)

### 3.1 Design Rules for 0% Routing & Argument Error (Sonnet / Haiku / AGY Hydrogen)
1. **Strictly `< 23` Tools (22 Tools) & `<= 30,000 B` (`~16.8 KB` target):** Eliminates flat-multiplexing bloat while keeping tool selection unambiguous.
2. **Zero Discriminating-Selector XOR Traps:** Zero tools use `view` / `scope` / `kind` / `family` / `include` / `includeHeaders` selectors that forbid or require other properties (`member_not_for_selector`, `reports_pairing`, `direct_keys_together_required`). Passing extra benign optional parameters NEVER triggers a `forbids` rejection.
3. **Consistent Student & Date Addressing:** Every student-scoped tool accepts `studentKey?: string`, `studentName?: string`, or both (verified equal if both given). Dates accept `YYYY-MM-DD`, `"today"`, or `"yesterday"`.
4. **Lossless Direct-API Output (s5 Decision #1):** In the teacher's authenticated live session, remove the XML-failing `getStudentList` roster pre-gate and arbitrary field-stripping Zod allowlists. Return all direct-API fields returned by the Academy server (excluding only cookies, credentials, and `user_jumin`).

### 3.2 Complete Target Tool Surface (22 Tools)

| # | Tool Name | Flat Parameters (Zero XOR) | Direct-API / Source Backing | Lossless Output Contract |
|---|---|---|---|---|
| 1 | `academy_runtime_identity` | *(none)* | Bridge + endpoint handshake | `{generation, surfaceSha256, bridgeSha256, endpoints, sessionCacheActive, observedAt}` |
| 2 | `academy_student_get` | `studentKey?`, `studentName?`, `courseKey?`, `includeUnits?` | `RegAppCommandServlet` `getStudentList` + `ObjectSelectServlet` `getStudentList`; when student given, also `CourseDManageServlet` `GetMyCourseList` + `GetStudentClassStatusList` + `getUserWorkBookList` + (if `includeUnits` or `courseKey`) `GetMyCourseUnitList` + `getCourseLastInfo` | Omit student -> `{students[] (full teacher roster), totalCount, observedAt}`. Supply student -> `{student, teachers[], courses[] (active & completed: courseKey, userCourseKey, courseName, courseStatus, teacherKey, teacherName, gradeNo, registDatetime), workbooks[] (bookCode, bookName, versionCode, grade, term, levelType), classStatus[], courseUnits[]?, observedAt}` |
| 3 | `academy_textbook_results_get` | `studentKey?`, `studentName?`, `bookLabel?`, `courseKey?`, `bookNo?`, `sourceTitles?` | `GetMyCourseList` + `bookKeyResolver` (§5.1) + `TestpageSelectExServlet` (`getWrongAnswerNoteResult`, `getStudyResultSingleTestingSingleUser` `create:0`) + `TextBookManageServlet` `getCourseBookReport` | `{student, books[] (courseKey, bookNo, bookLabel, status, bindingSource), selectedBook, reportSummary, sections[] ({sourceTitle, testingNo, paperNo, applyDate, score, items[] (ordinal, lectureKey, outerLectureKey, scoring, patName, difficulty), wrongItems[]}), coverage, observedAt}` |
| 4 | `academy_assessment_results_get` | `studentKey?`, `studentName?`, `startDate?`, `endDate?`, `testType?: 'all'\|'da'\|'fa'\|'na'\|'dailytest'\|'new_diag'`, `sortDate?` | Direct `RegAppCommandServlet` `getStudentExamResult` + `appTestingList` + `actTestingSearchList` (`pri_no=teacherKey`) + `actTestTypeList`; when `testType==='new_diag'`, **HTML-only** `DiagnostManageServlet?reqCmd=TestResultList` | `{student?, period, results[] (assNo, assName, paperNo, testingNo, applyCode?, testingName, applyDate, score, teacherName, className, subjectName, gradeNo, questions, oQuestions, sQuestions, applyFlg, examPlayType), totalCount, coverage, observedAt}` *(default last 90d; no `'11'..'16'` period trap, no page-1 cap on DA/FA/NA/DT!)* |
| 5 | `academy_paper_get` | `paperNo?`, `paperCode?`, `testingNo?`, `printCase?` | `decodePaperCode` (`#code` -> `paperNo`) + `TestpageSelectExServlet` `getTestExamList` + `RegAppCommandServlet` `actExamofScoreList` + (if `testingNo`) `actTestingResultDetail` | `{paperNo, paperCode, examsetTitle, subTitle, examsetType, testCode, examList[] (full items), scoreList[], attemptDetail?, observedAt}` *(replaces `paper1`/`paper2`, fixes F07!)* |
| 6 | `academy_item_info_get` | `labels: string[]`, `studentKey?`, `studentName?`, `bookLabel?` | `TestPageShowExServlet?p_process=GetLectureList` + pinned item-answer index + (if student given) student textbook section match | `{answers[] (lectureKey, outerLectureKey, answerLiteral, unitName, patName, difficulty, playSeconds), notFoundLabels[], studentSections[]?, observedAt}` *(unknown label -> `notFoundLabels` / `no_data`, fixes F11!)* |
| 7 | `academy_textbook_catalog_get` | `book?`, `unit?`, `schoolLevel?`, `documentKind?`, `query?`, `downloadDocumentRef?` | Local pinned TOC JSON (when `book` given, 0 LMS calls) + **HTML-only** `CourseManageServlet?reqCmd=GaStudyAnswer` (+ optional `storage.studyq.net` PDF save) | `{toc?, schoolLevel?, entries[]?, downloadedPdf?, observedAt}` *(zero `view` selector!)* |
| 8 | `academy_prestudy_get` | `studentKey?`, `studentName?`, `status?: 'all'\|'waiting'\|'completed'`, `prestudyKey?`, `analysisKey?` | Direct `CourseDManageServlet` `GetMyPreStudyList` / `GetUnPreStudyListInfo` / `GetCtPreStudyListInfo` / `GetPreStudyInfo` + **HTML-only** `prestudy_ai_report.jsp` / `TeacherPrestudySummary` | Passing `prestudyKey` or `analysisKey` -> `{detail, aiReport: {scores[], sections[]}, observedAt}`; omitting them -> `{student?, waiting[], completed[], studentPrestudy[] (with teacherKey, analysisKey), summary[], observedAt}` *(zero `reports_pairing` XOR!)* |
| 9 | `academy_dailyrecord_get` | `studentKey?`, `studentName?`, `date?`, `dates?`, `teacherKey?` | **HTML-only:** `DayRecordServlet?p_process=Main` (fixed **F03** handler-climbing parser) + local workflow store `openAttempts[]` | `{records[] ({lessonDate, recordStatus, teacherKey, courseKey, membershipKey, recordKey, fields[], assessmentCodeLabels, authoringHandle, observationHandle}), openAttempts[], otherStudentRowsOmitted, coverage, observedAt}` *(flags `prior_teacher_scope_forbidden` explicitly)* |
| 10 | `academy_dailyrecord_review` | `observationHandle?`, `proposals?`, `context?`, `cismObservationHandle?`, `reconcile?`, `resolution?` | Read-only workflow check (`dailyrecord-workflow.ts`) + optional read-only `DayRecordServlet` reconcile | `{status: 'prepared'\|'held'\|'reconciled', reviewDigest?, rows[], warnings[], blockers[], reconciled[]?}` |
| 11 | `academy_dailyrecord_save` | `reviewDigest`, `instruction`, `observationHandle?`, `proposals?`, `context?` | **Gated write:** `DayRecordServlet` `udt*` + `CourseCommonServlet` `Set*` + `DayRecordServlet` readback | `{status: 'saved'\|'held'\|'uncertain', fields[], readbackObservedAt}` |
| 12 | `academy_cism_get` | `date?`, `month?` | **HTML-only:** `CourseCommonServlet?reqCmd=CismChartMain` (defaults to current week if both omitted; never forbids extra param) | `{mode: 'week'\|'month', weekReport?, monthReports?, emptyFieldCount?, observedAt}` |
| 13 | `academy_cism_weekly_review` | `date`, `expectedReportSha256`, `request`, `changes[]` | Read-only CISM check | `{status: 'reviewed', reviewDigest, changes[]}` |
| 14 | `academy_cism_weekly_save` | `date`, `expectedReportSha256`, `request`, `changes[]`, `reviewDigest` | **Gated write:** `CourseCommonServlet` `SetCism*` + readback | `{status: 'persisted', report}` |
| 15 | `academy_attendance_get` | `date?`, `startDate?`, `endDate?`, `groupKey?` | **HTML-only:** `AttendanceServlet?p_process=Main` | `{rows[] (date, courseName, classType, attendance, memo), groups[] (groupKey, groupName), students[], coverage, observedAt}` *(groupKey optional; returns `groups[]`, fixes F12!)* |
| 16 | `academy_book_report_pdf_get` | `studentKey?`, `studentName?`, `bookLabel?`, `courseKey?`, `bookNo?`, `outputPath?` | `bookKeyResolver` (§5.1) + `TextBookManageServlet?reqCmd=getCourseBookReport` -> PC `StudyQReport.exe` | `{status: 'rendered', outputPath, sha256, pages, pcCleanup, escapedCharacters, resolvedKeys: {studentKey, courseKey, bookNo}, bindingSource, bookTitle, period}` *(dedicated 6-param zero-XOR Book Report tool!)* |
| 17 | `academy_official_report_pdf_get` | `reportType: 'cism'\|'diag'\|'new_diag'\|'formative'\|'ganga'\|'na_score'\|'smart_book'`, `studentKey?`, `studentName?`, `testingNo?`, `classNo?` (default `'0'`), `bookCode?`, `paperNo?`, `applyCode?`, `date?`, `outputPath?` | `ReportViewServlet` / `CismChartMain` -> PC `StudyQReport.exe` | `{status: 'rendered', outputPath, sha256, pages, pcCleanup, escapedCharacters}` *(no nested `params` XOR, no `forbids` traps, actionable `invalid_input` naming missing keys)* |
| 18 | `academy_paper_print_pdf_get` | `paperNo?`, `printCase?`, `testingNo?`, `studentKey?`, `studentName?`, `outputPath?` | `getTestExamList` / `getStudyResultSingleTestingSingleUser` -> PC `StudyQPdfManager.exe` + `ETestMaker.exe` | `{status: 'rendered', pdfs[] ({outputPath, sha256, pageCount})}` *(infers paper vs score cleanly; no `source` XOR or `forbids`)* |
| 19 | `academy_clinic_paper_review` | `studentKey?`, `studentName?`, `courseKey?`, `bookNo?`, `testingNos?`, `sourceTestingNo?`, `clinicMode?`, `createSimilar?`, `similarCount?`, `createAdvance?`, `advanceCount?`, `patList?` | Read-only `getWrongAnswerNoteResult` / `getStudyResultSingleTestingSingleUser` / `getTextBookMain` / `TestPageListGrpServlet` wire hash | `{status: 'reviewed'\|'persisted', reviewToken, change, postedParameters, testingSources[]}` *(no `kind` XOR; infers book-incorrect vs clinic from `courseKey+bookNo` vs `sourceTestingNo`)* |
| 20 | `academy_clinic_paper_save` | `reviewToken`, `userApproved: true`, `change`, `printPdf?: boolean` | **Gated write:** `TestpageSelectExServlet` (`create:1`) + readback + optional PC PDF | `{status: 'saved'\|'unverified', paperKeys[], printListSha256, pdf?}` |
| 21 | `academy_exam_paper_review` | `testName`, `testgubunNo`, `targets[]`, `start`, `end`, `testingMinutes`, `courseNo?`, `sourcePaperNo?`, `items?` | Read-only `TestpageSelectExServlet` / `DiagnostManageServlet` / `TestPageRegServlet` (`CheckMunhang`, `AutoModify`) / `TestHangServlet` (`Validate`) | `{status: 'reviewed'\|'persisted'\|'partially_persisted', reviewToken, change, preview}` *(zero `family` XOR — infers `da` from `courseNo`, `fa` from `sourcePaperNo`/`items`; F10 locator fixed)* |
| 22 | `academy_exam_paper_save` | `reviewToken`, `userApproved: true`, `change` | **Gated write:** `TestPageRegServlet` (`Auto`, `Save`), `TestpageSelectServlet` (`SaveMunhang`), `TestHangServlet` (`Save`) + readback | `{status: 'saved'\|'unverified', testno}` |

*(Note: table numbering intentionally spans 22 distinct tools: #1–#17 + `academy_paper_print_pdf_get`, `academy_clinic_paper_review`, `academy_clinic_paper_save`, `academy_exam_paper_review`, `academy_exam_paper_save` = **22 tools**, `~16.8 KB` compact JSON.)*

### 3.3 Legacy Tools / Scrapers Deleted vs Retained HTML-Only (RE Evidence)
- **Deleted Legacy Tools & Scrapers (13 items):**
  1. `academy_runtime_inspect` (4-view multiplexer, F08/F09) -> replaced by 0-arg `academy_runtime_identity`.
  2. `academy_student_resolve` -> subsumed into direct `academy_student_get`.
  3. `academy_dailytest_history` (`DtResultSearch` HTML + `includeHeaders` XOR, F05/F06) -> replaced by direct `academy_assessment_results_get`.
  4. `academy_paper_inspect` (`paper1`/`paper2` pool scraper, F07) -> replaced by direct `academy_paper_get`.
  5. `academy_textbook_section_results_get` (`getTextBookProgress` HTML dependency, F14) -> replaced by direct `academy_textbook_results_get`.
  6. `academy_clinic_paper_status_get` -> subsumed losslessly into `academy_textbook_results_get`.
  7. `academy_item_lookup` (`include` XOR, F11) -> replaced by `academy_item_info_get`.
  8. `academy_textbook_toc_get` (`view` 3-way split) -> unified with `academy_textbook_catalog_get` (zero `view` selector).
  9. `academy_prestudy_get` (`WebUnPreStudy`/`WebCtPreStudy` HTML + `reports_pairing` XOR) -> rebuilt directly over `GetMyPreStudyList`/`GetPreStudyInfo` + HTML AI report.
  10. `academy_lms_schedule_get` (13-prop 4-view multiplexer, F12/F15): `study_schedule` **deleted** (replaced by `academy_student_get`), `da|fa|na` `test_results` **deleted** (replaced by `academy_assessment_results_get`), `new_diag` folded into `academy_assessment_results_get`, `attendance` extracted to `academy_attendance_get`.
  11. `academy_student_history_get` (12-prop 4-view multiplexer + F01 `MobileRedirectServlet`) -> split cleanly into `academy_student_get`, `academy_assessment_results_get`, `academy_prestudy_get`, `academy_dailyrecord_get`.
  12. `academy_dailyrecord_get` `intake`/`status`/`reconcile` views -> `openAttempts[]` inline on `dailyrecord_get`, `reconcile`/`resolution` on `dailyrecord_review`, zero-arg `observationHandle` issued automatically on `dailyrecord_get`.
  13. `paper1`, `paper2`, and `saved` endpoints in `endpoints.json` + `CourseStudyManager` from MCP surface -> retired (`paperScopes` / `--paper-admit` friction eliminated).

- **Unavoidable HTML-Only Read Endpoints (Documented with RE Evidence from `phase1-apk-re.md` & `phase1-web-servlets.md`):**
  1. **`DayRecordServlet?p_process=Main`** (`academy_dailyrecord_get`): All 70 `(servlet, reqCmd)` pairs in `Gang-A_WIFI.apk` contain zero `DayRecord` text/assessment endpoints (`CourseScheduleServlet?reqCmd=SelSglRecord` returns single-occurrence XML metadata only). Fixed with the nested-table handler-climbing parser (`onAttn`, `onFoPrg`, `onFoHw`, `onFoMm`, `setDailyTest`, `openHomeWorkRate`) from `dayRecordReadProtocol.ts` (**F03**).
  2. **`CourseCommonServlet?reqCmd=CismChartMain`** (`academy_cism_get`, `academy_official_report_pdf_get` `cism`): `makeCISMJSonData` builds `block1..block6` from rendered HTML DOM elements (`#i_1..#m_2`, `div[id^=root]`); no JSON endpoint exists.
  3. **`AttendanceServlet?p_process=Main`** (`academy_attendance_get`): Monthly `table.content-table.thin`; APK `GetTodayClassStudentList`/`GetStudentClassStatusList` cover today's queue only.
  4. **`/app-ui/solution_common/prestudy/prestudy_ai_report.jsp`** & **`CourseManageServlet?reqCmd=TeacherPrestudySummary`** (`academy_prestudy_get`): `GetPreStudyInfo` supplies `analysis_key` and `score` directly, while AI narrative cards (`scores[]`, `sections[]`) and `별점` are server-rendered HTML only.
  5. **`CourseManageServlet?reqCmd=GaStudyAnswer`** (`academy_textbook_catalog_get`): HTML table of `https://storage.studyq.net/data/answer/...` PDF links.
  6. **`DiagnostManageServlet?reqCmd=TestResultList`** (`academy_assessment_results_get` `testType: 'new_diag'`): HTML embedding `EXTERN_DIALOG.testResultList` with applicant `applyCode`; no JSON/APK equivalent exists.

---

## 4. Explicit Refusal, Partial-Result UX Contract & F01–F16 Resolution

### 4.1 Structured Refusal & Partial-Coverage Contract (User R3-A1)
Every tool refusal or partial answer returns structured diagnostics instead of hiding omissions or mislabeling drift as `policy_denial` (fixing **F02**):

```typescript
export type CauseClass =
  | 'system_error'      // auth failure, lock busy, network/PC unreachable, unexpected HTTP 5xx
  | 'parser_drift'      // HTML/JSON structure or envelope mismatch (replaces mislabeled policy_denial!)
  | 'permission_block'  // LMS cross-teacher block (prior_teacher_scope_forbidden) or gated write hold
  | 'no_data'           // valid query, zero matching rows / unknown item label (F11) / uncached archived bookNo
  | 'invalid_input';    // caller schema/type error (preserving numeric array index, F13!)

export interface StructuredFailure {
  status: 'unavailable' | 'refused';
  causeClass: CauseClass;
  reasonCode: string;
  checked: string[];
  nextAction: string;
  evidenceLocator?: string;
  automaticRetryAllowed: false;
}
```

Every partial read MUST carry:
```typescript
export interface CoverageNotice {
  complete: boolean;
  basis: string;
  omitted?: string[];
}
```

### 4.2 F01–F16 Complete Resolution Matrix
- **F01/F02:** Direct servlets `RegAppCommandServlet`/`CourseDManageServlet` (`200 text/x-json`), XML roster gate removed, unified `CauseClass` (`parser_drift` vs `permission_block` vs `no_data` vs `system_error` vs `invalid_input`).
- **F03:** Handler-climbing parser (`onAttn`/`onFoPrg`/`onFoHw`/`onFoMm`/`setDailyTest`/`openHomeWorkRate`) in `academy_dailyrecord_get`.
- **F04:** Prior `teacherKey`/`teacherName` returned directly by `academy_student_get` (`GetMyCourseList`), `academy_assessment_results_get` (`appTestingList`), and `academy_prestudy_get` (`GetMyPreStudyList`).
- **F05/F06/F15:** `academy_dailytest_history` & `test_results` HTML deleted; replaced by direct `academy_assessment_results_get` (`getStudentExamResult` + `appTestingList` + `actTestingSearchList`).
- **F07:** `paper1`/`paper2` deleted; replaced by direct `academy_paper_get` (`decodePaperCode` -> `getTestExamList`).
- **F08/F09:** `academy_runtime_inspect` deleted; replaced by 0-arg `academy_runtime_identity`.
- **F10:** `examPaperWrite.ts` error locator fixed.
- **F11:** `academy_item_info_get` returns `notFoundLabels[]` / `no_data`.
- **F12:** `study_schedule` deleted (`academy_student_get` replaces it); `academy_attendance_get` makes `groupKey` optional and returns `groups[]`.
- **F13:** `tool-audit.ts` preserves integer AJV array indices.
- **F14/F16:** Dedicated 6-param `academy_book_report_pdf_get` + bridge-side `edu-academy-memory` reader + `uid 10000` `book-keys-cache.json` + pre-U5 `book_no` RE probe (§5.1).

---

## 5. Universal Book Report (Active & Completed) & Google Drive Upload Design

### 5.1 Key Resolution Pipeline & `uid 10000` Permission Fix (`bookKeyResolver`)
**Verified Facts & Permission Constraints (Host-Verified):**
1. `GetMyCourseList`, `GetMyCourseUnitList`, `getUserWorkBookList`, and `StudyCourse` return `course_key` and alphanumeric `book_code` — **none of them return numeric `book_no`** (e.g., `2558`), which `TextBookManageServlet?reqCmd=getCourseBookReport` requires alongside `course_key` and `student_pri_no`.
2. `dailyrecord-server.mjs` executes as `uid 10000` (`native-endpoint-v2.py:74`), while `/var/lib/academy-read` is `drwx------ root:root` and `/var/lib/academy-read/store.sqlite` is `-rw------- root:root`. Therefore `uid 10000` **cannot** read or write `/var/lib/academy-read/store.sqlite` (`EACCES`), AND `direct-key-lookup.md` R7 requires `edu-academy-memory` access to stay read-only.

**Pre-U5 Read-Only Probe Gate (`book_no` Discovery for Never-Cached Completed Books):**
Before implementing U5 (`src/book-key-resolver.ts`), run one serialized non-lesson read-only probe checking curriculum-level `course_key <-> book_no` sources identified in `academy-platform` (`TestPageShowServlet?p_process=CategoryList` / `GetExamList` `academyHttpClient.ts:1205`, `TestPageRegServlet` `examPaperWrite.ts:307`, `CourseDManageServlet?reqCmd=GetCourseDetailInfo` / `GetCourseList`, `CourseManageServlet?reqCmd=CourseStudyManager`, and `TextBookManageServlet` params) to verify whether any LMS endpoint maps `course_key` -> `book_no` for already-completed books absent from `getTextBookProgress` and `edu-academy-memory`.

**4-Layer Runtime Key Resolution (`src/book-key-resolver.ts` + `neutral-server.ts`):**
1. **Explicit Keys:** If caller supplies `(courseKey, bookNo)` with `studentKey` or `studentName`, verify directly via `getCourseBookReport`.
2. **Live Active Books (`getTextBookProgress`) + Owner `uid 10000` Auto-Cache:** `getTextBookProgress` extracts `(courseKey, bookNo, bookLabel)` from active rows (`createBookIncorrectPapers` / `callReport`). Every observed tuple is automatically cached by `uid 10000` into `/opt/data/profiles/dc-gang-a-dev/artifacts/book-keys-cache.json` (`0700` dir, `0600` regular file, `O_NOFOLLOW`, `nlink===1`) so any book ever observed active remains permanently resolvable after completion.
3. **Bridge-Side Read-Only `edu-academy-memory` Resolution (Fixes `EACCES`):** `neutral-server.ts` (running as `root`) invokes `EduAcademyMemoryBindingReader` (`roster`, `show student`, `due` — read-only!) when configured and forwards resolved `{courseKey, bookNo, bookLabel}[]` bindings as `preResolvedBindings` in the upstream call to `dailyrecord-server.mjs` (`uid 10000`). `uid 10000` never opens `root:root 0600` SQLite directly!
4. **LMS Archived Course Match (`GetMyCourseList`) + Pre-U5 Discovered `book_no` Source:** Match `bookLabel` against `GetMyCourseList.course_list[]` (active & completed courses) joined with `book-keys-cache.json`, `preResolvedBindings`, and any curriculum-level `book_no` mapping confirmed by the pre-U5 probe. If `courseKey` is found in `GetMyCourseList` (`course_status != 1`) but `bookNo` is absent from every checked source, fail explicitly with `[causeClass: "no_data", reasonCode: "archived_book_no_unrecorded", checked: ["GetMyCourseList", "getTextBookProgress", "book-keys-cache", "edu-academy-memory"], nextAction: "Supply bookNo alongside courseKey or verify textbook number in LMS"]` — **never** guessing `bunit_key` or `book_code` as `book_no`.

### 5.2 Google Drive Upload Path (Claude + AGY Parity, AGY `HOME` Fix & User Prerequisite)
**Verified Host State:**
- Windows PC (`<pc-user>@<pc-tailscale-ip>`) has only `C:\` (`OneDrive.Sync.Service.exe`), no Google Drive for Desktop (`G:\`), no `rclone`, no `gdrive`.
- VPS `/usr/bin/rclone` exists, and `/root/.config/rclone/rclone.conf` (`0600 root:root`) currently has ONLY `[gdrive-backup]` (`scope = drive.file`). Under AGY (`HOME=/root/.agy-accounts/b`), plain `rclone` fails looking for `/root/.agy-accounts/b/.config/rclone/rclone.conf`.

**Target Architecture (Code Deliverable vs User-Bound Prerequisite):**
1. **U5 Code Deliverable (`scripts/academy-gdrive-upload.ts` -> `/usr/local/bin/academy-gdrive-upload`):**
   - Explicitly pins `--config /root/.config/rclone/rclone.conf` (overridable via `--config` / `RCLONE_CONFIG` for unit tests with fake `rclone`) and remote `[gdrive-academy]`, so **Claude Code and AGY resolve the exact same config regardless of `HOME`**.
   - Guardrails: accepts only PDFs under `/opt/data/profiles/dc-gang-a-dev/artifacts/{official-reports,print-pdfs}/` (or `/tmp/` merged PDFs from those roots); targets only the teacher's folders (`<configured-drive-folder-id>` = `book_report` for `01-학원/01-리포트/01-교재 학습` / `course_book`; `<configured-drive-folder-id>` = `cism`, both read from `/root/.config/academy-mcp/gdrive-folders.json`, a regular `0600` file, refused as `gdrive_folders_config_missing|insecure|invalid`; `04-학생별/<학생>/<YYYY-MM-DD>` for student papers); `--config`, `RCLONE_CONFIG` and `--folders-config` are refused outside `ACADEMY_GDRIVE_UPLOAD_TEST=1`; canonical Book Report filename `교재 학습 리포트 <학생이름> <교재명> <기간> (<버전/날짜>).pdf`.
   - Runs `rclone copyto` with `--drive-root-folder-id <folderId>`, then `rclone lsjson` readback verifying `Size === localByteLength`, returning `{status: "uploaded", driveFileId, fileName, folderId, bytes, sha256}`.
   - `academy_book_report_pdf_get` and `academy_official_report_pdf_get` stay upload-free (`pc-executor.md` R16); the calling agent invokes `academy-gdrive-upload` after PDF generation.
2. **Single One-Time User-Bound Prerequisite:**
   - Before live AGY Drive upload can run, the teacher performs one interactive `rclone config` OAuth authorization for `[gdrive-academy]` (`type = drive`, `scope = drive`) on the teacher's Google account into `/root/.config/rclone/rclone.conf` (`0600`).
   - Until that one-time OAuth completes, Claude Code continues using its hosted `claude.ai Google Drive` MCP fallback (`googledrive`), while U5 tests verify `academy-gdrive-upload` offline against a fake `rclone` binary.

---

## 6. Eval-Replay Upgrade Plan (Claude Sonnet/Haiku + AGY Hydrogen)

1. **Obey API-Key Hold (`act-rq-4b37dd6d189151cde8d7422c8355a215`):** `eval-run.ts` continues stripping `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDECODE` and running Claude Sonnet/Haiku via `/root/.claude`.
2. **Update `eval-record.ts` & `eval-replay-server.ts`:** Update `recordedTools` to the **11 recordable read-only tools** on the 22-tool surface (tools #1–#9, #12, #15, excluding `downloadDocumentRef` PDF writes on #7, all 4 `*_review`, all 4 `*_save`, and all 3 PC PDF tools), simplify `defaultMembers` to flat defaults only (`includeUnits: false`, `status: 'all'`, `testType: 'all'`, `schoolLevel: 'middle'`, `documentKind: 'all'`), and update `guessed_key` / `repeated_kind_read`.
3. **Add AGY Hydrogen (`gemini-4-hydrogen-*`) Runner:** Extend `--model` with `hydrogen` (effort default `medium`, account `/root/.agy-template` from `policy.json`), launching `agy --print --input-format stream-json --output-format stream-json` inside `unshare --mount` with disposable `HOME`, `$HOME/.gemini/config/mcp_config.json` pointing ONLY to `eval-replay-server.ts`, `$HOME/.gemini/config/skills/` containing the release's skills, `tmpfs` masks over `/etc/education-platform`, `/root/.ssh`, `/opt/data/academy-pc`, `/root/.local/share/academy-owner`, and `PATH` stand-ins (`ap`, `edu`, `edu-academy-memory`, `academy-gdrive-upload` mock).

---

## 7. Wave 3 Implementation Units (8 Lean PRs) + Stage 4 Delivery Separation

All builds/checks run on local PC (`tailscale ssh apcheck@ap-checks`, 22 cores, 14.6 GB free RAM).

### Stage 3 Implementation Units (Code & Spec PRs to `academy-platform` `main`)
| Unit | Scope | Exact File Ownership (Non-Overlapping) | Depends On | Check Command (`apcheck@ap-checks`) |
|---|---|---|---|---|
| **U1: `rebuild-direct-transport`** | Direct servlets (`RegAppCommandServlet`, `CourseDManageServlet`, `TestpageSelectExServlet`, `TextBookManageServlet`, `ObjectSelectServlet`), `text/x-json` + envelopes, JS-redirect/0B stale-session checks, `AcademyHttpClient.hydrateSession`, `0600` `O_NOFOLLOW` `lms-session.json` (read/`*_review` only; writes always fresh `authenticate()`), updated `direct-reads-allowlist.json` & `lmsRouteRegistry.ts`. | `apps/academy/dc-gang-a/src/lms/{academyHttpClient.ts,lmsRouteRegistry.ts}`, `modules/academy-workbench/tools/academy-mcp/src/direct-reads.ts`, `release/direct-reads-allowlist.json`, `tests/direct-reads.test.ts` | — | `bun test tests/direct-reads.test.ts` |
| **U2: `rebuild-refusal-and-audit`** | Unified `[causeClass, checked, nextAction]` + `CoverageNotice` (`F02`), `tool-audit.ts` numeric array index fix (`F13`), `examPaperWrite.ts` locator fix (`F10`), s5 removal of XML roster gate & arbitrary field stripping (keeping `write_forbidden` & `i6`). | `modules/academy-workbench/tools/academy-mcp/src/{read-failure.ts,tool-audit.ts}`, `apps/academy/dc-gang-a/src/lms/examPaperWrite.ts`, `tests/{read-failure,tool-audit}.test.ts` | U1 | `bun test tests/read-failure.test.ts tests/tool-audit.test.ts` + `./check` `i6` |
| **U3a: `rebuild-entity-reads-direct`** | Direct-API core entity read adapters: `student_get`, `textbook_results_get`, `assessment_results_get` (`da/fa/na/dt` + `new_diag` bridge), `paper_get` (`F07`), `item_info_get` (`F11`). | `apps/academy/dc-gang-a/src/lms/{studentHistoryRead.ts,paperPrintRead.ts}`, `modules/academy-workbench/tools/academy-mcp/src/entity-read-tools.ts`, `tests/{entity-reads,student-history}.test.ts` | U1, U2 | `bun test tests/entity-reads.test.ts tests/student-history.test.ts` |
| **U3b: `rebuild-entity-reads-html`** | `prestudy_get` (direct `GetMyPreStudyList`/`GetPreStudyInfo` + AI HTML), F03 `DayRecord` handler-climbing parser + inline `openAttempts[]`, `attendance_get` (`F12`), `cism_get`, `textbook_catalog_get` (merged TOC + `GaStudyAnswer`). | `apps/academy/dc-gang-a/src/lms/{lmsScheduleRead.ts,prestudyRead.ts,dayRecordReadProtocol.ts}`, `modules/academy-workbench/tools/academy-mcp/src/{html-read-tools.ts,dailyrecord-read.ts}`, `tests/lms-reads.test.ts` | U1, U2 | `bun test tests/lms-reads.test.ts` |
| **U4: `rebuild-surface-and-installer`** | Wire 22-tool surface (`surface.json` `<= 30 KB`, zero XOR); retire legacy tools (`dailytest-header-route.ts`, old multiplexers, `paper1`/`paper2`/`saved`); simplify `clinic_paper_review` & `exam_paper_review`; update `install/{registry_surface_install.py,loop_install.py,composition_entries.ts}` + `src/{runtime-release.ts,surface-listing.ts}` so full-surface install & rollback drop retired tools/endpoints cleanly. | `modules/academy-workbench/tools/academy-mcp/src/{consolidated-tools.ts,neutral-server.ts,dailyrecord-server.ts,native-dailyrecord-backend.ts,clinic-write-tools.ts,exam-write-tools.ts,runtime-release.ts,surface-listing.ts}`, `install/{registry_surface_install.py,loop_install.py,composition_entries.ts}`, `scripts/build-surface.ts`, `release/surface.json`, `tests/tool-surface.test.ts` | U3a, U3b | `bun scripts/build-surface.ts && bun test tests/tool-surface.test.ts` + `./check typescript` |
| **U5: `rebuild-book-report-and-drive`** | *(Pre-gate: run 1 non-lesson probe for historical `book_no` sources.)* Implement `src/book-key-resolver.ts` (bridge-side `edu-academy-memory` read + `uid 10000` `0600` `book-keys-cache.json` + `GetMyCourseList`/`getTextBookProgress`), dedicated 6-param `academy_book_report_pdf_get`, flattened `official_report_pdf_get` (`classNo='0'`), `paper_print_pdf_get`, and `scripts/academy-gdrive-upload.ts` (`--config /root/.config/rclone/rclone.conf`, tested with fake `rclone`). | `modules/academy-workbench/tools/academy-mcp/src/{book-key-resolver.ts,official-report-pdf.ts,paper-print-pdf.ts,historical-binding-reader.ts}`, `scripts/academy-gdrive-upload.ts`, `install/endpoint_install.py`, `tests/{official-report-pdf,direct-key-lookup}.test.ts` | U4 | `bun test tests/official-report-pdf.test.ts tests/direct-key-lookup.test.ts` + `scripts/test-academy-mcp-install.sh` |
| **U6: `rebuild-eval-replay-hydrogen`** | Update `eval-record.ts`, `eval-replay-server.ts`, `eval-run.ts` for the 11 recordable read tools & flat defaults; add headless AGY Hydrogen isolated driver obeying API-key hold (`act-rq-4b37dd6d...`). | `modules/academy-workbench/tools/academy-mcp/src/eval-record.ts`, `scripts/{eval-record.ts,eval-replay-server.ts,eval-run.ts}`, `tests/{eval-record,eval-replay,eval-runner}.test.ts` | U4 | `bun test tests/eval-*.test.ts` + full `./check` on `apcheck@ap-checks` |
| **U7: `rebuild-skills-and-manifest`** | Update `content/skills/academy-*/SKILL.md` to the 22 entity tools + Book Report Drive workflow + `[causeClass, checked, nextAction]`; add `content/SHA256SUMS` + `scripts/install-content.sh` for clean host delivery. | `content/skills/academy-*/SKILL.md`, `content/SHA256SUMS`, `scripts/install-content.sh` | U5, U6 | `bun test tests/tool-surface.test.ts` + `scripts/install-content.sh --check` + full `./check` |

### Stage 4: Deliver & Verify (From Merged `main` Commit Only, Outside Lesson Window)
1. **Release Install & Rollback Check:** Run `loop_install.py` + `endpoint_install.py` + `registry_surface_install.py` from merged `main` commit (`--kept` pointer saved for instant rollback), retiring `paper1`/`paper2`/`saved` from `endpoints.json` and readbacking `surfaceSha256` & `tools/list`.
2. **Host Skill Hygiene Delivery:** Run `scripts/install-content.sh` to reinstall `academy-lesson-day` & `academy-prestudy-review` (fixing §6 stale `/home/<legacy-user>/` paths) and remove orphaned `/root/.agents/skills/lead-shell-monitor` + dangling symlinks.
3. **One-Time Teacher Drive OAuth & E2E Live Verify:** After teacher completes one-time `rclone config` `[gdrive-academy]` OAuth, and the host creates `/root/.config/academy-mcp/gdrive-folders.json` (`0600`), verify: (a) warm session reuse `~407 ms`, (b) S1/S2 handover history, (c) active & completed Book Report PC PDF -> `academy-gdrive-upload` -> `<configured-drive-folder-id>` readback, and (d) `>= 28`-task replay suite achieving **0%** routing/arg error on Claude Sonnet, Claude Haiku, and AGY Hydrogen.
