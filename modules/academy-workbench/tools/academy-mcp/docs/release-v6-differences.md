# Release v6: what changed against v5

Release v6 is the 22-tool entity surface of `release/surface.json` ([specs/academy-mcp/tool-surface.md](../../../../../specs/academy-mcp/tool-surface.md)). Release v5's per-tool fixture (`tests/fixtures/release-v5-tools.json`) was removed with the retired tools, and no test compares v5 with v6 any more. What `tests/release-tools.test.ts` checks now: the dailyrecord endpoint registers exactly the surface's tools but the bridge's own `academy_runtime_identity`; every member and `required` that a displayed schema shows is taken by the registered schema; and the date members take the natural forms. This page keeps the v6 changes that a caller still meets; the rows that only described v5 tools are gone.

## Admission gates (saved endpoint only)

Commit `1a038a6` removed `src/owner-admission.ts` and `src/metadata-admission.ts`: no student list, date window or metadata selector list gates a read. A launch that still passes `--dailyrecord-admission` or `--metadata-admission` (a path and a SHA-256) is accepted and the arguments gate nothing (`src/dailyrecord-tools.ts`).

## Input schemas

| Change | v5 | v6 | Reason |
| --- | --- | --- | --- |
| Request identity: `purpose` and `currentRequestRef` | both required, strings of 1 to 256 characters | optional: the server fills a member left out (`purpose`: the tool name; `currentRequestRef`: a new `auto-<uuid>`), and the answer returns the values used | The read tools take the words a teacher or a model uses ([read input](read-input.md)). |
| Date members | `YYYY-MM-DD` only | a string described as `YYYY-MM-DD`, `today`/`오늘`, `yesterday`/`어제`, `M월 D일`, `M/D` or `M-D`, resolved in Asia/Seoul; an unreadable date is refused with `date_form_unsupported_use_yyyy_mm_dd_today_yesterday_or_month_day` | The same ([read input](read-input.md#dates)). |
| `academy_dailyrecord_get` | `lessonDate` and a `view` selector | `date` (default today) or `dates` (up to 14), `teacherKey`; no selector | U3b/U4: flat entity reads, no selector that forbids another member. |
| `memoAnswer` `no_addition` of the write tools' `context` | `{kind: "no_addition", requestRef}`, `requestRef` required | `requestRef` optional: the server binds it to the request's own ref. The blocker `lessonMemo:no_addition_preserves_existing_memo` stays when `lessonMemo` is proposed | ERR-20261118-003. |
| Memo bound | no description | the description states the bound the review applies to a `lessonMemo` text: at most 400 units, a non-ASCII character counts 2 | A session learns the bound before a review holds the memo (ERR-20261124-002). |
| Book key members of `academy_textbook_results_get` and `academy_book_report_pdf_get` | a label only | `bookLabel`, or `courseKey` + `bookNo` (with `studentKey` or `studentName`), for an active or a completed book | Four-layer key resolution (specs/academy-mcp/direct-key-lookup.md). |

## Answers

The answers of `academy_dailyrecord_get` carry, for each known value of `dailyTestAssessment` and `previousHomeworkAssessment`, its source page label as `fields[].before.label` (`attendance` has none), and `assessmentCodeLabels`, keyed like `assessmentCodeTables`, maps every code to its label. Both come from `JOURNAL_HTTP_SOURCE_CONTRACT.assessmentLabels`, the radio labels the live read checks (BLG-20261116-005). A refusal or partial answer of any tool carries `causeClass`, `reasonCode`, `checked`, `nextAction` and, when partial, `coverage`.

## Retired tools

`retiredToolNames` of `src/consolidated-tools.ts` lists every tool that a registry or surface may no longer name (`academy_runtime_inspect`, `academy_student_resolve`, `academy_dailytest_history`, `academy_paper_inspect`, `academy_textbook_section_results_get`, `academy_clinic_paper_status_get`, `academy_item_lookup`, `academy_lms_schedule_get`, `academy_student_history_get` and the earlier ones); the installer drops them from any registry or surface that still names them (`src/runtime-release.ts`). The skills under `content/skills/` name none of them (`tests/skills-content.test.ts`).
