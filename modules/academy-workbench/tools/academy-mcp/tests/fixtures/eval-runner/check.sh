#!/bin/sh
# The check of the synthetic eval tasks (tests/eval-runner.test.ts): keeps the transcript, the tool log and what the task
# directory and the report held at check time under the test root, then passes or fails as the task says.
id=$1 mode=$2 transcript=$3 log=$4
kept="$EVAL_RUNNER_TEST_ROOT/kept/$id"
mkdir -p "$kept" || exit 3
cp "$transcript" "$kept/transcript.jsonl" && cp "$log" "$kept/tool.jsonl" || exit 3
ls -A "$(dirname "$(dirname "$transcript")")" >"$kept/task-dir.txt"
[ -f "$EVAL_FAKE_REPORT" ] && wc -l <"$EVAL_FAKE_REPORT" | tr -d ' ' >"$kept/report-lines.txt"
case $mode in
  pass) exit 0 ;;
  fail) exit 1 ;;
esac
exit 2
