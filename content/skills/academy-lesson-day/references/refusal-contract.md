# Refusal Contract, Bindings & Edge Cases (Reference)

Read this reference only when handling `edu-ops` refusals, partial results, missing/refused textbook bindings, makeup dates, or `edu-academy-memory` errors.

## 1. Refusal & Partial-Result Contract

Every `edu-ops` refusal reports the same structured members (exit `2` for input/policy refusal, exit `3` for upstream/lock/runtime unavailable):

| Member | Meaning & Required Action |
| --- | --- |
| `causeClass` | Classification of the failure (see table below). Any answer carrying `causeClass` is a refusal, not a reading: write it back only as an `UNAVAILABLE` line (section 2). |
| `reasonCode` | Specific refusal code; `status` is `'refused'` or `'unavailable'`. |
| `checked` | Sources the command already inspected, so the next step does not repeat them. |
| `nextAction` | The single step the command names. Execute it or report it to the teacher; never repeat the same call unchanged. |

A partial `edu-ops` read names what it left out in its own member (`itemDetail` and `itemsHydrationOmissions` of `assessments`, `unavailable` of `lesson plan`, `cache.stale`). Never present absence from a partial answer as absence in the LMS.

### `causeClass` Escalation Table

| `causeClass` | Meaning | Action |
| --- | --- | --- |
| `system_error` | Server or LMS failed | Tell the teacher the code and short cause; no automatic retry. |
| `parser_drift` | Source page changed shape | Report as an `ap request` (`code@path:line`, no student data). |
| `permission_block` | LMS or safety gate refused | Do not attempt to work around it; report to the teacher. |
| `no_data` | LMS holds nothing for that input | State this clearly; never invent or fill missing values. |
| `invalid_input` | Call argument was invalid | Correct the named argument once; never repeat unchanged. |

## 2. `UNAVAILABLE` Write-Back & `ap request`

When a live read is refused for access or admission, `paper_scope_unresolved`, or any of `textbook_binding_missing_or_ambiguous`, `archived_book_no_unrecorded`, `historical_key_unverified`, `historical_binding_ambiguous` after the retry by keys (section 3):

1. Record it without student data as an `ap request` (teacher's words, or `code@path:line`). `edu-lessons` keeps no local error or backlog ledger.
2. Write it back immediately, before any other read:
   ```sh
   edu-academy-memory observed <slug> <kind> <lesson_date> \
     --at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
     --summary 'UNAVAILABLE <reasonCode> <request id>' \
     --tool edu-ops
   ```
   - Here `--at` uses the clock's UTC time to the second because a refusal carries no `observedAt`.
   - `due` then stops listing that kind for that date so the refused read is not repeated that day.
   - An `UNAVAILABLE` line in the brief is a refusal, never a reading: report it with its code and date. It occupies one of the brief's newest-observation slots and `day-close` counts it as an observation of that date.

### `edu-academy-memory` Failures
- Refusal (`{"error":{"code","field","detail"}}`, exit 2) or missing engine (`engine_missing`, exit 3): tell the teacher the code and field, never repeat unchanged, continue the day from local files and live reads required by the gap list, and name any reading that could not be written back in the report.
- Any step no tool supports, or field no tool returns: say so, never invent data, and record as an `ap request` without student data.

## 3. Textbook Binding Resolution

`edu-ops textbook-results`, `edu-ops report book`, and `edu-ops brief` resolve books using explicit `courseKey` + `bookNo`, the live active-book list, `edu-academy-memory` bindings, and `GetMyCourseList` (active and completed).

### Missing or Refused Bindings
- **No binding in `due`**: Run `edu-ops textbook-results <student> --fresh` to inspect active books, then write the binding returned via `edu-academy-memory bind <slug> <book_no> --label <bound label word for word> --course-key <courseKey> --at <observedAt> --provenance server_observed`.
- **Binding refused despite `due` listing one** (`archived_book_no_unrecorded`, `textbook_binding_missing_or_ambiguous`, `historical_binding_missing`):
  - Retry once with explicit `--course-key <course_key> --book-no <book_no>` from the memory binding and the student's numeric key (`edu-ops student`). Keys are verified against the LMS, never guessed.
  - Two bindings of one `book_no` with different course keys must be settled by the teacher via `unbind`.
  - If refused again after the read-by-keys, write back `UNAVAILABLE` (section 2) and make no further read of it that date.

## 4. Special Read Edge Cases

- **Makeup date (`보강`)**: When a student attends outside the regular schedule, check that date's DailyTest via `edu-ops assessments <student> --type dailytest --start-date <d> --end-date <d> --fresh` and read DailyRecord with `edu-ops dailyrecord get <student> --date <d> --fresh`.
- **Handover student baseline**: Use `edu-ops student <student> --teacher <teacherKey>` (`courses[]`, `workbooks[]`, `classStatus[]`), `edu-ops assessments <student> --teacher <teacherKey>`, `edu-ops prestudy <student> --teacher <teacherKey>`, and `edu-ops dailyrecord get <student> --date <d> --teacher <teacherKey>` (reports `prior_teacher_scope_forbidden` when the LMS restricts cross-teacher reads). Record the initial handover baseline once in `edu-academy-memory` (`observed`/`note`).
- **Dates & coverage**: `edu-ops assessments` defaults to a bounded window; DailyTest attempts carry no lesson date of their own (never assign one). `sourceDate.literal` is the month/day applied, not the lesson date.
- **Missing data fallback**: Without a working tool result, use only teacher-supplied facts, memory, or saved local files, naming source, date, and coverage.
