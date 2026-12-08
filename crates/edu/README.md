# edu

Formally retired `edu lesson` CLI stub.

## Usage

- `edu --version`: prints `edu <version>` on standard output and exits `0` before reading any config, store, or file.
- Any other invocation performs zero filesystem, config, store, or network I/O and writes a single-line JSON retirement refusal (`edu_lesson_retired` or `lesson_usage_invalid`) on standard output with exit `2`.
