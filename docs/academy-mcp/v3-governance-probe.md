# Academy MCP v3 External LMS Governance & Read-API Probe Report (Zero-PII)

> **Historical status:** The legacy `academy_operations` MCP server referenced below has been retired; its verified LMS governance boundaries and read APIs are carried forward by `edu-ops` (`modules/academy-workbench/tools/edu-ops`). This document is kept as the zero-PII LMS probe evidence record.
> **Captured:** `2026-12-06T06:54:24Z` .. `2026-12-06T06:56:00Z` (outside weekday lesson window, serialized 1-call-at-a-time, `0` LMS writes, `0` student PII, `0` credentials).
> **Evidence Artifacts (host task dir):** `/root/workspace/work/academy-mcp-v2-backlog/probe_v3_governance_out.json`, `/root/workspace/work/academy-mcp-v2-backlog/probe_v3_followup_out.json`, `/root/workspace/work/academy-mcp-v2-backlog/wave0-evidence.json`.

## 1. Cross-Teacher & Branch Governance Boundaries

| Servlet & Operation | Parameterization | Observed HTTP / Latency | Server Decision | v3 Contract Mapping |
| --- | --- | --- | --- | --- |
| `RegAppCommandServlet` `getStudentList` | `pri_no=<colleague>, search_type=0` | `200`, `413-440 ms`, `16`/`21` rows | **LMS ALLOWED** | Expose `teacherKey?` on `academy_student_get` |
| `RegAppCommandServlet` `getStudentList` | `search_type=1\|2` | `200`, `400-412 ms`, `136` rows | **LMS ALLOWED** | Expose `branchWide?` on `academy_student_get`; off-roster `studentKey` resolution |
| `CourseDManageServlet` `GetUnPreStudyListInfo` | `teacher_pri_no=<colleague>` | `200`, `447 ms`, `4` rows | **LMS ALLOWED** | Expose `teacherKey?` on `academy_prestudy_get` |
| `CourseDManageServlet` `GetCtPreStudyListInfo` | `teacher_pri_no=<colleague>` | `200`, `382 ms`, `22` rows | **LMS ALLOWED** | Expose `teacherKey?` on `academy_prestudy_get` |
| `CourseCommonServlet` `CismChartMain` | `tutor_pri_no=<colleague>` | `200`, `1,580 ms`, `56,920 B`, `echoedColleague: true` | **LMS ALLOWED** | Expose `teacherKey?` on `academy_cism_get` (reads `#teacher_name`; writes stay principal-only) |
| `RegAppCommandServlet` `getStudentExamResult` | `teacher_pri_no=<colleague>, ass_no_list=1000,1001,1002,1005` | `200`, `474 ms`, `119` rows | **LMS ALLOWED** | Expose `teacherKey?` and unify `ass_no="1005"` (`DT/ZT`) on `academy_assessment_results_get` |
| `DayRecordServlet` `Main` | `teacher_pri_no=<colleague>` | `200`, `700-732 ms`, `echoedPrincipal: true`, `echoedRequestedPrior: false` | **LMS DENIED** | Genuine `permission_block` (`prior_teacher_scope_forbidden`) |

## 2. P1 Root-Cause & Read-API Confirmations

| Endpoint / Probe | Observed Result | v3 Status |
| --- | --- | --- |
| `TestpageSelectExServlet` `getWrongAnswerNoteResult` | Number arrays -> `result: "fail"` (`180 B`); String arrays -> `result: "ok"` (`28` rows, `5,740 B`, `401-681 ms`) | **CONFIRMED** (P1-1 fix) |
| `TestpageSelectExServlet` `getStudyResultMultiTestingMultiUser` | `score.create=1`, others `0`: 3 sections in `496.6 ms` (`13,241 B`, `printListLen: 3`) vs 1 section `468.3 ms`. Note: `print_list[]` omits `testing_no` (22 keys including `examset_title`). | **CONFIRMED** (chunked `<= 10` with count+title correlation + per-section fallback) |
| `CourseDManageServlet` `GetPreStudyInfo` (expired video) | `encoding_result: "EXPIRED"`, `result: "FAIL"`, full metadata + `analysis_key` + `use_prestudy_ai_report: "yes"`; `prestudy_ai_report.jsp` HTTP `200` (`88,136 B`, `hasCards: true`). `GetMyPreStudyList` `type="2"` returns all. | **CONFIRMED** (P1-2 fix) |
| `TextBookManageServlet` `getCourseBookReport` | HTTP `200` (`7,577 B`, `2,136 ms`): `block1..block12` + `bunit_list` (`block1[0]` keys `"1".."5"`, no key echoes). Ghidra `StudyQReport.exe` (`FUN_00408920:305-317`) skips `block6`/`block7`/`block8` in PDF. | **CONFIRMED** (P1-3 JSON decoding) |
| `RegAppCommandServlet` `appTestingAnswerInfo` | HTTP `200`, `385.9 ms`, `1,856 B`, `result: "OK"`: `answer_1..3`, `user_answer1..3`, `answer_result_exp`, `q_code`, `q_difficulty`. | **CONFIRMED** (`includeAnswers` on `academy_assessment_results_get`) |
| `AlimtalkServlet` `AlimtalkList` | HTTP `200`, `862.2 ms`, `58,633 B`, `hasTable: true`, `forbiddenMarker: false`. | **CONFIRMED** (`academy_alimtalk_get`) |
| `CourseDManageServlet` `GetClinicResult` | HTTP `200`, `0 B`, `result: null`, `schema: {}`. | **UNCONFIRMED — DEFERRED** (`direct-reads.md` R4) |
| `CourseManageServlet` `TestListView` | Not probed in Wave 0. | **UNCONFIRMED — DEFERRED** (`direct-reads.md` R4) |
