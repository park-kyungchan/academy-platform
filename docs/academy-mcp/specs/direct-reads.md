> Retired specification (academy-platform 69b783f1, removed from specs/ when the academy-mcp server was retired in PR #313).
> Kept unchanged as the protocol reference that apps/academy/dc-gang-a and tools/edu-ops cite; the MCP tool surface it names no longer exists.

# Direct reads of the Academy server: the read-only probe of the app's and the site's data calls

## Purpose

Most reads of `academy_operations` parse an HTML page of the Academy website today. These include
the views of [lms-reads.md](lms-reads.md), the CISM chart (`CourseCommonServlet` `CismChartMain`),
the textbook catalog (`CourseManageServlet` `GaStudyAnswer`), and the other routes of
`apps/academy/dc-gang-a/src/lms/lmsRouteRegistry.ts` whose answer is a page. The same server also
answers data calls directly. The teacher's mobile app sends `reqCmd` calls to
`MobileRedirectServlet`, and the site's own scripts call JSON servlets such as `TextBookManageServlet`
and `TestpageSelectExServlet`. A tool read that used such a call would parse no page, make fewer
requests and answer only the fields a lesson needs.

This contract fixes the read-only probe that measures those calls before any tool moves to one. It
covers:

- the allowlist of the calls that may be sent, and how a name gets on it;
- the refusal of every other call;
- the probe command and its report of shapes and timings, which holds no value;
- the transport, the account lock and the one login of a probe run;
- how the probe is delivered and that it stays off the tool surface;
- the scope of student-scoped answers;
- the lesson window;
- the parity rule that a tool read passes before it moves to a direct call.

It is relied on by the unit that builds the probe (`ama-direct-probe`), by the units that later move
a tool read to a direct call, and by the teacher's lesson sessions, whose account the probe shares.

## Requirements

Allowlist

- R1: The probe sends a call only when it is an entry of the allowlist file (Interface, "Allowlist"). An entry is the servlet, the name parameter, the name and the method. A name gets on the list only by a static reading of its decompiled caller, never by its name, and the entry records that caller. The caller is the function of the decompiled app, or the script of the site's page, that sends the call. The reading classes the call read when that caller only shows or parses the answer and sends no form, flag or follow-up call that changes Academy data. A name that no reading classes is unknown, whatever it looks like. An entry without its caller locator makes the file refuse to load with `direct_allowlist_invalid`, before any login and any request. Tests: `direct_reads_r1_an_entry_names_its_decompiled_caller`, `direct_reads_r1_an_entry_without_a_caller_refuses_the_file`.
- R2: The write name rule: a name or a servlet class name (the last dotted segment of the servlet path) that begins with a prefix of the Interface "Write prefixes", matched case-insensitively, is never on the allowlist. So is a name that `lmsRouteRegistry.ts`, `endpointCandidates.ts` or the `write_forbidden` table of `tests/network-deny.ts` classes write. An allowlist file with such an entry refuses to load with `direct_allowlist_invalid`, before any login and any request. R2 holds whatever the reading of R1 says: a name that looks like a write is never allowlisted, and no reading of its caller overrides that. The prefix list is open: a prefix may be added and none is removed. A name that looks like a write but begins with no listed prefix has its leading word (the letters before its second capital letter, digit or underscore) added to the list, in the pull request that meets it, so it too is never allowlisted. Tests: `direct_reads_r2_each_write_prefix_refuses_the_file_in_any_case`, `direct_reads_r2_a_name_the_registry_classes_write_refuses_the_file`, `direct_reads_r2_a_prefix_inside_a_name_is_not_a_prefix`, `direct_reads_r2_a_write_prefix_entry_refuses_even_with_a_read_caller`.
- R3: Before its login, the probe checks every call of the run's call list against the allowlist. A call that is not an entry refuses the whole run with `direct_call_not_allowlisted`: an unknown name, another servlet, another name parameter, another method, or a name the run builds from an answer. The run then sends 0 requests, its login included. The probe never sends a name or a servlet it read from an answer. Tests: `direct_reads_r3_a_call_off_the_allowlist_refuses_the_run_with_0_requests`, `direct_reads_r3_another_method_or_name_parameter_of_an_entry_is_off_the_list`.
- R4: An entry is confirmed by a probe report line of that entry (R5) that answered HTTP 200 with the content type the entry declares, and no `authentication_required`. The line is committed, as the entry's `confirmed` member, by a pull request that cites the report. The probe never writes the allowlist. A tool read may use only a confirmed entry, and only after R14 holds for it. Tests: `direct_reads_r4_the_probe_never_writes_the_allowlist`, `direct_reads_r4_an_unconfirmed_entry_is_refused_to_a_tool_read`.

Probe command and report

- R5: A probe run writes to its report directory one JSON line per call sent, with exactly the members of the Interface "Report line", in call-list order. It ends with one run line with exactly the members of the Interface "Run line", among them the wall time of the login exchange (`loginMs`). Tests: `direct_reads_r5_one_line_per_call_with_its_members`, `direct_reads_r5_the_run_line_holds_the_login_time`.
- R6: The report holds no value of an answer and no value of a call: no string, number or boolean the server answered, no parameter value, no cookie and no URL query. Each call is named by its servlet and name only, and a top-level answer field is named only when its name matches `^[A-Za-z_][A-Za-z0-9_]{0,63}$`. Other field names (a key that is itself a value, such as a student key) are counted in `opaqueFieldCount` and never written. The same holds for the probe's standard output, standard error and exit message. Tests: `direct_reads_r6_no_canary_value_of_the_answer_or_the_call_is_in_the_report_or_the_output`, `direct_reads_r6_a_field_name_that_is_a_value_is_counted_not_written`.

Transport and lock

- R7: HTTPS only: every request of a probe run goes to an `https:` URL of the base URL the endpoint already uses. A base URL that is not `https:`, or a redirect to a URL that is not `https:` or is on another host, ends the run with `direct_transport_refused`. The redirect is not followed and no further request is sent. Tests: `direct_reads_r7_a_plain_http_base_url_refuses_before_any_request`, `direct_reads_r7_a_redirect_off_https_or_off_host_ends_the_run`.
- R8: The probe is an operation of the installed per-call endpoint path. The endpoint command starts with the prefix `flock --wait 45 --conflict-exit-code 75 <account lock>` of `docs/academy-account-lock.md` (the 45 s of [lms-reads.md](lms-reads.md) R3), then runs the native endpoint script of the active dailyrecord endpoint spec, copied unchanged (on this host's active generation that is `native-endpoint-v2.py`; older endpoint specs use `native-endpoint.py`), then the academy-mcp endpoint code with the probe operation. The lock is held from before the run's login to after its last request. When the lock is still held after 45 seconds, flock exits 75 and the caller reads only exit 75 as busy, as [direct-key-lookup.md](direct-key-lookup.md) R10 states. The run then ends with `owner_account_busy`, and 0 requests are sent. Tests: `direct_reads_r8_a_lock_held_past_45_s_ends_with_owner_account_busy_and_0_requests`, `direct_reads_r8_the_lock_is_held_from_before_the_login_to_after_the_last_request`, `direct_reads_r8_an_exit_other_than_75_is_not_busy`.
- R9: One login per probe run: a run sends exactly one login exchange, with the teacher's own account on the owner side, before its first call. A login page, a session-error page, a redirect to either, or a page with a password input, met at the login or after it, ends the run with `authentication_required`. The run makes no second login, keeps the report lines already written and adds the run line with that code (fail closed). Tests: `direct_reads_r9_a_run_of_many_calls_sends_one_login`, `direct_reads_r9_a_session_page_mid_run_ends_it_with_0_login_retries`.

Delivery and surface

- R10: The probe runs only from an installed release that carries it. The active release's pinned endpoints name the probe endpoint (Interface, "Probe endpoint"), and its identity verifies as every endpoint identity does (`release_endpoint_identity_mismatch` otherwise). The caller refuses with `direct_probe_not_installed`, before any launch, when the release does not carry the probe or the command runs from a source checkout or a work tree. The run from the installed release is the caller file `<base>/releases/<active generation>/direct-probe.mjs` (Interface, "Probe command"). The first live run of the probe waits for the delivery of a release that carries it. Tests: `direct_reads_r10_a_release_without_the_probe_endpoint_refuses_before_any_launch`, `direct_reads_r10_a_run_from_a_work_tree_refuses`.
- R11: The probe stays off the tool surface. No tool of `academy_operations` starts it, its `tools/list` names no probe, and the unit that adds the probe leaves `release/surface.json`, and so the release's `surfaceSha256`, byte-for-byte unchanged. Tests: `direct_reads_r11_tools_list_names_no_probe_and_the_surface_sha256_is_unchanged`.
- R12: The probe never reads the password. Its caller and its endpoint operation open no credential file and read no credential variable. The login is the endpoint code's own login exchange, as the tools make it today. No credential is in the argv, the environment the caller passes, the report, or the probe's output. Tests: `direct_reads_r12_the_probe_operation_reads_no_credential_and_no_canary_leaves_it`.
- R16: The delivery of the probe endpoint is `python3 -I install/endpoint_install.py <commit> <generation> <artifact-name> --endpoint direct_probe --entry src/direct-probe-server.ts --base <dir> --artifacts <dir> [--probe] [--activate]`, for the release format `academy.mcp-release/1` only. `--endpoint <name>` and `--entry <src file>` (Interface, "Install options") default to `dailyrecord` and `src/dailyrecord-server.ts`; the installer builds that entry, a path of the academy-mcp module, at the commit and adds or replaces that endpoint's spec in the new generation's `endpoints.json`. With `--endpoint`, the installer refuses a pointer of another format with `release_format_unsupported`, before any write. Without `--endpoint` it does exactly what it does today, and that refusal does not apply. The new endpoint's spec is copied from the active dailyrecord spec: its prefix `flock --wait 45 --conflict-exit-code 75 <account lock>`, its native endpoint script and its JSON argument, with the bundle path and pin of its argv swapped for the new bundle `<artifacts>/<artifact-name>/<endpoint>-server.mjs`. Every other endpoint has the same parsed value in `endpoints.json` as in the pointer's generation. `provenance.json` records the added or replaced endpoint with its bundle path and sha256, and the bundle path it replaces, `null` for an added endpoint. With `--endpoint direct_probe` the installer also writes the caller file `releases/<generation>/direct-probe.mjs`, built from `scripts/direct-probe.ts`. Under `/1` the probe endpoint's identity is the `pins` entry of its spec, so the pin check is R10's `release_endpoint_identity_mismatch`. `--probe` on a non-MCP endpoint starts the new generation's endpoint with the operation `identity`, which answers the bundle's sha256 and sends no LMS request, and compares that answer with the pin; on an MCP endpoint it lists the tools as today. The old generation is probed only for the endpoints it has. The bridge's discovery (`src/neutral-server.ts`, `--discover`, whose only input is `endpoints.json`) lists the tools of every endpoint of `endpoints.json` except the non-MCP endpoints, a fixed list in the source that holds `direct_probe`; the existing discovery tests keep passing. `release/surface.json` and `surfaceSha256` are unchanged (R11). Restore stays `loop_install.py --restore` of the kept pointer. Test hook: the installer's build command comes from `ACADEMY_MCP_INSTALL_TEST_BUILD` only when that variable is set. The hook then replaces the whole build step (the `node_modules` lookup, the `git archive` and `bun build`): it is run as `<hook> <commit> <output bundle path>` and writes the bundle file, and with `--endpoint direct_probe` a second call `<hook> <commit> <caller path>` writes `releases/<generation>/direct-probe.mjs`. The hook does not replace `git rev-parse <commit>^{commit}`, so a test passes a commit that exists, such as `HEAD`. With the hook set, the installer refuses `--activate` with `install_test_build_no_activate`, refuses any `--base`, `--artifacts` or `--kept` outside the directory named by `ACADEMY_MCP_INSTALL_TEST_ROOT`, refuses before any write with `install_test_root_missing` when `ACADEMY_MCP_INSTALL_TEST_ROOT` is unset, and records `testBuild: true` in `provenance.json`. The tests stage with a stub build, the hook set to a script that writes a fixed bundle, so no real build runs. Tests: `direct_reads_endpoint_install_the_default_call_prints_and_writes_what_it_does_today` (the printed lines and `endpoints.json`, `provenance.json` left out), `direct_reads_endpoint_install_the_named_endpoint_is_added`, `direct_reads_endpoint_install_other_endpoints_keep_their_parsed_value`, `direct_reads_endpoint_install_a_2_pointer_refuses_with_release_format_unsupported`, `direct_reads_endpoint_install_the_test_hook_refuses_activate_and_paths_outside_its_root`.

Scope

- R13: Student-scoped answers are limited to the teacher's students. After its login, a probe run reads the teacher's roster with the roster read: the allowlisted direct entry `/servlet/controller.first.RegAppCommandServlet` `getStudentList`, sent with exactly these parameters besides the name parameter: `search_type` `'0'`, the teacher's own key in `pri_no` (its `teacherKeyParams`) and the teacher's college key in each of its `collegeKeyParams` (`clg_no` in the caller reading, `exam/ExamResultActivity.java:384`), the keys filled as Interface "Allowlist", "Teacher keys" states. The `user_key` of every row of its answer's `student_list` array is the roster. That request is counted in the run line, not as a call. The run line always carries `rosterRows`, the number of rows of the roster answer's `student_list` array, `null` when the answer has no such array or no roster read was sent; it lets the roster be compared with the roster the tools read today before a student-scoped entry is confirmed (R4), since `getStudentList` may answer the whole college rather than the teacher's students. Before its login, the run refuses with `direct_scope_refused`, sending 0 requests, when the allowlist has no such entry. Before its first call, the run refuses with `direct_scope_refused`, sending no call, when the roster answer is not a JSON object whose `student_list` is an array of rows with a string or integer `user_key`, or when the value of a `studentKeyParams` name of any call of the call list is not on that roster. Values are compared as strings. When the run ends with `direct_scope_refused` because of the roster answer, the run line's `rosterShape` holds that answer's shape (Interface, "Run line"): its content type, whether it parsed as JSON, its top-level member names and its byte count, never a value (R6). Otherwise `rosterShape` is `null`. A call list never carries a `teacherKeyParams` or a `collegeKeyParams` name (Interface, "Probe command"). In a student-scoped answer (an entry with a `studentKeyField`), a row whose student key is not on the roster is counted in `outOfScopeRows` and kept in no file. A tool read moved to a direct call leaves such a row out, never answering it. Tests: `direct_reads_r13_a_call_of_a_student_off_the_roster_refuses_the_run_before_any_call`, `direct_reads_r13_rows_of_other_students_are_counted_not_kept`, `direct_reads_r13_the_roster_is_the_user_keys_of_get_student_list`, `direct_reads_r13_every_student_key_param_of_a_call_is_checked`, `direct_reads_r13_no_roster_entry_or_a_malformed_roster_refuses`, `direct_reads_r13_the_roster_read_sends_the_college_key`, `direct_reads_r13_a_refused_roster_answer_reports_its_shape_without_values`, `direct_reads_r13_an_xml_roster_answer_reports_its_element_names_without_values`, `direct_reads_college_key_params_are_filled_from_the_verified_login`.

Direct servlet transport and owner-side session reuse (rebuild `DR-R1..DR-R6`)

- DR-R1 (Direct Servlet Routing, replacing `MobileRedirectServlet`): When a read tool or direct probe executes an app-originated direct read (`RegAppCommandServlet`, `CourseDManageServlet`) under a web LMS session on `https://dc.gang-a.kr`, the transport SHALL `POST` `application/x-www-form-urlencoded; charset=UTF-8` directly to `/servlet/controller.<package>.<Class>` (`via: null`), and SHALL NOT route web-session reads through `/servlet/controller.common.MobileRedirectServlet`. Test: `direct_reads_dr1_direct_servlets_bypass_mobile_redirect`.
- DR-R2 (Accepted Response Content-Types and Envelopes): When an allowlisted direct read responds HTTP 200, the client SHALL accept `Content-Type: text/x-json` and `application/json` for JSON endpoints, `SERVER_RET = OK<BR>{...}<END_DATA>` inside `text/html` for `getCourseBookReport` and `ReportViewServlet`, and `##START_DATA##{...}##END_DATA##` for `TestPageShowExServlet?p_process=GetTypeTotal`. Test: `direct_reads_dr2_accepts_text_x_json_and_enveloped_json`.
- DR-R3 (`actTestingSearchList` Principal Parameter): The allowlist entry for `/servlet/controller.first.RegAppCommandServlet` `actTestingSearchList` SHALL list `pri_no` in `teacherKeyParams` (filled from the verified logged-in teacher key) and `clg_no` in `collegeKeyParams`, with `studentKeyParams: []`. Test: `direct_reads_dr3_act_testing_search_list_uses_teacher_key`.
- DR-R4 (Allowlist Confirmation and Write Exclusion): `release/direct-reads-allowlist.json` (`academy.direct-reads-allowlist/2`) SHALL record `confirmed` (`reportAt`, `httpStatus`, `contentType`) for all 14 verified APK reads + 5 bonus APK reads (`actTestTypeList`, `actExamofScoreList`, `getCourseLastInfo`, `GetReservedStudentList`, `getGradeInfo`) + verified web JSON servlets (`TestpageSelectExServlet` reads, `TextBookManageServlet?reqCmd=getCourseBookReport`, `ObjectSelectServlet?reqCmd=getStudentList`), while enforcing R2 (`WRITE_PREFIXES` and `lmsRouteRegistry.ts` `write_forbidden` rejection before any login/request). Tests: `direct_reads_r2_*`, `direct_reads_r4_confirmed_entries_loaded`.
- DR-R5 (Owner-Side Session Reuse, `hydrateSession`, and Stale-Cookie Detection):
  - `AcademyHttpClient` SHALL expose `hydrateSession(cookies, principal)` which sets `#cookies` and `#authenticated = true` without setting `#loginAttempted = true`, preserving `<= 1` `authenticate()` login per process (`fresh_authentication_attempt_required`).
  - Read and `*_review` calls running under `flock --wait 45 --conflict-exit-code 75` SHALL check `/opt/data/profiles/dc-gang-a-dev/artifacts/session/lms-session.json` (`academy.owner-session/1`) using `O_NOFOLLOW` + `lstat` (`uid === process.getuid()`, `0700` dir, `0600` regular file, `nlink === 1`, matching `principalHash`, 20-min sliding TTL). On hit, they call `hydrateSession` and skip `authenticate()`.
  - Any `session_invalid` response — HTTP `401`/`403`, login redirect, `text/html` returned on a JSON-expected servlet (including `ObjectSelectServlet` 162 B inline JS redirect), `0 B` HTML on cookie-required routes (`getTextBookProgress`), password input, `normal_session_error.jsp`, `popup_session_error.jsp`, `SERVER_RET_SESSION_INVALID`, `SERVER_RET_SESSION_INACTIVE`, or inline JS login redirect (`location.href`/`top.location`/`c_login.jsp`) — SHALL unlink `lms-session.json`, run at most 1 fresh `authenticate()`, update `lms-session.json` atomically (`tmp + fsync + rename`, `0600`), and retry the read-only request once; if still unauthenticated, unlink and refuse with `authentication_required`.
  - Read mode at the transport (U8 MJ-1): a tool call runs in `read` mode unless it is a `*_save` tool (`runInSessionMode` sets it on the client's request store, `src/lms/readModeGuard.ts`); in `read` mode `AcademyHttpClient#request` itself refuses `write_forbidden_direct_read`, before the transport, every request that is not a read: a method other than GET or POST, a POST outside `/servlet/`, a `/servlet/` request without a dispatch member, and any request one of whose dispatch members (`reqCmd`, `p_process`, in the query or the body, every one counted) is not a read operation of its servlet (the route lists of `lmsRouteRegistry.ts`, the page routes, and the read operations of the read methods). The login request (`LoginServlet`, `p_process=c_login`, POST) is the one servlet request outside the lists. After a re-login the proxy of the backend replays a call only in `read` mode and never a write method (`apply…`, `write…`, `save…`, `create…`); a call outside any mode is not replayed. An HTML read page whose answer is a login redirect (`source_redirect_rejected` and its siblings) is a `StaleSessionError` like a 401 or 403, so that the owner re-logs in and the page is read again, never `parser_drift` (MJ-2).
  - All write calls (`*_save`) SHALL ALWAYS execute a fresh `authenticate()` (never reading `lms-session.json`, never auto-retrying a write); `direct_probe` SHALL run with `--no-session-cache` (R9 one login per run).
  - Tests: `direct_reads_dr5_warm_session_skips_login`, `direct_reads_dr5_stale_js_redirect_and_zero_byte_reauth_once`, `direct_reads_dr5_writes_always_fresh_auth_never_retry`, `direct_reads_dr5_session_cache_o_nofollow_and_lstat`, `u8_mj1_request_in_read_mode_refuses_a_mutating_endpoint_before_the_transport_and_never_replays_it`, `u8_mj1_read_mode_classifies_every_dispatch_member_and_fails_closed`, `u8_mj1_a_write_method_and_a_call_outside_read_mode_are_never_replayed_after_the_relogin`, `u8_mj2_fetch_read_page_turns_a_login_redirect_into_a_stale_session_not_a_page_failure`.
- DR-R6 (Removal of XML Roster Pre-Gate in Teacher Session): Read tools in the teacher's live authenticated session SHALL NOT abort behind the client-side `MobileRedirectServlet` `getStudentList` XML roster pre-gate while preserving `write_forbidden` and I6 zero-credential/zero-PII reporting. Test: `direct_reads_dr6_teacher_reads_do_not_require_mobile_redirect_roster_gate`.
- DR-R7 [draft] (Server-Truth Cross-Teacher & Branch Governance): Read tools SHALL NOT apply client-side `principal.teacherKey` pinning to endpoints proven LMS-allowed in `docs/academy-mcp/v3-governance-probe.md` (`getStudentList` colleague `search_type=0` and branch-wide `search_type=1`, `GetUnPreStudyListInfo`, `GetCtPreStudyListInfo`, `CismChartMain`, `getStudentExamResult`); `permission_block` SHALL fire strictly on genuine LMS server denial (`DayRecordServlet` principal echo / `forbiddenMarker`) or `write_forbidden`.
- DR-R8 [draft] (Lockstep v3 Read Allowlists & `report.create` Guard): Every v3 read route (`RegAppCommandServlet.appTestingAnswerInfo`, `AlimtalkServlet.AlimtalkList`, confirmed `GetReservedStudentList`) SHALL be registered in lockstep across `release/direct-reads-allowlist.json` (with decompiled caller + confirmed HTTP 200 citation), `DIRECT_READ_SERVLET_COMMANDS` (`lmsRouteRegistry.ts`), `HTML_READ_ROUTES` (`html-read-tools.ts`), and `READ_PAGE_ROUTES` (`readModeGuard.ts`). `TESTPAGE_CREATE_FLAGS` in `lmsRouteRegistry.ts` SHALL include `'report'` alongside `'incorrect'`, `'similar'`, and `'advance'` so `testpageSelectExRequestEffect` classes `getStudyResultMultiTestingMultiUser` as `'read'` only when all four `create` flags equal `0`. Unconfirmed endpoints (`GetClinicResult`, `TestListView`) SHALL remain unexposed until confirmed HTTP 200 per R4.
- DR-R9 [draft] (Batch Section O/X Correlation Safety): `academy_textbook_results_get` SHALL batch `TestpageSelectExServlet?p_process=getStudyResultMultiTestingMultiUser` in chunks of `<= 10` `testingNos` (`score.create=1`, `incorrect/similar/advance/report.create=0`), committing a chunk ONLY when `print_list.length === chunk.length` and every entry's normalized `examset_title` matches its distinct `chunk[i].sourceTitle`; on any mismatch, duplicate title, or chunk error, it SHALL fall back to single-section `getStudyResultSingleTestingSingleUser` for that chunk and record the fallback in `coverage.omissions`.
- DR-R10 [draft] (`academy.mcp-release/2` JSON-Wrapped Launchers & Canonical Lock): `runtime-release.ts` and all four release installers (`endpoint_install.py`, `loop_install.py`, `registry_surface_install.py`, `policy_install.py`) SHALL support `academy.mcp-release/2` with `uid 10000`-readable manifests under `<artifacts>/<art_name>/`, lock-free `pc_render` schema (`runtime-identity.ts`), strict JSON-wrapped launcher allowlist (`native-endpoint-v2.py`, `pc-render-endpoint.py`) + root-side launcher digest verification + 1:1 `spec["pins"]` match, optional `textbookStructure` pin (`readPinnedLocalBytes` cap `<= 8 MiB`), canonical lock `/var/lib/academy-read/native-academy-account.lock`, and `loop_install.py --restore` for both `/1` and `/2` pointers.

Parity

- R14: A tool read moves to a direct call only when a serialized live parity run shows equality. For every roster student on two lesson dates, the answer of the direct call, mapped to the tool's members, equals the old answer field by field. The old answer comes from live calls of the current tools, each through its own per-call endpoint with its own login, made in the same parity run. The order of a parity run is: first the old calls, one at a time, then one probe run of the direct calls (one login, R9), each launch after its own lesson window check (R15). A lesson date is a past date whose day file of the lesson window rule says `status: CLOSED`. The members compared are every member of the old answer except `observedAt` and the attribution members `pid`, `ppid` and `parentCommand`. The parity report holds, for each tool read, student and date, `equal` and the names of the differing members, with no value. Any difference, refusal or busy end keeps the read where it is. Its tests are built by the unit that moves a read, not by the unit that builds the probe. Tests: `direct_reads_r14_equal_answers_on_two_dates_for_every_roster_student_pass`, `direct_reads_r14_one_differing_member_or_a_refusal_keeps_the_read`, `direct_reads_r14_the_old_calls_each_use_their_own_endpoint_and_login`.

Lesson window

- R15: The lesson window rule of [eval-replay.md](eval-replay.md) R12 applies to every probe run and parity run. It reads the day file `days/YYYYMMDD/STATE.md` of edu-lessons for today's date in Asia/Seoul, and the weekday hours from 13:00 to 22:30. The caller checks it on its own side, where edu-lessons' `days/` is, before each launch. Inside the window it refuses with `lesson_window` and makes no further launch, so no request follows. Tests: `direct_reads_r15_the_window_refuses_before_each_launch`, `direct_reads_r15_an_open_day_file_refuses_and_a_closed_one_outside_the_hours_does_not`.

## Interface

### Reads in scope

The reads whose answer a tool parses from an HTML page today, each a candidate for a direct call:

| Read | Page today |
| --- | --- |
| the views of `academy_lms_schedule_get` and `academy_prestudy_get` | the routes of [lms-reads.md](lms-reads.md), "Routes" |
| `academy_cism_get` and the CISM block data of `academy_official_report_pdf_get` | `CourseCommonServlet` `reqCmd=CismChartMain` |
| `academy_textbook_catalog_get(view:'catalog')` | `CourseManageServlet` `reqCmd=GaStudyAnswer` |
| every other route of `lmsRouteRegistry.ts` with `responseFormat` `HTML` or `EXTERN_DIALOG_HTML` that a tool reads | its page |

The inventory of the app's calls is the decompiled app's own list of `reqCmd` calls and their callers. The unit that builds the probe takes its entries from that list, by R1 and R2.

### Allowlist

The file `modules/academy-workbench/tools/academy-mcp/release/direct-reads-allowlist.json`, schema
`academy.direct-reads-allowlist/2`, member `entries`: an array of objects with exactly these members.

| Member | Value |
| --- | --- |
| `servlet` | the direct servlet path `/servlet/controller.<package>.<Class>` (for example `/servlet/controller.first.RegAppCommandServlet` or `/servlet/controller.coursemanage.TextBookManageServlet`) |
| `via` | `null` (all web-session reads execute directly against `servlet`, never through `MobileRedirectServlet`) |
| `nameParam` | `reqCmd` or `p_process` |
| `name` | the operation name, `^[A-Za-z][A-Za-z0-9_]{0,63}$` |
| `method` | `GET` or `POST`; `POST` `application/x-www-form-urlencoded; charset=UTF-8` for form servlet reads |
| `contentType` | the declared answer type, `text/x-json`, `application/json`, or `text/html` (for enveloped `SERVER_RET = OK<BR>{...}<END_DATA>` answers) |
| `params` | the names (not values) of the parameters a call of the call list carries: every parameter the caller sends except `request_servlet`, the name parameter, the `teacherKeyParams` and the `collegeKeyParams` |
| `studentKeyParams` | the names of `params` that carry a student key, from the caller reading of R1; an array, possibly empty |
| `teacherKeyParams` | the names of the parameters that carry the logged-in teacher's own key, from the caller reading of R1; an array, possibly empty, with no name of `params`. The probe fills them; a call list never carries them |
| `collegeKeyParams` | the names of the parameters whose caller value is the logged-in user's school key, `CommDefine.getUserSchoolKey`, from the caller reading of R1; an array, possibly empty, with no name of `params` or `teacherKeyParams`. A name is a `collegeKeyParams` name exactly where the cited caller line sends `CommDefine.getUserSchoolKey`; a name the caller sends another value in (such as `preStudyInfo.m_clgNo`) stays in `params`. The probe fills them; a call list never carries them |
| `studentKeyField` | the answer field that carries a student key, or `null` when the answer is not student-scoped |
| `caller` | the locator of the decompiled caller of R1: the app build, its class and method or address, or the site page and its script function |
| `confirmed` | `null`, or `{reportAt, httpStatus, contentType}` of the report line of R4 |

An entry with a member missing, an extra member, `via` non-null, or a member that breaks this table refuses the file with `direct_allowlist_invalid`, before any login and any request.

How an entry is sent: every entry (`via: null`) is sent with its `method` directly to its `servlet` path on `https://dc.gang-a.kr`, with `application/x-www-form-urlencoded; charset=UTF-8` for `POST` (or query string for `GET`), its `nameParam` set to `name`, its `teacherKeyParams`, its `collegeKeyParams` and the call's `params`.

Teacher keys: each `teacherKeyParams` name is filled with the endpoint principal's `teacherKey`, used only after the login has verified it as `apps/academy/dc-gang-a/src/lms/academyHttpClient.ts` verifies it: the principal's `teacherKey` is read as a literal key, and the login refuses unless the logged-in page's own teacher key equals it. Its value is never in the call list, the report or the output (R6). Each `collegeKeyParams` name is filled with the endpoint principal's `collegeKey`, used only after the login has verified it in the same way: the principal's `collegeKey` is read as a literal key, and the login refuses unless the logged-in page's own college key (`g_clg_no`) equals it. Its value too is never in the call list, the report or the output (R6). Test: `direct_reads_college_key_params_are_filled_from_the_verified_login`.

Example: the caller readings of the app-call inventory (`docs/academy-mcp/app-call-inventory.md` of the unit `ama-direct-probe`, commit `05dc4eee`) and `TestResultActivity.java:543` give these names. Each entry takes its own from its caller reading; the same name (`pri_no`) is a student key in `appTestingList`/`getUserWorkBookList` and the teacher's key in `actTestingSearchList`/`getStudentList`. The `collegeKeyParams` column is the reading of the caller lines that send `CommDefine.getUserSchoolKey` (the inventory's "school key"), in the decompiled app com.otwoline.ganga 7.7: `clg_no` in `TeacherMainActivity.java:839`, `course/TodayClassStudentActivity.java:169`, `exam/ExamResultActivity.java:384` and `:399`, `exam/TestResultActivity.java:542`, `workbook/WorkBookActivity.java` (`getCommandMyWorkBookList`), `GuestActivity.java:497`, `course/MyStudyCourseSelectViewActivity.java:388` and `MainActivity.java:1693`; `school_key` in `prestudy/PreStudyListFragment.java:211`, `prestudy/AllStudyListFragment.java:213` and `prestudy/FreeStudyListFragment.java:213`. The login id `user_id` of `GetTodayClassStudentList` is neither key and stays in `params`.

| Call | `studentKeyParams` | `teacherKeyParams` | `collegeKeyParams` |
| --- | --- | --- | --- |
| `/servlet/controller.coursemanage.CourseDManageServlet` `GetStudentClassStatusList` | `student_pri_no` | none | `clg_no` |
| `/servlet/controller.first.RegAppCommandServlet` `getStudentExamResult` | `student_pri_no` | `teacher_pri_no` | `clg_no` |
| `/servlet/controller.coursemanage.CourseDManageServlet` `GetMyCourseList` | `student_pri_no` | none | `clg_no` |
| `/servlet/controller.coursemanage.CourseDManageServlet` `GetMyCourseUnitList` | `student_pri_no` | none | `clg_no` |
| `/servlet/controller.first.RegAppCommandServlet` `appTestingList` | `pri_no` | none | none |
| `/servlet/controller.first.RegAppCommandServlet` `getUserWorkBookList` | `pri_no` | none | `clg_no` |
| `/servlet/controller.first.RegAppCommandServlet` `actTestingSearchList` | none | `pri_no` | `clg_no` |
| `/servlet/controller.coursemanage.CourseDManageServlet` `GetMyPreStudyList` | `user_key` | none | `school_key` |
| `/servlet/controller.coursemanage.CourseDManageServlet` `GetTodayClassStudentList` | none | `teacher_pri_no` | `clg_no` |
| `/servlet/controller.coursemanage.CourseDManageServlet` `GetCtPreStudyListInfo` | none | `teacher_pri_no` | none |
| `/servlet/controller.coursemanage.CourseDManageServlet` `GetUnPreStudyListInfo` | none | `teacher_pri_no` | none |
| `/servlet/controller.first.RegAppCommandServlet` `getStudentList` (the roster read of R13) | none | `pri_no` | `clg_no` |
| `/servlet/controller.coursemanage.CourseDManageServlet` `GetReservedStudentList` | none | `tutor_pri_no` | none |
| `/servlet/controller.first.RegAppCommandServlet` `getCourseLastInfo` | `student_pri_no` | none | none |

### Write prefixes

`set`, `add`, `remove`, `update`, `delete`, `forced`, `call`, `complete`, `reserve`, `marking`,
`save`, `insert`, `send`, `modify`, `upload`, `cancel`, `regist`: each is matched at the start of
the name and of the servlet class name, ignoring case. The list is open (R2).

The reading of "classes write" in R2 for `tests/network-deny.ts`: a name is classed write there when its route table has an explicit write row for it, a `'write'` value under the entry's servlet path and its name. For an app entry the servlet path is `/servlet/controller.` followed by its `servlet` member. The default `write` that the table's classifier answers for a route or an operation it does not class is not such a row; a name it does not class stays unknown until R1's reading classes it. Test: `direct_reads_r2_classes_write_is_an_explicit_write_row_checked_against_the_committed_allowlist`, which reads the committed allowlist file and fails when an entry matches an explicit write row by servlet and name, and which shows on a fixture that a write row refuses the file and an unclassed route does not.

### Probe command

The caller is `bun <base>/releases/<active generation>/direct-probe.mjs --calls <file> --report
<dir>`, built from `scripts/direct-probe.ts` by the installer (R16). `<file>` is the call list. It is a JSON array of `{servlet, nameParam, name,
method, params}`, each `params` an object of the entry's `params` names. A call whose `params` names
another name, among them a `teacherKeyParams` name, a `collegeKeyParams` name or `request_servlet`, is not that entry (R3). A call never carries a `collegeKeyParams` name: the probe fills those (Interface, "Allowlist"). A
value of a `studentKeyParams` name must be on the roster (R13). The caller checks R10 and R15, then spawns the `direct_probe` command of the active release's
pinned `endpoints.json` locally, with no remote hop: the endpoint and the caller run on the same
host. It spawns the command with its argv and no shell, detached in its own process group, as
`src/upstream-process.ts` launches an endpoint (its spawn pattern, not its pooling), and passes the
call list on standard input. It
writes the report lines the endpoint returns to `<dir>`, a new file `probe-<UTC time>.jsonl` of
mode 0600.

### Probe endpoint

The endpoint `direct_probe` of the release's pinned endpoints; the caller's source keeps its file
name `scripts/direct-probe.ts`. Its command is the endpoint prefix
`flock --wait 45 --conflict-exit-code 75 <account lock>`, then the native endpoint script of the active dailyrecord endpoint spec, copied unchanged (on this host's active generation that is `native-endpoint-v2.py`; older endpoint specs use `native-endpoint.py`), then the academy-mcp
endpoint code with its probe operation. It is delivered by R16. It is not an MCP tool and not in
`surface.json`. The account lock's path is host configuration and is not in this repository.

### Install options

| Options of `install/endpoint_install.py` | Value |
| --- | --- |
| `--endpoint <name>`, `--entry <src file>` | the endpoint whose spec the new generation adds or replaces, and the source file of the academy-mcp module built as its bundle `<endpoint>-server.mjs`; defaults `dailyrecord` and `src/dailyrecord-server.ts` (R16) |

### Report line

| Member | Value |
| --- | --- |
| `call` | `<servlet> <name>` |
| `httpStatus` | the HTTP status |
| `contentType` | the media type of the answer, without parameters |
| `json` | whether the body parsed as JSON |
| `fields` | for a JSON object, `[{name, type}]` of its top-level fields in answer order, `type` one of `string`, `number`, `boolean`, `null`, `array`, `object`; for a JSON array, the fields of its first element; otherwise `[]` |
| `opaqueFieldCount` | the top-level field names left out by R6 |
| `rowCount` | the length of the answer when it is an array, else the greatest length of a top-level array field, else 0 |
| `outOfScopeRows` | the rows counted by R13, 0 when the entry has no `studentKeyField` |
| `bytes` | the bytes of the body |
| `wallMs` | the wall time of the request, from send to the end of the body, in ms |

### Run line

`{run: true, generation, startedAt, loginMs, rosterMs, rosterRows, rosterShape, calls, requests, code}`. `requests` counts
every HTTP request of the run (login, roster and calls). `code` is `ok` or the code that ended the
run. `startedAt` is read from the clock.

| Member | Value |
| --- | --- |
| `rosterRows` | the number of rows of the roster answer's `student_list` array (R13), an integer; `null` when the answer has no such array or no roster read was sent |
| `rosterShape` | `null` unless the run ended with `direct_scope_refused` because of the roster answer (R13); then `{contentType, json, memberNames, opaqueFieldCount, bytes}`: the media type of the answer without parameters, whether the body parsed as JSON, the names below that R6 lets be written, the count of the distinct names R6 leaves out, and the bytes of the body. `memberNames`: for an answer of media type `text/xml` or `application/xml`, the root element's name, then the root's attribute names in source order, then the names of the root's direct child elements in document order, each name once at its first occurrence; for an answer of any other type (`text/html` among them), the names of the top-level members of a JSON object, in answer order; otherwise `[]`. A name is written only when the field-name pattern of R6 admits it, else it is counted in `opaqueFieldCount`. The XML names are read with no XML library and from this subset only: optional whitespace and an optional XML declaration, then the root start tag with its attributes, then the start, end and empty-element tags inside the root, matched by depth so that only the start tags of depth one are named, with the character data between tags skipped and never read. No DOCTYPE, entity or external reference is read or resolved: a body with a DOCTYPE, or a body that does not match the subset (a comment, a CDATA section or a processing instruction after the declaration among them), gives `memberNames` `[]` and `opaqueFieldCount` 0. It holds no value of the answer (R6): no text and no attribute value of an XML answer |

### Codes

| Code | When |
| --- | --- |
| `direct_allowlist_invalid` | R1, R2, Interface "Allowlist" |
| `direct_call_not_allowlisted` | R3 |
| `direct_transport_refused` | R7 |
| `owner_account_busy` | R8 |
| `authentication_required` | R9 |
| `release_endpoint_identity_mismatch`, `direct_probe_not_installed` | R10 |
| `direct_scope_refused` | R13 |
| `source_rejected` | Limits, "One answer" |
| `lesson_window` | R15 |
| `release_format_unsupported`, `install_test_build_no_activate`, `install_test_root_missing` | R16 |

### Limits

| Limit | Value |
| --- | --- |
| Wait for the account lock | 45 seconds |
| Calls of one run | 200 |
| One answer | 8 MiB; a larger body is counted to the limit, then the run ends with `source_rejected` |
| One request | 30 seconds |

### Tests

`modules/academy-workbench/tools/academy-mcp/tests/direct-reads.test.ts`, run by the step
`bun test (academy-mcp)` of `./check`. It uses fake endpoints, a scratch lock file held by a test
process, a scratch day file and clock, and synthetic answers with canary values only. No test
contacts an Academy endpoint. The `direct_reads_endpoint_install_` tests are in
`scripts/test-academy-mcp-install.sh`, run by `./check`.

## Not included

- The probe code, the installer change of R16 and the parity runner. The unit `ama-direct-probe`
  builds the probe and the installer change against this contract.
- The code of the college key (`collegeKeyParams`, Interface "Allowlist") and of the run line's
  `rosterRows` and `rosterShape`, and the allowlist file's move of those names out of `params`:
  the unit `ama-direct-probe-college-key` builds them against this contract.
- Moving any tool read to a direct call. A move is its own unit, after R14 holds for that read.
- The values of any answer. The report holds shapes and timings only.
- Any call classed write, or not yet classed. Writes stay with their gated tools.
- A change of the tool surface, of an existing requirement, or of the account lock document.
