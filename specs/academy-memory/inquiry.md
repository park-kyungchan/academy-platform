# Inquiry workflow and reminder kinds in `academy_memory` v4

## Purpose

`ontology/academy-memory.schema.json` version 4 extends the domain `academy_memory` with the
object type `inquiry`, five inquiry lifecycle actions, three optional properties on `reminder`
(`kind`, `lesson_date`, `inquiry`), an `open_inquiries` count in `sql_student_brief`, and a
documented rollback procedure for the host install. The teacher relies on this contract in
lesson-day sessions through `edu-academy-memory`, and the Lead relies on it when installing
version 4 on the host store.

## Requirements

- R1: `ontology/academy-memory.schema.json` SHALL declare `academy_memory` version 4 as an additive upgrade over version 3 (`ont schema plan` reports `breaking: false`, every change `added` or `changed`, and `0` heads affected) while keeping every version 3 object type, action, view, function, and the single `academy` role grant intact. Tests: `file_declares_the_interface`, `a_restore_of_the_backup_returns_version_3`.
- R2: `inquiry` SHALL have the five states `open`, `pending_approval`, `accepted`, `declined`, and `done`; `log_inquiry` SHALL create an inquiry in state `open` and refuse a missing student (`student_missing`), a named missing counseling (`counseling_missing`), or an existing inquiry key (`revision_conflict`). Tests: `an_inquiry_goes_through_its_states`, `an_inquiry_refuses_each_forbidden_order`.
- R3: `request_approval` SHALL move an `open` inquiry to `pending_approval`, set `approval_needed` to `true`, and refuse any missing or non-`open` inquiry (`inquiry_not_open`). Tests: `an_inquiry_goes_through_its_states`, `an_inquiry_refuses_each_forbidden_order`.
- R4: `record_approval` SHALL apply only while the inquiry is `pending_approval`, set `approved_role`, `approved_provenance`, `approved_channel`, and `approved_at`, and refuse any missing or non-`pending_approval` inquiry (`inquiry_not_pending`) or `approved_provenance` `unconfirmed` (`approver_unconfirmed`). Tests: `an_inquiry_goes_through_its_states`, `an_inquiry_refuses_each_forbidden_order`.
- R5: `decide_inquiry` SHALL move an inquiry from `open` or `pending_approval` to `accepted` or `declined`, set `decided_role`, `decided_provenance`, `decided_at`, and optional `outcome`, and refuse a missing or non-decidable inquiry (`inquiry_not_decidable`), a decision other than `accepted` or `declined` (`decision_invalid`), `decided_provenance` `unconfirmed` (`decider_unconfirmed`), or `accepted` while `pending_approval` with no recorded approval (`approval_missing`). Tests: `an_inquiry_goes_through_its_states`, `an_inquiry_refuses_each_forbidden_order`.
- R6: `complete_inquiry` SHALL move an `accepted` inquiry to `done` with `outcome` and `resolved_on`, and refuse any missing or non-`accepted` inquiry (`inquiry_not_accepted`). Tests: `an_inquiry_goes_through_its_states`, `an_inquiry_refuses_each_forbidden_order`.
- R7: `open_reminder` SHALL accept optional `kind` (`follow_up`, `parent_notice`, `grade_write`, `discrepancy`), `lesson_date`, and `inquiry`, refuse a named inquiry that does not exist (`inquiry_missing`), and keep the stored value of any of the three left out on a later apply. Tests: `a_reminder_keeps_its_kind_when_reopened`.
- R8: `sql_student_brief` SHALL return one additional integer column `open_inquiries`, counting the student's inquiries in states `open`, `pending_approval`, and `accepted`, while leaving all existing columns unchanged. Tests: `the_brief_counts_open_inquiries`, `sql_functions_return_prefiltered_summaries`.
- R9: No property is declared for a name, a phone number, an address or a message body; `summary` and `outcome` are teacher-worded text of at most 600 bytes whose content the engine does not check, and the caller (unit `lo-inquiry-cli`) keeps them free of those. Tests: `file_declares_the_interface`.
- R10: Before installing version 4 on the host store, `ont backup` SHALL write the domain's timestamped backup file `backup/academy_memory-<UTC>.sqlite` named in `result.files[].path` (not `backup/academy_memory-install.sqlite`); to undo the install with no process holding the store, replacing `academy_memory.sqlite` with that backup and removing `academy_memory.sqlite-wal` and `academy_memory.sqlite-shm` SHALL reopen the store at version 3 with every head and revision it had at the backup. Tests: `a_restore_of_the_backup_returns_version_3`.
- R11: `edu-academy-memory inquiry log <slug> <received_on> --channel <c> --asker <role> --topic <t> --summary <text> [--lesson-date <date>] [--counseling <date>]` SHALL search the student's inquiries of `received_on` before applying, return `already_applied` with the existing key when one holds the same `topic` and `summary`, otherwise pick the smallest counter `n` from 1 not held in the store and retry the next `n` up to 20 times on `revision_conflict`. Tests: `inquiry_log_picks_counter_is_idempotent_and_retries_conflict`, `an_inquiry_through_every_subcommand`, `a_taken_inquiry_key_takes_the_next_counter`.
- R12: `edu-academy-memory inquiry approval-request|approve|decide|done` SHALL apply `request_approval`, `record_approval`, `decide_inquiry`, and `complete_inquiry`, default `--at` to now (UTC) and `--on` to today in Asia/Seoul (+09:00), treat defaulted `--at` and `--on` as clock parameters excluded from rerun comparison and request-id hashing, and pass engine refusal codes and failed criteria through unchanged. Tests: `inquiry_clock_defaults_leave_out_clock_from_hash_and_rerun`, `an_inquiry_through_every_subcommand`, `inquiry_refusals_carry_the_engines_code`.
- R13: `edu-academy-memory inquiry list [--student <slug>] [--state <s>]` SHALL run one search of `inquiry` with those filters, print `<key> <state> <topic> <asker_role>: <summary>` ordered by `received_on` descending then numeric `n` descending, bound each line to 130 bytes (cutting `summary` at a character boundary with `…`), bound the whole output to 4,000 bytes (counting omitted rows in a last line), and redact phone-number forms in `summary` as `[redacted]`. Tests: `inquiry_list_orders_bounds_and_redacts_phones`, `an_inquiry_through_every_subcommand`, `a_taken_inquiry_key_takes_the_next_counter`.
- R14: `edu-academy-memory remind open` SHALL accept optional `--kind`, `--lesson-date`, and `--inquiry <key>`, sending no parameter for any option left out. Tests: `remind_open_passes_kind_lesson_date_and_inquiry_only_when_given`, `an_inquiry_through_every_subcommand`, `inquiry_refusals_carry_the_engines_code`.
- R15: `edu-academy-memory brief <slug>` SHALL keep its total bound by lowering `## observations (12 newest)` from 2,400 to 2,000 bytes and appending `## inquiries (open)` last with a 400-byte budget and 130-byte entry bound listing `open`, `pending_approval`, and `accepted` inquiries without the key's slug and with phone-number forms redacted; when the `inquiry` search answers `unavailable` (version 3 store), `brief` SHALL omit the section and exit 0. The total bound is `BRIEF_MAX`: 6,000 bytes until version 4, 6,800 bytes since `grade.md` R9 added the `## grades (6 first)` section of 800 bytes after the notes (6,000 bytes on a version 4 store, which has no such section); the test name `brief_stays_within_6000_bytes_on_a_full_store` is historical and keeps its name. Tests: `brief_stays_within_its_budgets`, `brief_of_nothing_says_none`, `brief_leaves_out_inquiries_on_v3_unavailable`, `brief_stays_within_6000_bytes_on_a_full_store`, `brief_lists_open_inquiries`.
- R16: `edu-academy-memory scan` SHALL scan `summary` and `outcome` of every `inquiry` and `text` of every `reminder` that has a `kind` for the phone-number form `(?<![0-9])(?:\+82[-. ]?1[0-9]|01[0-9]|0[2-6][0-9]?)[-. ]?[0-9]{3,4}[-. ]?[0-9]{4}(?![0-9])`, print `{"scanned": n, "hits": n, "keys": [...]}` with no field values, and exit 1 when `hits > 0` (0 otherwise). Tests: `phone_matcher_matches_and_ignores_listed_cases`, `scan_counts_hits_and_exits_one_without_printing_values`, `scan_reports_phone_forms_without_their_text`.
- R17: `inquiry log --summary`, `inquiry decide --outcome`, and `inquiry done --outcome` SHALL refuse with exit 2 and `{"error":{"code":"pii_in_text","field":"<option>"}}` (printing neither the text nor the match) for a phone-number form before any engine call and for the student's stored name after reading the student when the stored name is at least 2 Unicode characters long (a 1-character name is not matched); `inquiry list`, `brief`, and `show inquiry` SHALL print each phone-number form of a stored inquiry `summary` or `outcome` as `[redacted]`, leaving reminders, notes, and observations unchanged. Tests: `phone_redactor_masks_each_match_and_keeps_surrounding_text`, `stored_name_matches_two_or_more_characters_only`, `inquiry_text_guard_refuses_phone_and_stored_name_without_leaking`, `show_inquiry_redacts_phone_forms_in_summary_and_outcome_only`, `scan_reports_phone_forms_without_their_text`.
- R18: Every `action apply` of `edu-academy-memory` SHALL include `"session"` when `EDU_ACADEMY_SESSION` holds 1 to 64 of `[A-Za-z0-9._:-]`, and omit it when absent or malformed, so `ont log` records the caller's session on applied rows. Tests: `session_env_is_sent_only_when_valid`, `an_apply_names_the_session_of_the_environment`.

## Interface

### Schema file

`ontology/academy-memory.schema.json` (`domain: "academy_memory"`, `version: 4`).

### Value types added

- `inquiry_state`: `open`, `pending_approval`, `accepted`, `declined`, `done`
- `inquiry_channel`: `phone_message`, `messenger`, `call`, `in_person`, `other`
- `inquiry_asker`: `parent`, `student`, `vice_principal`, `other`
- `inquiry_topic`: `lesson_content`, `schedule`, `materials`, `assessment`, `other`
- `attestation_provenance`: `human_confirmed`, `self_reported`, `unconfirmed`
- `decider_role`: `teacher`, `vice_principal`, `owner`
- `reminder_kind`: `follow_up`, `parent_notice`, `grade_write`, `discrepancy`

### Object types and links

- `inquiry` (native key `<slug>|<received_on>|<n>`, title `summary`): required `student` (`ref: student`), `received_on` (`iso_date`), `channel` (`inquiry_channel`), `asker_role` (`inquiry_asker`), `topic` (`inquiry_topic`), `summary` (`string`, 600 bytes), `state` (`inquiry_state`); optional `lesson_date` (`iso_date`), `approval_needed` (`boolean`), `decided_role` (`decider_role`), `decided_provenance` (`attestation_provenance`), `decided_at` (`string`, 40 bytes), `approved_role` (`decider_role`), `approved_provenance` (`attestation_provenance`), `approved_channel` (`inquiry_channel`), `approved_at` (`string`, 40 bytes), `outcome` (`string`, 600 bytes), `resolved_on` (`iso_date`), `counseling` (`ref: counseling`), `updated_at` (`string`, 40 bytes).
- `reminder` gains optional `kind` (`reminder_kind`), `lesson_date` (`iso_date`), and `inquiry` (`ref: inquiry`).
- Links added: `inquiry_student` (`inquiry.student` -> `student`, reverse `inquiries`), `reminder_inquiry` (`reminder.inquiry` -> `inquiry`, reverse `inquiry_reminders`).

### Actions and refusals

| Action | Transition / Effect | Refusal codes |
| --- | --- | --- |
| `log_inquiry` | creates `inquiry` in state `open` | `student_missing`, `counseling_missing`, `revision_conflict` |
| `request_approval` | `open` -> `pending_approval`, `approval_needed: true` | `inquiry_not_open` |
| `record_approval` | stays `pending_approval`, sets approval attestation | `inquiry_not_pending`, `approver_unconfirmed` |
| `decide_inquiry` | `open` or `pending_approval` -> `accepted` or `declined`, sets decision attestation and optional `outcome` | `inquiry_not_decidable`, `decision_invalid`, `decider_unconfirmed`, `approval_missing` |
| `complete_inquiry` | `accepted` -> `done`, sets `outcome` and `resolved_on` | `inquiry_not_accepted` |
| `open_reminder` | creates or modifies `reminder` with `status: open`, optional `kind`, `lesson_date`, `inquiry` | `student_missing`, `inquiry_missing` |

### SQL function change

`sql_student_brief` adds column `open_inquiries` (`integer`): count of `inquiry` objects for the student whose `state` is in `('open', 'pending_approval', 'accepted')`.

### CLI text guard and phone-number form

- Phone-number form (hand-written matcher with explicit digit-boundary checks, equivalent to `(?<![0-9])(?:\+82[-. ]?1[0-9]|01[0-9]|0[2-6][0-9]?)[-. ]?[0-9]{3,4}[-. ]?[0-9]{4}(?![0-9])`):
  - Matched (invented examples): `010-0000-0000`, `01000000000`, `010.0000.0000`, `010 0000 0000`, `+82 10-0000-0000`, `02-000-0000`.
  - Not matched (invented examples): `2040-01-02`, `20400102`, `R-20400102-001`, `9780000000000`.
- Stored-name guard: after reading the student (`get("student", slug)`), matches the stored `name` as a substring only when `name` is at least 2 Unicode characters long (for example `Invented Alpha` or `가나` matches; a 1-character name such as `가` or `a` does not match).
- Refusal code: `pii_in_text`, exit 2, field `--summary` or `--outcome`; neither the input text nor the matched substring is printed.
- Session propagation: `EDU_ACADEMY_SESSION`, 1 to 64 bytes of `[A-Za-z0-9._:-]`, sent as `session` on every `action apply`.

### Tests

Test files:
- `crates/edu-academy-ontology/tests/academy_memory.rs` (using `crates/edu-academy-ontology/tests/fixtures/academy-memory-v3.schema.json` for upgrade and rollback verification)
- `crates/edu-academy-memory/src/pii.rs` (unit tests)
- `crates/edu-academy-memory/tests/cli.rs` (stand-in engine tests)
- `crates/edu-academy-memory/tests/real_engine.rs` (real engine tests on an ont-sql scratch directory, including version 3 `brief` compatibility)

| Test | Requirements |
| --- | --- |
| `file_declares_the_interface` | R1, R9 |
| `an_inquiry_goes_through_its_states` | R2, R3, R4, R5, R6 |
| `an_inquiry_refuses_each_forbidden_order` | R2, R3, R4, R5, R6 |
| `a_reminder_keeps_its_kind_when_reopened` | R7 |
| `the_brief_counts_open_inquiries` | R8 |
| `sql_functions_return_prefiltered_summaries` | R8 |
| `a_restore_of_the_backup_returns_version_3` | R1, R10 |
| `phone_matcher_matches_and_ignores_listed_cases` | R16 |
| `phone_redactor_masks_each_match_and_keeps_surrounding_text` | R17 |
| `stored_name_matches_two_or_more_characters_only` | R17 |
| `inquiry_log_picks_counter_is_idempotent_and_retries_conflict` | R11 |
| `inquiry_clock_defaults_leave_out_clock_from_hash_and_rerun` | R12 |
| `inquiry_list_orders_bounds_and_redacts_phones` | R13 |
| `remind_open_passes_kind_lesson_date_and_inquiry_only_when_given` | R14 |
| `brief_stays_within_its_budgets` | R15 |
| `brief_of_nothing_says_none` | R15 |
| `brief_leaves_out_inquiries_on_v3_unavailable` | R15 |
| `inquiry_text_guard_refuses_phone_and_stored_name_without_leaking` | R17 |
| `show_inquiry_redacts_phone_forms_in_summary_and_outcome_only` | R17 |
| `scan_counts_hits_and_exits_one_without_printing_values` | R16 |
| `session_env_is_sent_only_when_valid` | R18 |
| `an_inquiry_through_every_subcommand` | R11, R12, R13, R14, R17 |
| `inquiry_refusals_carry_the_engines_code` | R12, R14 |
| `a_taken_inquiry_key_takes_the_next_counter` | R11, R13 |
| `brief_stays_within_6000_bytes_on_a_full_store` | R15 |
| `brief_lists_open_inquiries` | R15 |
| `scan_reports_phone_forms_without_their_text` | R16, R17 |
| `an_apply_names_the_session_of_the_environment` | R18 |

## Rollback

Before installing `academy_memory` version 4 on the host store (when no lesson day is open):

1. Run `ont backup` and record the timestamped path `backup/academy_memory-<UTC>.sqlite` returned in `result.files[].path`. Do not rely on `backup/academy_memory-install.sqlite`, which `ont schema install` writes itself and a later install overwrites.
2. To undo the install, ensure no process holds the store (`edu-academy-memory`, `ont`, or any reader/writer).
3. Replace `<store>/academy_memory.sqlite` with the recorded `backup/academy_memory-<UTC>.sqlite`.
4. Remove `<store>/academy_memory.sqlite-wal` and `<store>/academy_memory.sqlite-shm` if present.
5. Verify with `ont describe` that `academy_memory` reports version 3 and that every head and revision matches the pre-backup readback.

## Not included

- Lesson-day or counseling skill instructions (covered by unit `lo-inquiry-skills`).
- Machine detection of postal addresses or quoted message bodies (teacher wording rule).
- Content inspection of `summary` or `outcome` inside the engine (guarded by `edu-academy-memory`).
- Host installation of version 4 or the CLI binary (performed by the Lead after merge).
- Any change to `academy` or `academy_read`, lesson-day state objects, school results, parent sends, `broker_observed`, or marking/retention members.
