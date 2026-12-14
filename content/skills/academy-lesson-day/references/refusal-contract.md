# Refusal Contract, Bindings & Edge Cases (Reference)

Read this reference only when handling tool refusals, partial results, missing/refused textbook bindings, `sourceTitles` splitting, makeup dates, or `edu-academy-memory` errors.

The tool names below are the deprecated `academy_operations` MCP's. A refusal of the primary CLI carries `causeClass`, `reasonCode`, `checked` and `nextAction` (no `coverage`); a partial `edu-ops` read names what it left out in its own member (`itemDetail` and `itemsHydrationOmissions` of `assessments`, `unavailable` of `lesson plan`, `cache.stale`). The legacy names map as: `academy_textbook_results_get` = `edu-ops textbook-results`, `academy_assessment_results_get` = `edu-ops assessments` (item level with `--testing-no` or `--items`), `academy_dailyrecord_get` = `edu-ops dailyrecord get`, `academy_student_get` = `edu-ops student`, `academy_paper_get` = `edu-ops paper`, `academy_prestudy_get` = `edu-ops prestudy`.

## 1. Refusal & Partial-Result Contract

Every refusal of an `academy_operations` tool and every partial answer reports the same members:

| Member | Meaning & Required Action |
| --- | --- |
| `causeClass` | Classification of the failure (see table below). Any answer carrying `causeClass` is a refusal, not a reading: write it back only as an `UNAVAILABLE` line (section 2). |
| `reasonCode` | Specific refusal code; `status` is `'refused'` or `'unavailable'`. |
| `checked` | Sources the tool already inspected, so the next step does not repeat them. |
| `nextAction` | The single step the tool names. Execute it or report it to the teacher; never repeat the same call unchanged. |
| `coverage` | `{complete, scope, omissions[], truncated}` on partial answers. When `complete: false` or `truncated: true`, report scope and omissions alongside the data; never present absence from a partial answer as absence in the LMS. |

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
   ```bash
   edu-academy-memory observed <slug> <kind> <lesson_date> \
     --at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
     --summary 'UNAVAILABLE <reasonCode> <request id>' \
     --tool <tool>
   ```
   - Here `--at` uses the clock's UTC time to the second because a refusal carries no `observedAt`.
   - `due` then stops listing that kind for that date so the refused read is not repeated that day.
   - An `UNAVAILABLE` line in the brief is a refusal, never a reading: report it with its code and date. It occupies one of the brief's newest-observation slots and `day-close` counts it as an observation of that date.

### `edu-academy-memory` Failures
- Refusal (`{"error":{"code","field","detail"}}`, exit 2) or missing engine (`engine_missing`, exit 3): tell the teacher the code and field, never repeat unchanged, continue the day from local files and live reads required by the gap list, and name any reading that could not be written back in the report.
- Any step no tool supports, or field no tool returns: say so, never invent data, and record as an `ap request` without student data.

## 3. Textbook Binding Resolution & `sourceTitles` Splitting

`academy_textbook_results_get`, `academy_book_report_get`, and `academy_student_brief_get` resolve the book in four layers in order (returned as `bindingSource`):
1. Explicit `courseKey` + `bookNo`
2. Live active-book list (every tuple seen is cached by the owner)
3. `edu-academy-memory` bindings forwarded by the bridge
4. LMS course list (`GetMyCourseList`, active and completed)

### Missing or Refused Bindings
- **No binding in `due`**: Call `academy_textbook_results_get` without `bookLabel` (lists the student's books) or with the teacher's book words as written; write the binding returned via `edu-academy-memory bind <slug> <book_no> --label <bound label word for word> --course-key <courseKey> --at <observedAt> --provenance server_observed`.
- **Binding refused despite `due` listing one** (`archived_book_no_unrecorded`, `textbook_binding_missing_or_ambiguous`, `historical_binding_missing`):
  - Retry `academy_textbook_results_get` once with `courseKey` = binding's `course_key`, `bookNo` = binding's `book_no`, and `studentKey` = student's key (`academy_student_get`). Keys are verified against the LMS, never guessed.
  - Without `sourceTitles`, it returns `reportSummary` and sections (an all-correct section may be omitted from the wrong-item list).
  - Two bindings of one `book_no` with different course keys must be settled by the teacher via `unbind`.
  - If refused again after the read-by-keys, write back `UNAVAILABLE` (section 2) and make no further read of it that date.

### `sourceTitles` Batching & Splitting
- Pass exact titles from the tool's index word for word, at most 12 per call.
- Put today's titles in a call of their own.
- If a multi-title call fails, split once into calls of 1 to 3 titles. If a split call fails, do not split again; handle its failure via section 1/2.
- Before reporting a record missing, run the batch read with exact `sourceTitles`, and name the call and missing field.

## 4. Special Read Edge Cases

- **Makeup date (`보강`)**: When a student attends outside the regular schedule, name-and-date tools may answer `native_dailyrecord_occurrence_unverified`. Read that date's DailyTest via `academy_assessment_results_get` (`testType: 'dailytest'`, `startDate` = `endDate` = that date). No tool reads a makeup occurrence's DailyRecord (BLG-20261120-001): tell the teacher and do not repeat `academy_dailyrecord_get` for it.
- **Handover student baseline**: Use `academy_student_get` (`courses[]` with `teacherName`, `workbooks[]`, `classStatus[]`; `includeUnits`/`courseKey` adds units), `academy_assessment_results_get` for period tests, `academy_prestudy_get` for pre-study, and `academy_dailyrecord_get` with `teacherKey` for a prior teacher's DailyRecord (reports `prior_teacher_scope_forbidden` when the LMS restricts cross-teacher reads). Record the initial handover baseline once in `edu-academy-memory` (`observed`/`note`).
- **Dates & coverage**: `academy_assessment_results_get` defaults to the last 90 days without paging away; its `coverage` states what was read, and DailyTest attempts carry no date of their own (never assign one). `sourceDate.literal` is the month/day applied, not the lesson date.
- **Missing data fallback**: Without a working tool result, use only teacher-supplied facts, memory, or saved local files, naming source, date, and coverage.
