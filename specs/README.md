# Specifications

A specification here is the contract of one command or one option: the behaviour that its
callers rely on and that its tests check. Code is built and tested against it; a reviewer
compares the two. It states behaviour that can be observed from outside (arguments, output,
exit codes, files written or left alone), never how the code is organised: no function,
type or module is a rule.

| Specification | Contract of |
| --- | --- |
| [check.md](check.md) | The repository's check `./check`: its modes, the parts each runs, its lines, skips and package cache |
| [edu/lesson.md](edu/lesson.md) | The lesson command `edu lesson` (crate `crates/edu`) |
| [academy-memory/inquiry.md](academy-memory/inquiry.md) | The `academy_memory` version 4 schema and `edu-academy-memory` CLI contract: `inquiry` lifecycle, reminder kinds, `brief` open inquiries, `scan` and PII guard, `EDU_ACADEMY_SESSION`, `sql_student_brief` `open_inquiries`, and host install rollback |
| [academy-memory/grade.md](academy-memory/grade.md) | `[draft]` The `academy_memory` version 5 grades: `assessment_grade` with the server score and the teacher's final score, `sql_student_grades`, `edu-academy-memory grade`, `brief` `## grades`, `due` written grading, and the lesson-skill rule |
| [edu-ops/cli-and-cache.md](edu-ops/cli-and-cache.md) | `[draft]` The CLI-agnostic `edu-ops` surface, `uid 10000` isolation, 3-Tier incremental `academy_read` v3 cache, and read-only `item-bank` commands |
| [edu-ops/dailyrecord-g3.md](edu-ops/dailyrecord-g3.md) | `[draft]` Gate G3 of the lesson run: `edu-ops dailyrecord draft\|check\|apply\|reconcile` with deterministic validators, single-use approvals, and legacy workflow store compatibility |
| [edu-ops/lesson-and-print.md](edu-ops/lesson-and-print.md) | `[draft]` One-student lesson run (`edu-ops lesson plan\|apply` G1/G2) and rasterized IPP print queue (`edu-ops print plan\|apply\|status`) |
| [edu-ops/cism-weekly.md](edu-ops/cism-weekly.md) | `[draft]` Gated CISM weekly write (`edu-ops cism plan\|save\|reconcile`) honoring the legacy `cism-weekly` artifact store |
| [edu-ops/clinic-paper.md](edu-ops/clinic-paper.md) | `[draft]` Standalone gated clinic paper write (`edu-ops clinic plan\|save\|reconcile`) supporting `multiply`, `divide`, `custom` (`patList`), `advance`, and `book_incorrect`, plus `lesson plan --clinic-mode` |
| [edu-ops/dailyrecord-alimtalk.md](edu-ops/dailyrecord-alimtalk.md) | `[draft]` Unified `--dry-run` preview + single teacher approval gate for DailyRecord 6-field save, StudyReport `SetDailyReportData`, and Parent KakaoTalk/Alimtalk `sendMultiStudyReport` / `cancelAlimtalk` with `AlimtalkList` idempotency and readback |
| [edu-ops/monthly-exam-and-pdf.md](edu-ops/monthly-exam-and-pdf.md) | `[draft]` Interactive Monthly Exam (`fa` `testgubun=1161\|1260`) curation, decoupled Save (`Steps A+B`) vs Assign (`Step C`), and 2-Tier PC-primary + GCP-Windows-VM-fallback exact `.exe` PDF router |

## The form of a specification

One Markdown file under `specs/<area>/<name>.md` with these sections, in this order:

1. `## Purpose`: what the contract is for and who relies on it.
2. `## Requirements`: one line per rule, `- R<n>: <rule> Tests: <test>, <test>.`, numbered
   from 1. A rule is one behaviour that a test can break. Each rule names the tests that
   check it, by the test function's name in the test file the section Interface names, or
   is marked `(no test yet)`, optionally with what will observe it.
3. `## Interface`: the forms, members, codes, files and limits the rules speak of, and the
   test file.
4. `## Not included`: what a reader could expect here and the contract does not promise.

A specification may add a section that a rule refers to (for example a table of fields);
it comes before `## Not included`.

## Rules

- A requirement is cited as `specs/<area>/<name>.md#R<n>`. A number is never reused or
  renumbered: a rule that ends is replaced by the line `- R<n>: (removed)`, and a new rule
  takes the next number.
- A pull request that changes a behaviour a specification states changes that
  specification in the same pull request, and changes or adds the test that the old
  behaviour fails.
- A test that checks a rule is named in that rule; a rule that no test checks says
  `(no test yet)`.
- Limits are written in units (5 minutes, 1 MiB, 64 KiB), not as long runs of digits.
- No student name, record text, student id, account name or credential appears in a
  specification. An example uses invented values and says that it is an example.
