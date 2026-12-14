# Field lessons (measured on lesson days)

Read before preparing a lesson, making or printing a clinic paper, or counting items. Each line is a mistake an agent made and the cheaper path that was measured.

## Preparing a lesson
- Lesson date is `TZ=Asia/Seoul date +%F`; the host clock is UTC (00:00-08:59 KST is the previous UTC day).
- When the teacher asks you to prepare students or give them work while away, give each student's previous-lesson `homework` field verbatim (with `직전 수업일` and record N; `edu-ops lesson plan` S0 or `previousLesson` of `edu-ops dailyrecord draft`) and let the teacher decide. Do not invent task cards.
- `prestudy` `waiting` means the student uploaded and the teacher's score is not entered yet ("검사 대기"); say it that way.

## Wrong items (오답 번호)
- `edu-ops textbook-results` gives `wrongOrdinals` for book-linked sections only; `edu-ops assessments` has `wrong_ordinals: null` and `edu-ops paper --testing-no` ignores the flag (until the item-level release ships). For workbook (`강아워크북평가`), DT/ZT, 단원평가 or 학력인증평가 attempts read the deprecated `academy_paper_get` with `paperNo` and `testingNo` and no `studentKey`/`studentName` (a student selector switches it to the score view without `attemptDetail`): `attemptDetail.test_info_list[0].multiple_list` then `subjective_list`, item i is wrong when `answer_result_exp` is `X`.
- Never estimate wrong counts from score x item count and never report them as facts.

## Similar clinics: how many items
- `clinicMode: 'multiply'` with `similarCount` 1 (wire `similar.exam_cnt`) makes ONE similar item per pattern (`pat_no`) among the wrong items, not one per wrong item. A workbook type paper (one pattern) gives 1 item however many were wrong; a book section with wrongs in 5 patterns gives 5.
- Predict: distinct `pat_no` of the wrong items (`examList[i].pat_no` of the paper). Confirm after save: the reprint cache entry (below) `printList[paper_type=similar].exam_list.length`. Report only the confirmed count.
- "N~M문항, 섹션 단위로 끊어": take whole sections newest first, add their predicted item counts, stop at the first total in range; never split a section.

## Merging clinics and choosing the layout (0 LMS writes)
- A saved clinic paper has no paperNo. Its print list is kept in the reprint cache `/opt/data/profiles/dc-gang-a-dev/artifacts/clinic-write/reprint/<attemptId>.json` (`scopeKey` `clinic:<sourceTestingNo>`; take the newest `savedAt`). Save with `printPdf: false` when you will merge.
- Merge: concatenate the `similar` entries' `exam_list`, renumber `exam_no` 1..n, keep the first entry's other members, set `paper_type: 'test'`, `create_answer: 0`, and the layout `exam_dispose_type`: `d4` (4 per page), `d2` (2 per page) or `line`. Answer version: `add_answer: 1`, `add_explain: 1`, `exam_dispose_type: 'line'`.
- Section label for every book: prefix each item's `pat_name` with `<book> <section> <kind> · ` (e.g. `가우스플러스 3-3 유형19 · `, `다빈치 2-2 실력다지기 · `, `가우스 5-1 필수예제 · `) and keep `add_pat: 1`; it prints in the item header. Derive it from the source attempt title.
- Render: write `{item, principal: {schoolKey, teacherKey}}` to a JSON file (absolute path), then `edu-ops pdf paper --input <json> --output <pdf> --target pc`; put `--output` under `/tmp` or the print-pdfs artifacts dir when the PDF goes to `academy-gdrive-upload`. `schoolKey` and `teacherKey` are strings; `schoolKey` is the digits in the item's `logo` URL (`school_data/<sk>/`). In `edu-ops pdf paper` (not the academy-mcp clinic path, which accepts several PDFs), `paper_type: 'similar'` with `create_answer: 1` yields two PDFs and is refused `pc_pdf_not_named` with `pcCleanup: incomplete` (files left on the PC): do not use it.
- Prefer this merge to creating a new LMS exam from the items: an exam is an LMS write that duplicates the clinics.

## Finding server papers
- Section DailyTests are server DT/ZT papers `[(2022 개정) 초N] DT/ZT` with `sub_title` `<sem>-<unit>-<section> …` and a `[발전]` twin at the next paperNo or two; sections of one unit are consecutive (gaps hold other academies' papers). Read neighbours of a known code with `edu-ops paper <paperNo>` (about 2.5 s each, sequential) and stop at the next unit.
- Besides the server DT/ZT unit set of [paper-kinds.md](paper-kinds.md), an elementary unit can also have a server unit-test print `[(2022 개정) 초N] 단원평가 - 대단원 총괄` (20 items), in the same block as that unit's `단원평가 - 기본/발전/실력` papers; it differs from the book-linked `[대단원총괄평가]` row the student enters. When the teacher says "대단원 총괄평가 프린트", use the kind that student took for the previous unit (its paper in the student's assessments); with no such precedent list both kinds with codes and ask (paper-kinds.md rule 3).

## DailyRecord (gate G3)
- Records written by hand on 2026-12-11 used the old short unit form (copied from earlier records), and on 2026-12-14 a hand-counted clinic item number was wrong. Compose with `edu-ops dailyrecord draft <student> --date <d> --teacher-notes <notes file> --out <draft file>`: the lines, book and unit labels, counts and code suggestions come from the server; only the teacher's words go into the notes file, verbatim.
- The previous homework grade lands on the record the LMS pairs with today's row; the draft compares it with the `직전 수업일` and refuses the field on a mismatch (`previous_record_pairing_mismatch`). Ask the teacher; never save it around the refusal.
- Check any text before it goes anywhere: `edu-ops dailyrecord check --file <text file> [--field homework]` (exit 2 names the rule codes of writing-rules.md "Validators"). A literal backslash and `n` in a field is `literal_backslash_n`.
- Save only with `edu-ops dailyrecord apply --plan <draft file> --approve <planSha256>` after the teacher approved that draft; an `unverified` answer is settled with `edu-ops dailyrecord reconcile --plan <draft file>`, never by a second apply. Then G4: `edu-ops alimtalk plan`.

## Files and Drive
- Upload with `academy-gdrive-upload` without `--config` (a config flag is refused `test_override_refused`). Join PDFs with `pdfunite`; `pdfjam` is not installed.

## Saving tokens and time
- Put every read the next decision needs in one script; keep results in variables; never repeat a scan.
- Keep a running ledger in the day `STATE.md`: each clinic (source testingNo, items confirmed), each upload (file, bytes), each correction.
