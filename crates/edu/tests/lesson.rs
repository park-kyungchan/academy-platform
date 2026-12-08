//! Tests for the formally retired `edu lesson` CLI command.
use serde_json::Value;
use std::process::Command;

fn assert_single_line_json(stdout: &str, expected_status: &str) {
    assert!(stdout.ends_with('\n'), "stdout must end with newline");
    let trimmed = stdout.trim_end_matches('\n');
    assert!(!trimmed.contains('\n'), "stdout must be a single JSON line");
    let parsed: Value = serde_json::from_str(trimmed).expect("stdout must be valid JSON");
    assert_eq!(parsed["status"], expected_status);
    assert_eq!(parsed["replacement"], "academy_dailyrecord_get");
    let next_action = parsed["nextAction"]
        .as_str()
        .expect("nextAction must be a string");
    assert!(
        next_action.contains("academy_dailyrecord_get"),
        "nextAction must name academy_dailyrecord_get"
    );
}

fn run_bin(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_edu"))
        .args(args)
        .output()
        .expect("execute edu binary")
}

#[test]
fn edu_lesson_subcommands_return_retired_status_in_library_and_binary() {
    let cases: &[&[&str]] = &[
        &["lesson"],
        &["lesson", "day", "2040-01-05"],
        &["lesson", "day", "2040-01-05", "--refresh"],
        &["lesson", "record", "2040-01-05", "90001"],
        &["lesson", "record", "2040-01-05", "Invented", "--exact"],
        &["lesson", "history", "90001", "--since", "2040-01-01"],
        &["lesson", "refresh", "2040-01-05", "2040-01-06"],
        &[
            "--config",
            "/nonexistent/lesson.json",
            "lesson",
            "day",
            "2040-01-05",
        ],
        &[
            "--config",
            "/nonexistent/lesson.json",
            "lesson",
            "record",
            "2040-01-05",
            "90001",
        ],
    ];

    for case in cases {
        let owned: Vec<String> = case.iter().map(|s| (*s).to_string()).collect();
        let outcome = edu::run(&owned);
        assert_eq!(outcome.code, 2, "unexpected code for {case:?}");
        assert_single_line_json(&outcome.stdout, "edu_lesson_retired");

        let out = run_bin(case);
        assert_eq!(out.status.code(), Some(2), "unexpected exit for {case:?}");
        assert!(out.stderr.is_empty(), "stderr must be empty for {case:?}");
        let stdout = String::from_utf8(out.stdout).expect("stdout must be UTF-8");
        assert_single_line_json(&stdout, "edu_lesson_retired");
    }
}

#[test]
fn edu_non_lesson_invocations_return_usage_invalid_status() {
    let cases: &[&[&str]] = &[
        &[],
        &["unknown"],
        &["day", "2040-01-05"],
        &["--config"],
        &["--config", "/nonexistent/lesson.json"],
        &["--config", "/nonexistent/lesson.json", "other"],
        &[""],
    ];

    for case in cases {
        let owned: Vec<String> = case.iter().map(|s| (*s).to_string()).collect();
        let outcome = edu::run(&owned);
        assert_eq!(outcome.code, 2, "unexpected code for {case:?}");
        assert_single_line_json(&outcome.stdout, "lesson_usage_invalid");

        let out = run_bin(case);
        assert_eq!(out.status.code(), Some(2), "unexpected exit for {case:?}");
        assert!(out.stderr.is_empty(), "stderr must be empty for {case:?}");
        let stdout = String::from_utf8(out.stdout).expect("stdout must be UTF-8");
        assert_single_line_json(&stdout, "lesson_usage_invalid");
    }
}

#[test]
fn edu_version_prints_package_and_exits_zero() {
    let out = run_bin(&["--version"]);
    assert_eq!(out.status.code(), Some(0));
    assert!(out.stderr.is_empty(), "stderr must be empty for --version");
    let stdout = String::from_utf8(out.stdout).expect("stdout must be UTF-8");
    assert_eq!(stdout, format!("edu {}\n", env!("CARGO_PKG_VERSION")));
}
