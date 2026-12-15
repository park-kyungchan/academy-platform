> Retired specification (academy-platform 69b783f1, removed from specs/ when the academy-mcp server was retired in PR #313).
> Kept unchanged as the protocol reference that apps/academy/dc-gang-a and tools/edu-ops cite; the MCP tool surface it names no longer exists.

# Read-only LMS reads that stay on HTML, the direct prestudy read, and the retired schedule multiplexer: `academy_attendance_get`, `academy_cism_get`, `academy_textbook_catalog_get`, `academy_prestudy_get`, `academy_dailyrecord_get`

## Purpose

The rebuilt entity surface ([tool-surface.md](tool-surface.md) TS-R1 and TS-R2) replaces the 13-member
`academy_lms_schedule_get` multiplexer and the old `academy_prestudy_get` (`view`, `includeReports`, `reportId` pairing) with
single-purpose tools that have flat optional members, no selector and no rule that refuses a member another mode would use.
This contract fixes the reads of those tools whose source is still HTML, or HTML next to a direct servlet: which page each
reads, what it answers, what it states when it is partial, and what it never sends. The direct-API reads of the same surface
(`academy_student_get`, `academy_assessment_results_get`, `academy_paper_get`, `academy_item_info_get`) are fixed by
[student-history.md](student-history.md) and by LR-R3 below. It is relied on by the lesson-day and prestudy-review skills and
by the units that build and check the reads.

The six HTML-only sources are the evidence of the rebuild (`phase1-web-servlets.md` section 3): `DayRecordServlet` `Main`,
`CourseCommonServlet` `CismChartMain`, `AttendanceServlet` `Main`, `prestudy_ai_report.jsp` with `TeacherPrestudySummary`,
`CourseManageServlet` `GaStudyAnswer`, and `DiagnostManageServlet` `TestResultList`. None has a JSON servlet or an app command.

## Requirements

- LR-R1: The HTML schedule and result routes of the retired multiplexer are not requested by any rebuilt tool. `CourseManageServlet` `UserSearch` and `StudySchedule` (the `study_schedule` view) are replaced by `academy_student_get` (`GetMyCourseList`, `GetStudentClassStatusList`, `GetMyCourseUnitList`), and `TestPageListServlet` `UserBySearchTestResult` (the `da|fa|na` `test_results` view) by `academy_assessment_results_get` (`getStudentExamResult`, `appTestingList`, `actTestingSearchList`). The routes stay classed read in the registry (so the legacy tool, until [tool-surface.md](tool-surface.md) TS-R3 removes it, keeps working) but are absent from the request table of every tool of this contract. Test: `lms_reads_lr1_retired_html_schedule_and_test_results`.
- LR-R2: The single-purpose HTML reads have flat optional members and never refuse a benign extra member.
  - `academy_attendance_get` reads `AttendanceServlet` `Main`. It takes `date`, `startDate` and `endDate` (aliases `fromDate` and `toDate`), and `groupKey`, all optional; a date is `YYYY-MM-DD`, `today` or `yesterday`; a window is at most 31 days; a window over a month end is read as one GET per month and each page is cut to the window. It always answers `groups[]` (`groupKey`, `groupName`, `selected`) next to `rows[]` and `students[]`, and when no `groupKey` is given it states `group_not_specified:page_default_group_only` in `coverage.omissions` (finding F12: the group is chosen after the first call, never required before it). A `date` given with a window is ignored and said. Tests: `lms_reads_lr2_attendance_optional_group`, `lms_reads_lr2_attendance_date_and_range_forms_never_trap`, `lms_reads_lr2_attendance_window_over_a_month_end_is_one_get_per_month`, `lms_reads_lr2_attendance_refuses_bad_windows_before_any_request`, `lms_reads_lr2_attendance_page_drift_and_session_pages_are_structured`.
  - `academy_cism_get` reads `CourseCommonServlet` `CismChartMain` (GET, `tutor_pri_no`, `the_date`). `date` (default today) reads the week of that date and answers `weekReport`; `month` (`YYYY-MM`) reads every Sunday-to-Saturday week that meets the month and answers `monthReports[]`; both given reads the month and says `date_ignored_month_given`. Every field of each page is answered (narratives, class mode, think note, week test), with `emptyFieldCount`; there is no `scope` member. Tests: `lms_reads_lr2_cism_date_or_month_no_scope`, `lms_reads_lr2_cism_wrong_page_or_month_input_is_structured`.
  - `academy_textbook_catalog_get` answers the pinned TOC text of `book` (and `unit`) with 0 requests, and the `CourseManageServlet` `GaStudyAnswer` catalog (`schoolLevel`, default middle; `documentKind`; `query`) when any catalog member is given or no `book` is; both are answered when both are asked. `downloadDocumentRef` saves one PDF observed in the current catalog through the owner side and answers its metadata only (no bytes). A catalog answer holds at most 100 entries and says so when it holds fewer than matched. There is no `view` member. Tests: `lms_reads_lr2_catalog_toc_without_view_selector`, `lms_reads_lr2_catalog_lists_filters_and_merges_with_the_toc_without_a_selector`, `lms_reads_lr2_catalog_download_saves_one_observed_pdf_through_the_owner_port`, `lms_reads_lr2_catalog_page_drift_and_truncation_are_structured`.
- LR-R3: Direct-API paper and item reads replace `paper1` and `paper2` (unit U3a): `academy_paper_get` decodes `#paperCode` or takes `paperNo`, calls `TestpageSelectExServlet` `getTestExamList`, `RegAppCommandServlet` `actExamofScoreList` and, with `testingNo`, `actTestingResultDetail`; `academy_item_info_get` calls `TestPageShowExServlet` `GetLectureList` and answers `notFoundLabels[]` with `causeClass` `no_data` for an unknown label. Tests: `lms_reads_lr3_paper_get_direct_api`, `lms_reads_lr3_item_unknown_label_is_no_data` (of the U3a unit).
- LR-R4: The reads of this contract are bounded, fail closed and send no write request.
  - Every page is fetched through a port that the tool calls only for a route of its own request table `HTML_READ_ROUTES` (`DayRecordServlet` `Main` POST; `AttendanceServlet` `Main`, `CourseCommonServlet` `CismChartMain`, `CourseManageServlet` `GaStudyAnswer` and `TeacherPrestudySummary`, and `prestudy_ai_report.jsp`, each GET), on `https://dc.gang-a.kr` only; any other route, method or origin is refused `write_forbidden` (`permission_block`) before it reaches the port. The direct calls are `ObjectSelectServlet` `getStudentList` and the four prestudy commands of `CourseDManageServlet`. Every route of the table is classed read by the route table of the verification transport. Test: `student_history_sh5_zero_write_forbidden_and_no_secrets`.
  - A login page, a session-error page or a page with a password input refuses with `authentication_required` (`system_error`); a page that lacks the structure the read expects refuses `source_drift`, a page of another teacher, date or month `scope_conflict` (both `parser_drift`); a page over 2 MiB or a list over 1000 rows `source_rejected`. No login is retried inside the call.
  - A video location (`file_path`, a `playVideo` URL) and every cookie and national-id member (`user_jumin`) are dropped from every answer.
  - Every answer states `coverage` (`complete`, `scope`, `omissions[]`, `truncated`) and `observedAt`; every refusal states `status` (`refused` for an input the caller can fix, `unavailable` otherwise), `causeClass`, `reasonCode`, `checked[]`, `nextAction` and `automaticRetryAllowed: false`.
  - An input error (a bad date, key, window or month, a `studentKey` that is not the key of the exact `studentName`, an ambiguous name) is `invalid_input` and is raised before any page request.
  Tests: `tool_surface_r5_prestudy_failures_are_structured_with_a_cause_class`, `lms_reads_lr2_attendance_refuses_bad_windows_before_any_request`.
- LR-R5 [draft]: Colleague `academy_cism_get` read safety. `academy_cism_get` SHALL accept optional `teacherKey` (`tutor_pri_no=teacherKey`). When `teacherKey !== principal.teacherKey`, `parseCismReport` SHALL verify `value('tutor_pri_no') === teacherKey` (refusing principal echo as `cism_scope_conflict`) and return the page's parsed `#teacher_name` as `teacherLabel`; `academy_cism_weekly_review` and `academy_cism_weekly_save` SHALL remain strictly pinned to `principal.teacherKey`.
- LR-R6 [draft]: Read-only `academy_alimtalk_get`. `academy_alimtalk_get` (`studentKey?`, `studentName?`, `startDate?`, `endDate?`) SHALL read `GET /servlet/controller.appui.alimtalk.AlimtalkServlet?p_process=AlimtalkList` (registered in `HTML_READ_ROUTES` and `READ_PAGE_ROUTES`), bounded to `2 MiB` and `1000` rows, returning structured parent notification rows with zero write requests.
- LR-R7 [draft]: `academy_textbook_catalog_get` cross-level `downloadDocumentRef` persistence (`act-rq-d7628641`). When `downloadDocumentRef` is supplied without `schoolLevel`, the tool SHALL scan `['elementary', 'middle', 'high']` until matching `documentRef`; verified `%PDF-` bytes SHALL be persisted atomically (`O_NOFOLLOW`, `0700`/`0600`) to `<owner artifacts>/textbook-pdfs/<sha256-16>-<safe-filename>.pdf` (idempotent on identical SHA-256) and returned with `artifactPath`.

### `academy_prestudy_get` (direct, with the AI report)

`academy_prestudy_get` takes the flat optional members `studentKey`, `studentName`, `status` (`all`, `waiting` or `completed`), `prestudyKey` and `analysisKey`; it has no pairing rule and no member excludes another.

| Members given | Requests | Answer |
| --- | --- | --- |
| `prestudyKey` (with or without others) | `CourseDManageServlet` `GetPreStudyInfo`; then, when the record's `analysis_key` is given and `use_prestudy_ai_report` is on, `GET prestudy_ai_report.jsp?analysis_key=<key>` | `{detail, analysisKey, aiReport:{scores, sections}}`; `detail` keeps every non-credential member the server answers (`analysisKey`, `usePrestudyAiReport`, `score`, `status`, `teacherKey`, `studentKey`, `encodingResult`, ...) |
| `analysisKey` alone | `GET prestudy_ai_report.jsp?analysis_key=<key>` | `{detail:null, analysisKey, aiReport}` |
| a student (`studentKey`, `studentName` or both, verified equal), no record key | `ObjectSelectServlet` `getStudentList` (name only), `GetMyPreStudyList`, and by `status` `GetUnPreStudyListInfo` and `GetCtPreStudyListInfo`, and the `TeacherPrestudySummary` page | `{student, studentPrestudy[], waiting[], completed[], summary[]}`: the teacher lists keep the rows whose `prestudy_key` is one of the student's (or whose `name` is the exact name) |
| nothing | `GetUnPreStudyListInfo`, `GetCtPreStudyListInfo` (by `status`), `TeacherPrestudySummary` | the teacher's own `waiting[]`, `completed[]` and `summary[]` |

A report not generated yet, a record with no `analysis_key` and a summary the page does not give are partial answers (`ai_report_not_ready`, `no_analysis_key`, `summary_needs_studentName`, `summary_unavailable:<code>` in `coverage.omissions`), never a refusal. A different `analysisKey` than the record's is used as given and said. The live parameter values the app sends are `type=0` and `condition=0`. Tests: `student_history_sh3_prestudy_list_reads_direct_servlets_and_keeps_live_fields`, `student_history_sh3_status_filters_the_teacher_lists_and_a_key_alone_needs_no_name`, `student_history_sh3_no_student_answers_the_whole_teacher_lists`, `student_history_sh3_prestudy_key_reads_the_detail_and_the_ai_report_of_its_analysis_key`, `student_history_sh3_analysis_key_alone_reads_the_report_without_a_detail_request`, `student_history_sh3_a_report_not_ready_and_a_disabled_report_are_coverage_not_failures`, `tool_surface_r2_prestudy_has_no_pairing_xor_every_member_combines`.

### `academy_dailyrecord_get` (the nested-table page, F03)

It takes the flat optional members `studentKey`, `studentName`, `date`, `dates` (1 to 14) and `teacherKey`; `date` and `dates` are merged and de-duplicated, none given reads today. For each date it sends `POST DayRecordServlet` `p_process=Main`, `std_ymd=<date>`, `grp_seq=0`, `teacher_pri_no=<teacherKey or the principal>`.

The page nests the report, daily-test and homework-rate controls in inner tables, so the reader starts at the inline handlers and ties each control to the row key the handler carries: `onAttn`, `onFoPrg`, `onFoHw` and `onFoMm` take `(i, course_seq, stu_pri_no, record_seq, cm_seq)`, `setDailyTest` and `openHomeWorkRate` take `(record_seq, cm_seq, count)`. The answer holds, per row of the student, `fields[]` of exactly `attendance`, `progress`, `homework`, `lessonMemo`, `dailyTestAssessment` and `previousHomeworkAssessment`, each `{field, present, value}` (`present: false` when the control is absent, `value: ""` when it is present and empty; `attendance` adds the selected `label`); other students' rows are counted in `otherStudentRowsOmitted` and never returned.

| Per date | `recordStatus` | `causeClass` |
| --- | --- | --- |
| a row of the student | `observed` | none |
| no row, the page is the requested teacher's | `no_record_on_date` | `no_data` |
| another teacher's key was asked and the page names a refusal or answers the logged-in teacher's page | `prior_teacher_scope_forbidden` | `permission_block` |
| the page answers another date, or drifts | `unavailable` | `parser_drift` |

The answer also holds `openAttempts[]` (the open authoring attempts of the workflow store, when the owner side supplies it; otherwise `[]` with `workflow_store_not_configured:openAttempts_unknown` in `coverage.omissions`) and, per row, the `authoringHandle` of the workflow intake when the owner side issues one. Tests: `student_history_sh4_dailyrecord_nested_table_extracts_all_fields`, `student_history_sh4_the_row_key_ties_controls_in_inner_tables_not_the_nearest_td`, `student_history_sh4_a_control_that_is_absent_is_not_present_and_an_empty_one_is_present_and_empty`, `student_history_sh4_multi_date_read_sends_one_request_per_distinct_date_up_to_14`, `student_history_sh4_prior_teacher_handover_reads_that_teachers_page_and_cross_teacher_block_is_explicit`, `student_history_sh4_open_attempts_are_inline_and_an_unconfigured_store_is_said`, `student_history_sh4_a_date_mismatch_or_session_page_is_a_failure_and_a_student_is_required`.

## Interface

### Routes

| Tool | Request |
| --- | --- |
| `academy_attendance_get` | `GET /servlet/controller.cct.tutor.AttendanceServlet?p_process=Main[&ym=<YYYYMM>&sdate=<YYYY-MM>][&grp_seq=<groupKey>]`, once per month of the window |
| `academy_cism_get` | `GET /servlet/controller.cct.common.CourseCommonServlet?reqCmd=CismChartMain&tutor_pri_no=<teacher>&the_date=<date>`, once per week read |
| `academy_textbook_catalog_get` | none for the TOC; `GET /servlet/controller.coursemanage.CourseManageServlet?reqCmd=GaStudyAnswer[&grade=elementary\|high]` for the catalog |
| `academy_prestudy_get` | the table above |
| `academy_dailyrecord_get` | `POST /servlet/controller.cct.tutor.DayRecordServlet`, form `p_process=Main&std_ymd=<YYYYMMDD>&grp_seq=0&teacher_pri_no=<key>`, once per date |

### Limits

| Limit | Value |
| --- | --- |
| One page | 2 MiB |
| Rows of one page | 1000 |
| Window of `academy_attendance_get` | 31 days |
| Dates of `academy_dailyrecord_get` | 14 |
| Entries of one catalog answer | 100 |
| Wait for the account lock | 45 seconds ([../../docs/academy-account-lock.md](../../docs/academy-account-lock.md)) |

### Tests

`modules/academy-workbench/tools/academy-mcp/tests/lms-reads.test.ts`, with synthetic pages of invented values only.

## The legacy views until the surface unit lands

Until the surface unit ([tool-surface.md](tool-surface.md) TS-R3) removes them, the previous multiplexer `academy_lms_schedule_get` (views `attendance`, `study_schedule`, `course_study_manager`, `test_results`) and the previous `academy_prestudy_get` (`view`, `includeReports`, `reportId`) stay installed and keep their previous behaviour and tests (`lms_reads_r1_*` to `lms_reads_r9_*`, `lms_reads_study_schedule_*`, `lms_reads_test_results_*`); their parsers (`parseAttendance`, `parsePrestudyList`, `parsePrestudySummary`, `parsePrestudyReport`) are the ones the new tools reuse. Nothing of this contract changes what they send.

## Not included

- Marking attendance, changing a schedule, saving a DailyRecord or a CISM field, or checking a prestudy video: these are writes ([gated-writes.md](gated-writes.md)).
- The `SmartBookResultSearch` list (the `bookCode` of a SmartBook report is not discovered by these reads) and the `new_diag` result list (`DiagnostManageServlet` `TestResultList`), which `academy_assessment_results_get` reads.
- Coverage beyond the dates, weeks, months and pages named above.