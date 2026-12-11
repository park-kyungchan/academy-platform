# edu-academy-memory

One command that reads and writes a student's memory in the domain `academy_memory` (`ontology/academy-memory.schema.json`, described in `docs/academy-memory.md`). The command doesn't open the store file and doesn't call the Academy's server. It runs the host's engine as a process: the program in `EDU_ONT_BIN`, or `/usr/local/bin/ont` when that variable is unset. `--version` prints `edu-academy-memory <version>` and exits `0` before reading any config, store, or file. `--store <path>`, given before the subcommand, is passed to the engine, so the command can run on a scratch store. Every engine process it starts runs with `ONT_ROLE=academy`, whatever the command's own environment holds: the schema's one grant is held by the role `academy` (`docs/academy-memory.md`, Grants). Where the roles file does not list the caller with `academy`, every write is refused `role_not_admitted` by the engine. When `EDU_ACADEMY_SESSION` holds 1 to 64 of the engine's session characters (`[A-Za-z0-9._:-]`), every `action apply` and every `action batch` sends it as `session` so `ont log` records the caller's session; absent or malformed, no `session` is sent.

Every value below is invented.

## Reads

| Subcommand | Example | Answer |
| --- | --- | --- |
| `brief <slug>` | `edu-academy-memory brief stu-a` | text of at most 6,000 bytes in seven sections (six on a v3 store; see below) |
| `show <type> <key>` | `edu-academy-memory show observation 'stu-a\|dailytest\|2040-01-02\|2040-01-02T09:00:00Z'` | one object whole, as text: `<type> <key>`, `head: <revision>`, then `<property>: <value>` per property (`show inquiry` redacts phone-number forms in `summary` and `outcome` as `[redacted]`) |
| `roster` | `edu-academy-memory roster` | one line per active or onboarding student: `<slug>\tclass_slot=<v>\tmemory_as_of=<v>` (`class_slot` is `none` when absent, `memory_as_of` is `-`) |
| `due <slug> <lesson_date>` | `edu-academy-memory due stu-a 2040-01-02` | `{"student","lesson_date","memory_as_of","have":[{"kind","observed_at"}],"due":[kinds],"bindings":[{"book_no","course_key","book_label"}]}` |
| `inquiry list [--student <slug>] [--state <s>]` | `edu-academy-memory inquiry list --student stu-a` | one line per inquiry (`<key> <state> <topic> <asker_role>: <summary>`), ordered by `received_on` desc then counter `n` desc as a number, each line at most 130 bytes (cut at a character boundary with `…`), within 4,000 bytes (`(+<k> more)` for rows left out); phone-number forms in `summary` print as `[redacted]` |
| `scan` | `edu-academy-memory scan` | `{"scanned": n, "hits": n, "keys": [...]}` scanning `summary` and `outcome` of every inquiry and `text` of every reminder that has a `kind` for phone-number forms; prints no value; exits `1` when `hits > 0`, else `0` |

`brief` reads everything through the engine's `search`. It follows every continuation and sorts the results itself; it never uses a view. Each section has its own byte budget, which covers the separating blank line, the heading, every entry line and the section's last line:

| Section | Budget | Entry line at most | Entry |
| --- | --- | --- | --- |
| `## student` | 1,000 | what is left | `slug`, `name`, `status`, `class_slot`, the three server ids, `memory_as_of`, `updated_at`, `surface` |
| `## bindings (active)` | 700 | 160 | `- book_no=<n> course_key=<k> label=<label>`, in book-number order |
| `## observations (12 newest)` | 2,000 | 180 | `- <kind> <lesson_date> <observed_at>: <summary>` |
| `## notes (3 newest)` | 1,200 | 370 | `- <lesson_date> <provenance>: <text>` |
| `## reminders (open)` | 400 | 110 | `- <id> (student\|class)[ due <date>]: <text>`: the student's own reminders and those of the whole class |
| `## counselings (2 newest)` | 300 | 120 | `- <date> <status>: <purpose>` |
| `## inquiries (open)` | 400 | 130 | `- <received_on>\|<n> <state> <topic> <asker_role>: <summary>` for states `open`, `pending_approval` and `accepted`, ordered by `received_on` desc then `n` desc as a number, phone-number forms redacted as `[redacted]`. Omitted on a v3 store where the `inquiry` search answers `unavailable`. |

In a brief, a control character (a line break, for example) is printed as a space. A text over its bound is cut at a character boundary and ends `… (+<n> bytes)`. `show` prints the whole text. An observation's key is `<slug>|<kind>|<lesson_date>|<observed_at>`, so it can be built from the fields its line prints; a binding's whole label is also in `due`. An entry that doesn't fit in what is left of its section is left out together with every entry after it, and the section's last line is then `(+<k> more)`. A section with no entries prints `none`.

`due` reads every observation of the student and date with a search that has both equalities. `due` lists the kinds among `dailyrecord`, `prestudy`, `section_results`, `dailytest` and `clinic` that have no observation for that date. It also lists the active bindings with their exact keys.

## Writes

| Subcommand | Example | Action |
| --- | --- | --- |
| `student <slug> --name <text> [--student-id <d> --course-id <d> --membership-id <d> --status <s> --class-slot <text>]` | `edu-academy-memory student stu-a --name 'Invented Student' --status active --class-slot slot-1` | `register_student` |
| `surface <slug> --text <text or @file>` | `edu-academy-memory surface stu-a --text @surface.md` | `set_surface` |
| `bind <slug> <book_no> --label <text> [--course-key <k> --role <text> --status active\|candidate --at <utc>] --provenance <p>` | `edu-academy-memory bind stu-a 1234 --label 'Invented Book 2-1' --course-key CK-12 --at 2040-01-02T08:00:00Z --provenance server_observed` | `bind_textbook` |
| `unbind <slug> <book_no>` | `edu-academy-memory unbind stu-a 1234` | `retire_binding` |
| `observed <slug> <kind> <lesson_date> --at <utc> --summary <text or @file> [--tool <t> --record <id>]` | `edu-academy-memory observed stu-a dailytest 2040-01-02 --at 2040-01-02T09:00:00Z --summary '8 of 10' --record rec-1` | `record_observation` |
| `note <slug> <lesson_date> --provenance <p> --text <text or @file>` | `edu-academy-memory note stu-a 2040-01-02 --provenance teacher_confirmed --text @note.md` | `write_lesson_note` |
| `remind open <id> --text <text> [--student <slug> --due <date> --kind <k> --lesson-date <date> --inquiry <key>] --provenance <p>` | `edu-academy-memory remind open r-1 --text 'bring the invented sheet' --student stu-a --due 2040-01-09 --kind follow_up --lesson-date 2040-01-02 --inquiry 'stu-a\|2040-01-02\|1' --provenance planned` | `open_reminder` |
| `remind close <id>` | `edu-academy-memory remind close r-1` | `close_reminder` |
| `counsel prepare <slug> <date> --purpose <text> --form @<file> [--stored-at <text>]` | `edu-academy-memory counsel prepare stu-a 2040-01-05 --purpose 'invented purpose' --form @form.md --stored-at counsel/stu-a.md` | `prepare_counseling` |
| `counsel result <slug> <date> --result @<file>` | `edu-academy-memory counsel result stu-a 2040-01-05 --result @result.md` | `record_counseling` |
| `counsel close <slug> <date>` | `edu-academy-memory counsel close stu-a 2040-01-05` | `close_counseling` |
| `inquiry log <slug> <received_on> --channel <c> --asker <role> --topic <t> --summary <text> [--lesson-date <date>] [--counseling <date>]` | `edu-academy-memory inquiry log stu-a 2040-01-05 --channel call --asker parent --topic schedule --summary 'move Thursday class earlier'` | `log_inquiry` |
| `inquiry approval-request <key>` | `edu-academy-memory inquiry approval-request 'stu-a\|2040-01-05\|1'` | `request_approval` |
| `inquiry approve <key> --by <role> --provenance <p> --channel <c> [--at <utc>]` | `edu-academy-memory inquiry approve 'stu-a\|2040-01-05\|1' --by vice_principal --provenance human_confirmed --channel in_person` | `record_approval` |
| `inquiry decide <key> accepted\|declined --by <role> --provenance <p> [--outcome <text>] [--at <utc>]` | `edu-academy-memory inquiry decide 'stu-a\|2040-01-05\|1' accepted --by teacher --provenance human_confirmed --outcome 'agreed'` | `decide_inquiry` |
| `inquiry done <key> --outcome <text> [--on <date>]` | `edu-academy-memory inquiry done 'stu-a\|2040-01-05\|1' --outcome 'moved slot and informed parent'` | `complete_inquiry` |
| `day-close <lesson_date> <slug>...` | `edu-academy-memory day-close 2040-01-02 stu-a stu-b` | `close_lesson_day` for each student |
| `grade <slug> <ass_no> <testing_no> [--server-score <n> --observed-at <utc>] [--label <text>] [--taken <date>] [--written] [--final-score <n> --basis <basis>] [--provenance teacher_confirmed --request <act-rq-key> --said-at <utc>]` | `edu-academy-memory grade stu-a 11 9000001 --server-score 62 --observed-at 2040-01-02T08:00:00Z --written --final-score 46 --basis teacher_graded_written_answers --provenance teacher_confirmed --request act-rq-00000000000000000000000000000001 --said-at 2040-01-03T04:05:06Z` | one `action batch` of `open_grade`, `record_server_score`, `mark_written_items`, `record_final_score` |
| `grade <slug> <ass_no> <testing_no> --withdraw --provenance teacher_confirmed --request <act-rq-key>` | `edu-academy-memory grade stu-a 11 9000001 --withdraw --provenance teacher_confirmed --request act-rq-00000000000000000000000000000002` | `withdraw_grade` (as a batch of one) |

Every write prints `{"action","key","outcome"}`. Before applying, a write reads its object with `get`; for `get`, the refusal `unavailable` means the object doesn't exist. If the object already holds every value the call would set, the command applies nothing and the outcome is `already_applied`. Otherwise the request id is `eam-` followed by 60 hexadecimal digits of the SHA-256 of the action, its parameters (an `@file` argument by the file's contents) and the object's head revision, or `new` when there is no object. So running the same call twice changes nothing the second time, and setting a state again after another state was set applies. `student` without `--status` passes the stored status; for a new student, `--status` is required. `bind` without `--status` passes `active`. `stored_at` is set only by `counsel prepare`, because `prepare_counseling` is the only action that takes it.

`grade` writes one test attempt of a student (`<slug>|<ass_no>|<testing_no>`, the server's keys) and prints `{"action":"grade","key","outcome","applied":[action names]}`. `--written` and `--withdraw` take no value; every other option takes one. At least one of `--server-score`, `--written`, `--final-score` and `--withdraw` is required (else `usage`). `--server-score` goes with `--observed-at`, `--final-score` with `--basis` (`teacher_graded_written_answers`, `teacher_regraded` or `other`), and `--written` or `--final-score` need `--provenance teacher_confirmed --request <key> --said-at <utc>` (the time of the teacher's word, as the request records it); `--request` and `--said-at` with neither is `usage`, as is a `--provenance` other than `teacher_confirmed` with `--written`, `--final-score` or `--withdraw`. `--withdraw` stands alone with `--provenance` and `--request`. Every flag given without its pair, a score that is not an integer, and a `--withdraw` with any other flag are `usage`, exit 2, before any call to the engine; a time or a date breaking its form is `invalid_input`, and so is an `ass_no` or `testing_no` that is not 1 to 32 digits. A negative score is an integer and reaches the engine, which refuses it (`submission_criteria`, failed `score_negative`).

`grade` runs in this order: `ont fn sql_student_grades` first (a store before version 5 refuses it `unknown_function`, exit 2, and nothing is written), the stored-name guard of `--label` (`pii_in_text`, exit 2, no text printed), then a `get` of the grade. A grade whose head is a retraction (withdrawn) counts as missing for what is opened, for the hold check and for `--withdraw`. The batch holds, in this order, `open_grade` when the grade is missing, `record_server_score` with `--server-score`, `mark_written_items` with `--written` unless the stored grade has `written_items` true or a final score (so a correction that repeats `--written` is not refused), and `record_final_score` with `--final-score`; `--label` and `--taken` ride on each action. When the grade already holds every given value, or the batch is empty, the answer is `already_applied` with `applied: []` and nothing is called (`--written` counts as held when `written_items` is true or a final score exists; `written_request` and `written_at` are not compared). A batch empty because only `--label` or `--taken` differ is `usage`: they need `--server-score` or `--final-score`. `--withdraw` on a missing or withdrawn grade answers `already_applied`. The batch's request id is `eam-` and 60 hexadecimal digits of the SHA-256 of the slug, the keys, every value given and the head revision the grade read answered (a retraction's revision included, `new` only when the grade never existed), so a grade written again after a withdrawal, or corrected back to an earlier value, does not replay its earlier batch; its items are named by their action. When the engine itself answers `already_applied`, so does `grade`, with `applied: []`. Any other refusal keeps the engine's code and its failed criteria, and the batch is applied all or none. `action batch` needs an engine build at or after the one that introduced it.

`observed` refuses an `--at` earlier than `<lesson_date>T00:00:00+09:00` (the lesson date's start in Asia/Seoul) with `observed_before_lesson_date`, field `--at`, exit 2, and writes nothing, so a reading made before the lesson cannot mark that lesson's kind as read and `due` still lists it on the lesson day. The rule holds for a write-back whose summary begins `UNAVAILABLE` as for any other observation. An `--at` on or after the start is recorded as before.

`day-close` refuses a student with `nothing_read` when the store holds neither an observation nor a note of that student and date. For every other student it applies `close_lesson_day` with the clock's UTC time as `updated_at`. That time is left out of the comparison and of the request id. It prints one line per student on standard output, either `{"action","key","outcome"}` or `{"error":{...}}`, and exits 1 when any student was refused.

`inquiry log` picks the smallest counter `n` from 1 whose key `<slug>|<received_on>|<n>` is not held in the store, retrying with the next `n` up to 20 times on `revision_conflict`. Before any apply it searches the student's inquiries of `received_on`; one with the same `topic` and `summary` answers `already_applied` with its key and applies nothing. On `inquiry approve` and `inquiry decide`, `--at` defaults to now (UTC); on `inquiry done`, `--on` defaults to today in Asia/Seoul (+09:00). Defaulted `--at` and `--on` are clock parameters, left out of the rerun comparison and the request-id hash.

Inquiry `summary` and `outcome` are the teacher's own words and must hold neither addresses nor quoted messages (a wording rule, not machine-detected). Before any apply, `inquiry log --summary`, `inquiry decide --outcome` and `inquiry done --outcome` refuse phone-number forms (before any engine call) and the student's stored name when it is at least 2 characters long (after reading the student) with `pii_in_text`, exit 2, printing neither the text nor the match. `inquiry list`, `brief` and `show inquiry` print each phone-number form of a stored inquiry `summary` or `outcome` as `[redacted]`; reminders, notes and observations keep their existing output, and `scan` finds phone-number forms in inquiries and kinded reminders.

## Import

`edu-academy-memory [--store <path>] import <directory> [--dry-run]` turns the memory the teacher's sessions wrote as Markdown into store objects, and can be run again: a second run of an unchanged directory creates nothing and moves no object's revision. It only reads the directory; the directory is an argument and no path is built into the command. It writes through the writes above (`student`, `surface`, `bind`, `unbind`, `remind`, `note`, `day-close`), each of which applies nothing where the object already holds the values.

Under `<directory>/students` it reads:

| File | Read |
| --- | --- |
| `REGISTRY.md` | The table with the header `Slug`, `Student Name`, `studentId`, `courseId`, `membershipId`, `Status`, `Class Slot`, `Directory`: one student a row (`register_student`; the status in lower case; an id cell of `-` or empty is left out). A line before the table with a reminder id and the word `OPEN` or `CLOSED` is a reminder of the whole class: its text is the line without the id and the word (and the brackets or marks that are empty without them), its provenance `local_state`. |
| `<slug>/profile.md` | The table with the columns `ID`, `Status`, `Summary`, `Provenance`: one reminder a row (`remind open`, then `remind close` when the status is `CLOSED`); the provenance is the first tag of its cell, in lower case. A reminder id is `R-YYYYMMDD-<KEY>` (capitals, digits, `-`) or `R-YYYYMMDD-NNN`, at most 32 bytes. |
| `<slug>/textbook-ledger.md` | Every table with a `bookNo` column; the rows of one book number are merged before any write. The label and the course key come from a table with `Verbatim bookLabel` when there is one, else from `Book Name` and `courseKey`; the role (`Role / Track`), the provenance (first tag), the status and the time (`Observed / Confirmed At`, kept only when it is a UTC time) come from the first row that has a value. Status `ACTIVE` binds; a status that contains `CANDIDATE` binds with status `candidate`; any other binds and unbinds. |
| `<slug>/progress-log.md` | Each section headed `## YYYY-MM-DD`, with or without text after the date (heading line included), is a note of that date with the provenance `local_state`, its text the section word for word, trailing blank lines left out. Two sections of one date are joined in file order with an empty line. A text over 8,000 bytes is cut at a character boundary and ends with the line `(cut)`, 8,000 bytes at most. Other `##` headings are not read; a heading that begins like a date but is none is a parse entry. After the notes `day-close` is applied with the newest note's date; a student with no dated section gets none, so `roster` shows `-` as its `memory_as_of`. |
| `<slug>/CONTEXT.md` | The bullets (and their indented continuation lines) under the heading that contains `Current Surface`, up to the next heading of the same or a higher level: `surface`, cut at 2,000 bytes. |
| `<slug>/hindsight-staging.jsonl` | Not imported; only its lines are counted. |

A table is a Markdown table with a leading `|`; `\|` in a cell is a `|`; fenced blocks are skipped. The students imported are the rows of the registry. A row whose status is not a value of the schema, or whose slug, name or ids are not valid, is a parse entry and the student is skipped whole. A row whose directory `students/<slug>` is missing is registered and is a parse entry. A directory under `students/` without a row, but for `_template`, is a parse entry and is not read. A file that does not exist is not an error; a file that cannot be read as UTF-8 is a parse entry. A reminder id that appears twice in the run is imported once and the second is a parse entry. A book with no label, no provenance or no status, a row with no `bookNo` or one that is not 1 to 32 digits, a reminder with an unknown status, no summary or no known provenance are parse entries.

For a pair (`bind` then `unbind`, `remind open` then `remind close`) the import first reads the object: when it already holds the pair's final state with the same values, it writes neither and counts one `already_applied`. A pair that writes counts one `created`.

A real run prints one JSON object on standard output:

```json
{"students": {"<slug>": {"created": 0, "already_applied": 0, "refused": 0, "staging_lines": 0}},
 "class_reminders": {"created": 0, "already_applied": 0, "refused": 0},
 "parse": [{"path": "students/<slug>/profile.md", "line": 7, "reason": "..."}]}
```

`path` is relative to the directory and `line` is 1-based (0 for a file or a directory as a whole). Nothing a run can read is held back by another row's failure. A refusal by the engine is counted and one line `{"refused":{"owner","action","code","field"}}` goes to standard error, with no text of the record. The exit is 0 when `parse` is empty and nothing was refused, else 1; an engine that cannot be run is `engine_missing`, exit 3, as everywhere. `--dry-run` parses the directory, builds the same list of writes and applies none; it does not call the engine, and prints `{"students": {"<slug>": {"planned": {"<action>": <count>}, "staging_lines": 0}}, "class_reminders": {"planned": {}}, "parse": []}`, with exit 0 when `parse` is empty, else 1. A directory without `students/REGISTRY.md` or without a table of students, a missing directory argument and an unknown option are refused (`invalid_input` or `usage`, exit 2).

## Input and refusals

- A slug and a reminder's id are 1 to 32 bytes of ASCII letters, digits, `.`, `_` and `-`.
- A date is `YYYY-MM-DD`.
- `--at` takes only `YYYY-MM-DDTHH:MM:SSZ`.
- A `book_no` is 1 to 32 digits.

Input that breaks these rules is refused with `invalid_input` before any call to the engine.

A refusal is one line on standard error, `{"error":{"code","field","detail"}}`, with exit 2. The code is the engine's own when the engine refused (for example `submission_criteria`, `invalid_parameter`, `revision_conflict`, `unavailable`, or `role_not_admitted` and `not_granted` when the caller lacks the role `academy`). Otherwise it is one of the command's own codes: `usage`, `invalid_input`, `observed_before_lesson_date`, `nothing_read`, `student_missing` or `pii_in_text`. `student_missing` is used by `brief`, `due`, `show student` and `day-close` for a slug that has no student. When the engine can't be run, or answers something that isn't its JSON, the code is `engine_missing` with exit 3. `day-close` exits 1 in place of 2.

## Tests

- `tests/cli.rs` runs the command against a stand-in engine of the test's own, so no engine is needed. The stand-in is a script in the test's temporary directory; where that directory doesn't allow executing files, the test runs its own executable instead. The stand-in records the `ONT_ROLE` of each call; `every_engine_call_claims_the_academy_role` asserts it is `academy` whether the command runs with `ONT_ROLE=lead` or without it.
- `tests/fixtures/import-class` and `import-clean` are invented workspaces that hold every form the import reads; the tests whose names begin with `import` run them against a fake store the stand-in keeps in a file, so a second run can be compared with the first.
- `tests/real_engine.rs` is ignored by default. It runs every subcommand against a real engine on a scratch ont-sql directory (`store`, created with mode `0700`) in its own temporary directory. Before installing the schema it writes `store/roles.json`, which lists the owner of that directory with the roles `academy` and `lead`; without it every write is refused `role_not_admitted`. Its test `a_work_role_reads_no_memory_on_the_second_core` asserts on that same directory that a search of each type with the role `lead` or with none answers `unavailable` and with `academy` one object:

```sh
# EDU_ONT_BIN names a build of the pinned engine, not the host's ont: the
# `ont*` rev of the workspace Cargo.toml (`action batch` is there since 959d61c).
ENGINE_SRC=<checkout of lifecycle-platform at that rev>/engine
cargo build --locked --manifest-path "$ENGINE_SRC/Cargo.toml" -p ont --target-dir "$ENGINE_OUT"
EDU_ONT_BIN="$ENGINE_OUT/debug/ont" cargo test --locked -p edu-academy-memory --test real_engine -- --ignored
# only the import test: add the filter `import` before `--ignored`; only the grade tests: `grade`
```
