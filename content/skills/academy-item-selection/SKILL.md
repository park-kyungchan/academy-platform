---
name: academy-item-selection
description: "Use when an Academy item selection (monthly exam, clinic paper, homework set; 문항 선정, 월말평가 문항, 클리닉 문항) reads or records its private selection journal: find the earlier issue, unit, choice and result lines of a candidate item, and check a journal before the session ends."
---

# Academy item selection: the selection journal

A selection keeps one private, append-only journal in the day files of the lesson workspace
(`<days>/<YYYYMMDD>/selection-<kind>-<label>.jsonl`, mode 0600). Its line fields and the refusals are in
`references/journal-format.md`. Nothing of a journal enters a repository, a pull request or a review prompt.

- Before proposing an item: `python3 scripts/selection_journal.py find <lecture_key>... --days <days directory>`; read every line it prints, or its `none`.
- Append one line a fact (an issue told to the teacher, a separating unit, the teacher's choice with the key of the teacher's request, a result read from the LMS); never edit or remove a line: a correction is a new line.
- Before the session ends: `python3 scripts/selection_journal.py check <journal> --names <private names file>`; fix a refused line by appending a corrected one in a new journal copy only with the teacher's word.
