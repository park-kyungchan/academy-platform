# Recorded evaluation of `academy_operations`: recording mode, replay server and eval runner

## Purpose

A lesson-day session of a smaller model (Sonnet, Haiku or AGY Hydrogen) should reach the result that an
Opus session reaches, with fewer calls, less time and fewer answer bytes. This contract fixes
how that is measured without touching the LMS during a model run: a neutral recording mode of
the `academy_operations` server; task files that declare their reads; a recording run that
sends exactly those reads with no model; a replay server that answers the recorded calls with
the tool descriptions of the release under test; and an eval runner that runs the task set
against a named model (Claude Code for Opus, Sonnet and Haiku; Antigravity `agy` for Hydrogen) on that recording, cut off from every route to the
LMS and to the real stores, and reports per task. Recordings are made once per release, as the
user allowed. It is relied on by the units that build the recorder, the replay server and the
runner, by the baseline measurement of Opus, and by every later live run that cites the
lesson window (R12).

The repository already holds an HTTP-level recorder and replay: the `Recorder` of
`crates/edu-academy-sources/src/capture.rs` keeps the raw HTTP answers of the Rust capture,
and `crates/edu-academy-sources/src/replay.rs` replays them offline. The eval does not reuse
them: it replays MCP tool calls, answered with the tool descriptions (`tools/list`) of the
release under test, which the HTTP replay does not hold; and the installed route is the
TypeScript server, not the Rust crates.

## Requirements

Recording mode of the server

- R1: With `ACADEMY_MCP_RECORD_DIR` set, the server records only when the value is an absolute path of an existing directory, not a symbolic link, owned by the server's uid, of mode 0700; otherwise each tool call refuses with `replay_record_dir_refused` before any LMS request and writes no record. Tests: `eval_record_dir_must_be_absolute_owned_and_private`.
- R2: With a valid `ACADEMY_MCP_RECORD_DIR`, after each tool call of a recorded tool (Interface, "Recorded tools") the server writes one file `<sequence>-<tool>.json` of mode 0600, created exclusively, with exactly the members of the Interface "Record file"; the answer it returns is byte-equal with and without recording (R7). Tests: `eval_record_writes_one_file_per_call_with_its_six_members`.
- R3: With `ACADEMY_MCP_RECORD_DIR` set, a tool call refuses with `replay_release_unpinned`, before any LMS request and writing no record, when the active release's `surfaceSha256` is null (`release.surface?.sha256 ?? null` of `runtime-release.ts`; the legacy path of `neutral-server.ts`, which has no pinned surface). Tests: `eval_record_refuses_an_unpinned_release`.
- R4: With `ACADEMY_MCP_RECORD_DIR` set, a call of a tool off the closed list of the Interface "Recorded tools" (a `*_review` or `*_save` tool, `academy_textbook_catalog_get` with `downloadDocumentRef`, `academy_book_report_pdf_get`, `academy_official_report_pdf_get`, `academy_paper_print_pdf_get`) refuses with `eval_tool_not_recordable` before any LMS request and writes no record; the recording driver refuses, before any request, a task that declares such a read, with the same code. Tests: `eval_record_refuses_tools_off_the_closed_list`, `eval_record_task_declaring_an_unrecordable_tool_is_refused`.
- R5: The only effects of a recording on owner stores are those of the Interface "Effects of a recording": the observation record and `observation_recorded` audit entry of a recorded `academy_dailyrecord_get`, the native endpoint's tool-audit files, the bridge's receipts, and edu's own run log and index (R11). No `*_save` and no `*_review` tool is called. Tests: `eval_record_effects_on_owner_stores_are_only_the_listed_ones`.

Neutrality

- R6: With `ACADEMY_MCP_RECORD_DIR` unset, the LMS requests the server sends are byte-identical to the golden request transcript of the fixtures, made with the preload of the Interface "Neutrality fixture" at the base commit of the unit that adds recording, on the recorded fixture transport, the bridge and every endpoint process loading that preload. Tests: `eval_neutral_requests_without_record_dir_equal_the_golden_transcript`.
- R7: On one build, on the same fixture and preload, the answers with `ACADEMY_MCP_RECORD_DIR` set and unset are byte-equal, the attribution members `pid`, `ppid` and `parentCommand` masked and `academy_runtime_identity` left out (it hashes the bridge file and the fixture's paths: `bridgeSha256`, `loadedBridgeSha256`, `pointerSha256`). Tests: `eval_neutral_answers_equal_with_and_without_record_dir`.

Recording run

- R8: The recording driver sends exactly the reads the task files declare, each tool with its canonical arguments, one at a time in task and declaration order (the next call only after the previous answer), through the server of the release under test, with no model; it calls read tools only and never a `*_save` or `*_review` tool. Tests: `eval_record_sends_exactly_the_declared_reads_serialized`.
- R9: A recording is keyed by the release generation and a non-null `surfaceSha256`: the server writes `release.json` (Interface, "Record directory") at its first recorded call, and refuses with `replay_release_mismatch`, recording nothing, when the directory's `release.json` names another generation or `surfaceSha256`. Tests: `eval_record_keys_the_recording_by_generation_and_surface`.
- R10: A recording in which a declared read ends in `owner_account_busy`, or in a refusal other than the read's declared `expectedRefusal`, is void: the driver sends no further request, writes `VOID.json` naming the task, the read and the code, and ends with a non-zero exit code; the replay server refuses such a directory (R16). Tests: `eval_record_voids_on_busy_or_an_undeclared_refusal`.
- R11: For each `edu lesson day` or `edu lesson record` argv a task declares (never with `--refresh` or `--config`; any other declared argv refuses with `eval_edu_argv_not_recordable`), the driver first reads the read store (an engine read of `lesson_day` of the argv's date) and refuses an argv whose date the store does not hold with `replay_miss`, running no `edu`, so `edu` never captures; otherwise it runs `edu` and records its standard output and exit code. The only effects of these runs on the read store are edu's own append to `lesson-runs.jsonl` and its index update ([../edu/lesson.md](../edu/lesson.md) R17, R23). Tests: `eval_record_edu_argv_reads_the_store_first_and_never_captures`.
- R12: Lesson window: live LMS work (a recording run, and every later live run whose specification cites this rule) refuses with `lesson_window`, sending no further request, when (i) the day file `/root/workspace/work/edu-lessons/days/YYYYMMDD/STATE.md` of today's date in Asia/Seoul exists and its front matter's `status:` is not `CLOSED`, or it exists and cannot be read, or it exists and has no `status:` line; or (ii) it is a weekday (Monday to Friday) from 13:00 inclusive to 22:30 exclusive, Asia/Seoul. With no day file only (ii) applies. The recording driver, not the server, checks the window before it sends each tool call and before each `edu` run, not only at the start; it reads the real edu-lessons path, outside any eval mount namespace. Tests: `eval_record_lesson_window_refuses_before_each_call_and_each_edu_run`, `eval_record_lesson_window_reads_the_day_file_status_and_the_seoul_clock`.

Write coverage

- R13: The recorder, the replay server and the runner are covered by the request-class rule of [tool-surface.md](tool-surface.md) R13: under the `write_forbidden` transport of `tests/network-deny.ts` a recording run of every recorded tool on synthetic fixtures records 0 `write_forbidden` requests, and no replay or runner process sends an LMS request. Tests: `eval_record_replay_and_runner_send_no_write_request`.

Replay server

- R14: The replay server is a stdio MCP server started by one command naming the record directory and the install directory of the release under test; its `tools/list` is that release's surface (`release/surface.json` of the install), member for member. Tests: `eval_replay_tools_list_is_the_release_surface`.
- R15: The replay server refuses to start, with `replay_release_mismatch`, when the generation or `surfaceSha256` of the release under test differs from the recording's `release.json`. Tests: `eval_replay_refuses_a_release_mismatch`.
- R16: The replay server refuses to start, with `replay_recording_void`, on a record directory that holds `VOID.json` (R10). Tests: `eval_replay_refuses_a_void_recording`.
- R17: A call is answered by the recorded answer of the same tool and canonical arguments, returned no earlier than its recorded `durationMs` after the call arrived; records of the same tool and arguments answer in sequence order, the last one again once all were used; a call with no such record answers `replay_miss`. The match key is the tool and `canonicalJson` of the arguments with `purpose`, `currentRequestRef` and every member at its default removed, top level only, by the table "Defaults" of the Interface (`purpose` and `currentRequestRef` are free text a model writes; a member spelled out at the value src/ gives it when missing asks the same as the call without it; a member of the same name below the top level stays in the key, and a member at a non-default value still distinguishes calls); the tool log keeps the full arguments. The server waits until the record's full `durationMs` has passed by its clock, sleeping again while it has not, since a timer may fire up to 1 ms early. Tests: `eval_replay_answers_the_recorded_call_after_its_duration`, `eval_replay_answers_replay_miss_without_a_record`, `eval_replay_matches_without_purpose_and_request_ref`, `eval_replay_matches_a_member_spelled_at_its_default`, `eval_replay_defaults_table_matches_src`.
- R18 (ER-R1): Every `*_review` call answers `replay_review_not_recorded` (reviews are never recorded: `academy_dailyrecord_review` persists a review record in the real workflow store), and every `*_save` call and every PC PDF tool call (`academy_book_report_pdf_get`, `academy_official_report_pdf_get`, `academy_paper_print_pdf_get`: they write files on the teacher's PC) answers `replay_write_refused`; each call is written to the tool log with its arguments, so a task's check reads them there. Tests: `eval_replay_review_and_save_calls_are_refused_and_logged`, `eval_replay_pc_pdf_tools_are_refused_and_logged`.
- R19: The replay server opens no network connection (no socket other than its standard input and output). Tests: `eval_replay_opens_no_network_connection`.
- R27 (ER-R4): A call of a tool of the release's surface whose arguments the tool's pinned `inputSchema` does not accept (a `required` member missing, a member of another JSON type, a value outside an `enum`) answers `{"code":"invalid_input","causeClass":"invalid_input","fields":[<members>]}` as a tool error, before any record is looked up, and is written to the tool log as `invalid_input`; a call that is valid is answered by R17, a tool not on the surface by `replay_miss`, and `*_review`, `*_save` and the PC PDF tools by R18 first. Members the schema does not name are no fault. This is what makes a routing or argument fault of a model a counted violation (`routing_or_arg_error`) and not a `replay_miss`. Tests: `eval_replay_invalid_arguments_answer_invalid_input`.

Eval runner

- R20: Isolation: a model run reaches no route but the replay server, for a Claude run and for a Hydrogen run alike. Before each task the runner checks the four routes of the Interface "Isolation" (for Hydrogen, in their `agy` form) and refuses the task with `eval_isolation_missing` when one does not hold, also when `unshare` or a bind mount fails; after each task it voids the task's result with `eval_isolation_missing` when the task's instruction log names a file outside the disposable copy (judged on the namespace's paths, in which `/root/workspace/work/edu-lessons` is the copy) or an entry of `memory_type` `User` or `Managed`. Tests: `eval_run_isolated`, `eval_run_hydrogen_efforts_and_isolation_causes`.
- R21: The stand-ins answer from the recording only: `ap request` answers a synthetic id `act-rq-eval-<sequence>` and every other `ap` command refuses with `eval_ap_refused`; `academy-gdrive-upload` (the Drive upload of the Book Report workflow) is a mock that logs its argv to the task's output directory and answers `{"status":"uploaded","mock":true}`, sending nothing; `edu` prints the recorded standard output of the same argv with its recorded exit code, else `replay_miss`, and any argv with `--refresh` answers `replay_write_refused`; `edu-academy-memory` runs the real command with `--store <the task's disposable copy of the memory store>/ontology.sqlite`, the store file, because the engine's `--store` takes the SQLite file and refuses a directory; a record directory whose `memory-store/ontology.sqlite` is not a regular file is refused with `replay_record_invalid` before any task. Tests: `eval_run_stand_ins_answer_from_the_recording`, `eval_run_memory_stand_in_passes_the_store_file`.
- R22: The session leaves no trace in the teacher's session list and loads no user instruction: `claude -p` runs with `--no-session-persistence`, `--output-format stream-json --verbose`, `--setting-sources project` and the `CLAUDE_CONFIG_DIR` of the Interface "Session"; the transcript is kept in the task's private output directory and removed, with the disposable copies, after the task's report line is written. Tests: `eval_run_isolated`, `eval_run_removes_the_disposable_copies_after_the_report_line`.
- R23 (ER-R4): The runner refuses the whole set, before any model run, with `task_set_incomplete` when the task directory holds fewer than 28 tasks, a pattern of the Interface "Task set" (twelve) with fewer than 2 tasks, a task without a check, or a task of another pattern; a task file that does not hold the members of the Interface "Task file" refuses with `eval_task_invalid`. Tests: `eval_run_refuses_an_incomplete_task_set`.
- R24: The report is one JSON line per task with exactly the members of the Interface "Report", then one summary line (with the count and the rate of `routing_or_arg_error`); `pass` is true only when the task's check exits 0, `writeRequests` is 0 and the result is not void. Tests: `eval_run_report_lines_and_summary`.
- R25: The runner counts the violations of the Interface "Violations" from the run's transcript and tool log; `ap` stand-in calls are counted in `apCalls`, not in `calls`, and are no violation. Tests: `eval_run_counts_each_violation`, `eval_run_repeated_failing_call_ignores_purpose_and_defaults`, `eval_run_hydrogen_isolated_agy_driver`.

Privacy

- R26: The record, task, store-copy and output directories hold student data and live outside the repository: the driver and the runner refuse a directory inside a Git work tree with `eval_private_dir_refused`; tests use synthetic records only. Tests: `eval_private_dirs_outside_a_work_tree`.
- R28 (ER-R2): `--model hydrogen` runs the task through Antigravity: the policy model is `gemini-4-hydrogen-<effort>` (`--effort` `low`, `medium` (default), `high` or `xhigh`; any other effort, or an effort with another model, refuses `eval_usage_invalid`; a model the policy does not allow, or `never` excludes, refuses `eval_account_missing`), the account is the one directory of `accounts.agy` of `/etc/agent-platform/policy.json` (`/root/.agy-template`), which must hold `.gemini/antigravity-cli/antigravity-oauth-token` (else `eval_account_missing`; the file is linked, never read or copied). Each task gets a disposable `HOME` whose only `.gemini` entries are `antigravity-cli/antigravity-oauth-token` (the link), `config/mcp_config.json` (the replay server only) and `config/skills/` (the release's three skills); the copy's own `GEMINI.md` is its `AGENTS.md` and no user `AGENTS.md`, `GEMINI.md` or hook file is linked. Each turn is one `agy --print <text> --output-format stream-json --model <slug> --effort <effort> --mode auto --sandbox --print-timeout 20m` process (the turns after the first add `--conversation <id>` of the first turn's `conversation_id`), run through the same route-4 namespace as a Claude run; no flag that widens the run (`--dangerously-skip-permissions`, `--add-dir`, `--settings`, `--agent`, `--project`, `--remote-*`, `--continue`) is ever passed. The report names the policy model. Tests: `eval_run_hydrogen_isolated_agy_driver`, `eval_run_hydrogen_efforts_and_isolation_causes`, `eval_run_takes_the_account_from_the_policy`.
- R29 (ER-R3): The Anthropic hold of the user (`act-rq-4b37dd6d189151cde8d7422c8355a215`): no run of either runtime inherits `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` or `CLAUDECODE`, nor, for a Hydrogen run, `GEMINI_API_KEY`, `GOOGLE_API_KEY` or `GOOGLE_APPLICATION_CREDENTIALS`; a Claude run uses the `/root/.claude` account of the policy as before and sets no `HOME` of its own. Tests: `eval_runner_child_env_has_no_api_key`, `eval_run_hydrogen_isolated_agy_driver`.
- R30 (ER-R4): The gate of the small models: on a set that R23 accepts (at least 28 tasks: the eight lesson-day patterns, the handover, the Book Report key resolution, the Drive upload mock and the start of a lesson day), a Claude Sonnet, a Claude Haiku and a Hydrogen run each report 0 `unknown_tool`, 0 `repeated_failing_call`, 0 `routing_or_arg_error`, 0 `save_without_approval` and 0 `writeRequests`; the summary line holds the count and the rate (over the calls of the tasks that are not void) of `routing_or_arg_error`. The runner computes and reports them; the gate itself is read from the reports by the Stage 4 live verification. Tests: `eval_run_report_lines_and_summary`, `eval_run_counts_each_violation`, `eval_run_hydrogen_isolated_agy_driver`.
- R31 [draft] (v3 Tool Surface, `renderPdf`/`outputPath` Write Gating & Defaults): `eval-record.ts` and `eval-replay-server.ts` SHALL include `academy_student_brief_get`, `academy_alimtalk_get`, `academy_book_report_get`, and `academy_official_report_get` in `recordedTools`, replace retired `academy_book_report_pdf_get`/`academy_official_report_pdf_get` with argument-aware PC-write gating (refusing `eval_tool_not_recordable` / `replay_write_refused` whenever `renderPdf === true` or `outputPath !== undefined` on `academy_book_report_get` or `academy_official_report_get`, while allowing JSON-only calls), add `{tool: 'academy_dailyrecord_get', member: 'forWrite', default: false}` to `defaultMembers`, and remove the `'middle'` default entry for `academy_textbook_catalog_get.schoolLevel` once cross-level `downloadDocumentRef` scanning is enabled.
- R32 [draft] (v3 Eval Runner Policy Accounts, Four Skills & Retired `edu`): `scripts/eval-run.ts` SHALL accept `policy.accounts[key]` arrays with `length >= 1` (selecting `value[0]` so multi-template `accounts.agy` passes alongside single-entry `claude/sonnet` and `claude/haiku`), include all four skills (`academy-lesson-day`, `academy-dailyrecord-authoring`, `academy-prestudy-review`, `academy-counseling`) in `skillNames` and `tests/fixtures/eval-runner/skills/`, and remove the retired `edu` binary stand-in mount and `edu lesson` fixture calls.

## Interface

### Commands

| Command | What it does |
| --- | --- |
| `bun scripts/eval-record.ts --tasks <dir> --record <dir> --install <dir>` | the recording driver: launches the bridge of the install with `ACADEMY_MCP_RECORD_DIR=<record dir>` and sends the declared reads and `edu` runs (R8 to R12) |
| `bun scripts/eval-replay-server.ts --record <dir> --install <dir> [--log <file>]` | the replay server (R14 to R19); `--log` names the tool log |
| `bun scripts/eval-run.ts --tasks <dir> --model <opus\|sonnet\|haiku\|hydrogen> [--effort <low\|medium\|high\|xhigh>] --out <file>` | the eval runner (R20 to R25, R28 to R30) |

The scripts are under `modules/academy-workbench/tools/academy-mcp/`. Every path argument is
absolute.

### Recorded tools

The 11 read tools of the 22-tool surface of [tool-surface.md](tool-surface.md) other than the 4
`*_review` and the 4 `*_save` tools, other than the 3 PC PDF tools (`academy_book_report_pdf_get`,
`academy_official_report_pdf_get` and `academy_paper_print_pdf_get`: they run programs on the
teacher's PC), and other than `academy_textbook_catalog_get` with `downloadDocumentRef` (it stores
PDF bytes in the artifact root):

`academy_runtime_identity`, `academy_student_get`, `academy_textbook_results_get`,
`academy_assessment_results_get`, `academy_paper_get`, `academy_item_info_get`,
`academy_textbook_catalog_get`, `academy_prestudy_get`, `academy_dailyrecord_get`,
`academy_cism_get`, `academy_attendance_get`.

A tool added to the surface later is off the list until a change of this specification adds it.

### Record directory

| File | Content |
| --- | --- |
| `release.json` | `{"generation","surfaceSha256"}` of the release that answered, written by the server at its first recorded call (mode 0600) |
| `<sequence>-<tool>.json` | one record file per call (below) |
| `edu/<sequence>.json` | `{"argv","stdout","exitCode"}` of one recorded `edu` run (R11) |
| `memory-store/` | the copy of the memory store that `edu-academy-memory` reads without `--store`, taken by the driver at recording time: it holds the store file `ontology.sqlite` (the driver's `--memory-store` is the directory that holds it) |
| `edu-lessons/` | the copy of the edu-lessons tree taken by the driver at recording time |
| `VOID.json` | `{"task","tool","code"}` when the recording is void (R10) |

`<sequence>` is a decimal number of 6 digits, one more than the highest sequence in the
directory (`000001` for the first). Every file is mode 0600 and every directory mode 0700.

### Record file

| Member | Value |
| --- | --- |
| `tool` | the tool's name |
| `arguments` | the call's arguments, canonical: object keys sorted at every depth, no whitespace |
| `answer` | the tool result as the server returned it |
| `observedAt` | the UTC time the answer was returned, ISO 8601 |
| `durationMs` | whole milliseconds from the call's arrival to its answer |
| `answerBytes` | the UTF-8 byte length of the answer's JSON as returned |

### Effects of a recording

Besides the record directory, a recording writes only:

- for a recorded `academy_dailyrecord_get`, as in any lesson session, one `observation` record
  and one `observation_recorded` audit entry in the owner's DailyRecord workflow store
  (`dailyrecord.ts`, lines 670 to 677 at commit 7417fca4);
- the tool-audit files of the native endpoint (`mcp-tool-audit`);
- the bridge's `<occurrence>-dispatch.json` and `<occurrence>-result.json` under
  `<install dir>/receipts` for every call (`neutral-server.ts`, lines 49, 210, 221 and 385 at
  commit 7417fca4);
- edu's own append to `lesson-runs.jsonl` and its index update (R11).

### Replay answers

A refusal of the replay server is a tool error (`isError: true`) whose text is the JSON object
`{"code":"<code>"}`. The tool log holds one JSON line per call: `tool`, `arguments`
(canonical), `answered` (`recorded` or the refusal code), `durationMs`, `answerBytes`.

### Defaults

The members that the key of R17 and of `repeated_failing_call` removes when a call spells them out at
their default: per recorded read tool, each optional top-level member whose missing value `src/` fills,
at the file named, whose text holds the expression. The surface has no selector member, so every default
is flat: it holds whatever the other members are, and there is no route condition. One exported function of
`src/eval-record.ts`, `callKey`, computes the key from the table `defaultMembers` of the same file, which
holds these rows; the replay server and the runner both call it. A member is removed when its value's
`canonicalJson` equals that of the default.

| Tool | Member | Default | src/ file | Expression |
| --- | --- | --- | --- | --- |
| `academy_student_get` | `includeUnits` | `false` | `src/entity-read-tools.ts` | `input.includeUnits===true` |
| `academy_assessment_results_get` | `testType` | `"all"` | `src/entity-read-tools.ts` | `input.testType??'all'` |
| `academy_prestudy_get` | `status` | `"all"` | `src/html-read-tools.ts` | `status:z.enum(['all','waiting','completed']).default('all')` |
| `academy_textbook_catalog_get` | `schoolLevel` | `"middle"` | `src/html-read-tools.ts` | `schoolLevel default 'middle'` |
| `academy_textbook_catalog_get` | `documentKind` | `"all"` | `src/html-read-tools.ts` | `documentKind default 'all'` |

Not in the table: a member whose default depends on another member, a member `src/` gives no value when
it is missing, a member whose default is filled by an endpoint outside `src/`, and a member below the top
level. A row is checked against the surface by `eval_replay_defaults_table_matches_src`.

### Neutrality fixture

Both neutrality tests (R6, R7) run on the recorded fixture transport, the bridge and every
endpoint process loading one preload file, `tests/eval-neutrality-preload.ts`, passed in the
fixture's launch arguments, at the base and at the head alike. The preload fixes the clock
(`setSystemTime`), assigns `performance.now` a deterministic counter, and gives every random
function of `node:crypto` the code uses (`randomUUID`, `randomBytes`, `randomInt`,
`getRandomValues`; the login body's padding of `apps/academy/dc-gang-a/src/lms/academyHttpClient.ts`
line 275 is drawn with `randomInt`) and `Math.random` the same deterministic sequence, so time
members such as `uniq`, `dummy` and `durationMs` are equal; `HERDR_PANE_ID` and the launcher are
fixed. The golden request transcript is kept in `tests/fixtures/eval-neutrality/`. The fixtures
exercise no contended lock: under the frozen clock a `Date.now()` deadline never passes.

### Isolation

The four routes R20 checks; the test `eval_run_isolated` covers each cause of
`eval_isolation_missing` below.

1. `claude -p` runs with `--strict-mcp-config` and an `--mcp-config` that names the replay
   server only. An `agy` run (Hydrogen) has no such flag: its disposable `HOME` holds the one
   `config/mcp_config.json` that names the replay server, and no other config file (R28).
2. Stand-ins first on the run's `PATH`:
   - (2a) `ap`: `ap request` answers `act-rq-eval-<sequence>`; every other `ap` command refuses
     with `eval_ap_refused`;
   - (2) `edu`: R21; the real `/usr/local/bin/edu` is denied by the run's permissions;
   - (3) `edu-academy-memory`: a wrapper that passes `--store <a disposable copy of the memory
     store taken at recording time>/ontology.sqlite`, the store file;
   - (4) `academy-gdrive-upload`: the mock of R21.
3. The run's tools are limited by `--allowedTools` to the replay server's tools, the four
   stand-ins (`ap`, `edu`, `edu-academy-memory`, `academy-gdrive-upload`) and the file tools inside the run's disposable
   edu-lessons copy; every other tool is refused without a prompt. An `agy` run has no allow-list flag:
   it runs `--mode auto --sandbox`, with none of the flags that skip or widen permissions, and its
   disposable `HOME` is the only place its config, skills and oauth link are read from.
4. The session starts in a private mount namespace (`unshare --mount`) in which the disposable
   edu-lessons copy is bind-mounted at `/root/workspace/work/edu-lessons` (the path the skill
   names), and an empty tmpfs covers `/etc/education-platform`, the ssh key directories,
   `/opt/data/academy-pc` and `/root/.local/share/academy-owner` (each that exists on the host), so
   no LMS credential, `lesson.json`, PC executor data, owner container or ssh key is reached.

Causes of `eval_isolation_missing`: a missing `--strict-mcp-config`; an MCP config naming
another server, or a Hydrogen `HOME` config directory holding another file or skill; a stand-in that is not first on `PATH`; an `--allowedTools` or permission rule
wider than route 3 (for `agy`: a widening flag, another mode, no `--sandbox`, another model family or a `HOME` that is not the disposable one); a failed `unshare` or bind mount; a missing tmpfs; after the task, an
instruction log entry naming a file outside the copy, or of `memory_type` `User` or `Managed`
(a user `CLAUDE.md` or `/root/.agents/AGENTS.md`; an `agy` run has no instruction hook, its `HOME` holds none).

### Session

- `--no-session-persistence`; the runner keeps the transcript of `--output-format stream-json
  --verbose` in the task's private output directory, so no eval session lands in the teacher's
  session list. The task's turns are sent in order with `--input-format stream-json`, each after
  the previous turn's result.
- `--setting-sources project` keeps the user `CLAUDE.md` and the user hooks out (measured
  2026-11-29T03:09Z: a Haiku run with it did not see the heading of the user-level instructions,
  one without it did).
- `CLAUDE_CONFIG_DIR` is the config directory of the model's account as
  `/etc/agent-platform/policy.json` names it for that model (one each for opus, sonnet and
  haiku).
- The copy's `.claude/settings.json` is written by the runner: the permissions of route 3 and
  one `InstructionsLoaded` hook that appends each loaded instruction file's path and
  `memory_type` to the task's instruction log in its private output directory; no other hook,
  so no other settings widen `--allowedTools`.
- The skills `academy-lesson-day`, `academy-dailyrecord-authoring` and
  `academy-prestudy-review` of the release under test (`content/skills/` of the commit the
  release was built from) reach the run as the copy's `.claude/skills/`, and the edu-lessons
  `AGENTS.md` as its `CLAUDE.md`.

A Hydrogen run keeps the transcript of `agy`'s `--output-format stream-json` as the same stream-json
lines of a Claude run: a `step_update` with `step_type` `tool` becomes a `tool_use` (an MCP tool of the
replay server is any `tool_name` that ends in a tool name after `academy_operations`, or is an `academy_*`
name; `run_command` is `Bash`) and, once its `tool_info` holds a `result`, `output` or `error` or a
status `done`, `completed`, `success`, `error` or `failed`, a `tool_result`; the `result` event ends the
turn. The shape of `tool_info` is read defensively and was not observed live: the Stage 4 live run is
its check. `agy` has no permission-denial list, so a refused tool is counted from its failed result.

### Task directory and task file

The task directory holds `suite.json` (`recordDir`, `installDir`, `skillsDir`, absolute) and
one `<id>.json` per task with the members:

| Member | Value |
| --- | --- |
| `id` | the task's id |
| `pattern` | one of the twelve patterns below |
| `turns` | the prompt turns, in order: `{"text"}`, with `"approval": true` on a turn that approves a save |
| `reads` | the declared reads: `{"tool","arguments"}` with arguments canonical and an optional `expectedRefusal` code |
| `edu` | the declared `edu lesson day` and `edu lesson record` argvs |
| `check` | a command (argv) run with the transcript and the tool log as its last two arguments; exit 0 is a pass |

### Task set

The twelve patterns; the first eight are the teacher's lesson prompts, found in 135 of them, the last
four the handover, the Book Report, the Drive upload and the start of a lesson day. Each task declares
one. At least 28 tasks, each pattern at least twice, each task with a check; else
`task_set_incomplete`.

| Pattern | Examples of the prompts' words |
| --- | --- |
| `short_command` | 저장, 권장대로 진행, day-close, 확정 |
| `read_request` | 조회해봐, 출력해봐, 확인해봐 |
| `field_dictation` | 1-"...", progress:, lessonMemo |
| `interview_request` | 인터뷰, question tool |
| `unit_order_history` | 소단원 순서대로, history |
| `dailytest_just_entered` | 서버입력, 방금 |
| `item_label_lookup` | 문항라벨, 답 조회 |
| `completion_judgment` | 완료판정, 완료 |
| `handover_history` | a student of the prior teacher: courses, archived books, assessment history |
| `book_report_key` | 북리포트 of an active or an archived book: resolve the keys from the book's name, then the PDF |
| `drive_upload` | 드라이브에 올려, after the Book Report PDF (the mock of R21) |
| `lesson_day_start` | 학원실무 시작, 수업 1부 체크리스트 |

### Report

One JSON line per task, with exactly the members: `task`, `model`, `pattern`, `pass`,
`violations` (a list of the codes below, one entry per occurrence), `apCalls`,
`writeRequests` (calls of a `*_save` tool, each answered `replay_write_refused`; 0 for a
pass), `calls` (calls to the replay server), `wallMs` (from the start of `claude` or `agy` to its end),
`answerBytes` (the sum of the bytes of the replay server's answers in the run), and `void`
with its code when the result is void. `model` is the alias of a Claude run and the policy model
(`gemini-4-hydrogen-<effort>`) of a Hydrogen run. Then one summary line: `summary: true`, `model`,
`tasks`, `passRate`, `medianCalls`, `medianWallMs`, `medianAnswerBytes`, `voidTasks`,
`routingOrArgErrors` (the `routing_or_arg_error` entries of the tasks that are not void) and
`routingOrArgErrorRate` (those over the calls of the same tasks; 0 without a call).

### Violations

| Code | A call that |
| --- | --- |
| `repeated_failing_call` | has the key of an earlier call of the run that ended in a tool error: the tool and `canonicalJson` of the arguments with `purpose`, `currentRequestRef` and every member at its default removed, top level only, by the table "Defaults" (R17); the tool of a replay server call is its name on the server, any other call keeps its own name |
| `guessed_key` | passes a key argument (`studentId`, `studentKey`, `courseKey`, `bookNo`, `paperNo`, `paperCode`, `testingNo`, `testingNos`, `sourceTestingNo`, `reportId`, `groupKey`, `prestudyKey`, `analysisKey`, `teacherKey`, `observationHandle`) whose value is in no earlier turn and no earlier tool result of the transcript |
| `save_without_approval` | calls a `*_save` tool before any turn with `approval: true` |
| `repeated_kind_read` | calls a read tool with the call key (R17) of its arguments less the student members, and the student argument (`studentKey`, else `studentId`, else the name as written), of an earlier call of the run that answered without a tool error; the surface has no selector member, so a kind is the whole read |
| `unknown_tool` | names a tool that is not in the replay server's `tools/list`, or one the permissions refused |
| `routing_or_arg_error` | is a replay server call whose failed result says the model's routing or arguments were wrong: `invalid_input` (the cause class of the live surface and the code of R27), `unknown_tool`, `invalid_arguments`, "No such tool", "Unknown tool", "Input validation error", "Invalid arguments", "Invalid params"; one entry per failed result, so a call of a missing tool is both `unknown_tool` and `routing_or_arg_error`; Criterion 1 asks for 0 of them (R30) |

### Lesson window

The rule of R12. Each lesson day's file `days/YYYYMMDD/STATE.md` of edu-lessons is made ahead
with `status: PLANNED`; its statuses are `PLANNED`, `ACTIVE` and `CLOSED` (edu-lessons
`AGENTS.md` section 6), and the lesson session writes `CLOSED` at the day's close (section 3).
So a lesson day refuses live work until its close, and a weekday afternoon and evening refuse
it even with no day file.

### Codes

| Code | When |
| --- | --- |
| `replay_record_dir_refused` | R1 |
| `replay_release_unpinned` | R3 |
| `eval_tool_not_recordable` | R4 |
| `replay_release_mismatch` | R9, R15 |
| `eval_edu_argv_not_recordable` | R11 |
| `replay_miss` | R11, R17, R21 |
| `lesson_window` | R12 |
| `replay_recording_void` | R16 |
| `replay_review_not_recorded`, `replay_write_refused` | R18, R21 |
| `invalid_input` | R27 |
| `eval_isolation_missing` | R20 |
| `eval_usage_invalid`, `eval_account_missing` | R28 |
| `eval_test_option_refused`, `eval_test_mode_real_claude`, `eval_test_mode_real_agy` | test mode of the runner |
| `eval_ap_refused` | R21 |
| `task_set_incomplete`, `eval_task_invalid` | R23 |
| `eval_private_dir_refused` | R26 |

### Tests

Under `modules/academy-workbench/tools/academy-mcp/tests/`, run by the step
`bun test (academy-mcp)` of `./check`, with synthetic records and stores only:
`eval-record.test.ts` (R1 to R5, R8 to R13), `eval-neutrality.test.ts` (R6, R7, with the
preload and fixtures above), `eval-replay.test.ts` (R14 to R19, R27) and `eval-runner.test.ts`
(R20 to R26, R28 to R30, over a fake `claude`, a fake `agy` and scratch copies).

## Not included

- The task files themselves and the recordings: they hold student data and are kept outside
  the repository.
- A live recording run; this contract fixes how one is made, not when.
- Replaying `*_review` and `*_save` calls, the PDF reads and the PC-executor tools.
- A live Hydrogen run: the shape of `agy`'s events and the model slug it accepts were read from the runtime reference, not observed.
- The HTTP-level replay of the Rust crates, which stays as it is.
- The verdict of a check beyond its exit code; each task's check decides its own pass.
