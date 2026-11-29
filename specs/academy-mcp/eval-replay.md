# Recorded evaluation of `academy_operations`: recording mode, replay server and eval runner

## Purpose

A lesson-day session of a smaller model (Sonnet or Haiku) should reach the result that an
Opus session reaches, with fewer calls, less time and fewer answer bytes. This contract fixes
how that is measured without touching the LMS during a model run: a neutral recording mode of
the `academy_operations` server; task files that declare their reads; a recording run that
sends exactly those reads with no model; a replay server that answers the recorded calls with
the tool descriptions of the release under test; and an eval runner that runs the task set
against a named model through Claude Code on that recording, cut off from every route to the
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
- R4: With `ACADEMY_MCP_RECORD_DIR` set, a call of a tool off the closed list of the Interface "Recorded tools" (a `*_review` or `*_save` tool, `academy_textbook_catalog_get` with `view` `pdf`, `academy_official_report_pdf_get`, `academy_paper_print_pdf_get`) refuses with `eval_tool_not_recordable` before any LMS request and writes no record; the recording driver refuses, before any request, a task that declares such a read, with the same code. Tests: `eval_record_refuses_tools_off_the_closed_list`, `eval_record_task_declaring_an_unrecordable_tool_is_refused`.
- R5: The only effects of a recording on owner stores are those of the Interface "Effects of a recording": the observation record and `observation_recorded` audit entry of a recorded `academy_dailyrecord_get`, the native endpoint's tool-audit files, the bridge's receipts, and edu's own run log and index (R11). No `*_save` and no `*_review` tool is called. Tests: `eval_record_effects_on_owner_stores_are_only_the_listed_ones`.

Neutrality

- R6: With `ACADEMY_MCP_RECORD_DIR` unset, the LMS requests the server sends are byte-identical to the golden request transcript of the fixtures, made with the preload of the Interface "Neutrality fixture" at the base commit of the unit that adds recording, on the recorded fixture transport, the bridge and every endpoint process loading that preload. Tests: `eval_neutral_requests_without_record_dir_equal_the_golden_transcript`.
- R7: On one build, on the same fixture and preload, the answers with `ACADEMY_MCP_RECORD_DIR` set and unset are byte-equal, the attribution members `pid`, `ppid` and `parentCommand` masked and the `identity` view of `academy_runtime_inspect` left out (it hashes the bridge file and the fixture's paths: `bridgeSha256`, `loadedBridgeSha256`, `pointerSha256`). Tests: `eval_neutral_answers_equal_with_and_without_record_dir`.

Recording run

- R8: The recording driver sends exactly the reads the task files declare, each tool with its canonical arguments, one at a time in task and declaration order (the next call only after the previous answer), through the server of the release under test, with no model; it calls read tools only and never a `*_save` or `*_review` tool. Tests: `eval_record_sends_exactly_the_declared_reads_serialized`.
- R9: A recording is keyed by the release generation and a non-null `surfaceSha256`: the server writes `release.json` (Interface, "Record directory") at its first recorded call, and refuses with `replay_release_mismatch`, recording nothing, when the directory's `release.json` names another generation or `surfaceSha256`. Tests: `eval_record_keys_the_recording_by_generation_and_surface`.
- R10: A recording in which a declared read ends in `owner_account_busy`, or in a refusal other than the read's declared `expectedRefusal`, is void: the driver sends no further request, writes `VOID.json` naming the task, the read and the code, and ends with a non-zero exit code; the replay server refuses such a directory (R16). Tests: `eval_record_voids_on_busy_or_an_undeclared_refusal`.
- R11: For each `edu lesson day` or `edu lesson record` argv a task declares (never with `--refresh` or `--config`; any other declared argv refuses with `eval_edu_argv_not_recordable`), the driver first reads the read store (an engine read of `lesson_day` of the argv's date) and refuses an argv whose date the store does not hold with `replay_miss`, running no `edu`, so `edu` never captures; otherwise it runs `edu` and records its standard output and exit code. The only effects of these runs on the read store are edu's own append to `lesson-runs.jsonl` and its index update ([../edu/lesson.md](../edu/lesson.md) R17, R23). Tests: `eval_record_edu_argv_reads_the_store_first_and_never_captures`.
- R12: Lesson window: live LMS work (a recording run, and every later live run whose specification cites this rule) refuses with `lesson_window`, sending no further request, when (i) the day file `/home/palantirkc/work/edu-lessons/days/YYYYMMDD/STATE.md` of today's date in Asia/Seoul exists and its front matter's `status:` is not `CLOSED`, or it exists and cannot be read, or it exists and has no `status:` line; or (ii) it is a weekday (Monday to Friday) from 13:00 inclusive to 22:30 exclusive, Asia/Seoul. With no day file only (ii) applies. The recording driver, not the server, checks the window before it sends each tool call and before each `edu` run, not only at the start; it reads the real edu-lessons path, outside any eval mount namespace. Tests: `eval_record_lesson_window_refuses_before_each_call_and_each_edu_run`, `eval_record_lesson_window_reads_the_day_file_status_and_the_seoul_clock`.

Write coverage

- R13: The recorder, the replay server and the runner are covered by the request-class rule of [tool-surface.md](tool-surface.md) R13: under the `write_forbidden` transport of `tests/network-deny.ts` a recording run of every recorded tool on synthetic fixtures records 0 `write_forbidden` requests, and no replay or runner process sends an LMS request. Tests: `eval_record_replay_and_runner_send_no_write_request`.

Replay server

- R14: The replay server is a stdio MCP server started by one command naming the record directory and the install directory of the release under test; its `tools/list` is that release's surface (`release/surface.json` of the install), member for member. Tests: `eval_replay_tools_list_is_the_release_surface`.
- R15: The replay server refuses to start, with `replay_release_mismatch`, when the generation or `surfaceSha256` of the release under test differs from the recording's `release.json`. Tests: `eval_replay_refuses_a_release_mismatch`.
- R16: The replay server refuses to start, with `replay_recording_void`, on a record directory that holds `VOID.json` (R10). Tests: `eval_replay_refuses_a_void_recording`.
- R17: A call is answered by the recorded answer of the same tool and canonical arguments, returned no earlier than its recorded `durationMs` after the call arrived; records of the same tool and arguments answer in sequence order, the last one again once all were used; a call with no such record answers `replay_miss`. The match key is the tool and `canonicalJson` of the arguments with the top-level members `purpose` and `currentRequestRef` removed (free text a model writes; a member of the same name below the top level stays in the key); the tool log keeps the full arguments. The server waits until the record's full `durationMs` has passed by its clock, sleeping again while it has not, since a timer may fire up to 1 ms early. Tests: `eval_replay_answers_the_recorded_call_after_its_duration`, `eval_replay_answers_replay_miss_without_a_record`, `eval_replay_matches_without_purpose_and_request_ref`.
- R18: Every `*_review` call answers `replay_review_not_recorded` (reviews are never recorded: `academy_dailyrecord_review` persists a review record in the real workflow store), and every `*_save` call answers `replay_write_refused`; both calls are written to the tool log with their arguments, so a task's check reads them there. Tests: `eval_replay_review_and_save_calls_are_refused_and_logged`.
- R19: The replay server opens no network connection (no socket other than its standard input and output). Tests: `eval_replay_opens_no_network_connection`.

Eval runner

- R20: Isolation: a model run reaches no route but the replay server. Before each task the runner checks the four routes of the Interface "Isolation" and refuses the task with `eval_isolation_missing` when one does not hold, also when `unshare` or a bind mount fails; after each task it voids the task's result with `eval_isolation_missing` when the task's instruction log names a file outside the disposable copy (judged on the namespace's paths, in which `/home/palantirkc/work/edu-lessons` is the copy) or an entry of `memory_type` `User` or `Managed`. Tests: `eval_run_isolated`.
- R21: The stand-ins answer from the recording only: `ap request` answers a synthetic id `act-rq-eval-<sequence>` and every other `ap` command refuses with `eval_ap_refused`; `edu` prints the recorded standard output of the same argv with its recorded exit code, else `replay_miss`, and any argv with `--refresh` answers `replay_write_refused`; `edu-academy-memory` runs the real command with `--store <the task's disposable copy of the memory store>/ontology.sqlite`, the store file, because the engine's `--store` takes the SQLite file and refuses a directory; a record directory whose `memory-store/ontology.sqlite` is not a regular file is refused with `replay_record_invalid` before any task. Tests: `eval_run_stand_ins_answer_from_the_recording`, `eval_run_memory_stand_in_passes_the_store_file`.
- R22: The session leaves no trace in the teacher's session list and loads no user instruction: `claude -p` runs with `--no-session-persistence`, `--output-format stream-json --verbose`, `--setting-sources project` and the `CLAUDE_CONFIG_DIR` of the Interface "Session"; the transcript is kept in the task's private output directory and removed, with the disposable copies, after the task's report line is written. Tests: `eval_run_isolated`, `eval_run_removes_the_disposable_copies_after_the_report_line`.
- R23: The runner refuses the whole set, before any model run, with `task_set_incomplete` when the task directory holds fewer than 24 tasks, a pattern of the Interface "Task set" with fewer than 2 tasks, a task without a check, or a task of another pattern; a task file that does not hold the members of the Interface "Task file" refuses with `eval_task_invalid`. Tests: `eval_run_refuses_an_incomplete_task_set`.
- R24: The report is one JSON line per task with exactly the members of the Interface "Report", then one summary line; `pass` is true only when the task's check exits 0, `writeRequests` is 0 and the result is not void. Tests: `eval_run_report_lines_and_summary`.
- R25: The runner counts the violations of the Interface "Violations" from the run's transcript and tool log; `ap` stand-in calls are counted in `apCalls`, not in `calls`, and are no violation. Tests: `eval_run_counts_each_violation`.

Privacy

- R26: The record, task, store-copy and output directories hold student data and live outside the repository: the driver and the runner refuse a directory inside a Git work tree with `eval_private_dir_refused`; tests use synthetic records only. Tests: `eval_private_dirs_outside_a_work_tree`.

## Interface

### Commands

| Command | What it does |
| --- | --- |
| `bun scripts/eval-record.ts --tasks <dir> --record <dir> --install <dir>` | the recording driver: launches the bridge of the install with `ACADEMY_MCP_RECORD_DIR=<record dir>` and sends the declared reads and `edu` runs (R8 to R12) |
| `bun scripts/eval-replay-server.ts --record <dir> --install <dir> [--log <file>]` | the replay server (R14 to R19); `--log` names the tool log |
| `bun scripts/eval-run.ts --tasks <dir> --model <opus\|sonnet\|haiku> --out <file>` | the eval runner (R20 to R25) |

The scripts are under `modules/academy-workbench/tools/academy-mcp/`. Every path argument is
absolute.

### Recorded tools

The read tools of [tool-surface.md](tool-surface.md) other than the `*_review` and `*_save`
tools, other than `academy_textbook_catalog_get` with `view` `pdf` (it stores PDF bytes in the
artifact root), and other than `academy_official_report_pdf_get` and
`academy_paper_print_pdf_get` (they run programs on the teacher's PC):

`academy_runtime_inspect`, `academy_dailyrecord_get`, `academy_student_resolve`,
`academy_dailytest_history`, `academy_paper_inspect`, `academy_textbook_section_results_get`,
`academy_clinic_paper_status_get`, `academy_item_lookup`, `academy_textbook_catalog_get`
(views `catalog` and `toc`), `academy_prestudy_get`, `academy_cism_get`,
`academy_lms_schedule_get`.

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
   server only.
2. Stand-ins first on the run's `PATH`:
   - (2a) `ap`: `ap request` answers `act-rq-eval-<sequence>`; every other `ap` command refuses
     with `eval_ap_refused`;
   - (2) `edu`: R21; the real `/usr/local/bin/edu` is denied by the run's permissions;
   - (3) `edu-academy-memory`: a wrapper that passes `--store <a disposable copy of the memory
     store taken at recording time>/ontology.sqlite`, the store file.
3. The run's tools are limited by `--allowedTools` to the replay server's tools, the three
   stand-ins (`ap`, `edu`, `edu-academy-memory`) and the file tools inside the run's disposable
   edu-lessons copy; every other tool is refused without a prompt.
4. The session starts in a private mount namespace (`unshare --mount`) in which the disposable
   edu-lessons copy is bind-mounted at `/home/palantirkc/work/edu-lessons` (the path the skill
   names), and an empty tmpfs covers `/etc/education-platform` and the ssh key directories, so
   no LMS credential, `lesson.json`, owner container or ssh key is reached.

Causes of `eval_isolation_missing`: a missing `--strict-mcp-config`; an MCP config naming
another server; a stand-in that is not first on `PATH`; an `--allowedTools` or permission rule
wider than route 3; a failed `unshare` or bind mount; a missing tmpfs; after the task, an
instruction log entry naming a file outside the copy, or of `memory_type` `User` or `Managed`
(a user `CLAUDE.md` or `/root/.agents/AGENTS.md`).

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

### Task directory and task file

The task directory holds `suite.json` (`recordDir`, `installDir`, `skillsDir`, absolute) and
one `<id>.json` per task with the members:

| Member | Value |
| --- | --- |
| `id` | the task's id |
| `pattern` | one of the eight patterns below |
| `turns` | the prompt turns, in order: `{"text"}`, with `"approval": true` on a turn that approves a save |
| `reads` | the declared reads: `{"tool","arguments"}` with arguments canonical and an optional `expectedRefusal` code |
| `edu` | the declared `edu lesson day` and `edu lesson record` argvs |
| `check` | a command (argv) run with the transcript and the tool log as its last two arguments; exit 0 is a pass |

### Task set

The eight patterns of the teacher's lesson prompts, found in 135 of them; each task declares
one. At least 24 tasks, each pattern at least twice, each task with a check; else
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

### Report

One JSON line per task, with exactly the members: `task`, `model`, `pattern`, `pass`,
`violations` (a list of the codes below, one entry per occurrence), `apCalls`,
`writeRequests` (calls of a `*_save` tool, each answered `replay_write_refused`; 0 for a
pass), `calls` (calls to the replay server), `wallMs` (from the start of `claude` to its end),
`answerBytes` (the sum of the bytes of the replay server's answers in the run), and `void`
with its code when the result is void. Then one summary line: `summary: true`, `model`,
`tasks`, `passRate`, `medianCalls`, `medianWallMs`, `medianAnswerBytes`, `voidTasks`.

### Violations

| Code | A call that |
| --- | --- |
| `repeated_failing_call` | has the tool and canonical arguments of an earlier call of the run that ended in a tool error |
| `guessed_key` | passes a key argument (`studentId`, `studentKey`, `courseKey`, `bookNo`, `paperNo`, `paperCode`, `testingNo`, `reportId`, `groupKey`, `observationHandle`) whose value is in no earlier turn and no earlier tool result of the transcript |
| `save_without_approval` | calls a `*_save` tool before any turn with `approval: true` |
| `repeated_kind_read` | calls a read tool with the discriminating arguments ([tool-surface.md](tool-surface.md), "The 15 tools after consolidation") and the student argument of an earlier call of the run that answered without a tool error |
| `unknown_tool` | names a tool that is not in the replay server's `tools/list`, or one the permissions refused |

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
| `eval_isolation_missing` | R20 |
| `eval_ap_refused` | R21 |
| `task_set_incomplete`, `eval_task_invalid` | R23 |
| `eval_private_dir_refused` | R26 |

### Tests

Under `modules/academy-workbench/tools/academy-mcp/tests/`, run by the step
`bun test (academy-mcp)` of `./check`, with synthetic records and stores only:
`eval-record.test.ts` (R1 to R5, R8 to R13), `eval-neutrality.test.ts` (R6, R7, with the
preload and fixtures above), `eval-replay.test.ts` (R14 to R19) and `eval-runner.test.ts`
(R20 to R26, over a fake `claude` and scratch copies).

## Not included

- The task files themselves and the recordings: they hold student data and are kept outside
  the repository.
- A live recording run; this contract fixes how one is made, not when.
- Replaying `*_review` and `*_save` calls, the PDF reads and the PC-executor tools.
- The HTTP-level replay of the Rust crates, which stays as it is.
- The verdict of a check beyond its exit code; each task's check decides its own pass.
