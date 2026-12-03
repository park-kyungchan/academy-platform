# Read-only student handover history reads: `academy_student_history_get`

## Purpose

When a teacher receives a handed-over student, the existing lesson tools read only the logged-in
teacher's latest snapshot or a single lesson date (`academy_student_resolve`,
`academy_dailyrecord_get`), leaving prior-teacher assignments, course-membership changes,
historical `DailyRecord` entries and prior-class assessments invisible in local memory.
This contract fixes the read-only tool `academy_student_history_get`
([tool-surface.md](tool-surface.md)) over the read-classed `MobileRedirectServlet` student-scoped
app calls documented in `docs/academy-mcp/app-call-inventory.md` and the read-only
`DayRecordServlet` `Main` page. It is relied on by the lesson-day skill for handed-over students
and by the units that build, probe and check the tool.

## Requirements

- R1: `academy_student_history_get` takes `view` (`enrollment`, `assessment`, `prestudy` or `dailyrecord`) and exactly one student selector (`studentKey` or `displayName`, never neither and never both), plus only the optional members of that view (`enrollment`: `knownTeacherId`, `knownCourseKeys`; `assessment`: `date`, `courseKey`, `userCourseKey`, `includeUnits`; `prestudy`: `prestudyType`; `dailyrecord`: `dates` of 1 to 14 real calendar dates `YYYY-MM-DD`, optional `teacherId`). Any unknown view, invalid date, non-numeric key, missing or conflicting student selector, or member belonging to another view refuses as an invalid input before any LMS request. Tests: `student_history_r1_invalid_inputs_refuse_before_any_request`, `student_history_r1_each_view_refuses_other_view_members`.
- R2: Roster scope: before sending any app-direct call (`enrollment`, `assessment`, `prestudy`), the read fetches the logged-in teacher's roster via `POST /servlet/controller.common.MobileRedirectServlet` (`request_servlet=first.RegAppCommandServlet`, `reqCmd=getStudentList`, `search_type=0`, verified `pri_no` and `clg_no`). When the resolved `studentKey` is not in `student_list[].user_key`, or the roster answer is malformed, the call refuses with `direct_scope_refused` and sends 0 student-history calls. Rows belonging to any other student key are omitted and counted in `otherStudentRowsOmitted`. The `dailyrecord` view answers the first row of the student on each page and counts every row of another student on that page, before or after it. Tests: `student_history_r2_off_roster_student_refuses_with_direct_scope_refused`, `student_history_r2_other_student_rows_omitted_and_counted`, `student_history_r2_dailyrecord_counts_other_student_rows_before_and_after_the_match`.
- R3: I1 `write_forbidden`: the tool sends 0 write requests. Every request is either the session login exchange, the existing student-name search (`DailyZeroTestServlet?reqCmd=DtResultSearch` when `displayName` is used and not in launch admission), a `POST /servlet/controller.common.MobileRedirectServlet` with no query string whose `(request_servlet, reqCmd)` is one of the six read-classed pairs in Interface "Routes", or `POST /servlet/controller.cct.tutor.DayRecordServlet` (`p_process=Main`) for view `dailyrecord`. Under `writeForbiddenTransport`, every view completes with 0 `write_forbidden` requests, and any other `MobileRedirectServlet` `(request_servlet, reqCmd)` is classed `write`. Tests: `student_history_r3_every_view_completes_with_0_forbidden_requests`, `student_history_r3_unknown_mobile_redirect_command_is_classed_write`.
- R4: Shared account lock and fail-closed authentication: each call runs under the endpoint's 45 s shared account lock (`owner_account_busy` when held) and sends at most one login exchange. Any HTTP 401/403, redirect, login page, session-error page (`normal_session_error.jsp`, `popup_session_error.jsp`), password input, or app session error (`resultCode` 101/102) refuses with `authentication_required` and makes 0 login retries. Tests: `student_history_r4_auth_and_session_failures_refuse_with_0_retries`.
- R5: View `enrollment` calls `GetMyCourseList` (`student_pri_no`, verified `clg_no`) and answers `teachers[]` (`teacherKey`, `teacherName`) and `courses[]` (`courseKey`, `userCourseKey`, `courseName`, `teacherKey`, `teacherName`, `gradeNo`, `lastUnitKey`). When `knownTeacherId` or `knownCourseKeys` is supplied, it also answers `diff` (`teacherChanged`, `observedTeacherKeys`, `priorTeacherKeys`, `addedCourseKeys`, `removedCourseKeys`). Tests: `student_history_r5_enrollment_parses_teachers_courses_and_diff`.
- R6: View `assessment` calls `appTestingList` (`pri_no` = `studentKey`, optional `date`) and `GetStudentClassStatusList` (`student_pri_no`, verified `clg_no`), and when `includeUnits` is `true` (requiring `courseKey` and `userCourseKey`) also calls `GetMyCourseUnitList`. It answers `tests[]` (carrying `teacherName` and `className`), `classStatus[]`, and optional `courseUnits[]`. View `prestudy` calls `GetMyPreStudyList` (`user_key` = `studentKey`, `school_key` = verified `clg_no`, `type` = `prestudyType` or `'0'`) and answers `prestudy[]` carrying each row's `teacherKey` (`teacher_pri_no`). Tests: `student_history_r6_assessment_and_prestudy_preserve_prior_teacher_attribution`.
- R7: View `dailyrecord` sends read-only `POST /servlet/controller.cct.tutor.DayRecordServlet` (`p_process=Main`, `std_ymd=YYYYMMDD`, `grp_seq=0`, `teacher_pri_no`) for each date in `dates[]` and parses matching student rows (`lessonDate`, `teacherKey`, `courseId`, `membershipId`, `recordKey`, `attendance`, `progress`, `homework`, `lessonMemo`, `dailyTestAssessment`, `previousHomeworkAssessment`). When `teacherId` differs from the logged-in teacher and the server returns a scope-blocked or logged-in-teacher-only response with no row belonging to `teacherId`, the date entry answers `recordStatus: 'prior_teacher_scope_forbidden'` instead of silently reporting an empty day. Tests: `student_history_r7_dailyrecord_reads_dates_and_flags_cross_teacher_scope_block`.
- R8: Bounds and drift: any HTTP body larger than 2 MiB or any parsed array longer than 1,000 rows refuses with `source_rejected`; malformed JSON, a non-`OK` app `result` without an auth code, or missing required structural fields refuses with `source_drift`; a serialized tool result larger than 512 KiB refuses with `student_history_result_too_large`. Tests: `student_history_r8_size_row_and_drift_bounds`.
- R9: Privacy and redaction: no cookie, credential, video URL, `file_path`, or `user_jumin` is ever returned or included in failure messages. Tests: `student_history_r9_answers_and_failures_strip_cookies_urls_and_sensitive_fields`.
- R10: Surface and skill sync: `academy_student_history_get` is registered in `src/dailyrecord-server.ts`, `src/consolidated-tools.ts`, `release/surface.json`, `docs/runtime-exposure-manifest.json` (`class: 'read'`, `exposure: 'open'`), and `content/skills/academy-lesson-day/SKILL.md` (naming its `view` values), within the `tool-surface.md` R2 cap of 24 tools and 30,000 B compact JSON. Tests: `student_history_r10_surface_manifest_and_skill_sync`.

## Interface

### Routes

| Tool view | Request |
| --- | --- |
| all views when `displayName` is not in launch admission | `POST /servlet/controller.dailyzerotest.DailyZeroTestServlet?reqCmd=DtResultSearch` (existing student name search) |
| `enrollment`, `assessment`, `prestudy` (roster gate, R2) | `POST /servlet/controller.common.MobileRedirectServlet`, form `request_servlet=first.RegAppCommandServlet&reqCmd=getStudentList&pri_no=<teacherKey>&clg_no=<collegeKey>&search_type=0` |
| `enrollment` | `POST /servlet/controller.common.MobileRedirectServlet`, form `request_servlet=coursemanage.CourseDManageServlet&reqCmd=GetMyCourseList&clg_no=<collegeKey>&student_pri_no=<studentKey>` |
| `assessment` | `POST /servlet/controller.common.MobileRedirectServlet`, form `request_servlet=first.RegAppCommandServlet&reqCmd=appTestingList&pri_no=<studentKey>` (+ optional `date`) and `request_servlet=coursemanage.CourseDManageServlet&reqCmd=GetStudentClassStatusList&clg_no=<collegeKey>&student_pri_no=<studentKey>`; with `includeUnits:true`: `request_servlet=coursemanage.CourseDManageServlet&reqCmd=GetMyCourseUnitList&clg_no=<collegeKey>&student_pri_no=<studentKey>&course_key=<courseKey>&user_course_key=<userCourseKey>` |
| `prestudy` | `POST /servlet/controller.common.MobileRedirectServlet`, form `request_servlet=coursemanage.CourseDManageServlet&reqCmd=GetMyPreStudyList&school_key=<collegeKey>&user_key=<studentKey>&type=<type>` |
| `dailyrecord` | `POST /servlet/controller.cct.tutor.DayRecordServlet`, form `p_process=Main&std_ymd=<YYYYMMDD>&grp_seq=0&teacher_pri_no=<teacherIdOrPrincipal>` (one POST per requested date) |

### Codes

| Code | When |
| --- | --- |
| `tool_input_invalid` | R1 |
| `direct_scope_refused` | R2 |
| `owner_account_busy` | R4 |
| `authentication_required` | R4 |
| `prior_teacher_scope_forbidden` | R7 (per-date `recordStatus` in `dailyrecord`) |
| `source_rejected`, `source_drift`, `student_history_result_too_large` | R8 |

### Limits

| Limit | Value |
| --- | --- |
| Dates per `dailyrecord` call | 1 to 14 calendar dates |
| One HTTP response body | 2 MiB |
| Rows per parsed list | 1,000 |
| Tool JSON result | 512 KiB |
| Wait for account lock | 45 seconds |

### Tests

`modules/academy-workbench/tools/academy-mcp/tests/student-history.test.ts`, run by `bun test (academy-mcp)` of `./check`, using synthetic fixtures with invented values only and 0 live LMS calls.

## Not included

- Mutating any LMS record, teacher assignment, course enrollment or `DailyRecord` field.
- Bypassing LMS server-side authorization: when the LMS restricts another teacher's `DayRecordServlet` rows from the logged-in teacher's session, the tool reports `prior_teacher_scope_forbidden` rather than retrying or switching accounts.
- Live probe confirmation of `direct-reads-allowlist.json` (`direct-reads.md` R4, R15), which runs outside the lesson window (`13:00` to `22:30` Asia/Seoul, `STATE.md` `CLOSED`) via `direct-probe.mjs`.
