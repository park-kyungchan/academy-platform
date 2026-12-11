# Teacher-final grades in `academy_memory` version 5

## Purpose

The Academy server scores a test as if every written (서술형) answer were correct, so its score
can be higher than the score the teacher gives after reading the written answers. This contract
stores the teacher's final score once, beside the server score of the same attempt, so that every
later lesson session reads the score of record from the memory and the teacher does not repeat it.
The teacher relies on it in lesson-day sessions through `edu-academy-memory`; the lesson skills rely
on `sql_student_grades`, `brief` and `grades`; the Lead relies on it when installing version 5.

Every requirement is `[draft]` until the unit that implements it removes the mark and names its tests; R1 to R7 (the schema) are implemented by unit `ega-schema-v5`.

## Requirements

- R1: `ontology/academy-memory.schema.json` SHALL declare `academy_memory` version 5 as an additive upgrade over version 4 (`ont schema plan`: `breaking: no`, every change `added` or `changed`, `uncovered: 0`, `0` heads) and keep every version 4 object type, action, view, function and the single `academy` role grant. Tests: `grade_schema_declares_version_5`, `file_declares_the_interface`, `a_restore_of_the_backup_returns_version_4`.
- R2: The object type `assessment_grade`, keyed `<slug>|<ass_no>|<testing_no>` (the server's keys, as `academy_read.assessment_result` uses them), SHALL hold the identity (`student`, `ass_no`, `testing_no`), the description (`test_label`, `taken_date`), the server side (`server_score`, `server_observed_at`) and the teacher side (`written_items`, `written_request`, `written_at`, `final_score`, `basis`, `final_request`, `final_at`). Times are `grade_utc` (`YYYY-MM-DDTHH:MM:SSZ`); request keys are `grade_request_key` (`act-rq-` and 32 lower-case hex digits). Tests: `grade_schema_declares_version_5`, `file_declares_the_interface`.
- R3: `open_grade` SHALL create a grade with its identity and refuse an existing key (`revision_conflict`) or a missing student (`student_missing`); no other action sets `student`, `ass_no` or `testing_no`. Tests: `only_open_grade_sets_identity`.
- R4: `record_server_score` SHALL change only `server_score`, `server_observed_at` and the description members it is given, refuse a missing grade (`grade_missing`) and a negative score (`score_negative`), and leave every teacher member unchanged. Tests: `a_server_reread_keeps_the_teachers_final_score`.
- R5: `mark_written_items` and `record_final_score` SHALL refuse a `provenance` other than `teacher_confirmed` (`grade_unconfirmed`), a missing grade (`grade_missing`; for `mark_written_items` the engine's `rule_reference_unavailable`, because its `grade_already_final` criterion reads the grade), and a request key or time not of their value type (`invalid_parameter`); `record_final_score` refuses a negative score (`score_negative`); `mark_written_items` refuses a grade that has a final score (`grade_already_final`). Each writes only its own teacher members. Tests: `a_teacher_write_needs_its_word_and_form`.
- R6: A later `record_final_score` on the same grade SHALL replace `final_score`, `basis`, `final_request` and `final_at`; `withdraw_grade` SHALL delete a grade on the teacher's word (`grade_unconfirmed` otherwise, `grade_missing` for none); the action log (`ont log`) keeps every earlier value. Tests: `a_server_reread_keeps_the_teachers_final_score`, `withdraw_grade_needs_the_teachers_word`.
- R7: `sql_student_grades(student)` SHALL return at most 200 rows of the student: `written_pending` rows first, then newest first by `taken_date`, else the date of `final_at`, `written_at` or `server_observed_at`; each row has `grade_state` and `score_of_record`: `final` and `final_score` when a final score exists; else `written_pending` and an empty `score_of_record` when `written_items` is true; else `server_only` and `server_score`. Scores are text; an empty text means none. It is the only place that computes the score of record. Tests: `grades_report_the_score_of_record_pending_first`.
- R8 [draft]: `edu-academy-memory grade <slug> <ass_no> <testing_no>` SHALL apply, in one `ont action batch` and in this order, `open_grade` when the grade does not exist, `record_server_score` with `--server-score <n> --observed-at <utc>`, `mark_written_items` with `--written` (left out of the batch when the stored grade already has `written_items` true or a final score, so a correction that repeats `--written` is not refused), and `record_final_score` with `--final-score <n> --basis <basis>`, each with `--label <text>` and `--taken <date>` when given; at least one of `--server-score`, `--written` and `--final-score` is required (else `usage`), so no grade is left without a score or a mark; times and dates pass the CLI's calendar checks (`check_utc`, `check_date`); `--written` and `--final-score` require `--provenance teacher_confirmed --request <key> --said-at <utc>` (the time of the teacher's word, as the request records it), else `usage`; no member is read from the clock; before any write `grade` reads the grade, and when it already holds every given value (a retry after a lost answer) it answers `already_applied` and applies nothing, else it applies the batch with a request id drawn from the slug, the keys, the given values and the number of `withdraw_grade` actions the action log holds for that grade, so a grade re-written after a withdrawal gets a new id; `--label` passes the stored-name guard of the inquiry writes (`pii_in_text`); every write carries `EDU_ACADEMY_SESSION`. `edu-academy-memory grade <slug> <ass_no> <testing_no> --withdraw --provenance teacher_confirmed --request <key>` applies `withdraw_grade` alone (`--withdraw` with any score flag is `usage`). (no test yet)
- R9 [draft]: `edu-academy-memory brief <slug>` SHALL print, after `## notes (3 newest)`, the section `## grades (6 first of sql_student_grades)`, one line a grade whose prefix holds the scores and whose text holds the label: `- <ass_no>/<testing_no> final <f> teacher_confirmed | server <s> reference | <date>: <label>`, `- <ass_no>/<testing_no> 서술형 채점 대기 | server <s> reference | <date>: <label>`, `- <ass_no>/<testing_no> server <s> | <date>: <label>` (a missing score or date prints `-`); the section's budget is 800 bytes with lines cut at 120 bytes in the label only, so six lines always fit, and `BRIEF_MAX` rises from 6000 to 6800 bytes so that no earlier section's budget changes; a student with no grade prints `none`; more grades than fit print the existing `(+N more)` line. (no test yet)
- R10 [draft]: `edu-academy-memory due <slug> <date>` SHALL add the member `written_grading`, an array of `{ass_no, testing_no, test_label, taken_date, server_score}` of every `written_pending` grade, and keep its other members unchanged. `edu-academy-memory grades <slug>` SHALL print every row of `sql_student_grades` as JSON lines. (no test yet)
- R11 [draft]: Against a version 4 store, where `ont` refuses `sql_student_grades` with `unknown_function`, `brief` SHALL leave out `## grades` and `due` leave out `written_grading`, both otherwise byte-equal to the base; `grade` and `grades` call `sql_student_grades` first and exit with that refusal (`unknown_function`) before any write. (no test yet)
- R12 [draft]: The skills SHALL state: `academy-lesson-day` section 2, after an assessment read, write the server side with `grade ... --server-score --observed-at` and name `due`'s `written_grading`; section 3 and `references/checklist-format.md`, the score of record is the `## grades` line or `score_of_record` of `grades`, a server score of the same test is reported only as reference, a `written_pending` test as `서술형 채점 대기`, a `server_only` score as the server's score and never as the teacher's final score, and a test missing from `brief` is looked up with `grades`; `academy-dailyrecord-authoring` and `academy-counseling`, read `brief` or `grades` before writing any test score, and a score in DailyRecord text or a counseling form is the score of record; every skill, the teacher's final score is written once with `grade ... --final-score` on the teacher's word and never asked again. (no test yet)

## Interface

- Value types `grade_basis` (`teacher_graded_written_answers`, `teacher_regraded`, `other`), `grade_utc`, `grade_request_key`; object type `assessment_grade`; link `grade_student` (reverse `assessment_grades`); function `sql_student_grades`; no view (the function is the one reader).
- Actions and refusals:

| Action | Effect | Refusal codes |
| --- | --- | --- |
| `open_grade` | creates the grade with its identity | `student_missing`, `revision_conflict` |
| `record_server_score` | server members, description | `grade_missing`, `score_negative` |
| `mark_written_items` | `written_items: true`, `written_request`, `written_at`, description | `grade_missing`, `grade_unconfirmed`, `grade_already_final` |
| `record_final_score` | `final_score`, `basis`, `final_request`, `final_at`, description | `grade_missing`, `grade_unconfirmed`, `score_negative` |
| `withdraw_grade` | deletes the grade | `grade_missing`, `grade_unconfirmed` |

- Trust: every agent on the host shares one OS account, so `grade_unconfirmed` checks a value the caller gives; it guards against error, not against an agent that lies. The request key ties each teacher value to a recorded user word that `ap request` holds; the key's existence in the `work` domain is not checked by this domain.
- CLI: `edu-academy-memory grade <slug> <ass_no> <testing_no> [--server-score <n> --observed-at <utc>] [--label <text>] [--taken <date>] [--written] [--final-score <n> --basis <basis>] [--provenance teacher_confirmed --request <key> --said-at <utc>]`, `edu-academy-memory grade <slug> <ass_no> <testing_no> --withdraw --provenance teacher_confirmed --request <key>`, `edu-academy-memory grades <slug>`; refusals keep the engine's code; exit codes as the other writing subcommands.
- Test files: `crates/edu-academy-ontology/tests/academy_memory.rs`, `crates/edu-academy-memory/tests/cli.rs`, `crates/edu-academy-memory/tests/real_engine.rs`.
- Example (invented values): server 91, teacher 78 for testing_no 9000001 reads `final`, `score_of_record 78`; a server re-read of 93 keeps 78; with only the written mark it reads `written_pending` and an empty `score_of_record`.

## Rollback

Before installing version 5 on the host store (when no lesson day is open): run `ont backup` and record the timestamped `backup/academy_memory-<UTC>.sqlite`; to undo, with no process holding the store, put that file back as `<store>/academy_memory.sqlite`, remove `-wal` and `-shm`, and check with `ont describe` that `academy_memory` reports version 4. Grades written after the install are lost by that undo; read them first with `edu-academy-memory grades <slug>`.

## Not included

- Any change of a score on the Academy LMS server; grading written answers by an agent; per-item written-answer records.
- The correct count of `edu-ops assessments` (intent `edu-ops-reliability`).
- An automatic copy of `academy_read.assessment_result` into `assessment_grade`: the server side is written when a session reads it.
- A check in the engine that a new grade's key equals its student, `ass_no` and `testing_no` (the CLI builds the key; `ont` cannot read a key in a criterion).
- Changes to `academy` or `academy_read`.
