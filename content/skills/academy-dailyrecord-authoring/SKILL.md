---
name: academy-dailyrecord-authoring
description: "Use when writing, aligning or saving an Academy DailyRecord (수업일지 작성, 일지 정리, 일지 저장): gate G3 of the lesson run as commands: the teacher's words into a notes file, edu-ops dailyrecord draft, the teacher's approval, dailyrecord apply, then alimtalk plan (G4)."
---

# Academy DailyRecord authoring (gate G3)

A DailyRecord (`수업일지`, `일지`) is the record of one student's lesson that the parent reads. The record is composed and checked by commands, not by hand: `edu-ops dailyrecord draft` writes the lines from the server facts in the form of [references/writing-rules.md](references/writing-rules.md), and its validators are those rules (table "Validators" there; spec `specs/edu-ops/dailyrecord-g3.md` of `academy-platform`). Your work is the teacher's words, the teacher's approval and the report. Never compose a line, a label, a count or a code yourself.

## 1. The fields

| Field | Holds | Changed by |
| --- | --- | --- |
| `progress` | What was done in the lesson | draft (server facts) + notes `[progress]` |
| `homework` | What is due; deadline line `- YYYY-MM-DD까지` first | notes `[homework]` (+ given materials, see `[given]`) |
| `lessonMemo` | Notices to the parent, whole sentences ending in `니다.` | notes `[lessonMemo]` only |
| `attendance` | `Y`, `L`, `N`, blank | notes `[codes]` only (the teacher's word) |
| `dailyTestAssessment` | `-1` unknown, `0` none, `1`-`10` = 10-100 points | notes `[codes]` only |
| `previousHomeworkAssessment` | Grade of the homework of the `직전 수업일`: `-1`, `0` 미숙제, `1` C, `2` B, `3` B+, `4` A, `5` A+ | notes `[codes]` only; the draft refuses it when the LMS pairs another record |

## 2. Order of the work

1. **Notes file.** Write the teacher's words of this lesson into a new text file, verbatim, by section (as root under `/var/lib/academy-read/edu-ops/files/`, owned by uid 10000). Put only what the teacher said; leave a section out when the teacher said nothing for it.
   ```text
   [progress]
   - 하브루타 완료
   [homework]
   - YYYY-MM-DD까지
   - 워크북 6-5 1~4쪽 풀이
   [lessonMemo]
   - 수요일(YYYY-MM-DD)에 대단원총괄평가를 진행할 예정입니다.
   [codes]
   attendance = Y
   dailyTestAssessment = suggested
   previousHomeworkAssessment = 4
   [given]
   homework
   ```
   A field that already holds text is never replaced without the teacher's word for that field: write `[<field>:replace]` only when the teacher said so (else the draft refuses the field, `existing_text_needs_replace`). `[<field>:only]` keeps only the teacher's lines, no composed line. Lines are kept byte for byte, trailing spaces included; `[codes] <field> = suggested` takes the draft's suggestion; `[given]` (`homework`, `progress`, `omit`) says where the day's similar clinic and DT/ZT papers go (default homework).
2. **Draft (0 writes).** `edu-ops dailyrecord draft <student> --date <YYYY-MM-DD> --teacher-notes <notes file> --out <draft file>`. It reads the record fresh (for write), finds the `직전 수업일` and checks the LMS's pairing of `previousHomeworkAssessment`, writes the lines from the day's attempts, clinics, DT/ZT papers and prestudy checks with the canonical book and unit labels, adds the notes, suggests each code field with its rule, runs every validator and prints the diff with `planSha256` (valid 15 minutes).
3. **Fix, not rewrite.** If `validators.ok` is false, change the notes (never the plan file) and draft again. To check any text: `edu-ops dailyrecord check --file <text file> [--field homework]` (exit 2 names the rule codes).
4. **Show the teacher** in Korean (section 3): the diff per field, every `needsTeacher` item, every `refusals` item, `unmapped` attempts and the code suggestions. Ask what the rules leave to the teacher: the homework grade, a corrected DailyTest score, the deadline, where given materials go. A new answer goes into the notes and a new draft.
   Check every score the draft prints against the final score of the memory (`edu-academy-memory grades <slug>`, `score_of_record`) when the attempt has 서술형 items: the server score assumes them correct (lesson-day skill, "Server score vs the teacher's final score"). Use the teacher's final score in the notes file; the word `채점` stays out of the record (T4).
   Read `edu-academy-memory brief <slug>` (`## grades`) or `grades <slug>` before writing any test score: a score in the record text is the score of record (a `written_pending` test has none yet, so ask the teacher in step 4 and write no score; a `server_only` score is the server's, not a final one). This applies to scores the author writes: an aligned old record whose score differs from the score of record is listed for the teacher in step 4 and never rewritten. A final score the teacher gives here is written once with `edu-academy-memory grade <slug> <ass_no> <testing_no> --final-score <n> --basis teacher_graded_written_answers --provenance teacher_confirmed --request <id of the teacher's words in `ap request`> --said-at <the time of the teacher's word, never clock time>` and is never asked again.
5. **Apply** only on the teacher's explicit approval of this draft in this session and no hold in the day's `STATE.md`: `edu-ops dailyrecord apply --plan <draft file> --approve <planSha256>`. It re-reads the record and refuses `dailyrecord_drift` if anything changed, saves each changed field once with a readback, and prints the memory command and the next gate. The approval is single-use and its 15 minutes are checked again before each field is written (`approval_expired`). A field with an unsettled earlier save refuses every new plan (`dailyrecord_attempt_unsettled`) until `reconcile` settles it.
6. **Memory.** Run the `edu-academy-memory observed` command the answer prints (replace `<slug>` and the summary with what the saved record says).
7. **G4 (StudyReport save, then Alimtalk send — two separate approvals).** Run the printed `edu-ops alimtalk plan --date <d> --student <key> --out <file>`; sending is its own approval (`alimtalk send --plan <file> --approve <its planSha256>` — `--plan` is required so the bound 15m `expiresAt` is verified offline). A refusal `study_report_not_created` means the LMS row has no StudyReport yet (`report_seq` 0): ask the teacher for `total_eval` (`A+`, `A`, `B`, or `C` — never default or guess), then create the StudyReport via its own single gate — `edu-ops studyreport plan --date <d> --student <key> --total-eval <A+|A|B|C> [--clg-from-html <f>|--clg-from-date <d>] [--report-input <file>] --out <sr-plan>` (0 writes; prefills `progress_class`/`today_homework`/`word_delivere` verbatim from the row, observed codes `homework_rate` `4 -> A` and `daily_test` `0 -> 미실시`, and `clg_name_out` once cached per branch from an existing `report_seq > 0` report — persisted only after the plan succeeds, or seeded/inspected standalone via `edu-ops studyreport branch`; refuses `report_field_needs_teacher` for unobserved assessment codes, uncached `clg_name_out`, or omitted `total_eval`, and `study_report_already_created` if already created), show all 14 fields, `totalEval`, `branchSource` (`sourceKind`/`sourceReportSeq`/`observedAt`), and any `writingRules`/`warnings` (especially T4 `banned_word` on post-G3 manual LMS edits) to the teacher, then on explicit approval run `edu-ops studyreport save --plan <sr-plan> --approve <its planSha256>` (1 POST, 0 retries, `DailyReportView` + live DailyRecord readback; sends nothing to parents; on `status: unverified` run `edu-ops dailyrecord get <key> --date <d> --for-write` first and never retry unchanged). After it succeeds (or if the teacher created it in the LMS by hand), run the printed `edu-ops alimtalk plan` again for a fresh send approval (never reuse a refused plan). For read-only diagnostics only (not a normal lesson step), `edu-ops studyreport view` inspects a DailyRecord row's handler scripts or performs a single guarded read-only `/servlet/controller.cct.` GET into a new `0600` file.

**Refusals and uncertain saves.** A refusal carries `causeClass`, `reasonCode`, `checked` and `nextAction`: report them and follow `nextAction`; never repeat a call unchanged. `status: unverified` (exit 3) means the effect of a save is unknown: run `edu-ops dailyrecord reconcile --plan <draft file>` (read-only), tell the teacher which fields are `persisted`, `not_persisted` or `conflict`, and never apply that plan again; a new save needs a new draft and a new approval. A field `reconcile` leaves `unsettled` stays blocked; only on the teacher's explicit word run `edu-ops dailyrecord reconcile --plan <draft file> --resolve <field> --teacher-confirmed persisted|not_persisted --approve <its resolutionSha256>`.

**Aligning an old record** (wording and form only, facts unchanged): put the new text in a fields JSON or text file and run `edu-ops dailyrecord check --file <new> --original <old>`; `fact_dropped` or `fact_added` means a fact changed. Save it through the notes (`[<field>:replace:only]`, on the teacher's word to replace that field) and draft/apply.

The legacy MCP DailyRecord server (`academy_dailyrecord_review` / `academy_dailyrecord_save`) has been retired. `edu-ops dailyrecord apply` still inspects the legacy workflow store read-only and refuses with `dailyrecord_attempt_unsettled` if a historical unsettled dispatch remains on the target record field until reconciled.

## 3. Report to the teacher

Korean; field names, codes and rule codes in their original form.

```text
[<학생> YYYY-MM-DD 수업일지 초안]
- 직전 수업일: YYYY-MM-DD (record N), LMS 연결: match / mismatch
- progress: 변경 / 유지
  - 이전: <before>
  - 새 문안: <after>
- homework: ...
- lessonMemo: ...
- 코드 필드: attendance <before -> after>, dailyTestAssessment <...> (제안 <value>, 근거 <rule>), previousHomeworkAssessment <...>
- 확인 필요(needsTeacher): <code: detail>
- 저장 불가 필드(refusals): <field: reasonCode>
- 검사(validators): 통과 / 오류 <rule codes>
- 승인 요청: planSha256 <앞 12자리> (15분 유효)
```

After apply: `저장: 저장 후 재조회 일치 / 불일치(<필드>) / 미확인(reconcile 필요)`, then the G4 plan.
