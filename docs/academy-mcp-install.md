# Installing a release of the Academy server

The Academy server (`academy_operations`, source `modules/academy-workbench/tools/academy-mcp`) is installed from a
checkout of this repository by the scripts in that module's `install/` directory, and read back by
`scripts/academy-mcp-installed.sh`. This page is the install of one release, as commands with the lines they print.
Placeholders are in angle brackets; a printed hash is shown as `<12 hex>`. In printed lines `<base>`, `<module>` and
`<G>` stand for the values of `$B`, `$M` and `$G` below.

## What active means

An install base holds `launcher.mjs`, `releases/<generation>/` (one directory per generation, never changed after it is
written) and `release.json`, the pointer. The active generation is the member `generation` of `<base>/release.json`.
A script activates a generation by writing a new pointer beside the old one and renaming it over `release.json`; the
launcher reads the pointer at the start of every server process (`src/runtime-release.ts`). No CLI's registration is
edited: each registration points at the base's launcher, so every new session starts the active generation. A CLI that
is already running may show its cached tool list until it is restarted.

## Inputs that are the host's, never the repository's

- The private configurations under the artifacts root: the files the endpoint specifications in `endpoints.json` name
  beside their bundles. The scripts copy `endpoints.json` from the active generation, checked by its SHA-256, and change
  only the dailyrecord bundle's path and pin in it.
- The routing admission file that `routing.json` names. It is copied with `routing.json` as it is.
- The secret file the endpoints read. No install script opens it.

Nothing of these is in the repository, and nothing of the repository replaces them.

## Before the install

- A clean checkout of this repository at the release's merge commit, `<checkout>`, used by nobody else while the
  install runs. `git -C <checkout> rev-parse HEAD` prints `<commit>`, 40 hexadecimal characters. Each script finds
  the checkout from its own place (the top of the Git work tree it lies in); nothing names it by a written path.
- The module's dependencies in that checkout: `cd <checkout>/modules/academy-workbench/tools/academy-mcp && bun install --frozen-lockfile`.
  The builds use this `node_modules` and nothing else.
- No lesson session runs: each step below activates its generation, and between the steps the server runs a part of
  the release.

```sh
C=<checkout>
M=$C/modules/academy-workbench/tools/academy-mcp
B=/root/.local/share/academy-mcp-host-20261106   # the install base
G=<generation>                                  # for example host-<YYYYMMDD>-<first 7 of commit>-v6
```

Each script refuses an argument it does not know or lacks with its usage and exit 2, before any effect. They write
only under `--base`, `--artifacts` and `--kept`; a build runs in a temporary directory under `--base` that is removed
after it. `--kept <dir>` (default `<base>/pointers`) is where the pointer before each activation is kept.

## 1. The bridge

`loop_install.py` builds `src/neutral-server.ts` at the commit into `server.mjs` with its pin (`bridge-pin.json`),
copies the active generation's routing, registry and endpoints, writes `provenance.json` with `sourceCommit`, and
activates the generation. The surface is pinned in step 4, so it is `none` here.

```sh
python3 -I "$M/install/loop_install.py" <commit> "$G-bridge" none --base "$B"
```

```
restore with: python3 -I <module>/install/loop_install.py --restore <base>/pointers/pointer.before-<G>-bridge.academy-mcp-host-20261106.json --base <base>
activated <G>-bridge from <12 hex> server <12 hex> surface none
tools <N> bytes <B> names_sha <12 hex>
```

The kept pointer of the first line is the undo of the whole release (section 6). The script refuses an active pointer
of a schema other than `academy.mcp-release/1` (`host_pointer_schema_unexpected`) and a base without `release.json`
(`base_pointer_missing@<base>`).

### Admitting students to the paper scopes

`loop_install.py` copies the active `routing.json` as it is. To let a new generation route the paper reads of more
students, give `--paper-admit <endpoint>=<id>[,<id>...]` (repeatable, one endpoint per occurrence) to the same call:
each id is added after the ids of that endpoint's existing `paperScopes` entry, and nothing else of `routing.json`
changes. The contract is `specs/academy-mcp/paper-admit.md`.

```sh
python3 -I "$M/install/loop_install.py" --paper-admit-preview --base "$B" --paper-admit paper1=<id>,<id> --paper-admit paper2=<id>
python3 -I "$M/install/loop_install.py" <commit> "$G-bridge" none --base "$B" --paper-admit paper1=<id>,<id> --paper-admit paper2=<id>
```

```
routing sha256 <64 hex> admitted <count>
```

The preview prints only that line and writes and builds nothing; the install prints the same line, with the hash of the
`routing.json` it writes, before `restore with:`. An id is 1 to 16 digits, the first not 0, in no entry yet; an endpoint
must already have an entry (none is created) and an entry holds at most 1000 ids. A refusal is one code on standard
error with exit 1 and writes nothing in the base: `paper_admit_form`, `paper_admit_id_invalid@<n>`,
`paper_admit_endpoint_unknown@<endpoint>`, `paper_admit_id_present@<n>`, `paper_admit_limit`. `<n>` is the 1-based
position of the id in its list; an id is never printed. The option is refused with `--restore`.

## 2. The endpoints

`endpoint_install.py` builds `src/dailyrecord-server.ts` at the commit, writes it under the artifacts root as
`<artifacts>/<artifact-name>/dailyrecord-server.mjs`, and writes a generation whose `endpoints.json` starts the new
bundle with its pin; everything else is the active generation's. `<artifacts>` is the directory that holds the
directory of the active dailyrecord bundle (the path in the dailyrecord specification of the active `endpoints.json`);
`--owner-uid` is the owner of that bundle (`stat -c %u <its directory>`), and the new directory and bundle get it.
Without `--owner-uid` nothing changes owner. `--probe` lists the tools of the old and the new dailyrecord endpoint.

```sh
python3 -I "$M/install/endpoint_install.py" <commit> "$G-endpoint" dailyrecord-<first 7 of commit> \
  --base "$B" --artifacts <artifacts> --owner-uid <uid> --probe --activate
```

```
staged <G>-endpoint from <12 hex> dailyrecord <12 hex> at <artifacts>/dailyrecord-<first 7 of commit>/dailyrecord-server.mjs
probe dailyrecord of <G>-bridge tools <n> names_sha <12 hex>
probe dailyrecord of <G>-endpoint tools <n> names_sha <12 hex>
activated <G>-endpoint previous <G>-bridge kept <base>/pointers/pointer.before-<G>-endpoint.academy-mcp-host-20261106.json
pointer <G>-endpoint tools <N> names_sha <12 hex>
```

### The read-only probe endpoint

The read-only probe of `specs/academy-mcp/direct-reads.md` is delivered by the same script with `--endpoint direct_probe
--entry src/direct-probe-server.ts` (release format `academy.mcp-release/1` only; another pointer format is refused with
`release_format_unsupported` before any write). The generation's `endpoints.json` then holds a `direct_probe` spec, the
active dailyrecord spec (its `flock --wait 45 --conflict-exit-code 75 <account lock>` prefix, its native endpoint script
and its JSON argument) with the bundle path and pin of its argv swapped for `<artifacts>/<artifact-name>/direct_probe-server.mjs`;
every other endpoint keeps its parsed value, and `releases/<generation>/direct-probe.mjs` is the probe's caller, built from
`scripts/direct-probe.ts`. `--probe` starts the probe endpoint with the operation `identity`, which sends no LMS request,
and compares the sha256 it answers with the pin. The probe is not an MCP endpoint: discovery lists no tool of it and
`release/surface.json` is unchanged. Without `--endpoint`, the script does what step 2 shows.

```sh
python3 -I "$M/install/endpoint_install.py" <commit> "$G-probe" direct-probe-<first 7 of commit> \
  --base "$B" --artifacts <artifacts> --owner-uid <uid> --endpoint direct_probe --entry src/direct-probe-server.ts --probe --activate
```

```
staged <G>-probe from <12 hex> direct_probe <12 hex> at <artifacts>/direct-probe-<first 7 of commit>/direct_probe-server.mjs
probe direct_probe of <G>-probe identity <12 hex>
activated <G>-probe previous <G> kept <base>/pointers/pointer.before-<G>-probe.academy-mcp-host-20261106.json
pointer <G>-probe tools <N> names_sha <12 hex>
```

(A first install of the probe has no `probe direct_probe of <previous generation>` line: the previous generation has no
such endpoint.) `provenance.json` records `endpointServer` (`endpoint`, `entry`, `path`, `sha256`, and `replaces`, `null`
for an added endpoint) instead of `dailyrecordServer`.

A probe run, outside the lesson window and with no lesson session running (it takes the account lock for its run):

```sh
bun "$B/releases/$G-probe/direct-probe.mjs" --calls <call list> --report <private directory>
```

```
{"report":"probe-<UTC time>.jsonl","code":"ok","calls":<n>}
```

The call list is a JSON array of `{servlet, nameParam, name, method, params}` calls of entries of
`release/direct-reads-allowlist.json`; the report holds shapes and timings, never a value. A refusal prints its code on
standard error with exit 1 (`lesson_window`, `direct_probe_not_installed`, `direct_call_not_allowlisted`,
`direct_scope_refused`, `owner_account_busy`, `authentication_required` and the others of the specification's "Codes").
The report's last line is the run line. Its `rosterRows` is the number of rows of the roster read's `student_list`
(`null` when the answer has none or no roster read was sent); when the run ends with `direct_scope_refused` because of
the roster answer, its `rosterShape` holds that answer's media type, whether it parsed as JSON, its top-level member
names and byte count, never a value. The probe fills the teacher's key and the college key of the verified login
itself: a call list never carries `clg_no` or `school_key` where the allowlist entry names them in `collegeKeyParams`.

The script's test hook (`ACADEMY_MCP_INSTALL_TEST_BUILD`, used by `scripts/test-academy-mcp-install.sh` only) replaces
the build by a script that writes a fixed stub; it requires `ACADEMY_MCP_INSTALL_TEST_ROOT` (`install_test_root_missing`),
writes only under that root (`install_test_path_outside_root@<option>`), never activates (`install_test_build_no_activate`)
and records `testBuild: true`.

## 2b. The parent safeguard and the DailyRecord policy

The dailyrecord endpoint (and the read-only probe) reads the parent safeguard `parentInternalLanguage.ts` and the
DailyRecord authoring policy through its pinned `--dailyrecord-policy <policy> <sha256> <safeguard> <sha256>` arguments, not
from its bundle: a merged change of `apps/academy/dc-gang-a/src/contracts/parentInternalLanguage.ts` reaches the endpoint
only when those pins move. `policy_install.py` moves them: it reads the safeguard (and, with `--policy`,
`apps/academy/dc-gang-a/docs/daily-record-authoring-policy.md`) at the commit with `git show` (no build), qualifies it as the
endpoint's loader does, writes it under `<artifacts>/<artifact-name>/` and writes a generation whose `endpoints.json` swaps
the path and sha256 in the argv and the pins of every spec that carries the option; routing, registry, surface and bridge are
the active generation's (the bridge pin names the new generation). It refuses `safeguard_unchanged` when the file is the one
already pinned and no `--policy` is given.

```sh
python3 -I "$M/install/policy_install.py" <commit> "$G-policy" parent-notation-<YYYYMMDD>-<first 7 of commit> \
  --base "$B" --artifacts <artifacts> --owner-uid <uid> --probe --activate
```

```
staged <G>-policy from <12 hex> safeguard <12 hex> replaces <12 hex> endpoints dailyrecord,direct_probe
probe dailyrecord of <G>-policy tools <n>
restore with: python3 -I <module>/install/loop_install.py --restore <base>/pointers/pointer.before-<G>-policy.academy-mcp-host-20261106.json --base <base>
activated <G>-policy previous <G> kept <base>/pointers/pointer.before-<G>-policy.academy-mcp-host-20261106.json
pointer <G>-policy tools <N> names_sha <12 hex>
```

`--probe` starts the changed dailyrecord endpoint as the new `endpoints.json` does (it waits for the account lock, so run it
with no lesson read in flight) and lists its tools: an endpoint that cannot read a pinned file does not list them. Refusals,
each one code on standard error with exit 1 and nothing written: `commit_unknown`, `bun_missing`, `source_missing@<path>`,
`safeguard_unqualified@<name>`, `safeguard_regex_invalid@<name>`, `policy_unqualified`, `base_pointer_missing@<base>`,
`release_format_unsupported`, `generation_exists@<dir>`, `artifact_exists@<dir>`, `pointer_path_outside_base@<file>`,
`copy_hash_mismatch@<file>`, `bridge_hash_mismatch`, `policy_argument_unqualified@<endpoint>`, `policy_pin_mismatch@<endpoint>`,
`policy_argument_missing`, `safeguard_unchanged`.

## 3. The composition entries

Since TS-R3 the public `academy_operations` surface is 22 flat tools, each served directly by the `dailyrecord`
endpoint under its own name (`academy_runtime_identity` is the bridge's own). The bridge has no compositions:
`compositionEntries()` in `src/consolidated-tools.ts` returns `[]`, and the step below is kept so that the install command
does not change.

```sh
E=$(mktemp -d)
bun "$M/install/composition_entries.ts" > "$E/entries.json"
```

It prints nothing on the terminal; `entries.json` holds `[]`; `--compositions` accepts it and needs no names.

## 4. The registry and the release's surface

`registry_surface_install.py` refreshes every registry entry of the dailyrecord endpoint from the tools the new
endpoint lists (`--refresh`), replaces or adds the entries of `--compositions` (none today; an entry whose endpoint is not in `endpoints.json` is refused with
`composition_endpoint_unknown@<name>`), pins the release's surface `release/surface.json` (the 22 tools, built by
`bun scripts/build-surface.ts`), writes `--commit` as `sourceCommit` of the generation's `provenance.json`, and activates it.
`-` adds no tool.

Pruning: the new generation's files drop the retired public tools, the retired hidden route tools, and every registry
entry of the retired endpoints `paper1`, `paper2` and `saved` (including `class2_` and `saved_` names); `endpoints.json`
and the pointer's `endpointIdentities` lose those endpoints, and a surface that names a retired tool is refused
(`surface_names_retired_tool@<names>`). `loop_install.py` prunes the copied registry and endpoints the same way; both carry the 39 names of `retiredToolNames` (`src/consolidated-tools.ts`, which `src/runtime-release.ts` uses too). On a v2 pointer (`academy.mcp-release/2`) the installer copies `server.mjs` into the new generation, pins `releases/<gen>/server.mjs` in `bridge` (matching `src/stable-launcher.ts` and `src/runtime-release.ts`), and keeps non-retired `endpointIdentities` (a v2 pointer without them is refused `pointer_v2_bridge_missing` before anything is staged; a bridge outside the active generation or with a changed hash is refused `pointer_path_outside_base@bridge` or `bridge_hash_mismatch`); a v1 pointer stays v1. Only
the new generation is written, so `loop_install.py --restore <kept pointer>` brings the previous generation back byte
for byte. `scripts/test-academy-mcp-install.sh` covers it: it runs the prune functions of both installers on a registry and an `endpoints.json`, and the install and restore of a v1 and a v2 pointer.

```sh
python3 -I "$M/install/registry_surface_install.py" "$G" "$M/release/surface.json" dailyrecord - \
  --base "$B" --refresh --compositions "$E/entries.json" --commit <commit> --activate
```

```
kept_not_listed <tool>            (one line for each registry entry the endpoint does not list, if any)
staged <G> registry <n> added [] refreshed <k> surface <12 hex>
activated <G> previous <G>-endpoint kept <base>/pointers/pointer.before-<G>.academy-mcp-host-20261106.json
pointer <G> tools <N> bytes <B> names_sha <12 hex>
```

A surface that names a tool the registry does not hold is refused (`surface_names_unknown_tool@<names>`) before any
generation is written.

## 5. The read-back

The last line of step 4, `pointer <generation> tools <N> bytes <B> names_sha <12 hex>`, is `tools/list` answered
through the launcher. Then:

```sh
"$C/scripts/academy-mcp-installed.sh" --base "$B" <commit>
```

```
generation <G>
commit <commit>
```

`scripts/academy-mcp-installed.sh [--base <dir>] <commit>` reads `<base>/release.json` (default base
`/root/.local/share/academy-mcp-host-20261106`), takes its `generation`, reads `releases/<generation>/provenance.json`
and prints these two lines. A provenance without `sourceCommit` is followed through its `priorGeneration`, at most five
steps, and the second line then ends ` (prior <generation>)`. Exit 0: the commit is the active generation's own and
begins with the given one. Exit 1: it is another commit, or it was found only through a prior generation. Exit 2: no
release record or no commit is found. It changes nothing.

## 6. The restore

```sh
python3 -I "$M/install/loop_install.py" --restore "$B/pointers/pointer.before-$G-bridge.academy-mcp-host-20261106.json" --base "$B"
```

```
restored <the generation active before step 1>
tools <N> bytes <B> names_sha <12 hex>
```

The restore checks that every file the kept pointer pins lies under `<base>/releases/` and has its SHA-256 (a v2 pointer's `bridge` too), then
renames the kept bytes over `release.json` and reads `tools/list` back. Any kept pointer restores the state before its
step; the one of step 1 restores the state before the release. `memory-bindings.json` is part of that state: `endpoint_install.py` writes `<base>/memory-bindings.json` only with `--activate` (a staging run keeps it as `releases/<generation>/memory-bindings.json`), after checking that an existing file does not differ from the copied `--memory-bindings` option (`memory_bindings_conflict@<path>`, nothing written), and keeps the prior state next to the kept pointer (`memory-bindings.before-<generation>.<base name>.json`, or `.absent`); `loop_install.py --restore <kept pointer>` writes those bytes back or removes the file. No generation is deleted.

## What the release changes for a caller

The errors the lesson days logged from 2026-11-13 to 2026-11-24, one row per group.

| Code | Tool | Input member | After this release |
| --- | --- | --- | --- |
| `tool_input_invalid` | `academy_dailyrecord_get` view `'intake'` | without `context` (the flat form) | Removed by pull request 148: the context members may be given at the top level. |
| `tool_input_invalid` | `academy_dailyrecord_review` | `memoAnswer` `no_addition` and no `requestRef` | Removed by pull request 148. |
| `tool_input_invalid` | `academy_dailyrecord_get` view `'intake'` | `context` as a string | The caller passes an object. |
| `tool_input_invalid` | `academy_dailytest_history` | without `lessonDate` | The caller passes `lessonDate`; `today` is taken. |
| `textbook_binding_missing_or_ambiguous` | `academy_textbook_section_results_get` | an inexact `bookLabel` | Removed by pull requests 144 and 147: one binding is picked, else the answer is `interview_required`. |
