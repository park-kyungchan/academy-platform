# The tool surface of `academy_operations`: 22 entity tools in `release/surface.json` and the Academy skills

## Purpose

The installed TypeScript Academy server, registered as the MCP server `academy_operations`,
offered 39 tools at commit 76d04632 and then 15 consolidated multiplexers (with 8 more
planned) whose `view`, `scope`, `kind`, `family`, `include` and `includeHeaders` selectors
forbade or required other arguments, so a call with a benign extra argument was refused. This
contract fixes the surface that replaces them: exactly 22 entity-centric tools with flat
parameters, no selector that forbids another argument, the Academy server's direct-API fields
returned without field stripping, one structured refusal shape, and the Academy skills naming
only tools that exist. It is the contract of the regenerated
`modules/academy-workbench/tools/academy-mcp/release/surface.json` and of
`content/skills/academy-*/SKILL.md`. It is relied on by the agents that call the tools, by the
skills, by the release install that copies `surface.json` and prunes retired tools, and by the
units that build and check the surface. The transport and the owner session reuse the read
tools sit on are specified in [direct-reads.md](direct-reads.md).

## Requirements

Surface and size

- R1: `tools[]` of `surface.json` (`academy.mcp-surface/1`) SHALL hold exactly the 22 tools of the table "The 22 tools", by those names and in that order, and the compact `JSON.stringify(surface.tools)` (no whitespace between tokens, UTF-8) SHALL be at most 30,000 B. Tests: `tool_surface_r1_r2_twenty_two_tools`.
- R2: Every tool name SHALL match `^academy_[a-z0-9_]+$` and be distinct; no name has the prefix `class2_`. Every tool's `inputSchema` in `surface.json` sets `additionalProperties: false` and lists only members the endpoint accepts (the bridge-set `preResolvedBindings` is never listed): a call that holds another member is refused `invalid_input`, reasonCode `unknown_input_member`, with `unknownMembers` (names only, no value) and `validMembers`, by the endpoint before any handler or LMS request (`src/strict-input.ts`), so that `{student:…}` on `academy_student_get` or `{name:…}` on `academy_assessment_results_get` is never answered as "the whole roster". Two members that name the same thing do not pick a winner: `studentKey` with a `studentName` of another student (`academy_official_report_pdf_get`, `academy_clinic_paper_review`) refuses `student_key_name_conflict`, `paperNo` with `testingNo` on `academy_paper_print_pdf_get` refuses `paper_no_testing_no_conflict`. Tests: `tool_surface_r1_r2_twenty_two_tools`, `u8_mj5_every_tool_of_surface_json_sets_additionalProperties_false_and_lists_no_bridge_set_member`, `u8_mj5_every_member_of_a_published_schema_is_a_member_of_the_runtime_schema_of_the_same_tool`, `u8_mj5_student_get_with_student_and_assessment_results_with_name_are_refused_not_answered_as_all`, `u8_mj5_every_registered_tool_refuses_an_unknown_member_before_its_handler_and_accepts_its_own_members`, `u8_mj5_the_bridge_set_preResolvedBindings_is_accepted_at_runtime_and_never_listed_as_a_valid_member`, `u8_mj5_official_report_with_a_studentKey_and_a_conflicting_studentName_is_refused`, `u8_mj5_paper_print_with_paperNo_and_testingNo_is_refused_naming_both`, `u8_mj5_clinic_review_with_a_studentKey_and_a_conflicting_studentName_is_refused_and_a_matching_pair_passes`.
- R3: Retired tools SHALL be absent from `surface.json` and from `registry.json`: `academy_runtime_inspect`, `academy_student_resolve`, `academy_dailytest_history`, `academy_dailytest_history_with_headers`, `academy_paper_inspect`, `academy_textbook_section_results_get`, `academy_clinic_paper_status_get`, `academy_item_lookup`, `academy_textbook_toc_get`, `academy_lms_schedule_get`, `academy_student_history_get`, and every tool of the table "Old to new" that is marked removed. The legacy `paper1`, `paper2` and `saved` endpoints SHALL be absent from `registry.json` and from `endpoints.json`, and no hidden route tool SHALL stand behind a tool of the surface. Tests: `tool_surface_r3_retired_absent`.
- R4: Direct-API read tools (`academy_student_get`, `academy_textbook_results_get`, `academy_assessment_results_get`, `academy_paper_get`, `academy_item_info_get`, `academy_prestudy_get`) SHALL return every field the Academy server returns, without a field allowlist that strips fields, except cookies, credentials and `user_jumin`, which SHALL never be returned. Tests: `tool_surface_r4_lossless_fields`, `tool_surface_r4_secret_fields_dropped`.

Flat arguments

- R5: No tool of `surface.json` SHALL define a discriminating selector (`view`, `scope`, `kind`, `family`, `source`, `include`, `includeHeaders`) or a `superRefine` rule that refuses a benign optional argument given together with another (`member_not_for_selector`, `reports_pairing`, `direct_keys_together_required`); a call that adds an optional argument the tool defines is never refused for that reason alone. Tests: `tool_surface_r5_no_selector_no_forbids`.
- R6: No dead stub: no tool of `surface.json` answers every call with an unavailable status, and no description says that the tool is not available. Tests: `tool_surface_r6_r7_descriptions`.
- R7: No duplicate: no two tools, for valid inputs, send the same LMS requests and answer the same members; no description says that a tool is the same as, or returns the same rows as, another. Tests: `tool_surface_r6_r7_descriptions`.
- R8: Every student-scoped tool (`academy_student_get`, `academy_textbook_results_get`, `academy_assessment_results_get`, `academy_item_info_get`, `academy_prestudy_get`, `academy_dailyrecord_get`, `academy_book_report_pdf_get`, `academy_official_report_pdf_get`, `academy_paper_print_pdf_get`, `academy_clinic_paper_review`) SHALL accept `studentKey`, `studentName`, or both; when both are given they SHALL resolve to the same student, and a pair that does not is refused as `invalid_input` before any LMS request. A date argument SHALL accept `YYYY-MM-DD`, `today` and `yesterday`. Tests: `tool_surface_r8_student_addressing`.
- R9: `tools[]` of `surface.json` equals, member for member, the tools that the server built from the same commit lists, so the file is regenerated by `bun scripts/build-surface.ts` from `src/consolidated-tools.ts` and never edited by hand. Tests: `tool_surface_r9_built_surface`, `tool_surface_r9_pinned_list`.

Skills

- R10: Skill sync: every match of `(?:class2_)?academy_[a-z0-9_]+` in the four files `content/skills/academy-*/SKILL.md`, other than the server name `academy_operations`, is the name of a tool in `surface.json` (100% of the matches). `content/SHA256SUMS` and `scripts/install-content.sh` install the skills to `/root/.agents/skills/` without a `/home/<legacy-user>/` path and without the orphaned skill `lead-shell-monitor`. Tests: `tool_surface_r10_skill_sync`.
- R11: A skill that names a tool for a read names only the flat parameters that the tool's `surface.json` entry defines. Tests: `tool_surface_r11_skill_parameters`.

Writes

- R12: Write-tool separation: every LMS request is classed read or write by its named route and operation (Interface, "Request classes"), never by its HTTP method alone. A `*_save` call sends only login requests, optionally one initial before-state read request, and, for each reviewed change or step, at most one pre-write before-state or `wireSha256` read request, one write request and one readback read request; it sends no browse query. (no test yet; observed by the unit that builds the surface)
- R13: No tool other than a `*_save` tool sends a request classed write; a read tool and a `*_review` tool send only requests classed read (`write_forbidden` sends 0 write requests across them). Tests: `tool_surface_r13_no_write_route`, `tool_surface_i1_request_classes`, `tool_surface_i1_resolution_write_forbidden`.
- R14: Session use: a read tool and a `*_review` tool MAY reuse the owner session cache as [direct-reads.md](direct-reads.md) DR-R5 specifies; a `*_save` tool SHALL authenticate fresh on every call, never takes the cache, and never retries an uncertain write. Tests: `tool_surface_r14_save_fresh_login`.

Bridge bound

- R15: The bridge bounds one upstream call of a tool that drives the PC executor, `academy_book_report_pdf_get`, `academy_official_report_pdf_get`, `academy_paper_print_pdf_get` or `academy_clinic_paper_save`, by the greater of 600 s and the bound of every other tool (the SDK's 60 s, or `ACADEMY_MCP_UPSTREAM_TIMEOUT_MS` when the launch sets it), which every other tool keeps; the executor's own bounds of [pc-executor.md](pc-executor.md) R4 and [pc-paper-executor.md](pc-paper-executor.md) R2 stay. Tests: `bridge_pc_executor_tools_get_600_s_upstream_bound_and_others_keep_the_default`.

Refusal

- R16: Every tool failure SHALL answer `{status, causeClass, reasonCode, checked, nextAction, automaticRetryAllowed: false}` with `causeClass` one of `system_error`, `parser_drift`, `permission_block`, `no_data`, `invalid_input`. A parser or envelope mismatch SHALL report `parser_drift`, never `policy_denial`; an item label the server does not know SHALL report `no_data`, never `upstream_unavailable`; an input path through an array SHALL keep its integer index (never `"unknown_key"`). Tests: `tool_surface_r16_refusal_shape`, `tool_surface_r16_cause_classes`.
- R17: A read that answers part of what was asked SHALL include `coverage: {complete, basis, omitted?}`; a complete read has `complete: true`. A `invalid_input` refusal names the missing or conflicting keys. Tests: `tool_surface_r17_coverage_notice`.

Inferred modes

- R18: `academy_runtime_identity` SHALL take no argument and SHALL report `{generation, surfaceSha256, bridgeSha256, endpoints, sessionCacheActive, observedAt}`, where `generation`, `surfaceSha256` and the tool list come from the pinned `surface.json`; no tool of the surface depends on the retired `academy_runtime_inspect`. Tests: `tool_surface_r18_runtime_identity`.
- R19: `academy_book_report_pdf_get` SHALL take exactly six flat parameters, `studentKey?`, `studentName?`, `bookLabel?`, `courseKey?`, `bookNo?`, `outputPath?`. Tests: `tool_surface_r19_book_report_params`.
- R20: `academy_official_report_pdf_get` SHALL take `reportType` (`cism`, `diag`, `new_diag`, `formative`, `ganga`, `na_score`, `smart_book`) and flat optional keys, with `classNo` defaulting to `'0'`; it has no nested `params` object. Tests: `tool_surface_r20_official_report_params`.
- R21: `academy_clinic_paper_review` SHALL infer its mode from the keys given, `courseKey` with `bookNo` for a book-incorrect paper and `sourceTestingNo` for a clinic paper, with no `kind` argument. Tests: `tool_surface_r21_clinic_infers_mode`.
- R22: `academy_exam_paper_review` SHALL infer the family from the keys given, `da` from `courseNo` and `fa` from `sourcePaperNo` or `items`, with no `family` argument. Tests: `tool_surface_r22_exam_infers_family`.
- R23: `academy_paper_print_pdf_get` SHALL infer a paper print (`paperNo`, `printCase`) from a score print (`testingNo` with a student), with no `source` argument. Tests: `tool_surface_r23_paper_print_infers_source`.

v3 Optimization Surface (`academy-mcp-v3-optimize`, `R24..R29`)

- R24 [draft]: `tools[]` of `surface.json` (`academy.mcp-surface/1`) SHALL hold the 24 flat zero-XOR tools of `docs/designs/academy-mcp-v3-optimize.md` §2.1.A (`academy_student_brief_get` and `academy_alimtalk_get` added; `academy_book_report_get` and `academy_official_report_get` replacing `academy_book_report_pdf_get` and `academy_official_report_pdf_get`, which move to `retiredToolNames` in `consolidated-tools.ts`, `install/registry_surface_install.py`, and `install/loop_install.py`), with compact `JSON.stringify(surface.tools)` strictly `<= 30,000 B`, zero discriminating selectors (`view`, `scope`, `kind`, `family`, `source`, `include`, `includeHeaders`), and zero dead/unwired schema parameters (`academy_item_info_get` keeps `labels` only; `academy_assessment_results_get` wires `testingNo`/`paperNo`; `academy_paper_get` wires `studentKey`/`studentName` and maps named `printCase` values `'teacher_paper'->'1'`, `'student_paper'->'2'`, `'answer_paper'->'3'`).
- R25 [draft]: `academy_student_brief_get` SHALL execute a single-spawn bounded student lesson brief (`studentKey?`, `studentName?`, `date?`, `assessmentDays?`, `bookLabel?`) inside one LMS `flock` and warm session, degrading independently per section (`{status, reasonCode?}` + `coverage.omissions`) and capping prestudy rows (`<= 10`), assessment rows (`<= 30`), and book summary fields (`block1/2/5/6/7/8`, no raw `exam_result`); bridge `preResolvedBindings` forwarding SHALL run only when `bookLabel` is supplied without explicit `courseKey`+`bookNo`.
- R26 [draft]: `academy_book_report_get` and `academy_official_report_get` SHALL return decoded structured JSON (`renderPdf` default `false`) without invoking the Windows PC executor, and SHALL invoke the decoupled native Windows PC executor (`StudyQReport.exe`) when `renderPdf: true` or `outputPath` is given; `eval-record.ts` and `eval-replay-server.ts` SHALL treat either `renderPdf === true` or `outputPath !== undefined` as a non-recordable PC write.
- R27 [draft]: `academy_runtime_identity` SHALL report `bridgeSha256` (non-null under `academy.mcp-release/2`), `graphQualification: "artifact_pinned"`, `lockPath`, and `sessionCacheActive: boolean` derived strictly from static `dailyrecord` launch arguments (absence of `--no-session-cache`), without root opening `uid 10000`'s `lms-session.json`.
- R28 [draft]: Offline `academy_textbook_catalog_get({book, unit?})` without LMS-only parameters (`query`, `schoolLevel`, `documentKind`, `downloadDocumentRef`) SHALL be served directly inside `neutral-server.ts` from lazy-loaded pinned unified `textbook-structure.json` (`academy.textbook-structure/2`) with `0` LMS `flock` acquisitions, `0` child spawns, and `0` HTTP requests; combined `{book, query}` calls SHALL merge bridge-computed `toc` into the upstream catalog answer.
- R29 [draft]: All four `content/skills/academy-*/SKILL.md` files and `content/SHA256SUMS` SHALL maintain 100% tool-name and parameter sync with the 24-tool v3 surface and contain zero `edu lesson` fallback branches (`crates/edu` `lesson` formally retired as `edu_lesson_retired`); `scripts/eval-run.ts` SHALL support multi-entry `accounts` (`length >= 1`), include `academy-counseling` in `skillNames`, and remove the retired `edu` mount.

## Interface

### Compact `tools[]` JSON

The bytes of `JSON.stringify(surface.tools)`: at most 30,000 B for the 22 tools (R1).

### Request classes

A request is read or write as `apps/academy/dc-gang-a/src/lms/lmsRouteRegistry.ts` and
`apps/academy/dc-gang-a/src/lms/endpointCandidates.ts` class its named route and operation. The
HTTP method does not decide it: `academy_dailyrecord_save` writes with a GET and reads with a
POST. A route that neither classes is write until the unit that adds it classes it.

### The 22 tools

| # | Tool | Flat parameters | Reads or writes |
| --- | --- | --- | --- |
| 1 | `academy_runtime_identity` | none | bridge and endpoint handshake |
| 2 | `academy_student_get` | `studentKey?`, `studentName?`, `courseKey?`, `includeUnits?` | direct read; without a student, the teacher's roster |
| 3 | `academy_textbook_results_get` | `studentKey?`, `studentName?`, `bookLabel?`, `courseKey?`, `bookNo?`, `sourceTitles?`, `unitCode?`, `sectionKind?` | direct read |
| 4 | `academy_assessment_results_get` | `studentKey?`, `studentName?`, `startDate?`, `endDate?`, `testType?` (`all`, `da`, `fa`, `na`, `dailytest`, `new_diag`), `sortDate?`, `unitCode?` | direct read; `new_diag` is an HTML read |
| 5 | `academy_paper_get` | `paperNo?`, `paperCode?`, `testingNo?`, `printCase?` | direct read |
| 6 | `academy_item_info_get` | `labels`, `studentKey?`, `studentName?`, `bookLabel?` | direct read; unknown labels in `notFoundLabels` |
| 7 | `academy_textbook_catalog_get` | `book?`, `unit?`, `schoolLevel?`, `documentKind?`, `query?`, `downloadDocumentRef?` | pinned TOC and an HTML read |
| 8 | `academy_prestudy_get` | `studentKey?`, `studentName?`, `status?` (`all`, `waiting`, `completed`), `prestudyKey?`, `analysisKey?` | direct read and an HTML AI report |
| 9 | `academy_dailyrecord_get` | `studentKey?`, `studentName?`, `date?`, `dates?`, `teacherKey?` | HTML read; `openAttempts[]` inline |
| 10 | `academy_dailyrecord_review` | `observationHandle?`, `proposals?`, `context?`, `cismObservationHandle?`, `reconcile?`, `resolution?` | review, reads only |
| 11 | `academy_dailyrecord_save` | `reviewDigest`, `instruction`, `observationHandle?`, `proposals?`, `context?` | gated write |
| 12 | `academy_cism_get` | `date?`, `month?` | HTML read; the current week if both are omitted |
| 13 | `academy_cism_weekly_review` | `date`, `expectedReportSha256`, `request`, `changes[]` | review, reads only |
| 14 | `academy_cism_weekly_save` | `date`, `expectedReportSha256`, `request`, `changes[]`, `reviewDigest` | gated write |
| 15 | `academy_attendance_get` | `date?`, `startDate?`, `endDate?`, `groupKey?` | HTML read; answers `groups[]` |
| 16 | `academy_book_report_pdf_get` | `studentKey?`, `studentName?`, `bookLabel?`, `courseKey?`, `bookNo?`, `outputPath?` | PC executor |
| 17 | `academy_official_report_pdf_get` | `reportType`, `studentKey?`, `studentName?`, `testingNo?`, `classNo?`, `bookCode?`, `paperNo?`, `applyCode?`, `date?`, `outputPath?` | PC executor, [pc-executor.md](pc-executor.md) |
| 18 | `academy_paper_print_pdf_get` | `paperNo?`, `printCase?`, `testingNo?`, `studentKey?`, `studentName?`, `outputPath?` | PC executor, [pc-paper-executor.md](pc-paper-executor.md) |
| 19 | `academy_clinic_paper_review` | `studentKey?`, `studentName?`, `courseKey?`, `bookNo?`, `testingNos?`, `sourceTestingNo?`, `clinicMode?`, `createSimilar?`, `similarCount?`, `createAdvance?`, `advanceCount?`, `patList?` | review, reads only, [gated-writes.md](gated-writes.md) |
| 20 | `academy_clinic_paper_save` | `reviewToken`, `userApproved`, `change`, `printPdf?` | gated write, [gated-writes.md](gated-writes.md) |
| 21 | `academy_exam_paper_review` | `testName`, `testgubunNo`, `targets[]`, `start`, `end`, `testingMinutes`, `courseNo?`, `sourcePaperNo?`, `items?` | review, reads only, [gated-writes.md](gated-writes.md) |
| 22 | `academy_exam_paper_save` | `reviewToken`, `userApproved`, `change` | gated write, [gated-writes.md](gated-writes.md) |

The members each tool answers are in the design of the rebuild and in the contracts linked
above; this file fixes the names, the flat parameters and the rules above.

### Old to new

| Old tool | Becomes |
| --- | --- |
| `academy_runtime_inspect`, `academy_runtime_identity` (old), `academy_capabilities`, `academy_source_read_contracts`, `academy_paper_read_contracts` | `academy_runtime_identity` (zero arguments) |
| `academy_student_resolve`, `academy_student_history_get` | `academy_student_get`, `academy_assessment_results_get`, `academy_prestudy_get`, `academy_dailyrecord_get` |
| `academy_dailytest_history`, `academy_dailytest_history_with_headers`, `academy_daily_test_inventory`, `academy_lms_schedule_get` | `academy_assessment_results_get` (and `academy_attendance_get` for attendance) |
| `academy_paper_inspect`, `academy_paper_headers`, `academy_paper_definition_lookup`, `academy_printed_paper_lookup` | `academy_paper_get` |
| `academy_textbook_section_results_get`, `academy_clinic_paper_status_get` | `academy_textbook_results_get` |
| `academy_item_lookup`, `academy_item_section_trace`, `academy_item_answer_lookup` | `academy_item_info_get` |
| `academy_textbook_toc_get`, `academy_textbook_pdf`, `academy_textbook_catalog` | `academy_textbook_catalog_get` |
| `academy_dailyrecord_intake`, `academy_dailyrecord_execution_status`, `academy_dailyrecord_reconcile` | `academy_dailyrecord_get` (`openAttempts[]`) and `academy_dailyrecord_review` (`reconcile`, `resolution`) |
| `academy_cism_weekly_get`, `academy_cism_month` | `academy_cism_get` |
| `academy_item_label_scope`, `academy_find_item_labels`, `academy_review_type_questions`, `academy_cism_section`, `academy_student_metadata`, `academy_student_metadata_get`, `academy_textbook_section_results`, `class2_academy_paper_headers`, `academy_query`, `academy_source_status` | removed |
| the other tools of the 22 | kept under their own names |

### Skills

The four files `content/skills/academy-counseling/SKILL.md`,
`content/skills/academy-dailyrecord-authoring/SKILL.md`,
`content/skills/academy-lesson-day/SKILL.md` and `content/skills/academy-prestudy-review/SKILL.md`.
The pattern of R10 is matched over each file's whole text; `academy_operations` is the server
name, not a tool.

### Tests

`modules/academy-workbench/tools/academy-mcp/tests/tool-surface.test.ts`, run by the step
`bun test (academy-mcp)` of `./check`; it reads `surface.json` and the four skills and drives
the tools through the bridge over recorded synthetic fixture endpoints
(`tests/tool-surface-fixture.ts`). Its I1 tests class each LMS request by its named route and
operation with the `write_forbidden` helper of `tests/network-deny.ts`. The test of R15 is
`tests/pc-executor-bound.test.ts`, over the fictional endpoint `tests/pc-bound-upstream-fixture.ts`. `surface.json` is
built by `bun scripts/build-surface.ts` from `src/consolidated-tools.ts`. The release install
(`install/registry_surface_install.py`, `install/loop_install.py`) prunes the retired tools and
endpoints of R3 on installing a new generation and keeps `--restore` as the rollback.

## Not included

- The members that each tool answers beyond R4; each tool's own contract states them.
- The text of the descriptions, beyond R6 and R7.
- The Rust replacement's tools; no Rust MCP crate is part of this surface.
- Installing a release generation; `surface.json` is installed by the release install.
- The retired snapshot reads `academy_query` and `academy_source_status`: no tool of the new
  surface answers their old snapshot rows.
