# Academy workbench

This directory hosts the active CLI tooling (`tools/edu-ops` and `tools/edu-ops-pdf`) and retained Academy context while the education-platform Rust migration is qualified. The legacy `tools/academy-mcp` MCP server (`academy_operations`) has been retired (recoverable from Git history if ever needed for archaeology). The installed host bundle (`/opt/edu-ops/current/`) and its configuration remain separate runtime owners; no native cutover or Academy calls are authorized by editing source files.

The former standalone UI, integration harness, CI snapshots and engineering evidence have been retired after the Cargo CI cutover. Original bytes remain recoverable from `archive/education-platform-pre-delw1-B-20261105` and Git history.

Retained context and viewer sources still use a small dependency closure under `architecture/`, `scripts/`, `harness/`, `migration/` and `app/standalone/`. Keep these dependencies until their readers are retired. Their presence does not restore the retired harness as an active platform runtime.

Active CLI packages:
- `tools/edu-ops`: CLI-agnostic Academy operations (`edu-ops`, bundled via `tools/edu-ops/scripts/install-worker.sh`), its pinned `data/textbook-structure.json`, and the Drive filing commands (`scripts/academy-gdrive-upload.ts`, `scripts/academy-paper-file.ts`), which `install-worker.sh` bundles into the same release and wraps as `/usr/local/bin/academy-gdrive-upload` and `/usr/local/bin/academy-paper-file`.
- `tools/edu-ops-pdf`: 2-Tier Windows `.exe` PDF router (`StudyQReport.exe`, `StudyQPdfManager.exe`, `ETestMaker.exe`).

Workspace Rust verification is described in the [platform README](../../README.md). Source checks, independent review, teacher acceptance and native activation remain separate.

Preserve dated source identities, original observations, user decisions, unknowns and privacy boundaries. Private context must not become synthetic fixtures or public preview assets. Credentials, sessions, databases and operational effects retain their existing owners.
