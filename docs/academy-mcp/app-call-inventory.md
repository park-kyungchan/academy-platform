# The app's calls: static inventory

Input of the direct-read allowlist (specs/academy-mcp/direct-reads.md R1, Interface "Reads in scope"). Each row is one (servlet, reqCmd) pair the Android app com.otwoline.ganga 7.7 (Gang-A_WIFI.apk, sha256 prefix ffc8850b) sends to `controller.common.MobileRedirectServlet`, found by a static reading of the decompiled app (jadx); `source` is the decompiled caller's file:line under `sources/com/otwoline/ganga/`. The effect column is a reading of the name only: an entry becomes callable only as R1 to R4 of direct-reads.md say. Copied on 2026-11-29 from the design note of the intent edu-academy-tools-direct (section 5); the decompiled app itself is not in the repository.

70 distinct (servlet, reqCmd) pairs; effect by name prefix (an inference until a probe classes it; unknown is never sent): read 34, unknown 15, write 21. Candidates for lesson reads: getStudentList, GetTodayClassStudentList, GetStudentClassStatusList, getStudentExamResult (teacher screens); actTestingSearchList, actTestingResultDetail, appTestingList, appTestingUserAnswerResult (exam attempts and answers); GetMyPreStudyList, GetCtPreStudyListInfo, GetUnPreStudyListInfo, GetPreStudyInfo (pre-study); getUserWorkBookList, GetMyCourseList, GetMyCourseUnitList (books and courses). Student-scoped calls sent under the teacher's login for another user need a probe that the server scopes them to the teacher's students; until then they are held.

| request_servlet | reqCmd | effect (by name) | screen side | source (file:line) |
| --- | --- | --- | --- | --- |
| ? | CheckupReservedStatus | read | student/other | gcm/GcmAlertActivity.java:229 |
| ? | getCertificateList | read | student/other | login/CertificateActivity.java:941 |
| ? | getDeviceLoginCheckJsonData | read | student/other | login/LogingActivity.java:586 |
| ? | GetPreStudyVersionList | read | student/other | prestudy/PreStudyDialog.java:138 |
| ? | getVideoList | read | student/other | exam/StuMobileCertTestActivity.java:269 |
| coursemanage.CourseDManageServlet | CheckupReservedStatus | read | student/other | MainActivity.java:1873 |
| coursemanage.CourseDManageServlet | GetCourseDetailInfo | read | student/other | course/SelectStudyCourseViewActivity.java:314 |
| coursemanage.CourseDManageServlet | GetCourseList | read | student/other | course/SelectStudyCourseViewActivity.java:303 |
| coursemanage.CourseDManageServlet | GetCourseListCateg | read | student/other | course/SelectCourseCategoryDialog.java:317 |
| coursemanage.CourseDManageServlet | GetCtPreStudyListInfo | read | student/other | prestudy/CtPreStudyListFragment.java:310 |
| coursemanage.CourseDManageServlet | GetFreeTalkComment | read | student/other | gcm/FreeTalkActivity.java:445 |
| coursemanage.CourseDManageServlet | GetFreeTalkList | read | student/other | gcm/FreeTalkActivity.java:415 |
| coursemanage.CourseDManageServlet | getGradeInfo | read | student/other | exam/TestSearchDialog.java:334 |
| coursemanage.CourseDManageServlet | GetMyCourseList | read | student/other | GuestActivity.java:496, course/MyStudyCourseSelectViewActivity.java:387 |
| coursemanage.CourseDManageServlet | GetMyCourseUnitList | read | student/other | MainActivity.java:1692 |
| coursemanage.CourseDManageServlet | GetMyPreStudyList | read | student/other | prestudy/AllStudyListFragment.java:212, prestudy/PreStudyListFragment.java:210 (+1) |
| coursemanage.CourseDManageServlet | GetNotifyList | read | student/other | gcm/NotifyListActivity.java:452 |
| coursemanage.CourseDManageServlet | GetPreStudyInfo | read | student/other | prestudy/PreStudyActivity.java:586 |
| coursemanage.CourseDManageServlet | GetPreStudyVersion | read | student/other | prestudy/PreStudyRecordVideo.java:280, prestudy/PreStudyRecordVideoPreview.java:278 |
| coursemanage.CourseDManageServlet | GetRandomCall | read | teacher | TeacherMainActivity.java:861 |
| coursemanage.CourseDManageServlet | GetReservedSeqOfStatus | read | student/other | GuestActivity.java:485 |
| coursemanage.CourseDManageServlet | GetReservedStudentList | read | teacher | TeacherMainActivity.java:827 |
| coursemanage.CourseDManageServlet | GetStepUnitValue | read | student/other | MainActivity.java:1735 |
| coursemanage.CourseDManageServlet | GetStudentClassStatusList | read | teacher | course/TodayClassStudentActivity.java:168 |
| coursemanage.CourseDManageServlet | GetTodayClassStudentList | read | teacher | TeacherMainActivity.java:838 |
| coursemanage.CourseDManageServlet | GetUnPreStudyListInfo | read | student/other | prestudy/UnPreStudyListFragment.java:278 |
| first.RegAppCommandServlet | getCourseLastInfo | read | student/other | MainActivity.java:1665 |
| first.RegAppCommandServlet | GetCourseLastInfo | read | student/other | course/MyStudyCourseSelectViewActivity.java:377 |
| first.RegAppCommandServlet | getMathUTempleteInfo | read | student/other | mathu/MathUActivity.java:698, mathu/MathUTempleteDownloadActivity.java:220 |
| first.RegAppCommandServlet | getStudentExamResult | read | teacher | exam/ExamResultActivity.java:398 |
| first.RegAppCommandServlet | getStudentList | read | teacher | exam/ExamResultActivity.java:382 |
| first.RegAppCommandServlet | getUserImageInfo | read | student/other | mathu/MathUActivity.java:707 |
| first.RegAppCommandServlet | getUserWorkBookList | read | student/other | workbook/WorkBookActivity.java:286 |
| first.RegAppCommandServlet | searchWorkBookInfo | read | student/other | workbook/WorkBookRegisterActivity.java:257 |
| ? | appAlertChk | unknown | student/other | login/AccountWarningActivity.java:99 |
| ? | certificateLogin | unknown | student/other | login/CertificateActivity.java:957 |
| coursemanage.CourseDManageServlet | <var str> | unknown | student/other | MainActivity.java:1683 |
| coursemanage.CourseDManageServlet | CallReservedStudent | unknown | student/other | course/CallStudentActivity.java:579 |
| coursemanage.CourseDManageServlet | CompleteExplainReservedStudent | unknown | student/other | course/CallStudentActivity.java:567 |
| coursemanage.CourseDManageServlet | MarkingDummyCourse | unknown | student/other | course/MyStudyCourseSelectViewActivity.java:425 |
| coursemanage.CourseDManageServlet | ReserveExplainList | unknown | student/other | MainActivity.java:1764, MainActivity.java:1807 (+2) |
| first.RegAppCommandServlet | actExamofScoreList | unknown | student/other | exam/StudentTestResultActivity.java:642 |
| first.RegAppCommandServlet | actTestingResultDetail | unknown | student/other | exam/TestResultActivity.java:562, exam/StudentTestResultActivity.java:629 |
| first.RegAppCommandServlet | actTestingSearchList | unknown | student/other | exam/TestResultActivity.java:541 |
| first.RegAppCommandServlet | actTestTypeList | unknown | student/other | exam/TestSearchDialog.java:324 |
| first.RegAppCommandServlet | appTestingAnswerInfo | unknown | student/other | exam/ExamFileDownloadActivity.java:228, exam/ExamFileDownloadActivity.java:231 (+3) |
| first.RegAppCommandServlet | appTestingList | unknown | student/other | MainActivity.java:1821, exam/TestResultListFragment.java:242 (+1) |
| first.RegAppCommandServlet | appTestingUserAnswerResult | unknown | student/other | exam/AnswerSheetActivity.java:391, exam/ExamActivity.java:676 |
| first.RegAppServlet | <var BASE64Util> | unknown | student/other | OTL/OTLLecturePlayerActivity.java:1017 |
| ? | addCertificate | write | student/other | login/CertRegDialog.java:181 |
| ? | addNotification | write | student/other | CommDefine.java:1016 |
| ? | deleteCertificate | write | student/other | login/CertPasswordDialog.java:110 |
| ? | setFreeRecord | write | student/other | prestudy/FreeRecordDiglog.java:133 |
| coursemanage.CourseDManageServlet | AddCourseInfo | write | student/other | course/SelectStudyCourseViewActivity.java:327, course/CourseBookDialog.java:156 |
| coursemanage.CourseDManageServlet | CancelCallReservedStudent | write | student/other | course/CallStudentActivity.java:591 |
| coursemanage.CourseDManageServlet | CancelReservedExplainList | write | student/other | MainActivity.java:1786, GuestActivity.java:536 (+1) |
| coursemanage.CourseDManageServlet | DeletePreStudyInfo | write | student/other | prestudy/PreStudyActivity.java:597 |
| coursemanage.CourseDManageServlet | ForcedDeleteReservedStudent | write | teacher | TeacherMainActivity.java:850 |
| coursemanage.CourseDManageServlet | RemoveCourseInfo | write | student/other | course/MyStudyCourseSelectViewActivity.java:398 |
| coursemanage.CourseDManageServlet | SetFreeTalkComment | write | student/other | gcm/FreeTalkActivity.java:427 |
| coursemanage.CourseDManageServlet | SetNotifyViewStatus | write | student/other | gcm/NotifyListActivity.java:466 |
| coursemanage.CourseDManageServlet | SetPreStudyComment | write | student/other | prestudy/PreStudyActivity.java:570 |
| coursemanage.CourseDManageServlet | SetPreStudyInfo | write | student/other | MainActivity.java:1858 |
| coursemanage.CourseDManageServlet | SetPreStudyScore | write | student/other | prestudy/PreStudyActivity.java:559 |
| coursemanage.CourseDManageServlet | SetStepUnitResult | write | student/other | MainActivity.java:1714 |
| coursemanage.CourseDManageServlet | UpdateCourseTeacherInfo | write | student/other | course/MyStudyCourseSelectViewActivity.java:411 |
| first.RegAppCommandServlet | setClinicResult | write | student/other | exam/ExamActivity.java:672 |
| first.RegAppCommandServlet | setQRTest | write | student/other | MainActivity.java:1825, MainActivity.java:1842 |
| first.RegAppCommandServlet | setWorkBookRegister | write | student/other | workbook/WorkBookRegisterActivity.java:240 |
| first.RegAppCommandServlet | setWorkBookRegisterCancel | write | student/other | workbook/WorkBookActivity.java:301 |
