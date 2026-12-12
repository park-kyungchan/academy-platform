# `[draft]` `edu-ops` CLI, `uid 10000` isolation, 3-Tier `academy_read` cache, and `item-bank`

## Purpose

The 24-tool MCP bridge (`academy_operations`) adds per-turn schema overhead, duplicates read logic across CLI clients, and requires a multi-file release harness. `edu-ops` replaces it with one CLI-agnostic command interface usable identically from Claude Code, Codex, AGY, and shell scripts, backed by the 3-Tier incremental `academy_read` v3 Ontology cache on `ont-sql` (`< 10 ms` local Tier 0/1 reads) and direct-DB `item-bank` queries. It is relied on by lesson-day agents in `/root/workspace/work/edu-lessons/`, by the teacher, and by all Wave 1-4 verification suites.

## Requirements

CLI surface and isolation

- R1: `edu-ops` provides a deterministic CLI interface (`edu-ops <domain> <verb> [flags]`) that requires no MCP server, emits structured JSON on stdout (or compact Markdown when `--format table` is passed) and machine-readable refusal objects on non-zero exit (exit `0` ok, `2` input/policy refusal, `3` upstream/lock/runtime unavailable), and produces identical results across Claude Code, Codex, and AGY. Tests: modules/academy-workbench/tools/edu-ops/tests/spec-cli-contract.test.ts (`edu_ops_r1_cli_contract_and_exit_codes`).
- R2: Every LMS network call executes inside an unprivileged `uid 10000` worker (`setpriv --reuid=10000 --regid=10000 --clear-groups`) that holds the canonical shared account lock `/var/lib/academy-read/native-academy-account.lock` (waiting up to 45 seconds, else refusing `owner_account_busy` with 0 HTTP requests). LMS credentials never enter caller stdout, stderr, arguments, Ontology stores, or the PDF worker environment. A root caller never calls the LMS itself: every command except help/version and `pdf` (R9's own credential-free path) is delegated, and an in-process root LMS runtime refuses `uid_isolation_required` before any owner session cache is opened (a root read of that cache would unlink the shared uid 10000 file). The root caller makes path flag values absolute, refuses paths under `/root` (`worker_path_inaccessible`; worker files live in `/var/lib/academy-read/edu-ops/files`), runs the worker with its release directory as working directory, forwards only `EDU_OPS_TEACHER_KEY`, `EDU_OPS_COLLEGE_KEY` and `EDU_OPS_TEACHER_LABEL`, passes no credentials to `doctor`, `status` or `--cache-only`, and reads the owner credential pair from the root-only 0600 files `/root/.local/share/academy-owner/secret.env` (`DC_ACADEMY_HTTP_PASSWORD`) and `owner-identity.json` (`sourceUsername`) (else `lms_credentials_unavailable` / `owner_credentials_unqualified`), hands it to the worker only in the spawned environment (never in argv or the launch plan), and runs the same arguments from the root-owned 0644 bundle `/opt/edu-ops/current/edu-ops.mjs` installed by `tools/edu-ops/scripts/install-worker.sh` (else `worker_entry_missing` / `worker_entry_unqualified`), with the worker cache at `/var/lib/academy-read/edu-ops` (uid 10000, 0700); the worker thus shares the owner session cache of the Academy server. `doctor` reports `credentials` as booleans only. Tests: modules/academy-workbench/tools/edu-ops/tests/cli-and-cache.test.ts (`edu_ops_r2_uid_10000_isolation_and_lock_timeout`), modules/academy-workbench/tools/edu-ops/tests/isolated-delegation.test.ts (`edu_ops_r2_root_delegates_lms_reads_to_uid_10000_worker`).
- R3: `edu-ops` provides 100% read parity for all 12 retired read MCP tools (`student`, `brief`, `textbook results`, `assessments`, `paper show`, `item info`, `catalog`, `prestudy`, `dailyrecord get`, `cism get`, `attendance`, `alimtalk list`) plus JSON `report book` (`block1..12`) and `report official` (6 `ReportViewServlet` views), preserving server-truth colleague/branch governance (`permission_block` only on LMS-denied `DayRecordServlet`), `ass_no="1005"`, expired pre-study AI reports, and `openHomeWorkRate` ancestor-row parsing. Tests: modules/academy-workbench/tools/edu-ops/tests/spec-cli-contract.test.ts (`edu_ops_r3_read_parity_across_twelve_domains`).
- R3a [draft]: `report book <studentKey> --course-key <k> --book-no <n>` verifies the report against the student's LMS name (block1 `4`), so it sends the name, never the key: without `--student-name` it reads the name from the branch-wide roster (`getStudentList`, `search_type=1`) by key; a key off that roster without `--student-name` refuses `student_name_unresolved` before the report read; a `--student-name` that differs from the roster name refuses `student_key_name_conflict`. `--out <file>` (a new path; mode 0600, exclusive create; an existing file or a symlink there refuses `output_exists_or_unwritable` and is left as it was) also writes `{reportType: "course_book", keys: {}, blockData: <the report as the server sent it>}`, the input of `edu-ops pdf report --input <file> --output <pdf>`; `pdf report` also accepts the `--json` envelope of `report book` and unwraps `data.raw` the same way. Tests: `tools/edu-ops/tests/report-book.test.ts`.

Direct-DB item bank

- R4: `edu-ops item-bank` exposes read-only direct-DB commands `categories` (`CategoryList`), `totals` (`GetTypeTotal`), `list` (`GetExamList`, 50 items per page), `lectures` (`GetLectureList`), and `usage` (`GetLectureListLog`), and resolves deterministic visual item-card URLs (`https://storage.studyq.net/data/contents/exam/...-examcard-<type>.png`). Every `item-bank` command sends 0 write-classed HTTP requests. Tests: modules/academy-workbench/tools/edu-ops/tests/spec-item-bank.test.ts (`edu_ops_r4_item_bank_reads_and_card_urls`).

3-Tier incremental `academy_read` v3 cache

- R5: Tier 0 immutable catalogs (`textbook_unit_catalog`, `item_bank_entry`, `fresh_for_s` 365 days) are served from local `ont-sql` (`academy_read` v3) in under 10 ms with 0 external LMS HTTP requests once populated; a cache miss fetches only the missing `(book_no)` or `(cl1, cl2)` slice and persists it before returning. Tests: modules/academy-workbench/tools/edu-ops/tests/spec-cache-tiers.test.ts (`edu_ops_r5_tier0_catalog_local_hit_zero_http`).
- R6: Tier 1 append-only historical records (`registered_book`, `section_attempt`, past `lesson_record`, `lesson_day`, `assessment_result`, `alimtalk_dispatch`, `cism_weekly_record`) are synced incrementally using `cache_watermark` (`record_cache_watermark`) so repeated reads for dates at or before the watermark answer locally from `ont-sql` in under 10 ms with 0 external LMS HTTP requests. Tests: modules/academy-workbench/tools/edu-ops/tests/spec-cache-tiers.test.ts (`edu_ops_r6_tier1_watermark_incremental_sync`).
- R7: Tier 2 live mutable today state (`prestudy_snapshot`, `attendance_snapshot`, today's `lesson_record`, `fresh_for_s` 10 minutes) serves from cache only while fresh within 10 minutes; passing `--fresh` or executing any pre-write verification unconditionally bypasses the cache and reads live from the LMS. Tests: modules/academy-workbench/tools/edu-ops/tests/spec-cache-tiers.test.ts (`edu_ops_r7_tier2_ttl_and_fresh_override`).
- R8: Composite queries use native `ont-sql` SQL functions in `academy_read` v3 (`sql_student_cache_brief`, `sql_student_wrong_bank`, `sql_alimtalk_dedup_check`, `sql_cache_tier_health`) inside a single read snapshot without spawning external LMS processes when cached data is fresh. Tests: modules/academy-workbench/tools/edu-ops/tests/spec-sync-sql.test.ts (`edu_ops_r8_native_sql_functions_fast_path`).
- R9: `edu-ops sync [--tier 0|1|2] [--student <key>] [--since <date>]` writes JSONL spool partitions atomically (`O_NOFOLLOW`, mode `0600`) under `/var/lib/academy-read/spool/<source>/`, invokes `ont --sql-store <dir> index --source <name>`, and applies `record_cache_watermark` ONLY after `ont index` exits 0; a failed index run leaves the previous watermark unchanged. Tests: modules/academy-workbench/tools/edu-ops/tests/spec-sync-sql.test.ts (`edu_ops_r9_sync_atomic_spool_and_watermark_commit`).

Safety, archive boundary, and privacy

- R10: All read, `item-bank`, `sync`, and `status` commands enforce route-class fail-closed separation (`write_forbidden`): any write-classed route or `TestpageSelectExServlet` condition with `incorrect/similar/advance/report.create === 1` is refused before leaving the process, except the vendor's report request of one attempt exactly as probed (`getStudyResultSingleTestingSingleUser`, one form `condition` with exactly `testing_no`, `pri_no`, `student_name`, `score`, `incorrect`, `similar`, `advance` and `report`, the four other flags exactly `{create:0}`, `report` exactly `{create:1}`; `isVendorReportRequest`, which `guardReadOnlyRequest` checks before its create-flag refusal), which `edu-ops report formative` sends through `AcademyHttpClient.readReportItem` as a read (specs/academy-mcp/gated-writes.md "Request classes") to learn the report type the LMS prints the attempt as; it reads that type's view with the `cls_no` of the LMS item and writes it as the `--out` PDF input (new file, 0600) (tests: the report type of the report request picks the view; the roster name is the request name; report formative sends the vendor report request as a read and writes the printed type input with the LMS class key). Tests: modules/academy-workbench/tools/edu-ops/tests/spec-read-safety.test.ts (`edu_ops_r10_read_commands_forbid_write_routes`).
- R11: Operational reads and syncs never read from Google Drive; Google Drive is strictly limited to rendered PDF deliverables and 90-day cold archives (`ap-store-archive`). Tests: modules/academy-workbench/tools/edu-ops/tests/spec-read-safety.test.ts (`edu_ops_r11_drive_excluded_from_operational_reads`).
- R12: No CLI error payload, `cache_watermark`, `item_bank_entry`, or audit log line holds a student name, parent message body, cookie, or credential; all specifications and tests use invented values and pass `./check` `i6`. Tests: modules/academy-workbench/tools/edu-ops/tests/spec-read-safety.test.ts (`edu_ops_r12_zero_pii_and_credentials`).

## Interface

### Command families

| Command | Mode | Default Cache Tier |
| --- | --- | --- |
| `edu-ops status` | read | Local `ont-sql` (`sql_cache_tier_health`, `sql_pending_writes_summary`) |
| `edu-ops sync [--tier 0\|1\|2] [--student <id>] [--since <YYYY-MM-DD>]` | read + index | Updates Tier 0/1/2 spool + `cache_watermark` |
| `edu-ops brief <student> [--fresh]` | read | Tier 0/1/2 (`sql_student_cache_brief`) |
| `edu-ops student list\|show [--teacher <id>] [--branch-wide] [--reserved]` | read | Tier 1 / `--fresh` |
| `edu-ops textbook results <student> [--book <label\|no>] [--fresh]` | read | Tier 1 (`section_attempt`) |
| `edu-ops assessments <student> [--since <date>] [--answers] [--fresh]` | read | Tier 1 (`assessment_result`) |
| `edu-ops paper show --paper-no <n> [--print-case <case>]` | read | Tier 0/1 |
| `edu-ops item info <labels...>` | read | Tier 0 |
| `edu-ops catalog [--book <name>] [--unit <u>] [--download <ref>]` | read | Tier 0 (`textbook_unit_catalog`) |
| `edu-ops prestudy <student> [--fresh]` | read | Tier 2 (10 minutes) |
| `edu-ops dailyrecord get <student> [--date <YYYY-MM-DD>] [--fresh]` | read | Tier 1 (past) / Tier 2 (today) |
| `edu-ops cism get [--month <YYYY-MM>] [--teacher <id>] [--fresh]` | read | Tier 1 (`cism_weekly_record`) |
| `edu-ops attendance [--month <YYYY-MM>] [--fresh]` | read | Tier 2 (10 minutes) |
| `edu-ops alimtalk list [<student>] [--since <date>] [--fresh]` | read | Tier 1 (`alimtalk_dispatch`) |
| `edu-ops item-bank categories\|totals\|list\|lectures\|usage [filters]` | read | Tier 0 (`item_bank_entry`) |

### Cache bounds and exit codes

- Local `ont-sql` store: `/var/lib/academy-read/` (WAL SQLite, mode `0600`, spool partitions `<= 16 MiB` per file and `<= 50,000` records per `ont index` run).
- Exit codes: `0` success; `2` refused (invalid input, `write_forbidden`, `permission_block`); `3` runtime unavailable (`owner_account_busy`, `lms_unreachable`, `index_failed`).
- Example command with invented values: `edu-ops brief 77001 --format json`.
- Planned test file: `modules/academy-workbench/tools/edu-ops/tests/cli-and-cache.test.ts` (and Rust schema controls in `crates/edu-academy-ontology/tests/academy_read.rs`).

## Not included

- Write operations for DailyRecord, StudyReport, Alimtalk, and Monthly Exam (specified in [dailyrecord-alimtalk.md](dailyrecord-alimtalk.md) and [monthly-exam-and-pdf.md](monthly-exam-and-pdf.md)).
- Official PDF rendering and 2-Tier Windows routing (specified in [monthly-exam-and-pdf.md](monthly-exam-and-pdf.md)).
- Full-catalog upfront crawling of the entire StudyQ item bank (units are cached lazily by `(cl1, cl2)`).
