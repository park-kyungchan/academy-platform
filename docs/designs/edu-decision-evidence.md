# DESIGN: edu-decision-evidence — decision evidence for Academy item selection

Intent: `edu-decision-evidence` (confirmed 2026-12-13T12:08Z). Version 4, 2026-12-14, by the Fable design session ed023377 on the user's decision act-rq-76616654 (option A of the redesign question held since 2026-12-13T12:5xZ). Execution: an Opus Lead. Entry mode: requirements_first.
Versions 1 to 3 are in this file's Git history; attacks r1 to r3 (all unsound) are in the private task directory under review/. Version 4 does not harden version 3: it removes what the attacks attacked.

## 0. Verified facts, user decisions, departures

- Facts of version 3, section 0, stand as read 2026-12-13 (four-fold decision: palantir/docs/foundry/ontology/why-ontology.md:21-28; a model is validated by real questions, not by structure: palantir/docs/foundry/ontology/ontology-design-validation.md:15-19; the private workspace is outside every repository; academy-platform is public, AGENTS.md:37; skills install from content/SHA256SUMS by scripts/install-content.sh).
- Corrected from attack r3: the December exam is on 2026-12-16 and not yet taken; the pilot's saved request input names the 24 choices but no exact variant tokens; the 18 pilot issue rows have no variant field; `./check python` discovers three fixed test directories; scripts/deliver-host.sh installs two Rust binaries only.
- Measured on this host 2026-12-14: design and page reviews before code exists do not converge (three unsound attacks here; page looks accept at the first round for 9 of 45 units; ANALYSIS-review-structure-20261214.md in the consolidation task directory). The attacks of version 3 found faults of its mechanism (event ids, expected heads, replay, fsync, a request-binding parser), not of the method.
- User decisions followed: the four invariants and the thin harness (intent outcome); records first in day and task files with ap request for the teacher's words, a schema only when a second selection kind reuses them (clarify r1 Q4, act-rq-51bcdc72); option A (act-rq-76616654): ap request stays the authority for the teacher's words, one private journal a selection in the day files, a small check script, the skill reviewed as High, the schema after criterion C4 with the findings of r1 to r3 as its requirements, no further design review, a diff review of at most 3 rounds; no Fable model in any stage or review.
- Departures: (1) no design attack of version 4 (the user's decision); the cross-family review sits on each pull request's diff. (2) Wave 1 is two pull requests of the execution Lead outside the unit pipeline, each with one cross-family review through ap review start and the merge train: a unit of the lane objective would need a fourth plan and design look (specs/ap/unit.md R53), which the decision excludes.

## 1. Use

First user: the teacher at the next selection (a clinic paper, a homework set, or the January Monthly Exam). The run that proves use: that session reads the earlier journal lines of its candidate items, shows the original item with the reason and the separating units, and appends the teacher's choice with the key of the teacher's request; a later session cites one of those choices (criterion C3, with its result when the LMS holds one).

## 2. Decision

The method is a skill. The record is one append-only journal a selection, a private file. A small tool checks and searches journals; it guards against mistakes, not against an adversary (one OS account). The teacher's word is the ap request record the line names; the tool does not parse requests.

Journal: /root/workspace/work/edu-lessons/days/<YYYYMMDD>/selection-<kind>-<label>.jsonl (mode 0600; kind monthly, clinic or homework), one JSON object a line, UTF-8. Every line has kind and at (UTC second). Four kinds:
- issue: lecture_key, variant (obj, sbj, des or any), code, detail (at most 400 bytes), source, impact (exclude, caveat, with_passage, none).
- unit: lecture_key, variant, statement, data, logic, action, security (each at most 400 bytes), item_sources (1 to 4), theory_sources (corpus ranges path:a-b, or ["no_corpus_support"]).
- choice: slot, lecture_key, variant (or "unknown" for an imported line), alternatives, reason or reason_unavailable true, request (the key of the teacher's verified request), withdrawn true when the teacher takes a slot back.
- result: slot, paper (the LMS paper number), ordinal, correct, total, wrong_student_keys, source, observed_at.
A source is one typed token, never a URL: "text <lecture_key>", "card <variant> <lecture_key>", "lectures <lecture_key>", "paper <n>", "corpus <path:a-b>". Card URLs are built by edu-ops when shown and are not stored.
Reading rule: for a slot the last choice line wins; a result line counts only when it is later than the slot's last choice line and names a paper; nothing is ever edited or removed. A correction is a new line.

Tool (python, one file and its tests; about 200 lines): `check <journal>` refuses a line that is not one object, lacks a field of its kind, passes a bound, holds a URL, or holds a name of the private names file given with --names (a path in the private workspace; never in the repository; compared after NFKC normalisation); it also refuses the named contact forms it knows (Korean numbers with a leading 0 or +82, e-mail addresses), as a best effort that the reference lists form by form; it prints the count of lines by kind and the slots with their current choice. `find <lecture_key>...` prints, from every journal under the days directory, the issue, unit, choice and result lines of those keys, newest last, or "none" a key: this is what the next selection reads before it proposes an item.
Not built: event ids, expected heads, locks, replay, a request-binding parser, a session-record parser, any write command (the agent appends lines with the tool's `append` only if the Lead finds plain appends error-prone in the first use; decide after it).

Skill content/skills/academy-item-selection/SKILL.md (method only, no item text, no student data): the four invariants; before proposing an item run find for its key and read its lectures row; a set item only with its passage and every kept sub-item, else not at all; re-solve the item and check the card of the exact variant before a claim rests on it; show the original card, why it was selected and the separating units with data, logic, action, security and sources; answer any comparison the teacher asks from the same reads; append an issue in the same turn it is told to the teacher; append the choice with the teacher's request key; after grading, append results only from an LMS read; LMS writes only through the Monthly Exam and DailyRecord routes of their owners; run check before the session ends.

Ontology: no schema now. The decision "which item for this slot" keeps its data in the journal, its logic in the shown units, its action in the teacher's request, its security in the private path and the name guard. The schema is designed after C4 from two real journals, with the findings of r1 to r3 as requirements (ontology-engineering; its own design and the user's typed acceptance).
Rejected: hardening version 3 and a fourth design review (option B); a schema now (option C; clarify r1 Q4); three record files and a guarded write tool (version 3: its guards were the attack surface and none served a criterion that the reading rule does not serve).

## 3. Invariants and checks

1. No name of the names file and no URL in a journal the tool accepts: this part is exact and tested (synthetic names file, NFKC forms; a URL in any field). The contact-form patterns are best effort over the forms the reference names, each with a test; a form not named there is not a defect of the tool (revised 2026-12-14 after three review rounds of pull request 302 that each found new forms: a pattern guard cannot be complete, and the journal is a private file that never enters a repository).
2. Nothing is lost by a correction: check reports the current choice a slot and the count of superseded lines. Test: choose, choose again, withdraw.
3. A result never attaches to a withdrawn or replaced choice: a result earlier than the slot's last choice is reported "stale" and not shown as current. Test.
4. find answers "none" for a key without lines, and never mixes keys. Test with two synthetic journals.
5. The repository holds synthetic data only: the tests' fixtures are invented keys and words; the tool takes every private path as an argument.

## 4. Pull requests in order (academy-platform)

1. ede-journal-tool: the tool and its tests where `./check python` finds them (the Lead reads check:226-239 and places them, adding the directory to the discovery if needed), a README section with the line fields and the refusal messages. About 350 lines with tests. One cross-family diff review, at most 3 rounds.
2. ede-skill: content/skills/academy-item-selection/SKILL.md (at most 120 lines), a pointer line in content/skills/academy-lesson-day/SKILL.md, content/SHA256SUMS; this design file (version 4) rides in the same pull request. Guarded path: the Lead's approval at the merge. Install by scripts/install-content.sh from the merged commit; readback: installed digests equal SHA256SUMS.
3. Host step, private, after both are installed: write the pilot as the first journal (days/20261213/selection-monthly-2026-12-g3.jsonl): 18 issue lines with their found times and variant "any"; 24 choice lines with request act-rq-ceb13030, variant "unknown" unless pool 337505's row gives it, the reason from pilot-choices.md when it holds one, else reason_unavailable. Run check and find; record the readback in the intent's notes. No line invents an approval or a reason.
Wave 1 = 1 to 3, budget USD 43 (intent constraints). Wave 2 = the first real selection with the skill (the teacher's session), then C4's second kind, then the schema design.

## 5. Undo

Revert the two pull requests and reinstall the previous content manifest. Journals are private files; nothing removes them.

## 6. Open points only the user can decide

None for wave 1. The schema proposal follows C4.

## 7. Least sure of

- Plain appends by an agent may produce malformed lines; check catches them at session end, and an append command is added only if the first use shows the need.
- The names file: which private list the guard reads (the Lead finds the roster source in the private workspace and passes its path; the repository never names it).
- Results of written items exist an item only when the teacher gives them so; otherwise the result line is absent and C3 cites the choice alone.
