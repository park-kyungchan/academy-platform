"""Tests of content/skills/academy-item-selection/scripts/selection_journal.py (design edu-decision-evidence v4, section 3).

Synthetic data only: invented lecture keys, invented names and invented request keys.
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

TOOL = Path(__file__).resolve().parents[1] / "skills" / "academy-item-selection" / "scripts" / "selection_journal.py"
REQ = "act-rq-" + "a" * 32
REQ2 = "act-rq-" + "b" * 32


def issue(key=900001, **kw):
    line = {"kind": "issue", "at": "2026-01-05T10:00:00Z", "lecture_key": key, "variant": "any", "code": "figure_mismatch",
            "detail": "the figure shows 5 apples, the stem says 4", "source": f"card obj {key}", "impact": "caveat"}
    line.update(kw)
    return line


def choice(slot=1, key=900001, at="2026-01-05T10:10:00Z", **kw):
    line = {"kind": "choice", "at": at, "slot": slot, "lecture_key": key, "variant": "obj", "alternatives": [900002],
            "reason": "two-step division with remainder", "request": REQ}
    line.update(kw)
    return line


def result(slot=1, at="2026-01-20T09:00:00Z", **kw):
    line = {"kind": "result", "at": at, "slot": slot, "paper": 7000001, "ordinal": 1, "correct": 7, "total": 9,
            "wrong_student_keys": [5001, 5002], "source": "paper 7000001", "observed_at": "2026-01-19T12:00:00Z"}
    line.update(kw)
    return line


def unit(key=900001, **kw):
    line = {"kind": "unit", "at": "2026-01-05T10:05:00Z", "lecture_key": key, "variant": "obj",
            "statement": "divides the total into equal groups", "data": "12 sweets, 3 bags (stem)", "logic": "division as sharing",
            "action": "writes 12 / 3 = 4", "security": "confuses grouping with sharing", "item_sources": [f"text {key}"],
            "theory_sources": ["no_corpus_support"]}
    line.update(kw)
    return line


class Journal(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def journal(self, lines, day="20260105", name="selection-monthly-2026-01-g3.jsonl", mode=0o600, raw=None):
        path = self.root / "days" / day / name
        path.parent.mkdir(parents=True, exist_ok=True)
        body = raw if raw is not None else "".join(json.dumps(x, ensure_ascii=False) + "\n" for x in lines)
        path.write_text(body, encoding="utf-8")
        os.chmod(path, mode)
        return path

    def run_tool(self, *args):
        p = subprocess.run([sys.executable, "-I", str(TOOL), *map(str, args)], capture_output=True, text=True)
        return p.returncode, p.stdout, p.stderr

    def test_accepts_every_kind_and_reports_counts(self):
        path = self.journal([issue(), unit(), choice(), result()])
        code, out, err = self.run_tool("check", path)
        self.assertEqual((code, err), (0, ""))
        self.assertIn("issue 1 unit 1 choice 1 result 1; superseded choices 0", out)
        self.assertIn("slot 1: 900001 obj (line 3; results 1)", out)

    # Invariant 1: names, phones and e-mails are refused with the line number.
    def test_refuses_listed_name_phone_email_and_url(self):
        names = self.root / "names.txt"
        names.write_text("# synthetic\nKimtestname\n", encoding="utf-8")
        path = self.journal([issue(), issue(detail="Kimtestname found it"), issue(detail="call 010-1234-5678"),
                             issue(detail="mail x.y@example.org"), issue(detail="see https://lms.example/card")])
        code, _, err = self.run_tool("check", path, "--names", names)
        self.assertEqual(code, 1)
        for n, form in ((2, "a listed name"), (3, "a phone number"), (4, "an e-mail address"), (5, "a URL")):
            self.assertIn(f"refused line {n}: holds {form}", err)
        self.assertNotIn("refused line 1", err)
        self.assertNotIn("Kimtestname", err)

    def test_refuses_malformed_lines(self):
        cases = [
            ("[1, 2]", "not one JSON object"),
            ("{not json", "not one JSON object"),
            (json.dumps(issue(kind="memo")), "kind is not one of"),
            (json.dumps(issue(at="2026-01-05 10:00")), "at is missing"),
            (json.dumps({k: v for k, v in issue().items() if k != "impact"}), "issue: missing field impact"),
            (json.dumps(issue(detail="x" * 401)), "issue: field detail is out of its form or bound"),
            (json.dumps(issue(source="card 900001")), "issue: field source is out of its form or bound"),
            (json.dumps(issue(extra=1)), "issue: unknown field extra"),
            (json.dumps(choice(request="act-rq-123")), "choice: field request"),
            (json.dumps(choice(reason_unavailable=True)), "choice: exactly one of reason and reason_unavailable"),
            (json.dumps(result(correct=10)), "result: correct is more than total"),
            (json.dumps(unit(theory_sources=[])), "unit: field theory_sources"),
            ("", "empty line"),
        ]
        path = self.journal([], raw="".join(line + "\n" for line, _ in cases))
        code, _, err = self.run_tool("check", path)
        self.assertEqual(code, 1)
        for n, (_, why) in enumerate(cases, 1):
            self.assertIn(f"refused line {n}: {why}", err)

    def test_round1_findings(self):
        names = self.root / "names.txt"
        names.write_text("Kimtestname\n", encoding="utf-8")
        ok = json.dumps(issue())
        cases = [
            (json.dumps(issue(detail="call +82 10-0000-0000")), "holds a phone number"),
            (ok[:-1] + ', "detail": "Kimtestname"}', "a field appears twice"),
            (ok.replace('"detail": ', '"detail": "Kimtestname", "detail": ', 1), "a field appears twice"),
            (json.dumps(issue(Kimtestname="sample")), "holds a listed name"),
            (json.dumps(issue(kind=[])), "kind is not one of"),
            (json.dumps(issue(lecture_key="900001\n")), "issue: field lecture_key is out of its form or bound"),
            (json.dumps(issue(at="2026-02-30T25:00:00Z")), "at is missing"),
        ]
        path = self.journal([], raw="".join(line + "\n" for line, _ in cases))
        code, _, err = self.run_tool("check", path, "--names", names)
        self.assertEqual(code, 1)
        for n, (_, why) in enumerate(cases, 1):
            self.assertIn(f"refused line {n}: {why}", err)
        self.assertNotIn("Kimtestname", err)
        self.assertNotIn("Traceback", err)
        self.journal([], day="20260101", raw=json.dumps(issue(kind=[])) + "\n")
        self.journal([choice(slot=1, key=900002)], day="20260102")
        code, out, err = self.run_tool("find", 900002, "--days", self.root / "days")
        self.assertEqual(code, 0)
        self.assertIn("20260102/selection-monthly-2026-01-g3.jsonl:1 current", out)

    def test_round2_findings(self):
        ok = json.dumps(issue())
        cases = [
            (json.dumps(issue(detail="call 070-0000-0000")), "holds a phone number"),
            (json.dumps(issue(detail="call 02-000-0000")), "holds a phone number"),
            (json.dumps(issue(detail="call 0505-000-0000")), "holds a phone number"),
            (json.dumps(issue(variant=[])), "issue: field variant is out of its form or bound"),
            (json.dumps(issue(impact={})), "issue: field impact is out of its form or bound"),
            (json.dumps(choice(variant=[])), "choice: field variant is out of its form or bound"),
            (ok.replace('"the figure', '"\\ud800 the figure'), "holds a character that is not UTF-8"),
            (json.dumps({"kind": "choice", "at": "2026-01-05T11:00:00Z", "slot": 1, "request": REQ2, "withdrawn": True,
                         "lecture_key": 900002}), "choice: a withdrawal holds no lecture_key"),
        ]
        path = self.journal([], raw="".join(line + "\n" for line, _ in cases))
        code, _, err = self.run_tool("check", path)
        self.assertEqual(code, 1)
        self.assertNotIn("Traceback", err)
        for n, (_, why) in enumerate(cases, 1):
            self.assertIn(f"refused line {n}: {why}", err)
        self.journal([], day="20260101", raw="".join(line + "\n" for line, _ in cases))
        self.journal([choice(slot=1, key=900003)], day="20260102")
        code, out, err = self.run_tool("find", 900003, 900002, "--days", self.root / "days")
        self.assertEqual(code, 0)
        self.assertNotIn("Traceback", err)
        self.assertIn("20260102/selection-monthly-2026-01-g3.jsonl:1 current", out)
        self.assertIn("900002: none", out)

    def test_round3_findings(self):
        import unicodedata
        names = self.root / "names.txt"
        names.write_text("\uac00\uc0c1\uc5f0\uc2b5\n", encoding="utf-8")
        cases = [
            (json.dumps(issue(detail="call +1 202-555-0100")), "holds a phone number"),
            (json.dumps(issue(detail="call 010\u20130000\u20130000")), "holds a phone number"),
            (json.dumps(issue(detail="mail synthetic@example.\ud55c\uad6d")), "holds an e-mail address"),
            (json.dumps(issue(detail=unicodedata.normalize("NFD", "\uac00\uc0c1\uc5f0\uc2b5"))), "holds a listed name"),
        ]
        body = "".join(line + "\n" for line, _ in cases).encode() + b"\xff\n" + (json.dumps(choice(key=900001)) + "\n").encode()
        path = self.journal([], raw="")
        path.write_bytes(body)
        code, _, err = self.run_tool("check", path, "--names", names)
        self.assertEqual(code, 1)
        for n, (_, why) in enumerate(cases, 1):
            self.assertIn(f"refused line {n}: {why}", err)
        self.assertIn("refused line 5: not UTF-8", err)
        _, out, _ = self.run_tool("find", 900001, "--days", self.root / "days")
        self.assertIn(":6 current ", out)
        bad = self.root / "bad-names.txt"
        bad.write_bytes(b"\xff\n")
        code, _, err = self.run_tool("check", path, "--names", bad)
        self.assertEqual(code, 2)
        self.assertNotIn("Traceback", err)
        clean = self.journal([issue(detail="lecture 900001, paper 7000001, range 12-34, 2026-01-05")], day="20260109")
        self.assertEqual(self.run_tool("check", clean)[0], 0)

    def test_round4_findings(self):
        import random
        cases = [
            (json.dumps(issue(detail="\ucc38\uace0www.example.com/card")), "holds a URL"),
            (json.dumps(issue(detail="see www.example.com")), "holds a URL"),
            (json.dumps(issue(at="\u0662\u0660\u0662\u0666-01-05T10:00:00Z")), "at is missing"),
        ]
        path = self.journal([], raw="".join(line + "\n" for line, _ in cases))
        code, _, err = self.run_tool("check", path)
        self.assertEqual(code, 1)
        for n, (_, why) in enumerate(cases, 1):
            self.assertIn(f"refused line {n}: {why}", err)
        rng = random.Random(302)
        keys = ["act-rq-a4a774c164a7a0690432450b26b8dc1d", "act-rq-0123456789abcdef0123456789abcdef"]
        keys += ["act-rq-" + "".join(rng.choice("0123456789abcdef") for _ in range(32)) for _ in range(2000)]
        lines = [choice(slot=1, key=900001 + i % 2, request=k) for i, k in enumerate(keys)]
        path = self.journal(lines, day="20260107")
        code, out, err = self.run_tool("check", path)
        self.assertEqual((code, err), (0, ""))
        self.assertIn(f"choice {len(keys)} result 0; superseded choices {len(keys) - 1}", out)
        _, found, _ = self.run_tool("find", 900002, "--days", self.root / "days")
        self.assertIn(f":{len(keys)} current ", found)

    def test_result_around_a_withdrawal_is_stale(self):
        path = self.journal([choice(slot=1), result(slot=1), {"kind": "choice", "at": "2026-01-21T09:00:00Z", "slot": 1,
                                                               "request": REQ2, "withdrawn": True}, result(slot=1)])
        code, out, _ = self.run_tool("check", path)
        self.assertEqual(code, 0)
        self.assertIn("slot 1: withdrawn (line 3)", out)
        self.assertIn("stale result line 2", out)
        self.assertIn("stale result line 4", out)
        _, found, _ = self.run_tool("find", 900001, "--days", self.root / "days")
        self.assertIn(":1 superseded ", found)
        self.assertIn(":2 stale ", found)
        self.assertNotIn(":4 ", found)

    def test_refuses_a_journal_others_can_read(self):
        for mode in (0o644, 0o700):
            path = self.journal([issue()], mode=mode)
            code, _, err = self.run_tool("check", path)
            self.assertEqual(code, 1)
            self.assertIn(f"file mode is {mode:o}, not 600", err)

    # Invariant 2: nothing is lost by a correction.
    def test_choose_choose_again_withdraw(self):
        path = self.journal([choice(slot=1, key=900001), choice(slot=1, key=900002, request=REQ2),
                             choice(slot=2, key=900003), {"kind": "choice", "at": "2026-01-05T11:00:00Z", "slot": 2,
                                                          "request": REQ2, "withdrawn": True}])
        code, out, _ = self.run_tool("check", path)
        self.assertEqual(code, 0)
        self.assertIn("choice 4 result 0; superseded choices 2", out)
        self.assertIn("slot 1: 900002 obj (line 2; results 0)", out)
        self.assertIn("slot 2: withdrawn (line 4)", out)

    # Invariant 3: a result never attaches to a withdrawn or replaced choice.
    def test_result_before_a_new_choice_is_stale(self):
        path = self.journal([choice(slot=1, key=900001), result(slot=1), choice(slot=1, key=900002, request=REQ2), result(slot=3)])
        code, out, _ = self.run_tool("check", path)
        self.assertEqual(code, 0)
        self.assertIn("slot 1: 900002 obj (line 3; results 0)", out)
        self.assertIn("stale result line 2", out)
        self.assertIn("stale result line 4", out)
        _, found, _ = self.run_tool("find", 900001, "--days", self.root / "days")
        self.assertIn(":2 stale ", found)
        self.assertIn(":1 superseded ", found)

    # Invariant 4: find answers none for a key without lines and never mixes keys.
    def test_find_across_journals(self):
        self.journal([issue(key=900001), choice(slot=1, key=900001), result(slot=1)])
        self.journal([issue(key=900002, at="2026-02-01T08:00:00Z"), choice(slot=4, key=900001, at="2026-02-01T09:00:00Z")],
                     day="20260201", name="selection-clinic-feb.jsonl")
        code, out, _ = self.run_tool("find", 900001, 900009, "--days", self.root / "days")
        self.assertEqual(code, 0)
        lines = out.splitlines()
        self.assertEqual(lines[-1], "900009: none")
        hits = lines[:-1]
        self.assertEqual(len(hits), 4)
        self.assertTrue(all("900002" not in h.split(" ", 2)[-1].replace('"alternatives": [900002]', "") for h in hits))
        self.assertIn("20260201/selection-clinic-feb.jsonl:2 current", hits[-1])
        self.assertIn(":3 current ", "\n".join(hits))

    def test_usage(self):
        self.assertEqual(self.run_tool("find", "x", "--days", self.root)[0], 2)
        self.assertEqual(self.run_tool("check")[0], 2)
        self.assertEqual(self.run_tool("check", self.root / "absent.jsonl")[0], 2)


if __name__ == "__main__":
    unittest.main()
