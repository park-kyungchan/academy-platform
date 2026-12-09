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

### Tests

`crates/edu-academy-ontology/tests/academy_memory.rs` (using `crates/edu-academy-ontology/tests/fixtures/academy-memory-v3.schema.json` for upgrade and rollback verification):

| Test | Requirements |
| --- | --- |
| `file_declares_the_interface` | R1, R9 |
| `an_inquiry_goes_through_its_states` | R2, R3, R4, R5, R6 |
| `an_inquiry_refuses_each_forbidden_order` | R2, R3, R4, R5, R6 |
| `a_reminder_keeps_its_kind_when_reopened` | R7 |
| `the_brief_counts_open_inquiries` | R8 |
| `sql_functions_return_prefiltered_summaries` | R8 |
| `a_restore_of_the_backup_returns_version_3` | R1, R10 |

## Rollback

Before installing `academy_memory` version 4 on the host store (when no lesson day is open):

1. Run `ont backup` and record the timestamped path `backup/academy_memory-<UTC>.sqlite` returned in `result.files[].path`. Do not rely on `backup/academy_memory-install.sqlite`, which `ont schema install` writes itself and a later install overwrites.
2. To undo the install, ensure no process holds the store (`edu-academy-memory`, `ont`, or any reader/writer).
3. Replace `<store>/academy_memory.sqlite` with the recorded `backup/academy_memory-<UTC>.sqlite`.
4. Remove `<store>/academy_memory.sqlite-wal` and `<store>/academy_memory.sqlite-shm` if present.
5. Verify with `ont describe` that `academy_memory` reports version 3 and that every head and revision matches the pre-backup readback.

## Not included

- CLI verbs in `edu-academy-memory` (covered by unit `lo-inquiry-cli`).
- Lesson-day or counseling skill instructions (covered by unit `lo-inquiry-skills`).
- Content inspection of `summary` or `outcome` inside the engine (guarded by the caller).
- Host installation of version 4 (performed by the Lead after merge).
- Any change to `academy` or `academy_read`, lesson-day state objects, school results, parent sends, `broker_observed`, or marking/retention members.
