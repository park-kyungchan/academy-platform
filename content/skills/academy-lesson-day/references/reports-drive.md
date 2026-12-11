# Reports & Google Drive Filing (Reference)

Read this reference only when generating a Book Report (`교재 학습 리포트`), generating another official report, or uploading a PDF to Google Drive. Run only when the teacher asks. Report and print tools make the PDF on the teacher's PC and upload nothing; `academy-gdrive-upload` files the PDF afterwards.

## 1. Book Report (`교재 학습 리포트`) — Active or Completed Book

Run in this order:

1. **Read JSON or render PDF.** Call `academy_book_report_get` with the student (`studentKey` or `studentName`) and `bookLabel` (the binding's `book_label`), or `courseKey` + `bookNo`. Works for completed books too.
   - Default (`renderPdf: false`): returns decoded `block1..12` JSON without touching the teacher's PC.
   - PDF render (`renderPdf: true` or `outputPath`): renders the official PDF on the teacher's PC and returns `status: 'rendered'`, `outputPath`, `sha256`, `pages`, `resolvedKeys`, `bindingSource`, `bookTitle`, `period` (`pc_unreachable` when the PC is off).
   - If refused with `archived_book_no_unrecorded`, ask the teacher for the textbook number (`bookNo`) of that book and call again with `courseKey` and `bookNo`; never guess one.
2. **Upload PDF.** Run:
   ```bash
   academy-gdrive-upload --kind course_book --file <outputPath> \
     --student "<student name>" --book "<book name>" --period "<period>" --version "<version or date>"
   ```
   - Pins `--config /root/.config/rclone/rclone.conf` and remote `[gdrive-academy]` so every CLI reads the same config regardless of `HOME`.
   - Accepts only a PDF under the owner's `official-reports/` or `print-pdfs/` directory.
   - Uploads to `01-학원/01-리포트/01-교재 학습` (folder ID `<configured-drive-folder-id>`, read from host-owned `/root/.config/academy-mcp/gdrive-folders.json`, mode `0600`).
   - Refusals on folder config: `gdrive_folders_config_missing`, `gdrive_folders_config_insecure`, `gdrive_folders_config_invalid`. Passing `--config`, `RCLONE_CONFIG`, or `--folders-config` is refused outside tests.
   - File name built by the command: `교재 학습 리포트 <학생이름> <교재명> <기간> (<버전/날짜>).pdf`.
3. **Readback verification.** The command lists the folder and succeeds only when the file is listed once with `Size` equal to the local byte count (never overwritten). Proof answer: `{status: 'uploaded', driveFileId, fileName, folderId, bytes, sha256}`. On `{status: 'failed', reasonCode}`, report the code and do not run the command again unchanged. Drive errors have their own codes: `drive_quota_exceeded` (the Drive is full), `drive_rate_limited` (403/429 rate limit; try later, not in a loop), `drive_auth_failed` (the remote's authorization expired or was revoked; the host owner re-authorizes `[gdrive-academy]`), `drive_not_found` (a folder of the config is gone); anything else stays `rclone_failed`. The answer never holds rclone's message or a path.
4. **Authorization fallback.** Until the teacher completes the one-time `rclone config` authorization of `[gdrive-academy]`, the command fails. A Claude Code session then uploads the same PDF to the same folder using the hosted Google Drive connector under the same file name and reads the `Size` back there. Any other session reports that the upload waits for authorization.
5. **Write back to memory.** Record via `edu-academy-memory observed` (`--tool academy_book_report_get`, summary: file name, `pages`, `sha256`, Drive file ID; never PDF content).

## 2. Other Official Reports (`academy_official_report_get`)

Only when the teacher asks:
- Call `academy_official_report_get` with `reportType` (`cism`, `diag`, `new_diag`, `formative`, `ganga`, `na_score`, `smart_book`) and the keys named in its tool description (`testingNo`, `classNo` default `'0'`, `bookCode`, `paperNo`, `applyCode`, `date`).
- Default returns decoded JSON + lossless raw without touching the PC.
- Pass `renderPdf: true` or `outputPath` to render on the teacher's PC (`pc_unreachable` when the PC is off). Uploads nothing.

## 3. Drive Folder Mapping (`academy-gdrive-upload`)

Only when the teacher asks for a PDF to be filed. All three kinds use the same readback check (`Size` equal to local byte count, one listed file, never overwritten):

| Kind | Drive Folder | Command |
| --- | --- | --- |
| Book Report (`교재 학습 리포트`) | `01-학원/01-리포트/01-교재 학습` | `academy-gdrive-upload --kind course_book --file <pdf> --student <name> --book <book> --period <period> --version <label>` |
| CISM weekly report | `02-주간 학습 현황` | `academy-gdrive-upload --kind cism --file <pdf> --period <period> --version <label>` |
| Student paper (clinic/wrong-note, printed paper, score paper) | `04-학생별/<학생이름>/<YYYY-MM-DD>` | `academy-gdrive-upload --kind student_paper --file <pdf> --student <student name> --title <paper title> --version <label> --date <YYYY-MM-DD>` |

- `[gdrive-academy]` is rooted at the Academy folder `01-학원` (its `root_folder_id`), so every path above is relative to that folder: `gdrive-folders.json` sets `student_paper_root` to `04-학생별`, and `book_report` / `cism` are the folder IDs of `01-리포트/01-교재 학습` and `02-주간 학습 현황` inside it. The remote's scope is `drive.file`: it sees only the folders and files its own client made.
- `<YYYY-MM-DD>` is the lesson date of the day. The command creates the student folder and date folder if absent.
- A paper of one student never goes to another student's folder; `--student` must be the exact name the LMS shows for that student.
- Printed LMS papers by code (one or a unit's server DT/ZT set): `academy-paper-file`, and a wrong upload goes to the trash with `--replace-*` or `academy-gdrive-upload --remove`, never `rclone deletefile` by hand: [paper-kinds.md](paper-kinds.md) rules 5-6.
