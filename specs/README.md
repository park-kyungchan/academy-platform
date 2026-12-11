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
| [academy-mcp/paper-admit.md](academy-mcp/paper-admit.md) | The option `--paper-admit` of `modules/academy-workbench/tools/academy-mcp/install/loop_install.py` |
| [academy-mcp/tool-surface.md](academy-mcp/tool-surface.md) | The tool surface of `academy_operations`: `release/surface.json` and `content/skills/academy-*/SKILL.md` |
| [academy-mcp/direct-key-lookup.md](academy-mcp/direct-key-lookup.md) | The direct-key historical fallback of `academy_textbook_section_results_get` and the read-only `ReportViewServlet` views |
| [academy-mcp/lms-reads.md](academy-mcp/lms-reads.md) | The read-only LMS reads of `academy_lms_schedule_get` and `academy_prestudy_get` |
| [academy-mcp/gated-writes.md](academy-mcp/gated-writes.md) | The two-phase writes `academy_clinic_paper_{review,save}` and `academy_exam_paper_{review,save}` |
| [academy-mcp/pc-executor.md](academy-mcp/pc-executor.md) | The official StudyQ report PDFs of `academy_official_report_pdf_get`, made by `StudyQReport.exe` on the user's PC (option `--pc-executor`) |
| [academy-mcp/pc-paper-executor.md](academy-mcp/pc-paper-executor.md) | The paper PDFs of `academy_paper_print_pdf_get` and of `printPdf` of `academy_clinic_paper_save`, made by `StudyQPdfManager.exe` and `ETestMaker.exe` on the user's PC, and the privacy check I6 of `./check` |
| [academy-mcp/eval-replay.md](academy-mcp/eval-replay.md) | The recording mode `ACADEMY_MCP_RECORD_DIR` of `academy_operations`, the replay server and the eval runner of `modules/academy-workbench/tools/academy-mcp/scripts/eval-*.ts` |
| [academy-mcp/direct-reads.md](academy-mcp/direct-reads.md) | The read-only probe of the Academy server's direct calls (the app's `MobileRedirectServlet` `reqCmd` calls and the site's JSON servlets): its allowlist, report, account lock, lesson window and the parity rule before a tool read moves to a direct call |
| [academy-mcp/student-history.md](academy-mcp/student-history.md) | The read-only student handover history tool `academy_student_history_get`: prior-teacher enrollment, course-unit progress, assessments, prestudy attribution and historical `DailyRecord` reads |
| [academy-memory/inquiry.md](academy-memory/inquiry.md) | The `academy_memory` version 4 schema and `edu-academy-memory` CLI contract: `inquiry` lifecycle, reminder kinds, `brief` open inquiries, `scan` and PII guard, `EDU_ACADEMY_SESSION`, `sql_student_brief` `open_inquiries`, and host install rollback |
| [academy-memory/grade.md](academy-memory/grade.md) | `[draft]` The `academy_memory` version 5 grades: `assessment_grade` with the server score and the teacher's final score, `sql_student_grades`, `edu-academy-memory grade`, `brief` `## grades`, `due` written grading, and the lesson-skill rule |
| [edu-ops/cli-and-cache.md](edu-ops/cli-and-cache.md) | `[draft]` The CLI-agnostic `edu-ops` surface, `uid 10000` isolation, 3-Tier incremental `academy_read` v3 cache, and read-only `item-bank` commands |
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
