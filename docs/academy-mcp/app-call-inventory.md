# The app's calls: caller readings for the direct-read allowlist

Input of the direct-read allowlist (specs/academy-mcp/direct-reads.md R1, Interface "Reads in scope"): the static reading, caller by caller, of the 15 lesson-read candidates of the Android app com.otwoline.ganga 7.7 (Gang-A_WIFI.apk, sha256 prefix ffc8850b), made on its jadx decompilation on 2026-11-29 by a read-only session and spot-checked by the Lead against the cited lines. Paths are relative to `sources/com/otwoline/ganga/` unless they start with `com/`. The decompiled app is not in the repository. "read": the caller only shows or parses the answer and sends no form, flag or follow-up call that changes data; "not_read": it does.

# Inventory readings: 15 reqCmd in com.otwoline.ganga 7.7 (jadx)

Code facts only, from sources/com/otwoline/ganga/ (paths below relative to it unless starting with com/). No app run, no network.

## Helper and parameter names
- Request builder: ../util/async/AsyncHttpRequestCommand.java (class com/otwoline/util/async/AsyncHttpRequestCommand.java:15; addParam :66-68 appends a BasicNameValuePair; fields method :27, url :30, encoding "UTF-8" :17/:34, default method 1=GET :35). The JSON variant com/otwoline/util/async/AsyncHttpRequestJsonCommand.java:9-51 parses the body into a JSONObject and treats it as failure unless the member result equals "OK" (CommDefine.java:527-530).
- Every caller sets method = 2 (HTTPMETHOD_POST, AsyncHttpRequestCommand.java:19), url = "http://www.gang-a.kr/servlet/controller.common.MobileRedirectServlet", then addParam("request_servlet", <target servlet>) and addParam("reqCmd", <command>). Target servlet parameter name: request_servlet; command parameter name: reqCmd.
- Target servlets seen for the 15 commands: coursemanage.CourseDManageServlet and first.RegAppCommandServlet.
- Content type: not determinable from the decompiled code. AsyncHttpRequestCommand.threadRun (com/otwoline/util/async/AsyncHttpRequestCommand.java:54-60) was not decompiled by jadx ("Method not decompiled"), and no UrlEncodedFormEntity/Content-Type string exists in the helper. Only evidence: params is a List<NameValuePair>, method POST, encoding UTF-8, so a form-urlencoded body is the likely but unconfirmed reading.
- Identity values: CommDefine.getUserKey (CommDefine.java:369-371, shared-pref "user_key") = logged-in user id; getUserSchoolKey (:365-367, "school_key") = school key.
- Session/error handling: getAsyncResult (CommDefine.java:905) returns true for resultCode 1; session codes 101/102 clear activities.

Counts: 15 pairs, 22 builder sites (reqCmd addParam lines). Reading: 14 read, 1 not_read (appTestingUserAnswerResult), 0 unclear. Every command had at least one caller.

## 1. coursemanage.CourseDManageServlet / GetTodayClassStudentList
1. servlet: coursemanage.CourseDManageServlet (via request_servlet; helper as in the header).
2. method POST; content type not visible in code (see header); parameter names: reqCmd (constant "GetTodayClassStudentList"), request_servlet (constant), clg_no (school key, logged-in user storage CommDefine.getUserSchoolKey), teacher_pri_no (logged-in user id, getUserKey), user_id (login id, getUserID).
3. answer format: JSON object (AsyncHttpRequestJsonCommand parses to JSONObject, requires result=="OK"). Reads total_today_student_list[] -> today_class_student_list[] -> student_pri_no, student_name, group_name, m_groupSeq, reserved_count, student_key, reserved_seq (TeacherMainActivity.java:604-635).
4. caller reading: **read**. Callers: TeacherMainActivity.java:838 (builder getCommandTodayClassStudentList, 833-843); called at :472, chained as nextCommand (:493) after the ReservedStudentList read. Decisive lines: Handler only parses and sets list adapters: TeacherMainActivity.java:477-481 (parseReservedStudentList, parseTodayClassStudentList, setExplainWaitStudentListAdapter, setTodayClassStudentListAdapter). The sibling ForcedDeleteReservedStudent (:850) is a separate builder, not triggered here.
5. screen side: Teacher: TeacherMainActivity (teacher_pri_no param, class name) (TeacherMainActivity.java:68).

## 2. coursemanage.CourseDManageServlet / GetStudentClassStatusList
1. servlet: coursemanage.CourseDManageServlet (via request_servlet; helper as in the header).
2. method POST; content type not visible in code (see header); parameter names: reqCmd (constant "GetStudentClassStatusList"), request_servlet (constant), clg_no (school key), student_pri_no (student id taken from the row picked on the TeacherMainActivity list, m_studentInfo.m_studentKey).
3. answer format: JSON object; reads student_class_status_list[] with step_result, step_name, step_type, date_time, sunit_name (:121-134).
4. caller reading: **read**. Callers: course/TodayClassStudentActivity.java:168 (builder 163-172); called at :102. Decisive lines: course/TodayClassStudentActivity.java:107-108 parseStudentClassStatus, setTodayStudentStatusListAdapter only.
5. screen side: Teacher: TodayClassStudentActivity, started only from TeacherMainActivity.java:687 and :731 (course/TodayClassStudentActivity.java:31).

## 3. first.RegAppCommandServlet / getStudentList
1. servlet: first.RegAppCommandServlet (via request_servlet; helper as in the header).
2. method POST; content type not visible in code (see header); parameter names: reqCmd (constant "getStudentList"), request_servlet (constant), pri_no (logged-in user id), clg_no (school key), search_type (constant "0").
3. answer format: JSON object; reads student_list[] with user_name, user_key (:258-264).
4. caller reading: **read**. Callers: exam/ExamResultActivity.java:382 (builder getCommandStudentList 376-390); called at :203 (getStudentList(), from :90 and :150). Decisive lines: exam/ExamResultActivity.java:208 parseStudentList; then :217-226 chains getStudentExamResult (another read) as nextCommand.
5. screen side: Teacher: ExamResultActivity, started from TeacherMainActivity.java:337 (exam/ExamResultActivity.java:42).

## 4. first.RegAppCommandServlet / getStudentExamResult
1. servlet: first.RegAppCommandServlet (via request_servlet; helper as in the header).
2. method POST; content type not visible in code (see header); parameter names: reqCmd (constant "getStudentExamResult"), request_servlet (constant), clg_no (school key), teacher_pri_no (logged-in user id), student_pri_no (user_key from the getStudentList answer, or m_searchUserKey from the search dialog), ass_no_list (list built by getAssList(), selection), start_date and end_date (search dates, from the search dialog).
3. answer format: JSON object; reads exam_result_list[] with ass_no, p_no, pri_no, testing_no, testing_name, apply_date, exam_play_type and test_info (:277-337).
4. caller reading: **read**. Callers: exam/ExamResultActivity.java:398 (builder getCommandExamResult 392-409); called at :217 and :239. Decisive lines: exam/ExamResultActivity.java:222 and :244 parseExamResultList only.
5. screen side: Teacher: ExamResultActivity (teacher_pri_no) (exam/ExamResultActivity.java:42).

## 5. first.RegAppCommandServlet / actTestingSearchList
1. servlet: first.RegAppCommandServlet (via request_servlet; helper as in the header).
2. method POST; content type not visible in code (see header); parameter names: reqCmd (constant "actTestingSearchList"), request_servlet (constant), clg_no (school key), pri_no (logged-in user id), ass_no, test_type, grade_no (search selections), start_date, end_date (search dates), test_name (search text, BASE64Util.encodeString).
3. answer format: JSON object; reads testing_result_list[] with p_no, testing_no, testing_name, grade_name, hang_date, marking_member, apply_member, total_member, multiple_count, subjective_count/descriptive_count, ass_no (:303-322).
4. caller reading: **read**. Callers: exam/TestResultActivity.java:541 (builder getCommandTestTypeList 536-551); called at :284. Decisive lines: exam/TestResultActivity.java:289-290 parseTestResultInfoData, setTestResultListAdapter only.
5. screen side: Unclear side: TestResultActivity has no startActivity/Intent reference anywhere in sources (grep of TestResultActivity finds only itself); it sends pri_no and no teacher_pri_no. Seen from the code only: orphaned or manifest-started, probably the teacher/search variant of the student TestListActivity result list. (exam/TestResultActivity.java:54).

## 6. first.RegAppCommandServlet / actTestingResultDetail
1. servlet: first.RegAppCommandServlet (via request_servlet; helper as in the header).
2. method POST; content type not visible in code (see header); parameter names: reqCmd (constant "actTestingResultDetail"), request_servlet (constant), p_no, testing_no, multiple_count, subjective_count (all taken from the TestInfo row of an earlier appTestingList or actTestingSearchList answer).
3. answer format: JSON object; reads result, test_info_list[] with no, user_name, class_name, user_jumin, hang_date, hang_time, multiple_list, subjective_list, answer_result_exp (TestResultActivity.java:436-455; StudentTestResultActivity.java:253-271).
4. caller reading: **read**. Callers: exam/TestResultActivity.java:562 (builder getCommandTestResultDetailList 553-568); called at :405; exam/StudentTestResultActivity.java:629 (builder 620-635); called at :194 and :221. Decisive lines: TestResultActivity.java:410-422 parse then start ExamTestResultActivity (screen only); StudentTestResultActivity.java:199-204 parse and message only.
5. screen side: StudentTestResultActivity (student result screen, started from exam/ExamTestResultActivity.java:170 and TestResultActivity.java:354); TestResultActivity as above (exam/StudentTestResultActivity.java:40).

## 7. first.RegAppCommandServlet / appTestingList
1. servlet: first.RegAppCommandServlet (via request_servlet; helper as in the header).
2. method POST; content type not visible in code (see header); parameter names: reqCmd (constant "appTestingList"), request_servlet (constant), pri_no (logged-in user id); p_no (test id from a step row, MainActivity only); date (today minus 14 days, yyyy-MM-dd, TestResultListFragment only).
3. answer format: JSON object; reads data.testing_list[] with p_no, testing_no, clg_no, testing_name, date, teacher_name, cls_name, subject_name, questions, o_questions, s_questions, ass_name, apply_flg, ass_no, exam_play_type (TestListFragment.java:133-152; MainActivity.java:1231-1252).
4. caller reading: **read**. Callers: exam/TestListFragment.java:225 (builder getCommandTestList 220-228); called at :114; exam/TestResultListFragment.java:242 (builder getCommandTestResultList 234-246); called at :115; MainActivity.java:1821 (builder getCommandTestInfo 1815-1835, branch stepResult==3); called at :1043. Decisive lines: TestListFragment.java:119-120 and TestResultListFragment.java:120-121 parse and set adapter. MainActivity.java:1048-1063 parse and start ExamFileDownloadActivity or AnswerSheetActivity (screen only; AnswerSheetActivity later sends appTestingUserAnswerResult only on a user send action). Note: the same MainActivity builder sends reqCmd setQRTest (a different, data-changing command, :1825) in its else branch; that branch is not an appTestingList call.
5. screen side: Student: TestListFragment (TestListActivity, started from MainActivity.java:590), TestResultListFragment (TestListActivity.java:160), MainActivity (student main, course step row) (exam/TestListFragment.java:38).

## 8. first.RegAppCommandServlet / appTestingUserAnswerResult
1. servlet: first.RegAppCommandServlet (via request_servlet; helper as in the header).
2. method POST; content type not visible in code (see header); parameter names: reqCmd (constant "appTestingUserAnswerResult"), request_servlet (constant), pri_no (logged-in user id), p_no, testing_no (from the TestInfo), answer_list (JSON string of the student answers from m_answerManager.makeExamInfoJsonData()).
3. answer format: Not JSON-parsed by the helper: plain AsyncHttpRequestCommand (no JSON command). AnswerSheetActivity reads asyncResult.result as a JSON object with string member check ("1" = stored, otherwise duplicate) (:302-319). ExamActivity reads no member (:654).
4. caller reading: **not_read**. Callers: exam/ExamActivity.java:676 (builder getCommandAnswerCheck 666-683, non-clinic branch; clinic branch sends setClinicResult :672); called at :650; exam/AnswerSheetActivity.java:391 (builder 386-397); called at :295. Decisive lines: The request itself submits the student answers (answer_list) and the handler marks the paper as applied: ExamActivity.java:654-659 (m_applyFlg = 1, showAnswerSheet), AnswerSheetActivity.java:307-319 ("답안을 전송하였습니다" / duplicate-answer message). Data-changing call on both callers; never use against a real student.
5. screen side: Student: ExamActivity and AnswerSheetActivity (exam taking and answer sheet) (exam/ExamActivity.java:666).

## 9. coursemanage.CourseDManageServlet / GetMyPreStudyList
1. servlet: coursemanage.CourseDManageServlet (via request_servlet; helper as in the header).
2. method POST; content type not visible in code (see header); parameter names: reqCmd (constant "GetMyPreStudyList"), request_servlet (constant), school_key (school key), user_key (logged-in user id), type (constant m_PreStudyType of the fragment).
3. answer format: JSON object; reads prestudy_list[] with prestudy_key, type, version, student_pri_no, teacher_pri_no, prestudy_name, sunit_name, create_datetime (FreeStudyListFragment.java:127-142).
4. caller reading: **read**. Callers: prestudy/PreStudyListFragment.java:210 (builder 205-215); called at :108; prestudy/AllStudyListFragment.java:212 (builder 207-217); called at :108; prestudy/FreeStudyListFragment.java:212 (builder 207-217); called at :108. Decisive lines: PreStudyListFragment.java:113-114, AllStudyListFragment.java:113-114, FreeStudyListFragment.java:113-114: parse and set adapter only.
5. screen side: Student: PreStudyListActivity fragments (started from MainActivity.java:594; PreStudyListActivity.java:212-220) (prestudy/PreStudyListFragment.java:40).

## 10. coursemanage.CourseDManageServlet / GetCtPreStudyListInfo
1. servlet: coursemanage.CourseDManageServlet (via request_servlet; helper as in the header).
2. method POST; content type not visible in code (see header); parameter names: reqCmd (constant "GetCtPreStudyListInfo"), request_servlet (constant), teacher_pri_no (logged-in user id), condition (selection constant m_condition).
3. answer format: JSON object; reads ctprestudy_list_info[] with prestudy_key, create_datetime, sunit_name, prestudy_name, sunit_key, name, max_version_check, min_version_check (:223-255).
4. caller reading: **read**. Callers: prestudy/CtPreStudyListFragment.java:310 (builder 305-314); called at :205. Decisive lines: prestudy/CtPreStudyListFragment.java:210 parseUnCtStudyListInfo only.
5. screen side: Teacher: CtPreStudyListFragment inside PreStudyMainActivity (started from TeacherMainActivity.java:341) (prestudy/CtPreStudyListFragment.java:38).

## 11. coursemanage.CourseDManageServlet / GetUnPreStudyListInfo
1. servlet: coursemanage.CourseDManageServlet (via request_servlet; helper as in the header).
2. method POST; content type not visible in code (see header); parameter names: reqCmd (constant "GetUnPreStudyListInfo"), request_servlet (constant), teacher_pri_no (logged-in user id), condition (selection constant m_condition).
3. answer format: JSON object; reads unprestudy_list_info[] with prestudy_key, version, create_datetime, sunit_name, name, sunit_key, prestudy_name (:143-153).
4. caller reading: **read**. Callers: prestudy/UnPreStudyListFragment.java:278 (builder 273-282); called at :127. Decisive lines: prestudy/UnPreStudyListFragment.java:132-133 parseUnPreStudyListInfo, createUnPreStudyList only.
5. screen side: Teacher: UnPreStudyListFragment inside PreStudyMainActivity (prestudy/UnPreStudyListFragment.java:40).

## 12. coursemanage.CourseDManageServlet / GetPreStudyInfo
1. servlet: coursemanage.CourseDManageServlet (via request_servlet; helper as in the header).
2. method POST; content type not visible in code (see header); parameter names: reqCmd (constant "GetPreStudyInfo"), request_servlet (constant), prestudy_key (id from the list row of an earlier GetMyPreStudyList/GetUnPreStudyListInfo/GetCtPreStudyListInfo answer, m_preStudyInfo.m_prestudyKey).
3. answer format: JSON object; reads clg_no, student_pri_no, teacher_pri_no, course_key, sunit_key, version, create_datetime, sunit_name, prestudy_name, file_path, prestudy_board_info[] (prestudy_board_key, pri_no, insert_datetime, mem_type, parent) (:393-431).
4. caller reading: **read**. Callers: prestudy/PreStudyActivity.java:586 (builder getCommandPreStudyInfo 581-589); called at :360. Decisive lines: PreStudyActivity.java:365-367 parsePreStudyInfo, viewDataInit, createPsCommentInfo only. The same activity has data-changing builders (DeletePreStudyInfo :597, score update :376) that are separate user actions, not called from this handler.
5. screen side: Both: PreStudyActivity is opened from student lists (PreStudyListFragment.java:164, MainActivity.java:1418) and teacher lists (UnPreStudyListFragment.java:163) (prestudy/PreStudyActivity.java:48).

## 13. first.RegAppCommandServlet / getUserWorkBookList
1. servlet: first.RegAppCommandServlet (via request_servlet; helper as in the header).
2. method POST; content type not visible in code (see header); parameter names: reqCmd (constant "getUserWorkBookList"), request_servlet (constant), pri_no (logged-in user id), clg_no (school key).
3. answer format: JSON object; reads workbook_list[] with version_code, book_code, book_name, grade, level_type (:261-270).
4. caller reading: **read**. Callers: workbook/WorkBookActivity.java:286 (builder getCommandMyWorkBookList 280-293); called at :245. Decisive lines: workbook/WorkBookActivity.java:250 parseWorkBookList only. Separate builder setWorkBookRegisterCancel (:301) is a user action, not triggered by this handler.
5. screen side: Student: WorkBookActivity, started from MainActivity.java:598 (workbook/WorkBookActivity.java:42).

## 14. coursemanage.CourseDManageServlet / GetMyCourseList
1. servlet: coursemanage.CourseDManageServlet (via request_servlet; helper as in the header).
2. method POST; content type not visible in code (see header); parameter names: reqCmd (constant "GetMyCourseList"), request_servlet (constant), clg_no (school key), student_pri_no (logged-in user id).
3. answer format: JSON object; reads data.teacher_list[] (teacher_pri_no, teacher_name) in GuestActivity.java:399-407; data.course_list[] and data.teacher_list[] (course_name, teacher_name, course_key, user_course_key, teacher_pri_no, grade_no, last_sunit_key) in MyStudyCourseSelectViewActivity.java:247-303.
4. caller reading: **read**. Callers: GuestActivity.java:496 (builder getCommandMyStudyCourseList 491-499); called at :371; course/MyStudyCourseSelectViewActivity.java:387 (builder 382-391); called at :184. Decisive lines: GuestActivity.java:376 parseTeacherInfo; MyStudyCourseSelectViewActivity.java:189 parseMyCourseInfo; display only. RemoveCourseInfo (:398) is a separate user-confirmed action.
5. screen side: Student: GuestActivity (guest after login, LogingActivity.java:211) and MyStudyCourseSelectViewActivity (MainActivity.java:290) (GuestActivity.java:44).

## 15. coursemanage.CourseDManageServlet / GetMyCourseUnitList
1. servlet: coursemanage.CourseDManageServlet (via request_servlet; helper as in the header).
2. method POST; content type not visible in code (see header); parameter names: reqCmd (constant "GetMyCourseUnitList"), request_servlet (constant), clg_no (school key), student_pri_no (logged-in user id), course_key, user_course_key (saved course choice, CommDefine.getCourseKey/getUserCourseKey).
3. answer format: JSON object; handed whole to myCourseUnitListInit / refreshCourseListInit (reads reserved_seq, reserved_status, the unit/step lists; member list only partly traced, MainActivity.java:1291-1361).
4. caller reading: **read**. Callers: MainActivity.java:1692 (builder getCommandMyStudyCourseUnitList 1687-1698); called at :839, :853 and :1620 (chained as nextCommand :1629 after a parseCourseLastInfo read). Decisive lines: MainActivity.java:844, :858, :1625 only call myCourseUnitListInit or refreshCourseListInit (display).
5. screen side: Student: MainActivity (student course unit list) (MainActivity.java:100).

## Summary table
| servlet | reqCmd | method | nameParam | params | contentType | caller file:line | reading | screen |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| coursemanage.CourseDManageServlet | GetTodayClassStudentList | POST | request_servlet / reqCmd | clg_no, teacher_pri_no, user_id | not visible (likely form) | TeacherMainActivity.java:838 | read | Teacher |
| coursemanage.CourseDManageServlet | GetStudentClassStatusList | POST | request_servlet / reqCmd | clg_no, student_pri_no | not visible (likely form) | course/TodayClassStudentActivity.java:168 | read | Teacher |
| first.RegAppCommandServlet | getStudentList | POST | request_servlet / reqCmd | pri_no, clg_no, search_type | not visible (likely form) | exam/ExamResultActivity.java:382 | read | Teacher |
| first.RegAppCommandServlet | getStudentExamResult | POST | request_servlet / reqCmd | clg_no, teacher_pri_no, student_pri_no, ass_no_list, selection), start_date and end_date | not visible (likely form) | exam/ExamResultActivity.java:398 | read | Teacher |
| first.RegAppCommandServlet | actTestingSearchList | POST | request_servlet / reqCmd | clg_no, pri_no, ass_no, test_type, grade_no, start_date, end_date, test_name | not visible (likely form) | exam/TestResultActivity.java:541 | read | Unclear side |
| first.RegAppCommandServlet | actTestingResultDetail | POST | request_servlet / reqCmd | p_no, testing_no, multiple_count, subjective_count | not visible (likely form) | exam/TestResultActivity.java:562, exam/StudentTestResultActivity.java:629 | read | StudentTestResultActivity (student result screen, started from exam/ExamTestResultActivity.java |
| first.RegAppCommandServlet | appTestingList | POST | request_servlet / reqCmd | pri_no, p_no, date | not visible (likely form) | exam/TestListFragment.java:225, exam/TestResultListFragment.java:242, MainActivity.java:1821 | read | Student |
| first.RegAppCommandServlet | appTestingUserAnswerResult | POST | request_servlet / reqCmd | pri_no, p_no, testing_no, answer_list) | not visible (likely form) | exam/ExamActivity.java:676, exam/AnswerSheetActivity.java:391 | not_read | Student |
| coursemanage.CourseDManageServlet | GetMyPreStudyList | POST | request_servlet / reqCmd | school_key, user_key, type | not visible (likely form) | prestudy/PreStudyListFragment.java:210, prestudy/AllStudyListFragment.java:212, prestudy/FreeStudyListFragment.java:212 | read | Student |
| coursemanage.CourseDManageServlet | GetCtPreStudyListInfo | POST | request_servlet / reqCmd | teacher_pri_no, condition | not visible (likely form) | prestudy/CtPreStudyListFragment.java:310 | read | Teacher |
| coursemanage.CourseDManageServlet | GetUnPreStudyListInfo | POST | request_servlet / reqCmd | teacher_pri_no, condition | not visible (likely form) | prestudy/UnPreStudyListFragment.java:278 | read | Teacher |
| coursemanage.CourseDManageServlet | GetPreStudyInfo | POST | request_servlet / reqCmd | prestudy_key | not visible (likely form) | prestudy/PreStudyActivity.java:586 | read | Both |
| first.RegAppCommandServlet | getUserWorkBookList | POST | request_servlet / reqCmd | pri_no, clg_no | not visible (likely form) | workbook/WorkBookActivity.java:286 | read | Student |
| coursemanage.CourseDManageServlet | GetMyCourseList | POST | request_servlet / reqCmd | clg_no, student_pri_no | not visible (likely form) | GuestActivity.java:496, course/MyStudyCourseSelectViewActivity.java:387 | read | Student |
| coursemanage.CourseDManageServlet | GetMyCourseUnitList | POST | request_servlet / reqCmd | clg_no, student_pri_no, course_key, user_course_key | not visible (likely form) | MainActivity.java:1692 | read | Student |
