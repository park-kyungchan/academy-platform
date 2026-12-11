# The Academy memory domain

`ontology/academy-memory.schema.json` declares the domain `academy_memory`, version 5: what the teacher and the agent know about each student, and as of when. It is installed in the host's Ontology store beside the domain `work` and declares that domain's namespace. The test `crates/edu-academy-ontology/tests/academy_memory.rs` checks, installs and applies it with the engine this workspace pins.

**The Academy's server is the authority of the records.** This domain holds readings of them, each with its time: a binding with its `observed_at`, an observation with its `observed_at` and the server's `record_id`, and the student's `memory_as_of`, the last lesson date whose records the memory holds. A record the server holds after a student's `memory_as_of` has not been read yet: a reader asks the server for those records only. Nothing here is a copy of a record as an authority, and no action calls anything outside the store.

## Identity

`student_id` is the id by which the domains of `ontology/academy.schema.json` and `ontology/academy-read.schema.json` know the same student. This domain adds no second identity, only the slug the teacher's files use as the key. The types `registered_book`, `lesson_record` and `section_attempt` of `academy_read` are that domain's spool of the server's records, and they are not installed on the host. `textbook_binding` and `observation` are the teacher's and the agent's readings with their as-of time. Neither replaces the other. An observation carries the server's record id, so a later unit can link the two once that domain is installed.

This domain cannot share a store with `ontology/academy.schema.json`, which declares a type `student` of its own.

## Types

Every type is owned by the store and keyed by its native key, which the caller gives in the Id. The engine does not check that a key equals the properties it is made of; the caller builds it as stated.

The times `updated_at`, `observed_at` and `written_at` are UTC strings of the form `YYYY-MM-DDTHH:MM:SSZ`, at most 40 bytes. The caller of the action that writes a time sets it; the engine bounds its length only. A date (`iso_date`) is `YYYY-MM-DD`; a server key (`key_digits`) is 1 to 32 digits.

| Type | Native key | Properties (bytes; required in bold) |
| --- | --- | --- |
| `student` | the slug | **`slug`** (100), `name` (100), `student_id`, `course_id`, `membership_id` (key_digits), **`status`** (student_status), `class_slot` (100), `surface` (2,000: the few facts a lesson starts from), `memory_as_of` (iso_date), `updated_at` |
| `textbook_binding` | `<slug>\|<book_no>` | **`student`**, **`book_no`** (key_digits), `course_key` (40), `book_label` (600: word for word as the server names it), `role` (200), **`status`** (binding_status), `provenance`, `observed_at` |
| `observation` | given by the caller | **`student`**, **`kind`** (observation_kind), **`lesson_date`**, **`observed_at`**, `tool` (100), `record_id` (100), **`summary`** (1,500) |
| `lesson_note` | `<slug>\|<lesson_date>` | **`student`**, **`lesson_date`**, **`text`** (8,000), **`provenance`**, `written_at` |
| `reminder` | the reminder's id | `student` (none for a reminder of a whole class), **`text`** (600), **`status`** (reminder_status), `due` (iso_date), `provenance`, `updated_at`, `kind` (reminder_kind), `lesson_date` (iso_date), `inquiry` (ref `inquiry`) |
| `counseling` | `<slug>\|<date>` | **`student`**, **`date`** (iso_date), `purpose` (600), `form` (8,000), `result` (8,000), **`status`** (counseling_status), `stored_at` (300) |
| `inquiry` | `<slug>\|<received_on>\|<n>` | **`student`**, **`received_on`** (iso_date), **`channel`** (inquiry_channel), **`asker_role`** (inquiry_asker), **`topic`** (inquiry_topic), `lesson_date` (iso_date), **`summary`** (600), **`state`** (inquiry_state), `approval_needed` (boolean), `decided_role` (decider_role), `decided_provenance` (attestation_provenance), `decided_at` (40), `approved_role` (decider_role), `approved_provenance` (attestation_provenance), `approved_channel` (inquiry_channel), `approved_at` (40), `outcome` (600), `resolved_on` (iso_date), `counseling` (ref `counseling`), `updated_at` (40) |
| `assessment_grade` | `<slug>\|<ass_no>\|<testing_no>` | **`student`**, **`ass_no`**, **`testing_no`** (key_digits, the server's keys), `test_label` (200), `taken_date` (iso_date), `server_score` (integer: the server's score, which counts every written item as correct; reference only), `server_observed_at` (grade_utc), `written_items` (boolean), `written_request` (grade_request_key), `written_at` (grade_utc), `final_score` (integer: the teacher's final score, the score of record), `basis` (grade_basis), `final_request` (grade_request_key), `final_at` (grade_utc) |

A view argument may hold only ASCII letters, digits and `._:/-`. A slug is passed as the argument `student`, so it is written in those characters.

A lesson's daily record, a pre-study, its report, the section results, a daily test and a clinic are each an observation of their `kind` (`dailyrecord`, `prestudy`, `prestudy_report`, `section_results`, `dailytest`, `clinic`; also `metadata` and `other`), with the server's record id. A student's progress is the lesson notes together with the student's `memory_as_of`.

The value types:

- `provenance`: `server_observed`, `teacher_confirmed`, `local_state`, `planned`, `unconfirmed`.
- `student_status`: `onboarding`, `active`, `paused`, `transferred`, `archived`.
- `binding_status`: `active`, `candidate`, `retired`.
- `reminder_status`: `open`, `closed`.
- `counseling_status`: `prepared`, `held`, `closed`.
- `inquiry_state`: `open`, `pending_approval`, `accepted`, `declined`, `done`.
- `inquiry_channel`: `phone_message`, `messenger`, `call`, `in_person`, `other`.
- `inquiry_asker`: `parent`, `student`, `vice_principal`, `other`.
- `inquiry_topic`: `lesson_content`, `schedule`, `materials`, `assessment`, `other`.
- `attestation_provenance`: `human_confirmed`, `self_reported`, `unconfirmed`.
- `decider_role`: `teacher`, `vice_principal`, `owner`.
- `reminder_kind`: `follow_up`, `parent_notice`, `grade_write`, `discrepancy`.
- `grade_basis`: `teacher_graded_written_answers`, `teacher_regraded`, `other`.
- `grade_utc`: `YYYY-MM-DDTHH:MM:SSZ`; `grade_request_key`: `act-rq-` and 32 lower-case hex digits.

## Links

Each reference to `student` is a many-to-one link, named forward and reverse as follows:

| Link | Reverse from `student` |
| --- | --- |
| `binding_student` (`textbook_binding`) | `bindings` |
| `observation_student` (`observation`) | `observations` |
| `note_student` (`lesson_note`) | `lesson_notes` |
| `reminder_student` (`reminder`) | `reminders` |
| `counseling_student` (`counseling`) | `counselings` |
| `inquiry_student` (`inquiry`) | `inquiries` |
| `grade_student` (`assessment_grade`) | `assessment_grades` |
| `reminder_inquiry` (`reminder` -> `inquiry`) | `inquiry_reminders` (from `inquiry`) |

## Actions

A parameter is named like the property it sets; the object an action writes is the parameter of its type (`student`, `binding`, `observation`, `note`, `reminder`, `counseling`, `inquiry`, `grade`), a full Id. An optional parameter left out leaves the property as it was.

| Action | Parameters | Effect | Refusals |
| --- | --- | --- | --- |
| `register_student` | `student`, `slug`, `status`; optional the other properties of `student` | creates or modifies the student | none of its own |
| `set_surface` | `student`, `surface` | sets `surface` | `student_missing` |
| `bind_textbook` | `binding`, `student`, `book_no`, `status`; optional `course_key`, `book_label`, `role`, `provenance`, `observed_at` | creates or modifies the binding | `student_missing` |
| `retire_binding` | `student`, `binding` | sets the binding's `status` to `retired` | `student_missing`, `binding_missing` (the binding does not exist) |
| `record_observation` | `observation`, `student`, `kind`, `lesson_date`, `observed_at`, `summary`; optional `tool`, `record_id` | creates or modifies the observation by its key | `student_missing` |
| `write_lesson_note` | `note`, `student`, `lesson_date`, `text`, `provenance`; optional `written_at` | creates or modifies the note | `student_missing` |
| `open_reminder` | `reminder`, `text`; optional `student`, `due`, `provenance`, `updated_at`, `kind`, `lesson_date`, `inquiry` | creates or modifies the reminder with `status` `open`; without `student` it is a reminder of a whole class | `student_missing` (a named student does not exist), `inquiry_missing` (a named inquiry does not exist) |
| `close_reminder` | `reminder`; optional `updated_at` | sets `status` `closed` | `reminder_not_open` (the reminder does not exist, or its status is not `open`) |
| `prepare_counseling` | `counseling`, `student`, `date`; optional `purpose`, `form`, `stored_at` | creates the counseling with `status` `prepared` | `student_missing`; an existing key is refused by the engine (`revision_conflict`) |
| `record_counseling` | `counseling`, `result` | sets `result` and `status` `held` | `counseling_missing` |
| `close_counseling` | `counseling` | sets `status` `closed` | `counseling_missing` |
| `close_lesson_day` | `student`, `lesson_date`, `updated_at` | sets `memory_as_of` to `lesson_date`, and `updated_at` | `student_missing` |
| `log_inquiry` | `inquiry`, `student`, `received_on`, `channel`, `asker_role`, `topic`, `summary`; optional `lesson_date`, `counseling`, `updated_at` | creates the inquiry with `state` `open` | `student_missing`, `counseling_missing`; an existing key is refused by the engine (`revision_conflict`) |
| `request_approval` | `inquiry`; optional `updated_at` | sets `state` `pending_approval` and `approval_needed` `true` | `inquiry_not_open` |
| `record_approval` | `inquiry`, `approved_role`, `approved_provenance`, `approved_channel`, `approved_at`; optional `updated_at` | records approval attestation while `pending_approval` | `inquiry_not_pending`, `approver_unconfirmed` |
| `decide_inquiry` | `inquiry`, `decision`, `decided_role`, `decided_provenance`, `decided_at`; optional `outcome`, `updated_at` | sets `state` to `accepted` or `declined` with decision attestation | `inquiry_not_decidable`, `decision_invalid`, `decider_unconfirmed`, `approval_missing` |
| `complete_inquiry` | `inquiry`, `outcome`, `resolved_on`; optional `updated_at` | sets `state` `done`, `outcome`, and `resolved_on` | `inquiry_not_accepted` |
| `open_grade` | `grade`, `student`, `ass_no`, `testing_no`; optional `test_label`, `taken_date` | creates the grade with its identity (no other action sets it) | `student_missing`; an existing key is refused by the engine (`revision_conflict`) |
| `record_server_score` | `grade`, `server_score`, `server_observed_at`; optional `test_label`, `taken_date` | sets the server side; no teacher member changes | `grade_missing`, `score_negative` |
| `mark_written_items` | `grade`, `provenance`, `written_request`, `written_at`; optional `test_label`, `taken_date` | sets `written_items` `true`, `written_request`, `written_at` | `grade_unconfirmed` (`provenance` other than `teacher_confirmed`), `grade_already_final`; a missing grade is the engine's `rule_reference_unavailable`, because `grade_already_final` reads the grade |
| `record_final_score` | `grade`, `final_score`, `basis`, `provenance`, `final_request`, `final_at`; optional `test_label`, `taken_date` | sets or replaces `final_score`, `basis`, `final_request`, `final_at` | `grade_missing`, `grade_unconfirmed`, `score_negative` |
| `withdraw_grade` | `grade`, `provenance`, `request` | deletes the grade, on the teacher's word; `ont log` keeps what it held | `grade_missing`, `grade_unconfirmed` |

A refusal by a criterion is the engine's code `submission_criteria`, with the criterion's code in `failed`. For example, `record_observation` for a student that was never registered answers `submission_criteria` with `failed` `["student_missing"]`. Every action except `register_student` that names a student who does not exist is refused this way. A value of the wrong form or over its bound is `invalid_parameter`.

## Views

Each view is a table over one type. A view with the argument `student` takes the student's slug.

| View | Over | Rows | Columns |
| --- | --- | --- | --- |
| `student_card` | `student` | the student whose `slug` equals the argument | slug, name, status, class slot, student id, course id, membership id, memory as of, updated at, surface |
| `student_bindings` | `textbook_binding` | the student's bindings with `status` `active`, by book number | key, book number, course key, book label, role, provenance, observed at |
| `student_observations` | `observation` | the student's observations, newest `observed_at` first, at most 12 | observed at, kind, lesson date, tool, record id, summary |
| `student_notes` | `lesson_note` | the student's notes, newest `lesson_date` first, at most 3 | lesson date, provenance, written at, text |
| `student_reminders` | `reminder` | the student's reminders with `status` `open`, by key | key, text, due, provenance, updated at |
| `student_counselings` | `counseling` | the student's counselings, newest `date` first, at most 2 | date, status, purpose, stored at, form, result |
| `roster` | `student` | students whose `status` is `active` or `onboarding`, by key | key, name, class slot, memory as of |
| `open_reminders` | `reminder` | every reminder with `status` `open`, of a student or of a whole class, by key | key, student, text, due, provenance, updated at |

## Grants

There is one grant: the principal `agent`, with the role `academy` and scope `{}`, reads and derives every type and may apply every action. No grant has no role. Version 1 held the same reads, derives and actions under a grant without a role; version 2 added the `academy` role; version 3 added SQL functions and global views; version 4 adds `inquiry`, its actions, reminder kinds, and `open_inquiries` on `sql_student_brief`; version 5 adds `assessment_grade`, its five actions (`open_grade`, `record_server_score`, `mark_written_items`, `record_final_score`, `withdraw_grade`) and the function `sql_student_grades`, all in the same grant.

`edu-academy-memory` claims the role `academy` on every engine call (`ONT_ROLE=academy` on each engine process it starts) and forwards `EDU_ACADEMY_SESSION` (when 1 to 64 of `[A-Za-z0-9._:-]`) as `session` on every `action apply`. The engine admits a claimed role only when the roles file lists the caller with it: on the present core the file `roles.json` beside the store file, on the second core `DIR/roles.json` of `--sql-store DIR`. An action applied without the role `academy` is refused: `role_not_admitted` when the caller claims a role the roles file does not list for it (or there is no roles file), `not_granted` when the role claimed holds no grant of the action or no role is claimed. Reads on the present core take no role. On the second core a read binds its role: a caller without `academy` (a caller with a role of `work` alone, for example) reads no object of this domain. The second core keeps one file per domain, so the backup file of `work` holds no object of this domain either.

## A lesson day and a counseling

The skills `academy-lesson-day` and `academy-counseling` (under `content/skills/`) make a session start from this domain, through the command `edu-academy-memory` (`crates/edu-academy-memory/README.md`). The Academy's server stays the authority; the memory says which of its records were already read, and as of when.

A lesson day, for each scheduled student:

1. `brief <slug>` and `due <slug> <lesson_date>`, before any live read. The student's memory is read from the store, not from the per-student files the import took; a student's counseling file, which the import does not take, is read as before.
2. A live read of the Academy's server only for a kind that `due` lists, or that the teacher asks to be read fresh, at most one per kind. A read is keyed by the `book_no` and `course_key` of the binding `due` prints, never by a shortened label; a tool that takes only a label gets `book_label` word for word. Reads stay one at a time, on the one account.
3. After each live read, `observed` with the tool's `observedAt` as `--at` and a summary of what the lesson needs from it; a binding the read shows is written with `bind`.
4. The teacher's words that should outlast the day go to `note` with the provenance `teacher_confirmed`; a reminder goes to `remind`.
5. At the end of the day, `day-close <lesson_date>` for the students of the day, which sets each one's `memory_as_of` to that date. Every student it refuses (`nothing_read`) is reported to the teacher.

A DailyRecord saved and read back, and a pre-study review the teacher accepted, are each written with `observed` too.

A counseling:

1. `brief <slug>`, then a form in the sections Purpose, Background, Lessons so far, Results, Homework and Points for the call, shown to the teacher.
2. When the teacher accepts it, `counsel prepare <slug> <date>` with the purpose and the form. A copy leaves the host only at the teacher's word, and where it went is given as `--stored-at` in that same call, because `prepare_counseling` cannot run again on the same key.
3. After the call, the teacher's words become `counsel result`; a follow-up is a reminder; `counsel close` when the teacher says the matter is closed.

Writes to the Academy's server (a DailyRecord or CISM save, a print, a message to a parent) still happen only at the teacher's request; the writes above go to the store only.

## Teacher-final grades

The Academy server scores a test as if every written (서술형) answer were correct, so its score can be higher than the teacher's. An `assessment_grade` holds the server's score as read (reference only) beside the teacher's written-items mark and final score of the same attempt (`testing_no`). Teacher members are written only on `provenance` `teacher_confirmed` with the key of the request that holds the teacher's word; `grade_unconfirmed` checks a value the caller gives and guards against error, not against an agent that lies. `sql_student_grades(student)` is the one place that computes the score of record: at most 200 rows, `written_pending` first, then newest first; `grade_state` is `final` (`score_of_record` is `final_score`), `written_pending` (`written_items` true, no final score; empty `score_of_record`) or `server_only` (`server_score`). Scores are text; an empty text means none. See `specs/academy-memory/grade.md` for the contract and the rollback of the version 5 install.

## Not here

This domain has no erase rule or other security measure. A role guards against error among callers of one uid and is no boundary: every agent on the host runs as that uid and may claim any role the roles file lists for it. Installing version 4 or 5 on the host is a host step, taken only with the user's acceptance of its proposal; importing the students is a host step too. See `specs/academy-memory/inquiry.md` and `specs/academy-memory/grade.md` for the version 4 and version 5 contracts and host install rollback procedures.
