# Field lessons (measured on lesson days)

Read before preparing a lesson, making or printing a clinic paper, or counting items. Each line is a mistake an agent made and the cheaper path that was measured.

## Preparing a lesson
- Lesson date is `TZ=Asia/Seoul date +%F`; the host clock is UTC (00:00-08:59 KST is the previous UTC day).
- When the teacher asks you to prepare students or give them work while away, give each student's previous-lesson `homework` field verbatim (with `직전 수업일` and record N; `edu-ops lesson plan` S0 or `previousLesson` of `edu-ops dailyrecord draft`) and let the teacher decide. Do not invent task cards.
- `prestudy` `waiting` means the student uploaded and the teacher's score is not entered yet ("검사 대기"); say it that way.

## Wrong items (오답 번호, 정답 수, 문항라벨)
- Every attempt family (book section, workbook `강아워크북평가`, DT/ZT, 단원평가, 대단원총괄평가, 학력인증평가) has item-level results: `edu-ops assessments <student> --testing-no <testing_no> --fresh` (`correct_count`, `wrong_ordinals`, `items[].lectureKey` = 문항라벨, `result`), or `--items` for every row. On 2026-12-14 an agent read a just-entered 대단원총괄평가 with a plain `assessments` call, saw `correct_count: null` and told the teacher the server had no wrong numbers; the `--testing-no` read had them all. A plain read now marks such rows (`data.itemDetail.status: not_read` with its `nextAction`); follow it before answering.
- When the teacher asks about a test just entered, read that attempt by `--testing-no` at once and report 정답 수, 오답 번호 and each wrong item's 문항라벨 and `patName`.
- Never estimate wrong counts from score x item count and never report them as facts.
- Name each attempt with its date (`taken_date`) when listing wrong items or clinic candidates. An attempt of an earlier unit is reported as earlier work with its date, and a section the teacher judged complete is not proposed again (the teacher asked "1-2 필수예제는 예전 단원 아니야? 언제쯤 것이지?" when an old section was offered as today's).

## Scores of attempts with 서술형 items
- The server grades `des` (서술형) items as correct until the teacher grades them (`items[].result: O`, `score` = `maxScore`), so `score`, `correct_count` and `wrong_ordinals` of an attempt with 서술형 items are upper bounds. On 2026-12-15 an agent reported a 학력인증평가 as "서버 85점, 오답 1·4·7·13·14" and flagged a conflict with the DailyRecord's 62점; the 62점 was right (final score after the teacher graded the 6 서술형 items, 25~30, 4점 each), the server 85점 assumed them all correct.
- Before quoting any score of an attempt, check `items[].type` for `des` (book sections can hold `des` items too). Then read `edu-academy-memory due` `written_grading` and `grades <slug>` (`score_of_record`): a `final` grade is the score; `서술형 채점 대기` is reported as such. Never present a server-vs-record difference as a "discrepancy" or a mistake of the record without this check.
- The teacher's final score and the ordinals the teacher marked wrong in 서술형 are not on the server. Ask for them (one question) before a clinic is proposed from such an attempt, and record the final score with `edu-academy-memory grade ... --written --final-score` (the `due` command's `written_grading` then empties).
- A parent-facing DailyRecord line gives the final score (`학력인증평가 응시, 결과 62점`) and never the words `채점`, `서버` or "서술형 정답 가정" (writing-rules T4).

## Similar clinics: how many items
- `clinicMode: 'multiply'` with `similarCount` 1 (wire `similar.exam_cnt`) makes ONE similar item per pattern (`pat_no`) among the wrong items, not one per wrong item. A workbook type paper (one pattern) gives 1 item however many were wrong; a book section with wrongs in 5 patterns gives 5.
- Predict: distinct `pat_no` of the wrong items (`examList[i].pat_no` of the paper). Confirm after save: the reprint cache entry (below) `printList[paper_type=similar].exam_list.length`. Report only the confirmed count.
- "N~M문항, 섹션 단위로 끊어": take whole sections newest first, add their predicted item counts, stop at the first total in range; never split a section.

## Merging clinics and choosing the layout (0 LMS writes)
- First choice: `edu-ops lesson apply` (gate G1) saves the approved clinics and renders one merged clinic paper with section labels, student and answer versions; for clinics already saved, `edu-ops pdf merge --clinic <attemptId,...> --variant both --dispose d4 --output <pdf>` (`--dry-run` previews the count; section badges for every book). To add an existing LMS paper to the clinics, pass `--paper-no <n>` together with `--allow-paper-sources` (without it the mix refuses `paper_merge_non_clinic_source`); a DT/ZT paper is never merged (`paper_merge_dt_source`): print it as its own original. The hand merge below is the fallback for a case these do not cover.
- A saved clinic paper has no paperNo. Its print list is kept in the reprint cache `/opt/data/profiles/dc-gang-a-dev/artifacts/clinic-write/reprint/<attemptId>.json` (`scopeKey` `clinic:<sourceTestingNo>`; take the newest `savedAt`). `edu-ops lesson apply` and `edu-ops clinic save` always save without auto-printing so you can merge with `edu-ops pdf merge`.
- Merge: concatenate the `similar` entries' `exam_list`, renumber `exam_no` 1..n, keep the first entry's other members, set `paper_type: 'test'`, `create_answer: 0`, and the layout `exam_dispose_type`: `d4` (4 per page), `d2` (2 per page) or `line`. Answer version: `add_answer: 1`, `add_explain: 1`, `exam_dispose_type: 'line'`.
- Page count of `d4`: the layout fills the columns of a page in list order and never back-fills, and an item whose `exam_height` (`exam_size_list` entry of its `exam_type`) is large (about 700 or more) takes a whole column, so the items listed after it start in the next column and a page can end half empty. Do not replace a good item to get a shorter paper and do not force 4 items per page: put the tall items last (the other items keep their order), render, read `pages` of the answer, and try one more order only if it gave more pages than the item heights need; a page with fewer than 4 items is fine. Measured: 8 items with one of `exam_height` 719 rendered as 3 pages in list order and as 2 pages with that item last (the same item first gave 3 pages). `edu-ops pdf paper` refuses an existing `--output` (`output_exists`): give every render a new file name.
- Section label for every book: prefix each item's `pat_name` with `<book> <section> <kind> · ` (e.g. `가우스플러스 3-3 유형19 · `, `다빈치 2-2 실력다지기 · `, `가우스 5-1 필수예제 · `) and keep `add_pat: 1`; it prints in the item header. Derive it from the source attempt title.
- Render: write `{item, principal: {schoolKey, teacherKey}}` to a JSON file (absolute path), then `edu-ops pdf paper --input <json> --output <pdf> --target pc`; put `--output` under `/tmp` or the print-pdfs artifacts dir when the PDF goes to `academy-gdrive-upload`. `schoolKey` and `teacherKey` are strings; `schoolKey` is the digits in the item's `logo` URL (`school_data/<sk>/`). `create_answer: 1` yields two PDFs (`<out>.pdf` and `<out>-2.pdf`).
- Prefer this merge to creating a new LMS exam from the items: an exam is an LMS write that duplicates the clinics.

## Finding server papers
- Section DailyTests are server DT/ZT papers `[(2022 개정) 초N] DT/ZT` with `sub_title` `<sem>-<unit>-<section> …` and a `[발전]` twin at the next paperNo or two; sections of one unit are consecutive (gaps hold other academies' papers). Read neighbours of a known code with `edu-ops paper <paperNo>` (about 2.5 s each, sequential) and stop at the next unit.
- Besides the server DT/ZT unit set of [paper-kinds.md](paper-kinds.md), an elementary unit can also have a server unit-test print `[(2022 개정) 초N] 단원평가 - 대단원 총괄` (20 items), in the same block as that unit's `단원평가 - 기본/발전/실력` papers; it differs from the book-linked `[대단원총괄평가]` row the student enters. When the teacher says "대단원 총괄평가 프린트", use the kind that student took for the previous unit (its paper in the student's assessments); with no such precedent list both kinds with codes and ask (paper-kinds.md rule 3).

## DailyRecord (gate G3)
- Records written by hand on 2026-12-11 used the old short unit form (copied from earlier records), and on 2026-12-14 a hand-counted clinic item number was wrong. Compose with `edu-ops dailyrecord draft <student> --date <d> --teacher-notes <notes file> --out <draft file>`: the lines, book and unit labels, counts and code suggestions come from the server; only the teacher's words go into the notes file, verbatim.
- The previous homework grade lands on the record the LMS pairs with today's row; the draft compares it with the `직전 수업일` and refuses the field on a mismatch (`previous_record_pairing_mismatch`). Ask the teacher; never save it around the refusal.
- Check any text before it goes anywhere: `edu-ops dailyrecord check --file <text file> [--field homework]` (exit 2 names the rule codes of writing-rules.md "Validators"). A literal backslash and `n` in a field is `literal_backslash_n`.
- Save only with `edu-ops dailyrecord apply --plan <draft file> --approve <planSha256>` after the teacher approved that draft; an `unverified` answer is settled with `edu-ops dailyrecord reconcile --plan <draft file>`, never by a second apply. Then G4: `edu-ops alimtalk plan`.

## Books outside the textbook structure
- A supplementary book such as 가우스플러스 is not in the pinned textbook structure (`/opt/edu-ops/current/data/textbook-structure.json`): `edu-ops dailyrecord check` refuses its spelled-out name (`book_display_unknown`). Its TOC: `edu-ops catalog --query <book> --kind all` lists the LMS's PDF links; the answer PDF (no sample PDF exists for 가우스플러스) prints 대단원, 중단원 and 소단원 with pages. A 가우스플러스 volume follows the units of the Gauss book of the same grade and term.
- On 2026-12-14 the teacher approved the line form `가우스플러스 중1-1 2권, <recordLabel of the same-term Gauss book>` for a DailyRecord. Use it only for such a book, and ask the teacher before another form.

## Files and Drive
- Upload with `academy-gdrive-upload` without `--config` (a config flag is refused `test_override_refused`). Join PDFs with `pdfunite`; `pdfjam` is not installed.

## Saving tokens and time
- Put every read the next decision needs in one script; keep results in variables; never repeat a scan.
- Keep a running ledger in the day `STATE.md`: each clinic (source testingNo, items confirmed), each upload (file, bytes), each correction.
