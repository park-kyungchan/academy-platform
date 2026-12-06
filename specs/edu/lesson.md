# The retired lesson command `edu lesson`

## Purpose

`edu lesson` is formally retired (`academy-mcp-v3-optimize`). DailyRecord reads are served
exclusively by `academy_dailyrecord_get` in the `academy_operations` MCP server. Every
invocation of `edu` performs zero filesystem, configuration, store, account-lock, or LMS
network I/O and returns a single-line JSON refusal on standard output with exit code 2 and
empty standard error.

## Requirements

- R1: When invoked as `edu lesson ...` (`["lesson", ..]` or `["--config", _, "lesson", ..]`), `edu` SHALL exit with code `2`, write nothing to standard error, and print one single-line JSON object to standard output: `{"status":"edu_lesson_retired","replacement":"academy_dailyrecord_get","nextAction":"Use academy_dailyrecord_get instead of edu lesson."}`. Tests: `edu_lesson_subcommands_return_retired_status_in_library_and_binary`.
- R2: For any non-`lesson` arguments (empty arguments, unknown subcommand, incomplete `--config`, or other words), `edu` SHALL exit with code `2`, write nothing to standard error, and print one single-line JSON object to standard output: `{"status":"lesson_usage_invalid","replacement":"academy_dailyrecord_get","nextAction":"Use academy_dailyrecord_get instead of edu lesson."}`. Tests: `edu_non_lesson_invocations_return_usage_invalid_status`.
- R3: `edu` SHALL perform zero filesystem reads/writes, zero configuration file reads, zero Ontology store calls, zero account-lock operations, and zero LMS network requests, and SHALL have zero fallback behavior inside `edu` or lesson skills. Tests: `edu_lesson_subcommands_return_retired_status_in_library_and_binary`, `edu_non_lesson_invocations_return_usage_invalid_status`.

## Interface

### Forms

```text
edu [--config <path>] lesson ...
```

All `lesson` subcommands (`day`, `record`, `history`, `refresh`, or any other suffix) return
`edu_lesson_retired` with exit code `2`. Any other argument vector returns
`lesson_usage_invalid` with exit code `2`.

### Output

Line 1 on standard output is one compact JSON object ending with `\n`:

```json
{"nextAction":"Use academy_dailyrecord_get instead of edu lesson.","replacement":"academy_dailyrecord_get","status":"edu_lesson_retired"}
```

Exit code is `2` for every invocation (and `2` if writing or flushing standard output fails).
Standard error is always empty.

### Tests

`crates/edu/tests/lesson.rs`:

| Test | Requirements |
| --- | --- |
| `edu_lesson_subcommands_return_retired_status_in_library_and_binary` | R1, R3 |
| `edu_non_lesson_invocations_return_usage_invalid_status` | R2, R3 |
