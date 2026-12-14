# DailyRecord writing rules

The rules come from the newest records the teacher accepted, which win over older practice. Rule IDs match the alignment rule sheet of the parity task. Each example shows the old form, an arrow, and the form to write.

This file is the human-readable source of the validators of `edu-ops dailyrecord check` and `edu-ops dailyrecord draft` (code: `modules/academy-workbench/tools/edu-ops/src/dailyrecord-rules.ts`; spec: `specs/edu-ops/dailyrecord-g3.md`). The table [Validators](#validators) at the end names the rule code of every rule a program decides; a change of a rule here changes its validator in the same pull request.

## Tone (T)

- **T1. Polite parent register.** `합니다체` throughout. No casual speech, no note to the teacher, no system wording.
- **T2. A progress or homework line is one item, not prose.**
  - A progress line ends with its status (`완료`, `진행 중`, `진행`) or a score.
  - A homework line ends with the task (`… 해오기`, `… 업로드`, `… 풀이`, `… N문항`).
  - A progress field may instead end every line with `~했습니다.`. One field never mixes the two forms.
  - Example: `- 가우스 중1-1-2, 6-2 정비례 관계 y=ax DailyTest 기본·발전 완료`.
- **T3. lessonMemo is whole polite sentences.** One notice per line; every sentence ends in `~니다.`
  - Example: `- 수요일(YYYY-MM-DD)에 대단원총괄평가(60분 시간 제한)를 진행할 예정입니다.`
- **T4. No internal words.** Banned: `채점`, `미실시`, `미완료`, `교사 확인`, `교사 검토`, `완료판정`, `시간 부족`, `확인 전`, `학원서버 프린트`, `어려운 시험지`, `시리즈`/`버전`/`v` with a number, edition codes such as `1P6A`, and `22개정`. Rewrite each with the same meaning.
  - `집에서는 채점하지 않고 등원 후 채점합니다.` → memo `- 집에서는 답을 맞춰 보지 않고 등원 후 학원에서 확인합니다.`
  - `(지난시간 미완료 숙제)` → `(지난 시간에 끝내지 못한 숙제)`
- **T5. Concise.** No repeated word or phrase, no heading or label line (`해당범위`, `대단원 총괄평가:`), no quotation marks around the record's own text.
  - `4단원 대단원총괄평가 대단원 TEST 대단원 총괄평가` is wrong.
- **T6. Say nothing new and drop nothing.** No praise, advice or fact that the source lacks.
- **T7. A memo carries notices only.** No internal comment about scope or planning.

## Form (F)

- **F1. Line grammar.** Every nonempty line starts with `- `. One LF between lines. No blank line, `'''` fence, indented sub-line, numbered list or table.
- **F2. One content unit per line, with the book on that line.** Never a book alone on a header line.
  - `- 가우스 중1-1-2` + `- 4-1 순서쌍과 좌표평면 (기본) 개념백지테스트 완료` → `- 가우스 중1-1-2, 4-1 순서쌍과 좌표평면 (기본) 개념백지테스트 완료`
  - A line whose activity has no book stays bookless: `- 오답클리닉을 완료했습니다.`, `- 하브루타 완료`.
- **F3. Line shape.** `- <book>, <unit code> <unit title> <activity> <status>`, e.g. `- 가우스 6-2-1, 2-4-1 비례식의 성질 DailyTest 기본 완료`.
- **F4. The deadline line.** The first homework line is `- YYYY-MM-DD까지`, without a weekday. A missing deadline stays missing.
  - `- YYYY-MM-DD까지 다빈치 5-1-1 3-1 대응 관계 (1) 실력다지기·실력올리기 풀이` → `- YYYY-MM-DD까지` + `- 다빈치 5-1-1, 3-1 대응 관계 (1) 실력다지기·실력올리기 풀이`
- **F5. Several deadlines.** Undated entries first. Then each deadline line once, followed by its entries.
- **F6. Joiners.** `·` joins the sections, units or levels of one item; `~` marks a range: `필수예제·유형다지기`, `4-1~4-4`, `DailyTest 기본·발전` (not `(기본/발전)`).
- **F7. Dates in sentences.** `요일(YYYY-MM-DD)`, e.g. `금요일(YYYY-MM-DD)에`; `12월 3일(수)에` is the old form. Clock times stay as written.
- **F8. Order.** Keep the old order of items in a field. The deadline lines of F4 and F5 are the only reordering.
- **F9. Length.** At most 400 units per text field, where every character above U+007F (every Korean character) counts 2, so about 200 Korean characters; longer text is refused with `invalid_explicit_field_value`. If the text needs more, do not save; list the record.

## Mapping (M)

- **M1. Field ownership.** Done in the lesson → `progress`. Assigned for next time → `homework`. Plans, carry-overs, reasons, requests, how-to sentences and context for a score → `lessonMemo`.
  - `…발전 25점, 발전 오답 수정은 12월 4일(금) 수업에서 이어서 진행 예정` → progress `…발전 25점` + memo `- (분수)×(자연수)의 계산 DailyTest 발전 오답 수정은 금요일(YYYY-MM-DD) 수업에서 이어서 진행할 예정입니다.`
- **M2. A carry-over is a plan.**
  - `- 소인수분해 오답/유사 클리닉·Daily Test 미실시로 다음 수업으로 이월` → memo `- 소인수분해 오답클리닉·유사클리닉과 DailyTest는 다음 수업에서 진행합니다.`
- **M3. Book names.** Brand first, then `중` for middle school or nothing for elementary, then `grade-term-volume`. Write the volume only if the source states it (`N권` or a third number).
  - `초5-2 가우스 2권` → `가우스 5-2-2`; `가우스5-2-1` → `가우스 5-2-1`; `가우스 중1-1 1권` → `가우스 중1-1-1`; `22개정 가우스 중1-1-2` → `가우스 중1-1-2`; `중1-1 가우스 플러스` → `가우스플러스 중1-1`.
  - In a unit line, the book is written spelled out as M5 says (`bookDisplay`): `가우스 중학교 1학년 1학기(시리즈 1)`. The short form above remains the name to look a book up with.
- **M4. Davinci keeps its literal.** Reorder and space a Davinci name, but never add or drop a number in it, and never infer a middle-school Davinci series.
- **M5. A unit line names the book and every level of the unit, from the book's structure.** `edu-ops dailyrecord draft` and `check` read the book's record from the pinned textbook structure (`data/textbook-structure.json` of the installed release; legacy `academy_textbook_catalog_get` with `book` and `unit` answers the same `structure`): write the record's `bookDisplay.text`, a comma, then the unit's `recordLabel.text` (each level as `대단원N.`, `중단원NN.`, `소단원N.` with the number its TOC prints and its title, joined by ` > `), then the activity and status (act-rq-6db4a579a2eec469a216410128d3e237).
  - A book the structure does not hold (a supplementary book such as 가우스플러스) has no `bookDisplay`: its spelled-out name refuses `book_display_unknown`. Write the form the teacher approved for it (academy-lesson-day field-lessons "Books outside the textbook structure") and ask the teacher before any other form.
  - `- 가우스 중1-1-1, 2-4-4 유리수의 곱셈 개념예제·기본문제 풀이 및 오답 완료` → `- 가우스 중학교 1학년 1학기(시리즈 1), 대단원2.정수와 유리수 > 중단원04.유리수의 계산 > 소단원4.유리수의 곱셈 개념예제·기본문제 풀이 및 오답 완료`
  - The teacher confirmed this form for every elementary and middle-school series (`basis` `teacher_confirmed`). A null text (`pending_teacher_decision`: high school): ask the teacher; never build the label by hand.
  - The unit's codes per source (`codes.lms`, `codes.dailyTest`) are how the LMS and a DailyTest name the same unit (2-5 for 소단원4… of 중단원04): use them to find the unit, never write one source's code for another.
  - A DailyTest line is written the same way: find the unit by its DailyTest code (`codes.dailyTest`; elementary `2-4-5` = term 2 + 대단원 4, 소단원 5, the term digit is not written) and write the book and `recordLabel`: `- 가우스 초등학교 5학년 2학기(시리즈 2), 대단원4.소수의 곱셈 > 소단원5.(1보다 작은 소수)×(1보다 작은 소수)의 계산 DailyTest 기본 100점·발전 100점`.
  - Elementary 다빈치: a line about a whole study group ends at the group (`recordLabel.groupText`): `대단원1.분수의 나눗셈 > 분수의 나눗셈 (2)`; a line about one 소단원 adds it (`recordLabel.text`).
  - Add no code or title that the source lacks.
  - A chapter assessment is `N단원 대단원총괄평가`.
  - A bare list number loses its period: `7. 일차방정식의 풀이(응용)` → `7 일차방정식의 풀이(응용)`.
  - `*` becomes `×`.

- **M6. Vocabulary.** Write the left form, never the forms on the right:
  - `DailyTest` ← `Daily Test`, `[DailyTest]`
  - `개념백지테스트` ← `개념 백지테스트`, `백지테스트`
  - `오답클리닉`, `유사클리닉` ← `Clinic`, `오답/유사 클리닉`
  - `대단원총괄평가` ← `대단원 총괄평가`, `대단원 총괄`
  - `Daily Restudy` ← `Daily restudy`, `DailyRestudy`
  - `오답풀이` ← `오답 풀이`
  - Section names keep the book's spelling: `개념정복`, `개념예제`, `기본문제`, `필수예제`, `유형다지기`, `실력쌓기`, `실력다지기`, `실력올리기` are distinct.
- **M7. DailyTest lines.** `<book>, <code> <title> DailyTest <기본|발전> [score] <status>`, levels joined by `·`: `DailyTest 기본 75점·발전 100점`.
  - `- [DailyTest] [기본] [가우스 중1-1 1권] 1-2 소인수분해 75점(4문항 중3문항 정답)` → `- 가우스 중1-1-1, 1-2 소인수분해 DailyTest 기본 75점(4문항 중 3문항 정답)`
  - DailyTest exists for Gauss books only. Add a book to a DailyTest line only when the source names exactly one full Gauss book.
- **M8. A clinic is a print, not a book.** A clinic line names the books whose units it covers, joined by ` · `: `- 가우스 6-2-1 · 다빈치 6-1-1, 숙제 오답클리닉 완료`. Add no book the source does not name.
- **M9. Assessments stay distinct.** Never merge or rename the chapter test in the book (`대단원총괄평가(교재 내)`), the printed chapter test (`대단원총괄평가(60분)` or `대단원총괄평가`, without `학원서버 프린트`), `학력인증평가`, `월말평가` and DailyTest.
- **M10. Units of measure.** `N문항` (never `N문제`), `N문항 중 K문항 정답`, `N점`, `p.N~p.M`, `N회차`, `N번`.
  - `(1·2회, 10문제 중 9정답)` → `(1·2회, 10문항 중 9문항 정답)`
- **M11. Codes.** Keep printed-paper codes (`(#<code>)`), item numbers, item IDs and phone numbers exactly. Remove edition labels and informal qualifiers such as `어려운 시험지` (write `<unit title>(#<code>)` directly).
- **M12. One unit, one line (written once).** In one field, the sections of one unit (the same 대단원, 중단원 and 소단원) go on one line: the book and the unit label once, then the sections joined by `·`. Sections with different statuses are grouped by status, the groups separated by `, `. This holds for `progress`, `homework` and `lessonMemo`, and is the first way to stay within F9: one unit line of M5 takes about 150 to 200 units.
  - `- 가우스 중1-1-1, 2-4-4 유리수의 곱셈 개념예제·기본문제 풀이 및 오답 완료` + `- 가우스 중1-1-1, 2-4-4 유리수의 곱셈 필수예제 풀이 및 오답 완료` + `- 가우스 중1-1-1, 2-4-4 유리수의 곱셈 유형다지기 풀이 완료` + `- 가우스 중1-1-1, 2-4-4 유리수의 곱셈 Daily Restudy 풀이 완료` → `- 가우스 중학교 1학년 1학기(시리즈 1), 대단원2.정수와 유리수 > 중단원04.유리수의 계산 > 소단원4.유리수의 곱셈 개념예제·기본문제·필수예제 풀이 및 오답 완료, 유형다지기·Daily Restudy 풀이 완료`

## Validators

`edu-ops dailyrecord check --file <text|fields JSON|draft> [--field f] [--notes f] [--original f]` runs these checks on any text and exits 2 with the codes of the errors; `edu-ops dailyrecord draft` runs them on its change set, and `edu-ops dailyrecord apply` refuses a plan with an error (`dailyrecord_rules_failed`). Errors refuse a save; warnings are shown to the teacher. Rules that need a judgement (T1, T6 beyond facts, T7, M1, M2, M4, M8, M9, F8) have no code: the teacher reads the diff.

| Code | Rule | Severity | Finds |
| --- | --- | --- | --- |
| `length_over_400` | F9 | error | More than 400 units in one text field. |
| `line_prefix_missing` | F1 | error | A nonempty line that does not start with `- `. |
| `blank_line` | F1 | error | An empty line, also a final line feed. |
| `carriage_return` | F1 | error | A CR character. |
| `fence_or_table` | F1 | error | A fence or a table row. |
| `indented_or_numbered_line` | F1 | error | An indented sub-line or a numbered list line. |
| `literal_backslash_n` | F1, ERR-20261116-002 | error | The two characters backslash and `n` in place of a line feed. |
| `banned_word` | T4 | error | A word of the banned list (`(시리즈 N)` of a `bookDisplay` is allowed, M5). |
| `vocabulary_form` | M6 | error | A form on the right side of the vocabulary list. |
| `count_unit` | M10 | error | `N문제` or `N정답`. |
| `old_date_form` | F7 | error | `12월 3일` instead of `요일(YYYY-MM-DD)`. |
| `deadline_line_form` | F4 | error | A deadline line with a weekday or an entry on it. |
| `deadline_order` | F5 | error | A deadline repeated, or a deadline line with no entry after it. |
| `old_unit_form` | M5 | error | The short book and unit code form (`가우스 중1-1-1, 2-4-4`). |
| `book_alone_line` | F2 | error | A book name alone on a line. |
| `slash_joiner` | F6 | error | `기본/발전` instead of `기본·발전`. |
| `asterisk` | M5 | error | `*` instead of `×`. |
| `heading_line` | T5 | error | A heading or label line. |
| `progress_mixed_forms` | T2 | error | Item lines and `~했습니다.` lines in one progress field. |
| `unit_repeated` | M12 | error | One unit on two lines of one field. |
| `book_display_unknown` | M5 | error | A spelled-out book name that no book of the textbook structure has. |
| `unit_label_unknown` | M5 | error | A unit label that is not a `recordLabel` or `groupText` of the book the line names. |
| `field_unknown` | SKILL.md section 1 | error | A field name that is not one of the six fields (the name is never echoed). |
| `code_value_invalid` | SKILL.md section 1 | error | A code value outside its scale. |
| `code_change_without_teacher_word` | SKILL.md section 1 | error | A code field change no teacher word asks for. |
| `teacher_text_missing` | T6 | error | A line of the teacher notes that the field does not hold verbatim. |
| `fact_dropped` | SKILL.md section 3, T6 | error | A date, number with its unit, `#code`, `HH:MM` time or phone number of the source missing from the new text. |
| `fact_added` | SKILL.md section 3, T6 | error | An alignment that adds such a fact. |
| `empty_field_changed` | SKILL.md section 3.6 | warning | An alignment that fills an empty field or empties a filled one. |
| `list_number_period` | M5 | warning | A bare list number with its period. |
| `book_name_form` | M3 | warning | A book name not in canonical form. |
| `progress_line_end` | T2 | warning | A progress line that ends with neither a status nor a score. |
| `homework_line_end` | T2 | warning | A homework line that ends with neither a task nor a deadline. |
| `memo_sentence_end` | T3 | warning | A memo line that does not end in `니다.`. |
| `quoted_text` | T5 | warning | Quotation marks around the record text. |
| `repeated_word` | T5 | warning | A word repeated next to itself. |
