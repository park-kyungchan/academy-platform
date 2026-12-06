//! `edu`: formally retired `edu lesson` CLI surface.
//! Every invocation performs zero filesystem, config, store, or network I/O and
//! returns a single-line JSON refusal on standard output with exit code 2.
#![forbid(unsafe_code)]

use serde_json::json;

/// Standard output and process exit code for an `edu` invocation.
pub struct Outcome {
    pub stdout: String,
    pub code: i32,
}

const REPLACEMENT: &str = "academy_dailyrecord_get";
const NEXT_ACTION: &str = "Use academy_dailyrecord_get instead of edu lesson.";

fn is_lesson_invocation(args: &[String]) -> bool {
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    matches!(
        words.as_slice(),
        ["lesson", ..] | ["--config", _, "lesson", ..]
    )
}

/// Evaluates CLI arguments without side effects and returns the retirement refusal.
pub fn run(args: &[String]) -> Outcome {
    let status = if is_lesson_invocation(args) {
        "edu_lesson_retired"
    } else {
        "lesson_usage_invalid"
    };
    let payload = json!({
        "status": status,
        "replacement": REPLACEMENT,
        "nextAction": NEXT_ACTION,
    });
    Outcome {
        stdout: format!("{payload}\n"),
        code: 2,
    }
}
