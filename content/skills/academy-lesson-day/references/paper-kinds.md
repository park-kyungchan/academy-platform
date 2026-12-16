# Paper kinds and paper codes

Read this reference before you name, print or file an LMS paper (`시험지`, `출력`, `총괄평가`, `DT/ZT`), or when the teacher gives a paper code (`#8E9SB`).

## 1. A code is a paperNo

- The printed code is the paperNo written in base 32 over `23456789ABCDEFGHJKLMNPQRSTUVWXYZ` (no `0`, `1`, `I`, `O`), after `#`: `#8E9SB` = paperNo `6692617`. Consecutive codes are consecutive paperNo (`#8E9SB`, `#8E9SC`, `#8E9SD` = 6692617, 6692618, 6692619).
- `edu-ops paper <code>` takes the code with or without `#`, in any case (`8E9SB`, `#8e9sb`). A positional of digits only is a paperNo: a printed code made only of digits (`#83456`) keeps its `#` or goes in `--paper-code`. The answer's `paperCode` is always the printed form of its paperNo (`#8E9SB`), also when you asked by paperNo.
- A decoded code is not proof that the paper exists or is the one meant: read it (`edu-ops paper <code>`, 0 writes) and check its title, `sub_title` and item count before printing.
- The printed PDF shows the code on page 1; after printing, `pdftotext -f 1 -l 1 <pdf> -` must show that code before the file is uploaded.

## 2. Three kinds of paper

| Kind | How to recognise it | What its result means |
| --- | --- | --- |
| Book-linked paper | Pre-registered per textbook in one paperNo block; titles `[필수예제]/[유형다지기]/[실력쌓기] [가우스] <section>` and `[대단원총괄평가] [가우스] N단원 … 대단원 총괄` (e.g. 20 items x 5 points) | The student's answers to the test printed IN THE BOOK, entered into the LMS. A DailyRecord line such as "교재 평가 20문항 중 14문항 정답" and a server score of 70 on the same date are the same test. |
| Server DT/ZT unit set | Titles `[(2022 개정) 초N] DT/ZT` with `sub_title` the unit (`2-4 …`), several papers with consecutive codes and decreasing item counts (e.g. 16, 8, 4, 2); a code in the run can be missing (not found); the next unit's set follows. Section DTs are `[DT/ZT] [발전] 2-4-6 …`. | Papers the academy prints from the server; not in the book. |
| Server unit-test print | Titles `[(2022 개정) 초N] 단원평가 - 기본/발전/실력/대단원 총괄` with `sub_title` the sections or the unit (`1-6 … 대단원 총괄`, 20 items), consecutive in one block per unit | Papers the academy prints from the server; not in the book. |
| Teacher-made print | Titles the teacher wrote, e.g. `[단원평가] 2 … 대단원 총괄(2)` | Whatever the teacher made it for. |

**The teacher's words map to kinds, never to a title search.** "학원 서버 대단원 총괄평가 N단원" (the academy-server unit total) is the **server DT/ZT unit set** of that unit, never the book-linked `[대단원총괄평가]` paper, even though only the latter has "대단원 총괄" in its title.

## 3. Rules

1. Find a paper by code or by kind, never by the first title match in a student's result list. When the teacher names codes, use exactly those codes.
2. When the teacher names one paper of a server set, the rest of the set are its neighbouring codes with the same `sub_title`: read them one by one (read-only) and list code, paperNo, title and item count; stop at the first code of another `sub_title`.
3. Say which kind a paper is when you report it. If two kinds could fit the teacher's words, list both with codes and ask before printing.
4. When you picked a wrong paper, say what it is (its kind, from section 2) and what the right one is; do not guess a relation between them.
5. Filing printed papers on Drive: render each code first with one call, `edu-ops pdf merge --paper-no <paperNo> --variant student --output /opt/data/profiles/dc-gang-a-dev/artifacts/print-pdfs/print-student-paper-<paperNo>-<UTC stamp>.pdf` (one source renders the paper alone, DT/ZT included; `pdf paper` has no `--paper-no`), then file them all with one run:
   `academy-paper-file --student <LMS name> --date <YYYY-MM-DD> --version <label> --codes '#8E9SB,#8E9SD,#8E9SE,#8E9SF'` (or `--set '#8E9SB'` for the whole unit set; after printing, `--dry-run` shows the set, each PDF and each Drive fileName without uploading). It checks that page 1 of each PDF shows its code, names each file `<student> <code> <title> <sub_title> <n>문항 (<version>).pdf`, never overwrites, and reads each upload back. A refusal names the fix (`pdf_not_printed` names the print call). Single other PDFs: `academy-gdrive-upload --kind student_paper` ([reports-drive.md](reports-drive.md)); a `/` in `--title` becomes `-`.
6. A wrong upload is never deleted by hand (`rclone deletefile` is not used). Replace it: `academy-paper-file ... --codes <right code> --replace-name '<wrong file name>' --replace-id <its driveFileId>` (the new file is read back first), or remove it: `academy-gdrive-upload --remove --kind student_paper --student <name> --date <date> --file-name '<exact name>' --drive-file-id <id>`. Both move it to the Drive trash (restorable for 30 days) only when exactly that name and ID are listed, and read back that it is gone. Tell the teacher the file name and that it is in the trash.
