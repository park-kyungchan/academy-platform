# Direct-API student history entities: `academy_student_get`, `academy_assessment_results_get`, `academy_prestudy_get`, `academy_dailyrecord_get`

## Purpose

When a teacher receives a handed-over student, the lesson tools must show the prior teachers, the active and completed courses,
the prior-class assessments, the pre-study history and the historical `DailyRecord` entries. This contract replaces the multiplexed
`academy_student_history_get` (four `view`s behind a `MobileRedirectServlet` roster pre-gate that the web session never passes, F01) by
four single-purpose entity reads over verified direct servlets (`direct-reads.md` DR-R1..DR-R6). It is relied on by the lesson-day skill
for handed-over students and by the units that build, wire and check the tools. The 22-tool surface wiring is `tool-surface.md`
(TS-R1..TS-R7); this page fixes what each entity read sends and answers. The adapters of the first two live in
`modules/academy-workbench/tools/academy-mcp/src/entity-read-tools.ts`; `academy_prestudy_get` and `academy_dailyrecord_get` are
specified here and built with the HTML reads (`lms-reads.md`).

## Requirements

- SH-R1: Direct-API course and teacher attribution. `academy_student_get` takes optional `studentKey`, `studentName`, `courseKey`, `includeUnits` (a student given as either selector or both, verified equal). With no student it answers `students[]` (the teacher's full roster, `RegAppCommandServlet` `getStudentList`), `totalCount` and `todayClass[]` (`GetTodayClassStudentList`). With a student it `POST`s `CourseDManageServlet` `GetMyCourseList`, `GetStudentClassStatusList`, `RegAppCommandServlet` `getUserWorkBookList` and, when `includeUnits` or `courseKey` is given, `GetMyCourseUnitList` + `getCourseLastInfo` per course (at most 8 courses; the rest is named in `coverage.omissions`). It answers every active and completed course (`courseKey`, `userCourseKey`, `courseName`, `courseStatus`, `teacherKey`, `teacherName`, `gradeNo`, `registDatetime`, `isLoggedInTeacher`), `teachers[]`, `priorTeachers[]`, `workbooks[]`, `classStatus[]`, `courseUnits[]` when read and the student's `todayClass[]`. A student name resolves by exact match on the roster, else `ObjectSelectServlet` `getStudentList`; several matches or a key/name conflict refuse as `invalid_input`, none as `no_data`. No request goes through `MobileRedirectServlet` and no roster membership gate precedes a read: an off-roster key is read and marked `onRoster:false` (F01, F04). Test: `student_history_sh1_courses_and_prior_teachers_direct`.
- SH-R2: Direct-API assessment history and unified `new_diag`. `academy_assessment_results_get` takes optional `studentKey`, `studentName`, `startDate`, `endDate` (default the last 90 days; `YYYY-MM-DD`, `today`, `yesterday`), `testType` (`all`, `da`, `fa`, `na`, `dailytest`, `new_diag`), `sortDate`, and `testingNo` with `paperNo`. It `POST`s `getStudentExamResult` (`ass_no_list` of DA 1000, FA 1001, NA 1002, over `startDate`..`endDate`), `appTestingList` (`teacher_name`, `cls_name`, `ass_name`, which also carries the Daily Test rows) and `actTestingSearchList` (`pri_no` = the logged-in teacher key, DR-R3), and, with `testingNo` + `paperNo`, `actTestingResultDetail`. Rows of one `(testingNo, paperNo)` are merged with the sources named in `sources[]` and `score` kept. There is no `'11'..'16'` period selector and no page-1 cap (F05, F06, F15). `appTestingList` is read once with `date=startDate` (it has no paging argument: `reqCmd`, `pri_no`, `date`); its rows are kept only when their `date` lies in `startDate`..`endDate`, and `testType: 'dailytest'` keeps only the rows that are not DA, FA or NA (`ass_no` 1000, 1001, 1002) and whose `ass_name` names a daily test (the whole word `daily` or `DT`, or 데일리). The read is `coverage.complete: true` when nothing is cut: an omission names only a row without a readable date (kept unfiltered) or an answer that says more rows exist (`total`, `total_count`, `has_more`, `next_page`); no notice is added to every call. A prior teacher's DailyRecord page (`teacherKey` given, not the logged-in teacher) that names no teacher is `parser_drift` (`source_drift`), never `observed` under that teacher and never `prior_teacher_scope_forbidden`. Tests: `u8_mj4_dailytest_rows_are_the_period_only_and_a_complete_read_says_complete`, `u8_mj3_a_prior_teacher_page_without_a_teacher_key_is_parser_drift_never_observed_and_never_a_permission_block`, `u8_mj3_student_history_parse_of_a_prior_teacher_page_without_a_teacher_is_source_drift`. `testType: 'new_diag'` reads `DiagnostManageServlet` `TestResultList` (`EXTERN_DIALOG.testResultList`) through the injected HTML reader and answers `system_error` `new_diag_reader_unavailable` when none is wired; with `testType: 'all'` a failing `new_diag` read is named in `coverage.omissions`. Test: `student_history_sh2_assessments_full_range_and_new_diag`.
- SH-R3: Direct-API pre-study and AI report unified read. `academy_prestudy_get` queries `CourseDManageServlet` `GetMyPreStudyList`, `GetUnPreStudyListInfo`, `GetCtPreStudyListInfo` and `GetPreStudyInfo` (`teacherKey`, `analysisKey`, `score`, `encodingResult`), and, when `prestudyKey` or `analysisKey` is supplied, also reads `prestudy_ai_report.jsp?analysis_key=...`. Test: `student_history_sh3_prestudy_unified_direct_and_ai_report`.
- SH-R4: Fixed F03 nested-table `DailyRecord` history and inline open attempts. `academy_dailyrecord_get` accepts `date` or `dates[]` (1 to 14 calendar dates) and optional `teacherKey`, `POST`s `DayRecordServlet` `p_process=Main`, extracts all six fields through the handler-climbing parser (`onAttn`, `onFoPrg`, `onFoHw`, `onFoMm`, `setDailyTest`, `openHomeWorkRate`), issues `observationHandle` and `authoringHandle`, and includes `openAttempts[]` from the local workflow store. A cross-teacher LMS block answers `recordStatus: "prior_teacher_scope_forbidden"` with `causeClass: "permission_block"`. Tests: `student_history_sh4_dailyrecord_nested_table_extracts_all_fields`, `student_history_sh4_cross_teacher_block_explicit`.
- SH-R5: `write_forbidden` and privacy. Every request of these reads is a read-classed direct servlet `POST` (`directServletReadEffect`) or the `DayRecordServlet` `Main` read; under `writeForbiddenTransport` every read completes with 0 `write_forbidden` requests. No cookie, credential or `user_jumin` is returned (`stripSensitive`), and every other member of a direct answer passes through unstripped (`tool-surface.md` TS-R4; members the adapter does not name are kept in `extraFields`). Test: `student_history_sh5_zero_write_forbidden_and_no_secrets`.
- SH-R6: Structured failure and coverage. A failure answers `{status, causeClass, reasonCode, checked, nextAction, automaticRetryAllowed: false}` (`tool-surface.md` TS-R5): a stale session or the 26-byte `SERVER_RET_SESSION_INVALID` body is `system_error` `authentication_required` (never `direct_scope_refused`), a non-`OK` `result` or an envelope mismatch is `parser_drift`, a bad key, date, `testType` or an ambiguous or conflicting student is `invalid_input`, and a valid query with no row is `no_data`. A partial read carries `coverage: {complete, scope, omissions, truncated}`. Test: `entity_reads_*` in `tests/entity-reads.test.ts`.

## Interface

### Routes

| Entity read | Request (`POST` `application/x-www-form-urlencoded; charset=UTF-8` to `https://dc.gang-a.kr/servlet/controller.<package>.<Class>`) |
| --- | --- |
| roster | `first.RegAppCommandServlet` `reqCmd=getStudentList&pri_no=<teacherKey>&clg_no=<collegeKey>&search_type=0` |
| name search | `common.ObjectSelectServlet` `reqCmd=getStudentList&studentName=<name>` |
| today's class | `coursemanage.CourseDManageServlet` `reqCmd=GetTodayClassStudentList&teacher_pri_no=<teacherKey>&clg_no=<collegeKey>&user_id=<teacherKey>` |
| courses and prior teachers | `coursemanage.CourseDManageServlet` `reqCmd=GetMyCourseList&student_pri_no=<studentKey>&clg_no=<collegeKey>` |
| class status | `coursemanage.CourseDManageServlet` `reqCmd=GetStudentClassStatusList&student_pri_no=<studentKey>&clg_no=<collegeKey>` |
| books | `first.RegAppCommandServlet` `reqCmd=getUserWorkBookList&pri_no=<studentKey>&clg_no=<collegeKey>` |
| units | `coursemanage.CourseDManageServlet` `reqCmd=GetMyCourseUnitList&student_pri_no&clg_no&course_key&user_course_key`, and `first.RegAppCommandServlet` `reqCmd=getCourseLastInfo&student_pri_no&course_key&user_course_key` |
| exam results | `first.RegAppCommandServlet` `reqCmd=getStudentExamResult&teacher_pri_no&clg_no&student_pri_no&ass_no_list&start_date&end_date` |
| testing list | `first.RegAppCommandServlet` `reqCmd=appTestingList&pri_no=<studentKey>&date=<startDate>` |
| teacher testing search | `first.RegAppCommandServlet` `reqCmd=actTestingSearchList&pri_no=<teacherKey>&clg_no&ass_no&test_type&grade_no&start_date&end_date&test_name` |
| attempt detail | `first.RegAppCommandServlet` `reqCmd=actTestingResultDetail&p_no&testing_no&multiple_count&subjective_count` |

The sibling entity reads of the same adapter module are specified where they belong: `academy_textbook_results_get` (`TestpageSelectExServlet` `getWrongAnswerNoteResult` + `getStudyResultSingleTestingSingleUser` with `score.create` 1; the book is settled by the four layers of `src/book-key-resolver.ts` (explicit keys, the live `getTextBookProgress` rows and the owner cache, the bridge's `preResolvedBindings`, `GetMyCourseList`), so a `bookLabel` needs no `bookNo`; the numeric `bookNo` is never guessed, and without the resolver port a missing one answers `no_data` `book_no_unresolved` with the student's courses as candidates. Every section with a score view carries `items[]` (`ordinal`, `scoring`, `lectureKey`, `outerLectureKey`, `patName`, numeric `difficulty`), `wrongItems` (the ordinals whose `scoring_result` is `X`), `unscoredItems` (any value that is neither `O` nor `X`, never counted as correct), `wrongCount`, `correctCount` and `clinicEligible` (`wrongCount` above 0). `unitCode` (`4` keeps the 대단원 and its assessment, `4-5` one 소단원) and `sectionKind` (`필수예제`) filter the sections by their title `[sectionKind] ([가우스] )?<대단원>(-<소단원>)? <title>`; the score view of at most 20 sections is read for an unfiltered call and of at most 64 for a filtered one, and every section beyond is named in `coverage.omissions`. `academy_assessment_results_get` takes `unitCode`: the DailyTest title `([발전] )?<권>-<대단원>-<소단원> ...` of an elementary student or `<대단원>(-<소단원>) ...` of a middle student. Tests: `title_parser_reads_the_elementary_and_middle_gauss_patterns`, `x_is_wrong_o_is_correct_and_every_other_value_is_unscored_and_never_correct`, `layer_1_and_2_the_live_getTextBookProgress_row_selects_the_book_without_a_book_no`, `an_unfiltered_call_reads_20_sections_in_detail_and_names_every_other_section_in_coverage_omissions`, `unitCode_filters_the_dailytest_rows_of_an_elementary_and_a_middle_student`, `item_info_rows_carry_a_numeric_difficulty_and_play_seconds`), `academy_paper_get` and `academy_item_info_get` (`lms-reads.md` LR-R3).

### Codes

| Code | `causeClass` | When |
| --- | --- | --- |
| `authentication_required` | `system_error` | stale session, `SERVER_RET_SESSION_INVALID`, HTTP 401/403 |
| `direct_result_not_ok`, `source_envelope_drift`, `direct_unexpected_content_type`, `direct_json_drift` | `parser_drift` | SH-R6 |
| `student_selector_required`, `student_key_invalid`, `student_key_name_conflict`, `student_name_ambiguous`, `invalid_date`, `date_range_inverted`, `test_type_invalid`, `testing_and_paper_no_required` | `invalid_input` | SH-R1, SH-R2 |
| `student_not_found`, `course_not_found`, `book_no_unresolved` | `no_data` | SH-R1 |
| `new_diag_reader_unavailable` | `system_error` | SH-R2 |

### Limits

| Limit | Value |
| --- | --- |
| Dates per `dailyrecord` call | 1 to 14 calendar dates |
| Courses whose units are read per call | 8 |
| Score details read per textbook result | 12 |
| One HTTP response body | 8 MiB (`callDirectServlet`) |

### Tests

`modules/academy-workbench/tools/academy-mcp/tests/entity-reads.test.ts` (adapters over a fake reader that applies `directServletReadEffect`) and `tests/student-history.test.ts` (adapters over the real `AcademyHttpClient` and `writeForbiddenTransport`), run by `bun test (academy-mcp)` of `./check`, using synthetic fixtures with invented values only and 0 live LMS calls.

## Not included

- Mutating any LMS record, teacher assignment, course enrollment or `DailyRecord` field.
- Bypassing LMS server-side authorization: when the LMS restricts another teacher's `DayRecordServlet` rows from the logged-in teacher's session, the read reports `prior_teacher_scope_forbidden` rather than retrying or switching accounts.
- Surface registration and retirement of `academy_student_history_get` (`tool-surface.md` TS-R1..TS-R3, unit U4); until then `studentHistoryRead.ts` keeps its exports.
- Live confirmation of the `ass_no_list` format and of the `appTestingList` `date` semantics, which runs outside the lesson window via `direct-probe.mjs` (`direct-reads.md` R4).
