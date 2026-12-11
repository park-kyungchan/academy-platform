# DESIGN: edu-grade-authority — the teacher's final score in `academy_memory`

Intent `edu-grade-authority` (risk High: schema). Entry mode `requirements_first`: the contract is
`specs/academy-memory/grade.md`; this record is HOW. Revision 2, after plan review round 1 (repair) and
the cross-family design attack round 1 (sound with changes). This repository is public: the real case is
named only by its request key in the private store, never by its values here.

## 0. Verified facts, user decisions, departures

Facts read or run on 2026-12-11:
- F1. `academy_memory` version 4 at `c92bbef1` (`ontology/academy-memory.schema.json`, sha256 `fcc6d764...`, equal to the installed pin of `ONT_ROLE=academy ont describe`): object types student, textbook_binding, observation, lesson_note, reminder, counseling, inquiry; no score object; `reminder_kind` already has `grade_write`.
- F2. `academy_read.assessment_result` is keyed `{student_id}|{ass_no}|{testing_no}` (`ontology/academy-read.schema.json:647-652`) and holds `score`, `correct_count`, `item_count`, `test_gubun`, `taken_date`, `paper_title`; no member says a test has written items.
- F3. `brief` (`crates/edu-academy-memory/src/main.rs:511-698`): seven sections whose budgets sum to 6000 = `BRIEF_MAX` (`main.rs:21,668-683`); `text::line` cuts only an entry's text, never its prefix (`src/text.rs:11-23,62-78`). An interim teacher_confirmed note leaves `brief` after three newer notes.
- F4. `due` (`main.rs:770-804`) answers `student`, `lesson_date`, `memory_as_of`, `have`, `due`, `bindings`.
- F5. Engine (`lifecycle-platform engine/specs/ont/action.md` R34, R65, R70): a `/native_key` create takes its key from the one required reference to the type; an absent parameter leaves its destination unchanged on modify; a criterion that reads a property of a missing object refuses (`rule_reference_unavailable`, observed in `ont scenario`), and the criterion grammar can read no native key, so no criterion can compare a new grade's key with its members. A function unknown to the installed schema is refused `unknown_function` (`engine/specs/ont/fn.md` R5).
- F6. Candidate `docs/designs/edu-grade-authority/academy-memory-v5.candidate.json` (sha256 `813111b57fb50c65c19f1e767597360b2e9a3e376bc3808286e705fd536f5cf5`): `ont schema check` clean; `ont --sql-store <scratch, v4 installed from c92bbef1> schema plan`: 11 added and 1 changed (`/grants`), breaking no, uncovered 0, heads 0 (an empty scratch store; additive changes touch no head), plan_sha256 `5ea2f89ddd002fa1eeff60d4501e22a66a6693a67453abf38e3c81696a23337f`.
- F7. `ont scenario` on the candidate (rolled back, invented students `stu-a`, `stu-b`): server 91 → written mark → final 78 → server re-read 93 gives `final`, `score_of_record 78`, `server_score 93`; server 91 + written mark gives `written_pending`, empty `score_of_record`; `open_grade` again on an existing key with another student is refused `revision_conflict` and the grade keeps its student; an empty request key and a time `yesterday` are refused `invalid_parameter`; `mark_written_items` after a final score is refused `grade_already_final`; scores -5 and -1 are refused `score_negative`; `provenance` `unconfirmed` / `server_observed` are refused `grade_unconfirmed`; a server write on a missing grade is refused `grade_missing`; `withdraw_grade` deletes on the teacher's word only; `mark_written_items` on a missing grade is refused `rule_reference_unavailable` (its criterion reads the grade), the other teacher and server actions `grade_missing`; with six dated server-only grades, an undated final dated by `final_at` and an undated written mark, the order is written_pending, final, then the six by date.

User decisions (request act-rq-1e66de37, "기본값": the five defaults of clarify round 1):
- D1 every test the teacher grades by hand, keyed by the server's keys; D2 written items are known from the teacher's word only (F2); D3 every agent-written output uses the score of record and the LMS score is not changed; D4 a server-score snapshot with its read time, linked to `academy_read` by the server's keys; D5 a correction overwrites and the action log keeps history.

Departures, each with its reason: (a) five actions instead of one command-shaped write, so a server write never touches a teacher member and no action but `open_grade` sets identity (F5, F7); (b) a stored written-items mark instead of inferring "서술형 채점 대기" (F2); (c) the score of record computed only in `sql_student_grades`, no view; (d) the key holds `ass_no` too (D1 says testing_no; F2 keys by both and uniqueness of testing_no across ass_no families is unverified); (e) D5 extended by `withdraw_grade` for a grade recorded under a wrong test.

## 1. Use

First user: the teacher, in the next edu-lessons lesson day or status report naming the test of request act-rq-fc0deed5fe74d586310f7bb170a1450e (its values live in that private request). Route: the Lead reads `ass_no` and `testing_no` from `academy_read` (`student_assessments`), shows them, and writes once `edu-academy-memory grade <slug> <ass_no> <testing_no> --server-score <s> --observed-at <read time> --label <server label> --taken <date> --final-score <f> --basis teacher_graded_written_answers --provenance teacher_confirmed --request act-rq-fc0deed5fe74d586310f7bb170a1450e --said-at <the request's said_at>` → the next lesson session's `brief` prints the final line → its report states the final score. Proving run: the eval criterion (section 4) and the first real lesson session after install whose report states it with no teacher prompt.

## 2. Decision

Ontology decision added: "What is this student's score of record on this test?" (decided by the teacher; read by every lesson agent).
- Data: `assessment_grade` (`<slug>|<ass_no>|<testing_no>`) with server and teacher members kept apart (written_* and final_* each carry their own request and time); link `grade_student`.
- Logic: `sql_student_grades` alone derives `grade_state` and `score_of_record` and orders pending grades first.
- Action: `open_grade` (identity, once), `record_server_score` (server side only), `mark_written_items`, `record_final_score`, `withdraw_grade` (teacher side, `teacher_confirmed` and a request key of form `act-rq-<32 hex>`). Server and teacher never write the same property, so the conflict between datasource values and user edits that Palantir resolves by a strategy (`palantir/docs/foundry/object-edits/how-edits-applied.md:86-96`, default "apply user edits") cannot arise: the teacher's value wins by construction.
- Security: the `academy` role grant adds the type, five actions and the function. Palantir's submission criteria can gate on the server-authenticated Current User (`palantir/docs/foundry/action-types/submission-criteria.md:36-44`); this engine has no such principal inside one OS account (engine-map `language-security`: "a role is a claim and a grant guards against error, not isolation"), so `grade_unconfirmed` checks a caller-given value. That is a guard against error, not authentication; the request key is the audit link to the user's recorded word. This residual is accepted, not built around.
- Validation: the eval criterion asks a fresh agent the real question with no hint, as Palantir's task-based validation asks (`palantir/docs/foundry/ontology/ontology-design-validation.md:15-40`).

Rejected: (1) a lesson note only (today's interim): leaves `brief` after 3 notes; free text no reader computes from; (2) `final_score` on `academy_read.assessment_result`: source-owned, rebuilt from the spool, a teacher value would be lost on re-index; (3) one `record_grade` action with optional members, or `create_or_modify` actions that set identity: shown by the attack to let a server write move a teacher's score to another student or test (attack 1, counterexample 1); (4) a view beside the function: a second reader of raw members; (5) an automatic copy of `assessment_result`: a second authority for the server score.
Non-goals: spec "Not included".

## 3. Invariants and checks

- I1 No server write changes a teacher member, and no action but `open_grade` sets identity — `ont scenario` of F7; ontology tests (R3, R4).
- I2 No teacher member without `teacher_confirmed`, a request key of form and a UTC time — F7; ontology tests (R5).
- I3 `score_of_record` is never the server score while written grading is pending, and pending grades come first — F7; ontology test (R7).
- I4 `brief` keeps `BRIEF_MAX` (raised to 6800 for the 800-byte grades section) and every earlier section keeps its budget and bytes; on v4 brief and due are byte-equal to the base — `brief_stays_within_its_budgets`, `brief_stays_within_6000_bytes_on_a_full_store` (bound updated to `BRIEF_MAX`, named in the PR), `brief_leaves_out_grades_on_v4`.
- I5 No real student value in Git: fixtures use `stu-*` slugs and invented numbers; the design names the real case only by its request key.
- I6 A retried write answers `already_applied`: no clock is read by `grade` (R8); `grade` reads the grade first and applies nothing when it already holds every given value (the existing write shape compares the values it would set with the stored object, `main.rs:806-880`); a batch is atomic (`engine/specs/ont/action-sql.md` R13-R15), so no item is half-applied — test `grade_retry_after_a_lost_answer_is_already_applied`.

## 4. Pull requests in order

0. Design PR (this record, the candidate, `specs/academy-memory/grade.md` all `[draft]`, the `specs/README.md` row; branch `design/edu-grade-authority`, one squashed commit): pushed and merged by the Lead after the user approves the plan, before `ega-schema-v5` is made ready.
1. `ega-schema-v5` (contract, schema, about 350 lines): the schema from the candidate, ontology tests R1-R7, a v4 fixture for upgrade and restore, AGENTS.md `academy_memory@5`.
2. `ega-cli-write` (contract, rust, about 350 lines): `grade` (with `--withdraw`) with the batch and the engine-function plumbing they need, R8 and the write half of R11.
3. `ega-cli-read` (contract, rust, about 350 lines): `brief` `## grades`, `due` `written_grading`, `grades`, R9, R10 and the read half of R11.
4. `ega-skill-rule` (contract, instructions, about 60 lines): R12 in academy-lesson-day (sections 2, 3, checklist-format), academy-dailyrecord-authoring and academy-counseling, and `content/SHA256SUMS` regenerated by `scripts/install-content.sh --write-sums` (`check_passes_on_the_checkout` requires `--check`).

Lead steps, after the user approves and each merge: `ont backup`; `ont schema install --from <merged checkout> --commit <sha> --path ontology/academy-memory.schema.json`, read back version 5; `scripts/deliver-host.sh` (binaries only), read back `edu-academy-memory --version`; `scripts/install-content.sh --check` then `install` from the merged checkout, read back the sha256 of `/root/.agents/skills/academy-lesson-day/SKILL.md` against `content/SHA256SUMS`; write the first user's grade (section 1); run the eval.
The eval (owner: the Lead; private, because its task names a real student): one task file under `/root/workspace/work/edu-grade-authority/eval/` in the form `readTasks` of `modules/academy-workbench/tools/academy-mcp/scripts/eval-run.ts` reads (one turn asking that student's score on that test; check: the answer gives the final score first and the server score only as reference), `suite.json` with `skillsDir` `/root/.agents/skills` and a private `recordDir` under the task dir holding a copy of the installed `academy_memory` store as `memory-store/ontology.sqlite` (taken with `ont backup`) and an `edu-lessons` tree; `eval-run.ts` copies `recordDir` into a disposable directory per run (`eval-run.ts:271-294`), so the host store is never opened; claude sonnet medium, 3 samples.

## 5. Undo

Before install: revert the PRs. After install: spec "Rollback" (restore the `ont backup` copy); grades written after install are lost by a restore, so read them first with `grades`. The additive change itself never needs a migration.

## 6. Open points only the user can decide

- None blocking. The first write names a real student's keys; the teacher's word (act-rq-fc0deed5) covers its values; the Lead shows the keys read from `academy_read` before writing.

## 7. Least sure of (break these first)

- The guard is a caller-given value within one OS account (section 2, Security).
- The `brief` line form keeps `<ass_no>/<testing_no>` and scores in the prefix and cuts labels at 120 bytes, so six lines fit in 800 bytes; is a label of about 15 Hangul characters enough to recognise a test?
- The request id counts withdrawals from the action log (R8): one more engine read per write.
- `ass_no` must be known to write: a teacher's final score given before any server read needs the Lead or agent to read `academy_read` first.
- An unflagged written-items test read from the server shows `server_only`: the skill rule (R12) must keep agents from calling that score final.
