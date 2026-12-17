# Design: edu-paper-identity (paper kinds + server-set filing)

Intent: `edu-paper-identity` (Medium tier). Origin: teacher words act-rq-f27cb800 (2026-12-11) and added scope act-rq-c7f531c3 (06:11Z, "Design부터").
Entry: requirements_first for part A (agent rules), design_first for part B (filing command).

## Ontology

| Decision | Data | Logic | Action | Security | Answered by |
| --- | --- | --- | --- | --- | --- |
| Which kind is this paper: book-linked pre-registered, server DT/ZT unit set, teacher print, 학력인증평가 (certification test) or 월말평가 (monthly exam)? | The paper as `edu-ops paper` reads it (title, theme, sub_title, paperNo; for the monthly exam the fa testgubun 1161 or 1260) | `classifyPaperHeader` of modules/academy-workbench/tools/edu-ops/src/paper-kind.ts exists today (kinds book_linked, server_dt_zt, server_unit_test, daily_test, unclassified); epi-exam-kinds adds certification and monthly_exam, under the rules of content/skills/academy-lesson-day/references/paper-kinds.md sections 2 and 3. A header that matches no rule is unclassified, reported as unclassified and summed into no total; no rule guesses a kind; a certification or monthly exam result is never summed into a DT/ZT unit total | None: a read; the lesson agent reports each result under its kind | edu-ops reads the LMS read-only under its own principal; tests hold synthetic headers only, no student text | `edu-ops paper` (`classifyPaperHeader` with kinds certification and monthly_exam, merged by epi-exam-kinds in 4252216e, PR 327) |

Part B (filing) gets its row when its units are planned; no unit of this wave serves it.

## 0. Facts read (2026-12-11)
- A paper code is the paperNo in base 32 over `23456789ABCDEFGHJKLMNPQRSTUVWXYZ` (`apps/academy/dc-gang-a/src/lms/printedPaperCode.ts:2-24`, `decodePaperCode`/`encodePaperCode`). So #8E9SB=6692617, #8E9SC=6692618 (LMS: not found), #8E9SD=6692619. Code<->paperNo needs no LMS call; it is not identity proof (file comment line 1).
- `edu-ops paper` already accepts `#code` (`modules/academy-workbench/tools/edu-ops/src/cli.ts:1167-1172`); a bare code is refused `paper_code_invalid` (`src/readers.ts:1020`).
- Printed PDFs carry the code as text on page 1: `pdftotext -f 1 -l 1` of today's prints of 6692617, 6692619, 6725858 gives `#8E9SB`, `#8E9SD`, `#8FA94` (Producer Haru Free PDF Library 2.0.8). A page-1 code check is cheap and deterministic.
- `academy_paper_print_pdf_get` (`academy-mcp/src/entity-surface-tools.ts:176-203`) prints one paperNo per call on the PC; output under `<owner artifacts>/print-pdfs/print-student-paper-<paperNo>-<UTC>.pdf`.
- `academy-gdrive-upload` (`academy-mcp/scripts/academy-gdrive-upload.ts`): `part()` refuses `/\\:*?"<>|` as `<name>_invalid` (line ~96), never overwrites (`drive_file_exists`), reads back size + ID. No remove/replace mode; today's wrong upload was removed by hand with `rclone deletefile`.
- Remote `gdrive-academy`: scope `drive.file`, rooted at 01-학원; rclone `--drive-use-trash` defaults true, so a delete moves the file to Drive trash (30 days, recoverable).
- LMS list routes exist (`lmsRouteRegistry.ts`: FA_TEST_PAPER_LIST_GRP, DA_DIAGNOST_LIST) but none is known to list DT/ZT sets by unit; unverified.

## 1. Part A: paper kinds (agent rules)
- New `content/skills/academy-lesson-day/references/paper-kinds.md`: the three kinds (book-linked pre-registered; server DT/ZT unit set; teacher-made print), how to tell them (title prefix, theme, sub_title, paperNo block), the rule "find by code/kind, never by title match among a student's results", and the teacher's term "학원 서버 대단원 총괄평가" = the DT/ZT set.
- `SKILL.md`: a two-line pointer only (shared-file rule; grade-lead edits other sections; whoever merges second rebases and regenerates `content/SHA256SUMS`).
- `edu-ops paper` and `academy_paper_get`: accept a bare code (`8E9SB`) by prefixing `#`.

## 2. Part B: one filing command (`academy-paper-file`)
Reuse, not rebuild: upload = `uploadToDrive` imported from `academy-gdrive-upload.ts`; paper facts = the installed `edu-ops paper` (read only, cached).
Decision at build (2026-12-11): the command does NOT render. The PC render needs the LMS print principal and `paperPrintItem` of the MCP server's native backend (`academy-mcp/src/paper-print-pdf.ts:146-158`), which a host script cannot reach without a second LMS session (shared account lock). So rendering stays one `academy_paper_print_pdf_get` call per code, and the command picks the newest `print-student-paper-<paperNo>-*.pdf`, refusing `pdf_not_printed` with that call. A one-call render of a set is left for a later change of the MCP tool.

```
academy-paper-file --student <LMS name> --date <YYYY-MM-DD> --version <label> (--codes #A,#B,... | --set <#code>) [--dry-run] [--replace-name <name> --replace-id <id>]
```
Steps (all checks for every code before the first upload; stop at the first failure):
1. Resolve: `--codes` (refused when empty or repeated) or `--set <code>` (neighbouring paperNo +-8 with the same title and sub_title; a missing code is listed in `notFound` only when a set paper follows it; a paper without title or sub_title refuses `set_unknown`), each read with `edu-ops paper` (read only).
2. Name: the Drive file name `<student> <code> <title> <sub_title> <n>문항 (<version>).pdf` is built and checked (`/` in the title becomes `-`).
3. PDF: the newest regular file `print-student-paper-<paperNo>-*.pdf` (`pdf_not_printed` names the print call).
4. Page 1 (`pdftotext -f 1 -l 1`) shows exactly this code, standing alone, and no other code; else `pdf_code_mismatch`.
5. Upload each through `uploadToDrive` (never overwrites, readback). Output: one JSON object `{status, files[], stoppedAt?, notFound?, replaced?}`.
`--dry-run` does 1 to 4 and prints each fileName; nothing is uploaded.

## 3. Part B: safe replace/remove of a wrong upload
`academy-gdrive-upload --remove --kind student_paper --student <n> --date <d> --file-name <exact name> --drive-file-id <id>`:
- lists the folder; refuses unless exactly one file has that name AND that ID (`drive_target_mismatch`);
- deletes with use_trash forced on (`--drive-use-trash=true`), never permanent;
- reads back: the name is gone (`drive_remove_readback_present` else); answers `{status:'trashed',driveFileId,fileName}` with "restorable from Drive trash for 30 days".
`academy-paper-file ... --replace-name <exact old name> --replace-id <its driveFileId>` (one code): the new file is uploaded and read back first, then the old one is trashed by `removeFromDrive`. Names are compared in NFC (an NFC and an NFD spelling are two matches, refused) and rclone runs with `--no-unicode-normalization`.

## 4. Not included
No LMS write; no permanent Drive delete; no other kind than student_paper for remove in this wave; no listing endpoint built on an unverified LMS route.

## 5. Checks
- Unit tests: code codec round trip, bare-code normalisation, title `/` normalisation, page-1 code check (fixture PDF text), remove refusal matrix (name/ID mismatch, two files, readback present) with the fake rclone of `tests/academy-gdrive-upload.test.ts`.
- Real use (after install, user word): the next teacher request of a server unit set -> one `academy-paper-file --set` run, no teacher correction.
- Review: one cross-family diff review, <=3 rounds.
