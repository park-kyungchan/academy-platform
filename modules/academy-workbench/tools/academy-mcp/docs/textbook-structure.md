# Textbook structure data

`academy_textbook_catalog_get` with `book` (and `unit`) answers, beside the TOC text of `data/textbook-toc.json`, the member `structure` from `data/textbook-structure.json` (schema `academy.textbook-structure/1`): the printed hierarchy of every catalog sample book, its section components and, for each unit, the code each source uses. It makes no LMS request, no network call, no PDF download and no image read. Read it instead of opening a sample PDF.

## A record

| Member | Meaning |
| --- | --- |
| `book`, `filename`, `sourceSha256`, `pdfPages` | The canonical name (as in `textbook-toc.json`), the catalog file, the SHA-256 and page count of the PDF read. A sample whose SHA-256 differs from the catalog's current file is a new edition: rebuild that book. |
| `series`, `schoolLevel`, `identity`, `cover` | The file name's series word (`develop`, `ability`, `gauss`, `calculus1_gauss`); brand, grade, term, volume, subject; the cover's 교재 코드, 버전, 학습 과정명, 최종수정일. |
| `hierarchy` | `levels` (`major`, `middle`, `minor`), the printed label forms, and how minors and middles are numbered (`within_major`, `within_middle`, `within_book`, or `other:` with the rule in words). |
| `chapters` | Each 대단원: `no` (digits; Ⅱ is 2), `title`, `printedLabel`, `assessments` printed after it (대단원 총괄평가, 실전 Master, Weekly review …) with pages. |
| `units` | One row per 소단원 (or per 대단원 where the book has no minor level): `major`, `middle` (중단원, or the study group `(1)`, `(2)` of elementary 다빈치; null when the book has none), `minor`, each `{no, title, code}`; `names` (every level's title, none dropped); `page` (printed book page); `printed` labels; `codes`. |
| `bookDisplay`, `recordLabel` | How a DailyRecord line names the book (record) and the unit (unit row): `가우스 중학교 1학년 1학기(시리즈 1)`, `대단원2.정수와 유리수 > 중단원04.유리수의 계산 > 소단원4.유리수의 곱셈` (act-rq-6db4a579a2eec469a216410128d3e237), each `{text, basis}` (`recordLabel` also `groupText`, the label up to an elementary 다빈치 study group); confirmed for every elementary and middle-school series (act-rq-38bb120fd56054858dc8133ae3bc0f7b); null with `pending_teacher_decision` for high school. A DailyTest line uses the same label, found by `codes.dailyTest`. |
| `codes` | `lms` (the section-results index code), `dailyTest` (the DailyTest title code), `dailyRecord` (the code a DailyRecord line writes), each `{code, basis}`. |
| `sectionComponents` | The guide's components (구성과 특징) in printed order: `label` as printed, `canonical` without spaces, `group`, `pdfPage`, `summaryEn`. A book-level guide does not prove a component in every unit. |
| `sampleUnitSections` | The section order seen in the sample's first unit. |
| `evidence`, `uncertain` | The TOC and guide pages read, the method, and every point not settled (read before relying on one detail). |

## Bases of a code

| basis | Meaning |
| --- | --- |
| `teacher_confirmed` | The teacher said it: elementary Gauss `4-7` = 대단원 4, 소단원 7, DailyTest `2-4-5` = term 2 + `4-5`; middle-school Gauss DailyRecord `2-4-5` = 대단원 2, 중단원 04, 소단원 5 (ap requests act-rq-7fb52e53a8d6df594913ae515cfb52de, act-rq-27788d105fe2110bfbbfbca1a44470b8). |
| `server_observed` | An LMS read showed it: section results `[필수예제] 4-6` (elementary Gauss), `2-3 유리수의 덧셈과 뺄셈` (middle-school Gauss, 대단원-소단원), `1-2 분수의 나눗셈 (2)` (elementary 다빈치, 대단원-study group); DailyTest `2-1 정수와 유리수` (middle-school Gauss). |
| `teacher_directed_toc_mapping` | The teacher directed that books without a printed middle level be mapped from their TOC (act-rq-07747d5c560b5ce40e6abdd78de138a5): 대단원-printed minor number. Confirm with the first LMS read of such a book. |
| `unverified` | No source has shown it; null code. |
| `pending_teacher_decision` | High school: the DailyRecord code waits for the first high-school student (act-rq-07747d5c560b5ce40e6abdd78de138a5). |

Code schemes seen in the 147 samples (2026-12-04):

- Elementary Gauss (`develop`, `basic` grades 3-6), 시그마 개념연산: 대단원-소단원, minors restart per 대단원; volume 2 of a term continues the 대단원 numbers (4-6). Grade 2 (`basic`) and 오일러 최상위 (`highest`): 대단원 only.
- Elementary 다빈치 (`ability`): 대단원 > study groups `<대단원> (1)`, `(2)` > 소단원 numbered within the 대단원 (unnumbered in 4-2); the LMS unit is the group.
- Middle-school Gauss: Ⅰ. 대단원 > 01. 중단원 (numbered through the volume; g9 2-4 restarts per 대단원) > 1. 소단원 (restarts per 대단원). The LMS and DailyTest drop the 중단원 (2-5); the DailyRecord writes it (2-4-5).
- Middle-school 다빈치, 시그마: 대단원-소단원. 오일러: 소단원 numbered through the book and across volumes. 파스칼: through the volume.
- High school: 시그마 대단원-소단원; Gauss 2015 editions 01. > 01-1 > 1-1 (the minor's first number is the running 중단원 index); Gauss 22개정 공통수학, 확률과 통계 Ⅰ. > 01. > 1.; 다빈치 TOCs print minors only, 중단원 titles on divider pages.

## Rebuild

1. Read each sample PDF's cover, guide and TOC pages (text layer, and images where a title loses a glyph or where a minor's middle must be read from the table) into one `<sample>.json` per book with `filename`, `sourceSha256`, `pdfPages` and the members above (the source records of 2026-12-04 are kept by the session that built them; render on the teacher's PC, not on the shared host).
2. `bun scripts/build-textbook-structure.ts --raw <dir>` writes `data/textbook-structure.json`. The same input gives the same bytes. A code rule changes in `rule()` of the script, with its basis.
