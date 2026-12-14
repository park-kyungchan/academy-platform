# Selection journal: line fields and refusals

One append-only JSON-lines file a selection, in the private workspace only (never a repository):
`<days>/<YYYYMMDD>/selection-<kind>-<label>.jsonl`, mode 0600, kind `monthly`, `clinic` or `homework`.
One JSON object a line, UTF-8, at most 4096 bytes. Nothing is edited or removed: a correction is a new line.
Design: `docs/designs/edu-decision-evidence.md` (version 4, section 2).

## Lines

Every line has `kind` and `at` (UTC second, `YYYY-MM-DDTHH:MM:SSZ`). No other field is accepted.

| kind | fields |
| --- | --- |
| `issue` | `lecture_key`, `variant` (`obj`, `sbj`, `des`, `any`), `code` (lower-case word, `_` allowed, at most 40), `detail` (at most 400 bytes), `source`, `impact` (`exclude`, `caveat`, `with_passage`, `none`) |
| `unit` | `lecture_key`, `variant`, `statement`, `data`, `logic`, `action`, `security` (each at most 400 bytes), `item_sources` (1 to 4 sources), `theory_sources` (1 to 4 `path:a-b` ranges, or `["no_corpus_support"]`) |
| `choice` | `slot`, `request` (the key `act-rq-<32 hex>` of the teacher's verified request); then either `withdrawn: true`, or `lecture_key`, `variant` (or `unknown` for an imported line), `alternatives` (0 to 10 lecture keys) and exactly one of `reason` (at most 400 bytes) and `reason_unavailable: true` |
| `result` | `slot`, `paper` (LMS paper number), `ordinal`, `correct`, `total`, `wrong_student_keys` (student keys only), `source`, `observed_at` |

A source is one typed token, never a URL: `text <lecture_key>`, `card <obj|sbj|des> <lecture_key>`, `lectures <lecture_key>`,
`paper <n>`, `corpus <path:a-b>`.

Reading rule: for a slot the last choice line wins (a withdrawal leaves the slot without a choice); a result line counts only when
it follows the slot's last choice line, else it is `stale`.

## Commands

```
python3 scripts/selection_journal.py check <journal> [--names <private names file>]
python3 scripts/selection_journal.py find <lecture_key>... --days <days directory>
```

`check` prints `issue N unit N choice N result N; superseded choices N`, one line a slot
(`slot S: <lecture_key> <variant> (line N; results N)` or `slot S: withdrawn (line N)`) and `stale result line N: ...`.
`find` prints, from every `*/selection-*.jsonl` under the days directory, the issue, unit, choice and result lines of each key,
oldest first (`<path>:<line> [current|superseded|stale] <line>`), or `<key>: none`. Read it before proposing an item.

## Refusals of check (stderr, exit 1)

- `refused: file mode is <mode>, not 600`
- `refused line N: empty line` · `not one JSON object` · `longer than 4096 bytes`
- `refused line N: kind is not one of issue, unit, choice, result` · `at is missing or not a UTC second (YYYY-MM-DDTHH:MM:SSZ)`
- `refused line N: <kind>: missing field <f>` · `<kind>: unknown field <f>` · `<kind>: field <f> is out of its form or bound`
- `refused line N: choice: exactly one of reason and reason_unavailable` · `result: correct is more than total`
- `refused line N: holds a URL` · `holds an e-mail address` · `holds a phone number` · `holds a listed name` (the name is never printed;
  the names file is one name a line, `#` lines ignored, given only with `--names`)

## What the private-data guard covers

Exact (a miss is a defect): a name of the names file anywhere in a line, field names included, compared after NFKC
normalisation of both sides; a URL (`<scheme>://` or `www.`) in any field.
Best effort over these named contact forms only, searched in the free-text fields (`detail`, `statement`, `data`, `logic`,
`action`, `security`, `reason`; every other field has a closed form of its own), each with a test in
`content/tests/test_selection_journal.py`:
- Korean numbers with a leading 0: `010-xxxx-xxxx`, `070-xxxx-xxxx`, `02-xxx-xxxx`, `0505-xxx-xxxx` (x a digit), written with a
  space, `.`, `-` or a dash-like character (en dash, em dash, minus) between the groups, or with none;
- numbers with a leading `+82` (and other `+<country>` numbers): `+82 10-xxxx-xxxx`;
- e-mail addresses `<local>@<domain>.<top>`, the top-level domain ASCII or not (`example.org`, `example.한국`).
A contact form not named here is not a defect of the tool: the journal is a private file that never enters a repository,
and the guard catches mistakes, not an adversary.

Exit 2: usage, or the journal, the names file or the days directory unreadable. `find` skips refused lines with a note on stderr.
The tool guards against mistakes, not against an adversary (one OS account).
