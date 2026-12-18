# Reports & Google Drive Filing (Reference)

Read this reference only when generating a Book Report (`교재 학습 리포트`), generating another official report, or uploading a PDF to Google Drive. Run only when the teacher asks. Report and PDF commands make the PDF via the 2-Tier `.exe` router (`edu-ops pdf report`) and upload nothing; `academy-gdrive-upload` files the PDF afterwards.

## 1. Book Report (`교재 학습 리포트`) — Active or Completed Book

Run in this order:

1. **Read JSON & prepare PDF input (0 writes).**
   ```sh
   edu-ops report book <studentKey> --course-key <courseKey> --book-no <bookNo> \
     --out /var/lib/academy-read/edu-ops/files/book-<studentKey>.json
   ```
   - Returns decoded `block1..12` JSON without touching the teacher's PC and writes the exact PDF input file (`0600`) for `edu-ops pdf report`.
   - Verifies the student's LMS name from the branch-wide roster (`--student-name` optional; refuses `student_name_unresolved` or `student_key_name_conflict` on mismatch).
2. **Render official PDF (2-Tier `.exe` router, 0 LMS writes).**
   ```sh
   edu-ops pdf report --report-type course_book \
     --input /var/lib/academy-read/edu-ops/files/book-<studentKey>.json \
     --output /tmp/book-<studentKey>.pdf --target auto
   ```
   - Returns `outputPath`, `sha256`, `pages`, `pcCleanup` (`pc_unreachable` with `--target pc` when the PC is off; `--target auto` falls back to the GCP Seoul Windows VM).
3. **Upload PDF.** Run:
   ```sh
   academy-gdrive-upload --kind course_book --file <outputPath> \
     --student "<student name>" --book "<book name>" --period "<period>" --version "<version or date>"
   ```
   - Pins `--config /root/.config/rclone/rclone.conf` and remote `[gdrive-academy]` so every CLI reads the same config regardless of `HOME`.
   - Accepts only a PDF under the owner's `official-reports/`, `print-pdfs/`, or `/tmp/` directory.
   - Uploads to `01-학원/01-리포트/01-교재 학습` (folder ID `<configured-drive-folder-id>`, read from host-owned `/root/.config/edu-ops/gdrive-folders.json`, mode `0600`).
   - Refusals on folder config: `gdrive_folders_config_missing`, `gdrive_folders_config_insecure`, `gdrive_folders_config_invalid`. Passing `--config`, `RCLONE_CONFIG`, or `--folders-config` is refused outside tests.
   - File name built by the command: `교재 학습 리포트 <학생이름> <교재명> <기간> (<버전/날짜>).pdf`.
4. **Readback verification.** The command lists the folder and succeeds only when the file is listed once with `Size` equal to the local byte count (never overwritten). Proof answer: `{status: 'uploaded', driveFileId, fileName, folderId, bytes, sha256}`. On `{status: 'failed', reasonCode}`, report the code and do not run the command again unchanged. Drive errors have their own codes: `drive_quota_exceeded`, `drive_rate_limited`, `drive_auth_failed`, `drive_not_found`; anything else stays `rclone_failed`. The answer never holds rclone's message or a path.
5. **Authorization fallback.** Until the teacher completes the one-time `rclone config` authorization of `[gdrive-academy]`, the command fails. A Claude Code session then uploads the same PDF to the same folder using the hosted Google Drive connector under the same file name and reads the `Size` back there. Any other session reports that the upload waits for authorization.
6. **Write back to memory.** Record via `edu-academy-memory observed` (`--tool edu-ops`, summary: file name, `pages`, `sha256`, Drive file ID; never PDF content).

## 2. Other Official Reports (`edu-ops report official` / `edu-ops report formative`)

Only when the teacher asks:
- Read report view JSON: `edu-ops report official --view <DiagReportView|FaView|GaReportView|NaScoreResultView|SmartBookReportView|NewStudentReportView> --param key=value ...` (or `edu-ops report formative <studentKey> --testing-no <n> --out <json>` to auto-detect the printed formative report type and write the PDF input).
- Render PDF when requested: `edu-ops pdf report --report-type <cism|diag|new_diag|formative|ganga|na_score|smart_book> --input <json> --output <pdf> --target auto`. Uploads nothing.

## 3. Drive Folder Mapping (`academy-gdrive-upload`)

Only when the teacher asks for a PDF to be filed. All three kinds use the same readback check (`Size` equal to local byte count, one listed file, never overwritten):

| Kind | Drive Folder | Command |
| --- | --- | --- |
| Book Report (`교재 학습 리포트`) | `01-학원/01-리포트/01-교재 학습` | `academy-gdrive-upload --kind course_book --file <pdf> --student <name> --book <book> --period <period> --version <label>` |
| CISM weekly report | `02-주간 학습 현황` | `academy-gdrive-upload --kind cism --file <pdf> --period <period> --version <label>` |
| Student paper (clinic/wrong-note, printed paper, score paper) | `04-학생별/<학생이름>/<YYYY-MM-DD>` | `academy-gdrive-upload --kind student_paper --file <pdf> --student <student name> --title <paper title> --version <label> --date <YYYY-MM-DD>` |
| Class HTML view (a `.html` the teacher reads, never a student paper; PR #330) | `05-시험지/<up to 4 folder segments>` | `academy-gdrive-upload --kind class_html --file <html> --folder <path under 05-시험지> --title <title> --version <label>` |
| Class paper PDF with no student (a monthly exam, teacher and student version; a `.pdf` under `/tmp`, `print-pdfs` or `official-reports`) | `05-시험지/<up to 4 folder segments>` | `academy-gdrive-upload --kind class_pdf --file <pdf> --folder <path under 05-시험지> --title <title> --version <label>`; a wrong class file goes to the trash by exact name and ID: `academy-gdrive-upload --remove --kind class_html|class_pdf --folder <path under 05-시험지> --file-name '<exact name>' --drive-file-id <id>` (restorable 30 days; list the name and tell the teacher) |

- `[gdrive-academy]` is rooted at the Academy folder `01-학원` (its `root_folder_id`), so every path above is relative to that folder: `gdrive-folders.json` sets `student_paper_root` to `04-학생별`, and `book_report` / `cism` are the folder IDs of `01-리포트/01-교재 학습` and `02-주간 학습 현황` inside it. The remote's scope is `drive.file`: it sees only the folders and files its own client made.
- `<YYYY-MM-DD>` is the lesson date of the day. The command creates the student folder and date folder if absent.
- **Source path rules (learned 2026-12-18).** `--file` must be an absolute path (a relative one is refused `source_path_invalid`) of a `.pdf` (`.html` with `class_html`) under `official-reports/`, `print-pdfs/` or `/tmp`. A file in `/var/lib/academy-read/edu-ops/files/` or in a subdirectory of it is refused `source_outside_allowed_roots`: copy it to `/tmp/<dir>/` first. `--title` and `--version` are required (`title_required`, `version_required`); the Drive name becomes `<student> <title> (<version>).pdf`. The folder echoed as `folderId: 04-학생별` is the root, not the date folder: read the full path back from the ledger, never from that field.
- A class HTML view carries no student data and no answer key beyond what the teacher put in it; `paper-ledger-audit.py` of edu-lessons reads `05-시험지/` as well as `04-학생별/`.
- A paper of one student never goes to another student's folder; `--student` must be the exact name the LMS shows for that student.
- Printed LMS papers by code (one or a unit's server DT/ZT set): `academy-paper-file`, and a wrong upload goes to the trash with `--replace-*` or `academy-gdrive-upload --remove`, never `rclone deletefile` by hand: [paper-kinds.md](paper-kinds.md) rules 5-6.
