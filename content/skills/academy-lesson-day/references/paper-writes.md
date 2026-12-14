# Paper, CISM & Clinic Writes (Reference)

Read this reference only when executing a weekly CISM write, creating/printing a wrong-note or clinic paper, creating/assigning an FA or unit-exam paper, or printing an existing paper PDF. Every write happens only on explicit teacher request in the current session, after review and teacher approval, and when no hold in the day's `STATE.md` forbids it.

## 1. Weekly CISM Write (`academy_cism_weekly_review` / `academy_cism_weekly_save`)

Run only when the teacher asks to update a weekly CISM, in four calls:

1. **Read current state.** `academy_cism_get` with `date` (week). Keep `report.reportSha256` and each field's current value.
2. **Review.** `academy_cism_weekly_review` with:
   - `date`
   - `expectedReportSha256`
   - `request`: `{ requestRef: "<ap request id of teacher's words>", instruction: "<teacher's message verbatim>" }`
   - `changes[]`: `{ fieldRef, before, after, evidenceRefs: ["<dated sources of the new text>"] }`
3. **Approve & Save.** After the teacher approves the reviewed changes, call `academy_cism_weekly_save` with the same `date`, `expectedReportSha256`, `request`, `changes`, and `reviewDigest`.
4. **Readback.** Call `academy_cism_get` and compare every field.

On any failure, stop: never repeat the save for a field.

## 2. Wrong-Note (`오답지`) & Clinic Paper (`클리닉지`) Creation

Run only when the teacher asks to create a paper for one student, in two phases:

### Phase 1: `academy_clinic_paper_review` (read-only)
- **Wrong-note paper (`오답지`)**: student, `courseKey`, `bookNo` (and optional `testingNos` from `academy_textbook_results_get`).
- **Clinic paper (`클리닉지`)**: student, `sourceTestingNo` (from a section with `clinicEligible: true`), `clinicMode` (`'multiply'`, `'divide'`, or `'custom'`), `createSimilar` and/or `createAdvance` (with `similarCount`, `advanceCount`, or for `'custom'` a `patList`).
- Returns the exact `change`, `postedParameters` (parameters it would post), and a `reviewToken` valid for 15 minutes.
- A clinic review of a source attempt without a wrong item (a 100-point attempt) is refused with `clinic_no_wrong_items` before a token exists: check `clinicEligible` first (`wrongCount > 0`).

Item count: `multiply` x1 makes one similar item per wrong-item pattern, not per wrong item; confirm the count from the reprint cache after save. Merging several clinics into one paper with a 2- or 4-per-page layout and section labels: [field-lessons.md](field-lessons.md).

### Phase 2: `academy_clinic_paper_save`
Show both `change` and `postedParameters` to the teacher. Only after the teacher approves, call `academy_clinic_paper_save` with `reviewToken`, `userApproved: true`, and the reviewed `change` unchanged. Add `printPdf: true` when the teacher also wants the papers printed.

Several papers in one approval: show all the reviews for the approval, then for each paper in turn take a fresh review right before its save (review, save, next). A save with `printPdf: true` can take minutes, so reviews taken together expire (`review_token_expired`, 15 min) before the last saves; a fresh review of an approved target with the same `change` is not a new approval.

### Outcomes, Reconciliation & Refusal Codes

| Outcome / Code | Meaning & Next Step |
| --- | --- |
| `status: 'saved'` | LMS answered a non-empty `print_list` and read-only readback confirmed the scope (`paperKeys` is `[]` when papers carry no key; `printListKeys` then names their members). |
| `clinic_nothing_created` | LMS answered `{result: 'OK', print_list: []}`: no paper was created, the attempt is closed, and a new review is not blocked. |
| `status: 'unverified'` | Readback did not confirm the write. Never call save again; call `academy_clinic_paper_review` for the same target once more to settle the attempt by readback. |
| `reconcile_blocks_retry` | LMS cannot show whether the paper was made. The teacher inspects the LMS by hand; never retry blindly. |
| Failed `pdf` on `printPdf: true` | Never a reason to call save again. Report `reasonCode`, `pcDiagnostic.detailCode`, and `failure.evidenceLocator` (which name the failing check of the PC output) as an `ap request`. |
| `public_scope_forbidden`, `review_token_expired`, `ledger_unavailable`, `wire_hash_mismatch` | Call ends with no write: report the code and stop. |

## 3. FA / Unit-Exam Paper (`시험지`) Creation & Assignment

Run only when the teacher asks to create and assign an exam paper to named students, in two phases:

### Phase 1: `academy_exam_paper_review` (read-only)
- Arguments:
  - `testName`, `testgubunNo`
  - `targets`: `[{studentName, studentKey}]`, one entry per named student (no class, grade, or academy-wide target)
  - `start`, `end` (`YYYY-MM-DDTHH:MM`), `testingMinutes`
  - Item source (one of): `courseNo` (unit exam: the course's own 30 items), `sourcePaperNo` (existing paper whose items are copied), or `items` (`[{key, type}]` with `type` `'obj'`, `'sbj'`, or `'des'`).
- Returns the exact `change`, a `preview`, and a `reviewToken` valid for 15 minutes.

### Phase 2: `academy_exam_paper_save`
Show `preview` to the teacher. Only after the teacher approves, call `academy_exam_paper_save` with `reviewToken`, `userApproved: true`, and the reviewed `change` unchanged.

### Outcomes, Reconciliation & Refusal Codes

| Outcome / Code | Meaning & Next Step |
| --- | --- |
| `status: 'saved'` | Every step was read back and confirmed. |
| `status: 'unverified'` or refusal with `effectStatus: 'unknown'` | Never call save again. Call `academy_exam_paper_review` for the same students once more to settle by readback: `persisted` = done; `partially_persisted` with a `testno` = paper is saved and only assignment remains (show it and save that change); `partially_persisted` without a token = a new review starts a new paper. |
| `reconcile_blocks_retry` | Lists the `studentKeys` of the open attempt: review again with exactly those students, or the teacher inspects the LMS by hand; never retry blindly. |
| `assign_duplicate`, `check_munhang_*` | Paper is not assigned or not saved: report the code and run review again. |
| `class_target_deferred`, `public_scope_forbidden`, `review_token_expired`, `ledger_unavailable`, `wire_hash_mismatch` | Call ends: report the code and stop. |

## 4. Printing Existing Papers (`academy_paper_print_pdf_get`)

Only when the teacher asks to print an existing paper (`인쇄용 시험지`, `정답지`, `채점지`) or one attempt's score paper:
- Call `academy_paper_print_pdf_get` with `paperNo` and `printCase` (`'teacher_paper'` default, `'student_paper'`, or `'answer_paper'`), or `testingNo` with the student.
- Answers `pdfs[]` (`outputPath`, `sha256`, `pageCount`) and makes no Academy write.
- Refusals: `pc_unreachable` (teacher's PC is off), `pc_busy` (teacher is currently printing there — try later).
- Clinic papers (`클리닉지`) are printed by `academy_clinic_paper_save` with `printPdf: true`, not by this tool.
