---
name: academy-item-selection
description: "Use when the teacher selects items for a paper (월말평가 문항 선정, 클리닉 문항, 숙제 문항, 문항 비교, 근거): the four invariants of a selection decision, what to read before proposing an item, how candidates are shown and compared, and how issues, choices and results are kept in the private selection journal."
---

# Academy item selection

The teacher decides every selection. The agent brings evidence the teacher can check, answers any comparison the teacher asks,
and keeps the decision so the next selection can read it. Candidate count, axes and presentation follow the teacher's request:
there is no fixed card, A/B form, batch or order. Make no artefact the teacher did not ask for.
Design: `docs/designs/edu-decision-evidence.md` (academy-platform).

## 1. Four invariants (Palantir's four-fold decision)

- **Data:** no claim without a read, and each claim names its read (a source token, section 4).
- **Logic:** reasoning is shown as steps the teacher can challenge, from the same reads, for any comparison asked.
- **Action:** a selection or a save happens only at the teacher's word; LMS writes go only through the Monthly Exam
  (`edu-ops exam save|assign`, academy-lesson-day) and DailyRecord routes of their owners, each with its dry-run plan and approval.
- **Governance:** the teacher's choice and reason are kept as decision data in the journal; no student name, no item text and no
  card URL enters a repository, a pull request, a review prompt or the store.

## 2. Before proposing an item

1. `python3 scripts/selection_journal.py find <lecture_key>... --days <edu-lessons days directory>` for every candidate; read
   each line it prints (issues, units, earlier choices with their results) or its `none`, and say what it changes.
2. Read the item: `edu-ops item-bank lectures <keys...>` (its row) and `edu-ops item-bank text <keys...> --type <obj|sbj|des>`.
3. A set item (shared passage, `examtext_key` not 0) is proposed only with its passage and every sub-item the teacher keeps,
   and printed the same way; else not at all.
4. Re-solve the item yourself. When a claim rests on a figure, a shared passage or a mismatch between text and metadata, check the
   card of the exact variant (the preview of `edu-ops item-bank list`) before the claim is shown. Metadata reasons (unit, type,
   difficulty) are not evidence until the text or the card agrees.

## 3. Showing candidates

For each candidate: the original card (shown, never stored), why it was selected, its issue lines, and the steps that separate it
from the other candidates as units with data, logic, action and security, each with its sources:
- data: the givens the step uses, cited from the stem;
- logic: the operation or concept and its curriculum place, with a theory range `path:a-b` or "no corpus support";
- action: what the student writes (the grading point of a written item);
- security: the misconception or failure the step exposes, and any assumption the item needs.
Answer any further comparison (any number of candidates, any axis) from the same reads; when a read is missing, read it first.
A claim later found wrong is corrected to the teacher in the next message and recorded.

## 4. The journal

One private journal a selection: `<edu-lessons>/days/<YYYYMMDD>/selection-<monthly|clinic|homework>-<label>.jsonl`, mode 0600,
one JSON object a line, appended, never edited (a correction is a new line). Fields and refusals: `references/journal-format.md`.
- `issue`: in the same turn an item-data issue is told to the teacher (code, detail, source, impact).
- `unit`: a separating step the teacher saw, so the next selection can reuse it.
- `choice`: the teacher's choice of a slot with its reason (or `reason_unavailable`) and the key of the teacher's verified
  request (`ap request`); a slot taken back is a `withdrawn` line.
- `result`: after grading, per slot, only from an LMS read (paper, ordinal, correct, total, student keys of wrong answers).
Sources are typed tokens: `text <key>`, `card <variant> <key>`, `lectures <key>`, `paper <n>`, `corpus <path:a-b>`; never a URL.

## 5. Before the session ends

`python3 scripts/selection_journal.py check <journal> --names <private names file>`: every refused line is answered by a new,
corrected line (the refused one stays); report to the teacher the slots with their current choice and any stale result.
