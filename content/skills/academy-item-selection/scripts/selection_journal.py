#!/usr/bin/env python3
"""Check and search the selection journals of Academy item selection (skill academy-item-selection).

A journal is one append-only JSON-lines file a selection, kept in the private workspace (mode 0600):
  <days>/<YYYYMMDD>/selection-<kind>-<label>.jsonl
Usage:
  selection_journal.py check <journal> [--names <file>]
  selection_journal.py find <lecture_key>... --days <dir>
This guards against mistakes, not against an adversary: every private path is an argument, none is named here.
Exit: 0 accepted, 1 a line or the file refused (each refusal on stderr), 2 usage or an unreadable file.
"""
import json
import os
import re
import stat
import sys
import unicodedata
from datetime import datetime
from pathlib import Path

TEXT_MAX = 400
LINE_MAX = 4096
AT = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$")
KEY = re.compile(r"^[1-9][0-9]{0,11}$")
SLOT = re.compile(r"^[A-Za-z0-9_-]{1,20}$")
CODE = re.compile(r"^[a-z][a-z0-9_]{0,39}$")
REQUEST = re.compile(r"^act-rq-[0-9a-f]{32}$")
RANGE = r"[A-Za-z0-9._/-]+:[0-9]+-[0-9]+"
SOURCE = re.compile(r"^(?:(?:text|lectures) [1-9][0-9]{0,11}|card (?:obj|sbj|des) [1-9][0-9]{0,11}"
                    r"|paper [1-9][0-9]{0,11}|corpus " + RANGE + r")$")
THEORY = re.compile(r"^" + RANGE + r"$")
URL = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://|(?<![A-Za-z0-9])www\.", re.I)
# Contact forms are searched only in the free-text fields: every other field has a closed form of its own
# (keys, typed sources, ranges, request keys), and a pattern there refused real request keys (review r4 of PR 302).
FREE_TEXT = {"detail", "statement", "data", "logic", "action", "security", "reason"}
SEP = r"[ .\-\u2010-\u2015\u2212]?"
PHONE = re.compile(r"(?<!\d)(?:\+\d{1,3}" + SEP + r"\(?\d{1,4}\)?(?:" + SEP + r"\d{2,4}){2,3}"
                   r"|\(?0\d{1,3}\)?" + SEP + r"\d{3,4}" + SEP + r"\d{4})(?!\d)")
EMAIL = re.compile(r"[^\s@]+@[^\s@]+\.[^\s@.\d]{2,}")
VARIANTS = {"obj", "sbj", "des", "any"}
IMPACTS = {"exclude", "caveat", "with_passage", "none"}


def utc_second(v):
    if not (isinstance(v, str) and AT.fullmatch(v)):
        return False
    try:
        datetime.strptime(v, "%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        return False
    return True


def no_duplicates(pairs):
    names = [k for k, _ in pairs]
    if len(names) != len(set(names)):
        raise ValueError("duplicate field")
    return dict(pairs)


def safe(ok, v):
    try:
        return bool(ok(v))
    except Exception:
        return False


def one_of(v, allowed):
    return isinstance(v, str) and v in allowed


def text(v, limit=TEXT_MAX):
    return isinstance(v, str) and 0 < len(v.encode()) <= limit


def key(v):
    return (isinstance(v, int) and not isinstance(v, bool) and v > 0 and KEY.fullmatch(str(v)) is not None) or (
        isinstance(v, str) and KEY.fullmatch(v) is not None)


def count(v):
    return isinstance(v, int) and not isinstance(v, bool) and v >= 0


def slot(v):
    return (count(v) and v > 0) or (isinstance(v, str) and SLOT.fullmatch(v) is not None)


def strings(v, lo, hi, ok):
    return isinstance(v, list) and lo <= len(v) <= hi and all(ok(x) for x in v)


def is_true(v):
    return v is True


def source(v):
    return isinstance(v, str) and SOURCE.fullmatch(v) is not None


def theory(v):
    return v == ["no_corpus_support"] or strings(v, 1, 4, lambda x: isinstance(x, str) and THEORY.fullmatch(x) is not None)


# kind -> (required fields, optional fields); each field -> its test
FIELDS = {
    "issue": ({"lecture_key": key, "variant": lambda v: one_of(v, VARIANTS), "code": lambda v: isinstance(v, str) and CODE.fullmatch(v) is not None,
               "detail": text, "source": source, "impact": lambda v: one_of(v, IMPACTS)}, {}),
    "unit": ({"lecture_key": key, "variant": lambda v: one_of(v, VARIANTS), "statement": text, "data": text, "logic": text,
              "action": text, "security": text, "item_sources": lambda v: strings(v, 1, 4, source), "theory_sources": theory}, {}),
    "choice": ({"slot": slot, "request": lambda v: isinstance(v, str) and REQUEST.fullmatch(v) is not None},
               {"lecture_key": key, "variant": lambda v: one_of(v, VARIANTS | {"unknown"}), "alternatives": lambda v: strings(v, 0, 10, key),
                "reason": text, "reason_unavailable": is_true, "withdrawn": is_true}),
    "result": ({"slot": slot, "paper": key, "ordinal": lambda v: count(v) and v > 0, "correct": count, "total": lambda v: count(v) and v > 0,
                "wrong_student_keys": lambda v: strings(v, 0, 200, key), "source": source,
                "observed_at": utc_second}, {}),
}


def private_forms(v, names, free=False):
    """The first private form found: a listed name or a URL in any string (field names included);
    an e-mail address or a phone number in a string of a free-text field."""
    if isinstance(v, dict):
        for k, x in v.items():
            found = private_forms(k, names) or private_forms(x, names, free=k in FREE_TEXT)
            if found:
                return found
        return None
    if isinstance(v, list):
        for x in v:
            found = private_forms(x, names, free)
            if found:
                return found
        return None
    if not isinstance(v, str):
        return None
    v = unicodedata.normalize("NFKC", v)
    if any(n in v for n in names):
        return "a listed name"
    if URL.search(v):
        return "a URL"
    if free and EMAIL.search(v):
        return "an e-mail address"
    if free and PHONE.search(v):
        return "a phone number"
    return None


def refusal(raw, names):
    """Why the line is refused, or None with the parsed object; never raises."""
    try:
        return checked(raw, names)
    except Exception:  # a guard, not a parser of record: any surprise refuses the line instead of stopping the run
        return "unreadable line", None


ITEM_FIELDS = ("lecture_key", "variant", "alternatives", "reason", "reason_unavailable")


def checked(raw, names):
    if len(raw.encode()) > LINE_MAX:
        return f"longer than {LINE_MAX} bytes", None
    try:
        obj = json.loads(raw, object_pairs_hook=no_duplicates)
    except ValueError as e:
        return ("a field appears twice" if str(e) == "duplicate field" else "not one JSON object"), None
    if not isinstance(obj, dict):
        return "not one JSON object", None
    try:
        json.dumps(obj, ensure_ascii=False).encode("utf-8")
    except UnicodeEncodeError:
        return "holds a character that is not UTF-8 (a lone surrogate)", None
    found = private_forms(obj, names)
    if found:
        return f"holds {found}", None
    kind = obj.get("kind")
    if not isinstance(kind, str) or kind not in FIELDS:
        return "kind is not one of issue, unit, choice, result", None
    if not utc_second(obj.get("at")):
        return "at is missing or not a UTC second (YYYY-MM-DDTHH:MM:SSZ)", None
    required, optional = FIELDS[kind]
    for name in sorted(set(obj) - set(required) - set(optional) - {"kind", "at"}):
        return f"{kind}: unknown field {name}", None
    for name, ok in list(required.items()) + list(optional.items()):
        if name not in obj:
            if name in required:
                return f"{kind}: missing field {name}", None
        elif not safe(ok, obj[name]):
            return f"{kind}: field {name} is out of its form or bound", None
    if kind == "choice" and obj.get("withdrawn"):
        for name in ITEM_FIELDS:
            if name in obj:
                return f"choice: a withdrawal holds no {name}", None
    if kind == "choice" and not obj.get("withdrawn"):
        for name in ITEM_FIELDS[:3]:
            if name not in obj:
                return f"choice: missing field {name}", None
        if ("reason" in obj) == ("reason_unavailable" in obj):
            return "choice: exactly one of reason and reason_unavailable", None
    if kind == "result" and obj["correct"] > obj["total"]:
        return "result: correct is more than total", None
    return None, obj


def read_journal(path, names=()):
    """(objects with line numbers, refusals); raises OSError when unreadable."""
    lines, refused = [], []
    with open(path, "rb") as fh:
        for n, data in enumerate(fh, 1):
            try:
                raw = data.decode("utf-8").rstrip("\n")
            except UnicodeDecodeError:
                refused.append((n, "not UTF-8"))
                continue
            if not raw.strip():
                refused.append((n, "empty line"))
                continue
            why, obj = refusal(raw, names)
            if why:
                refused.append((n, why))
            else:
                lines.append((n, obj))
    return lines, refused


def slot_state(lines):
    """Per slot: its last choice line; per result line: 'current' or 'stale'; the count of superseded choice lines."""
    last, result_state, attached, superseded = {}, {}, {}, 0
    for n, obj in lines:
        s = str(obj.get("slot")) if "slot" in obj else None
        if obj["kind"] == "choice":
            if s in last:
                superseded += 1
            last[s] = (n, obj)
        elif obj["kind"] == "result":
            attached[n] = last.get(s)
    for n, choice in attached.items():
        s = None if choice is None else str(choice[1]["slot"])
        current = choice is not None and last[s][0] == choice[0] and not choice[1].get("withdrawn")
        result_state[n] = "current" if current else "stale"
    return last, result_state, attached, superseded


def cmd_check(path, names_path):
    names = []
    if names_path:
        try:
            names = [unicodedata.normalize("NFKC", w.strip()) for w in Path(names_path).read_text(encoding="utf-8").splitlines()
                     if w.strip() and not w.lstrip().startswith("#")]
        except (OSError, UnicodeDecodeError) as e:
            print(f"names file unreadable: {getattr(e, 'strerror', None) or 'not UTF-8'}", file=sys.stderr)
            return 2
    try:
        mode = os.stat(path).st_mode
        lines, refused = read_journal(path, names)
    except (OSError, UnicodeDecodeError) as e:
        print(f"journal unreadable: {getattr(e, 'strerror', None) or e}", file=sys.stderr)
        return 2
    if stat.S_IMODE(mode) != 0o600:
        refused.insert(0, (0, f"file mode is {stat.S_IMODE(mode):o}, not 600"))
    for n, why in refused:
        print(f"refused line {n}: {why}" if n else f"refused: {why}", file=sys.stderr)
    last, result_state, _, superseded = slot_state(lines)
    kinds = {k: sum(1 for _, o in lines if o["kind"] == k) for k in FIELDS}
    print(" ".join(f"{k} {c}" for k, c in kinds.items()) + f"; superseded choices {superseded}")
    for s, (n, obj) in sorted(last.items(), key=lambda x: (len(x[0]), x[0])):
        if obj.get("withdrawn"):
            print(f"slot {s}: withdrawn (line {n})")
        else:
            res = [m for m, st in result_state.items() if st == "current" and str(dict(lines)[m]["slot"]) == s]
            print(f"slot {s}: {obj['lecture_key']} {obj['variant']} (line {n}; results {len(res)})")
    for m, st in sorted(result_state.items()):
        if st == "stale":
            print(f"stale result line {m}: before the last choice of its slot, after a withdrawal, or without a choice")
    return 1 if refused else 0


def cmd_find(keys, days):
    root = Path(days)
    if not root.is_dir():
        print(f"days directory unreadable: {days}", file=sys.stderr)
        return 2
    hits = {k: [] for k in keys}
    for path in sorted(root.glob("*/selection-*.jsonl")):
        try:
            lines, refused = read_journal(path)
        except (OSError, UnicodeDecodeError):
            print(f"skipped unreadable journal {path}", file=sys.stderr)
            continue
        for n, why in refused:
            print(f"skipped {path}:{n}: {why}", file=sys.stderr)
        last, result_state, attached, _ = slot_state(lines)
        for n, obj in lines:
            tag = ""
            if obj["kind"] == "result":
                choice = attached.get(n)
                k = None if choice is None else str(choice[1].get("lecture_key", ""))
                tag = result_state[n]
            else:
                k = str(obj.get("lecture_key", ""))
                if obj["kind"] == "choice":
                    tag = "current" if last[str(obj["slot"])][0] == n and not obj.get("withdrawn") else "superseded"
            if k in hits:
                hits[k].append((obj["at"], str(path), n, tag, obj))
    for k in keys:
        if not hits[k]:
            print(f"{k}: none")
        for at, path, n, tag, obj in sorted(hits[k]):
            print(f"{path}:{n}{' ' + tag if tag else ''} {json.dumps(obj, ensure_ascii=False, sort_keys=True)}")
    return 0


USAGE = "usage: selection_journal.py check <journal> [--names <file>] | find <lecture_key>... --days <dir>"


def main(argv):
    if argv[:1] == ["check"] and (len(argv) == 2 or (len(argv) == 4 and argv[2] == "--names")):
        return cmd_check(argv[1], argv[3] if len(argv) == 4 else None)
    if argv[:1] == ["find"] and len(argv) >= 4 and argv[-2] == "--days" and all(KEY.fullmatch(k) for k in argv[1:-2]):
        return cmd_find(list(dict.fromkeys(argv[1:-2])), argv[-1])
    print(USAGE, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
