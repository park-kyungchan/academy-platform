//! Every subcommand against the engine `EDU_ONT_BIN` names, on a scratch store
//! in the test's own temporary directory, with `ontology/academy-memory.schema.json`
//! installed by the engine's file form. Ignored by default:
//! `EDU_ONT_BIN=$(command -v ont) cargo test -p edu-academy-memory --test real_engine -- --ignored`.
//! Refusals are asserted by the code the engine passes on. Invented values only.
//! A roles file beside the store lists the owner of the temporary directory
//! with the role `academy`, which the schema's one grant needs and the command
//! claims on every engine call. The second-core test needs an engine that binds
//! a read's role (at or after the engine change that introduced read roles).
use serde_json::{Value, json};
use std::fs;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

const BIN: &str = env!("CARGO_BIN_EXE_edu-academy-memory");
static NEXT: AtomicU64 = AtomicU64::new(0);

struct Scratch {
    dir: PathBuf,
    store: PathBuf,
    engine: String,
}

struct Out {
    code: i32,
    stdout: String,
    stderr: String,
}

impl Out {
    fn json(&self) -> Value {
        assert_eq!(self.code, 0, "{}", self.stderr);
        serde_json::from_str(self.stdout.trim()).unwrap_or_else(|_| panic!("{}", self.stdout))
    }
    fn outcome(&self) -> String {
        self.json()["outcome"].as_str().unwrap().to_owned()
    }
    fn code_of_error(&self) -> String {
        assert_eq!(self.code, 2, "{} {}", self.stdout, self.stderr);
        let line: Value = serde_json::from_str(self.stderr.trim()).unwrap();
        line["error"]["code"].as_str().unwrap().to_owned()
    }
}

impl Scratch {
    fn new() -> Self {
        let schema =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../ontology/academy-memory.schema.json");
        Self::with_schema(&schema)
    }
    fn with_schema(schema: &Path) -> Self {
        let engine = std::env::var("EDU_ONT_BIN").expect("EDU_ONT_BIN names the engine");
        let dir = std::env::temp_dir().join(format!(
            "edu-academy-memory-engine-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)
            .unwrap();
        let store = dir.join("store");
        fs::DirBuilder::new().mode(0o700).create(&store).unwrap();
        roles(&dir, &store);
        let out = Command::new(&engine)
            .arg("--store")
            .arg(&store)
            .args(["schema", "install"])
            .arg(schema)
            .output()
            .unwrap();
        let answer: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(answer["status"], "ok", "{answer}");
        Self { dir, store, engine }
    }
    fn run(&self, args: &[&str]) -> Out {
        let out = Command::new(BIN)
            .arg("--store")
            .arg(&self.store)
            .args(args)
            .env("EDU_ONT_BIN", &self.engine)
            .env_remove("EDU_ACADEMY_SESSION")
            .output()
            .unwrap();
        Out {
            code: out.status.code().unwrap_or(-1),
            stdout: String::from_utf8(out.stdout).unwrap(),
            stderr: String::from_utf8(out.stderr).unwrap(),
        }
    }
    fn run_with_session(&self, session: &str, args: &[&str]) -> Out {
        let out = Command::new(BIN)
            .arg("--store")
            .arg(&self.store)
            .args(args)
            .env("EDU_ONT_BIN", &self.engine)
            .env("EDU_ACADEMY_SESSION", session)
            .output()
            .unwrap();
        Out {
            code: out.status.code().unwrap_or(-1),
            stdout: String::from_utf8(out.stdout).unwrap(),
            stderr: String::from_utf8(out.stderr).unwrap(),
        }
    }
    fn ont(&self, command: &[&str], input: &Value) -> Value {
        use std::io::Write;
        let mut child = Command::new(&self.engine)
            .arg("--store")
            .arg(&self.store)
            .args(command)
            .env("ONT_ROLE", "academy")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        {
            let mut stdin = child.stdin.take().unwrap();
            stdin.write_all(input.to_string().as_bytes()).unwrap();
        }
        let out = child.wait_with_output().unwrap();
        serde_json::from_slice(&out.stdout).unwrap()
    }
    fn file(&self, name: &str, text: &str) -> String {
        let path = self.dir.join(name);
        fs::write(&path, text).unwrap();
        format!("@{}", path.display())
    }
}

/// `<into>/roles.json`, mode 0644: the owner of `owned` holds `academy` and `lead`.
fn roles(owned: &Path, into: &Path) {
    let uid = fs::metadata(owned).unwrap().uid();
    let file = into.join("roles.json");
    fs::write(
        &file,
        json!({"principals": {format!("uid:{uid}"): ["academy", "lead"]}}).to_string(),
    )
    .unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names"]
fn a_lesson_day_through_every_subcommand() {
    let s = Scratch::new();
    let out = s.run(&["student", "stu-a", "--name", "Invented Student"]);
    assert_eq!(out.code_of_error(), "usage");
    let register = [
        "student",
        "stu-a",
        "--name",
        "Invented Student",
        "--status",
        "active",
        "--class-slot",
        "slot-1",
        "--student-id",
        "1001",
    ];
    assert_eq!(s.run(&register).outcome(), "applied");
    assert_eq!(s.run(&register).outcome(), "already_applied");
    assert_eq!(
        s.run(&[
            "student",
            "stu-a",
            "--name",
            "Invented Student",
            "--class-slot",
            "slot-2"
        ])
        .outcome(),
        "applied"
    );
    assert_eq!(
        s.run(&[
            "student",
            "stu-b",
            "--name",
            "Second Student",
            "--status",
            "onboarding"
        ])
        .outcome(),
        "applied"
    );
    let surface = s.file(
        "surface.md",
        "- works in book 1234\n- likes invented puzzles\n",
    );
    assert_eq!(
        s.run(&["surface", "stu-a", "--text", &surface]).outcome(),
        "applied"
    );
    assert_eq!(
        s.run(&["surface", "stu-a", "--text", &surface]).outcome(),
        "already_applied"
    );

    let bind = [
        "bind",
        "stu-a",
        "1234",
        "--label",
        "Invented Book 2-1 (full label)",
        "--course-key",
        "CK-12",
        "--role",
        "main",
        "--at",
        "2040-01-02T08:00:00Z",
        "--provenance",
        "server_observed",
    ];
    assert_eq!(
        s.run(&bind).json(),
        json!({"action": "bind_textbook", "key": "stu-a|1234", "outcome": "applied"})
    );
    assert_eq!(s.run(&bind).outcome(), "already_applied");
    assert_eq!(
        s.run(&[
            "bind",
            "stu-a",
            "99",
            "--label",
            "Old Invented Book",
            "--provenance",
            "planned",
            "--status",
            "candidate"
        ])
        .outcome(),
        "applied"
    );
    assert_eq!(s.run(&["unbind", "stu-a", "99"]).outcome(), "applied");
    assert_eq!(
        s.run(&["unbind", "stu-a", "99"]).outcome(),
        "already_applied"
    );

    let observed = [
        "observed",
        "stu-a",
        "dailytest",
        "2040-01-02",
        "--at",
        "2040-01-02T09:00:00Z",
        "--summary",
        "8 of 10",
        "--tool",
        "invented_tool",
        "--record",
        "rec-1",
    ];
    assert_eq!(
        s.run(&observed).json(),
        json!({"action": "record_observation", "key": "stu-a|dailytest|2040-01-02|2040-01-02T09:00:00Z", "outcome": "applied"})
    );
    assert_eq!(s.run(&observed).outcome(), "already_applied");
    let summary = s.file("summary.txt", "read pages 3 to 5");
    assert_eq!(
        s.run(&[
            "observed",
            "stu-a",
            "prestudy",
            "2040-01-02",
            "--at",
            "2040-01-02T09:30:00Z",
            "--summary",
            &summary
        ])
        .outcome(),
        "applied"
    );
    let note = s.file("note.md", "An invented note of the day.\nSecond line.");
    assert_eq!(
        s.run(&[
            "note",
            "stu-a",
            "2040-01-02",
            "--provenance",
            "teacher_confirmed",
            "--text",
            &note
        ])
        .outcome(),
        "applied"
    );
    assert_eq!(
        s.run(&[
            "note",
            "stu-a",
            "2040-01-02",
            "--provenance",
            "teacher_confirmed",
            "--text",
            &note
        ])
        .outcome(),
        "already_applied"
    );

    assert_eq!(
        s.run(&[
            "remind",
            "open",
            "r-class",
            "--text",
            "invented class reminder",
            "--provenance",
            "planned"
        ])
        .outcome(),
        "applied"
    );
    assert_eq!(
        s.run(&[
            "remind",
            "open",
            "r-a",
            "--text",
            "invented own reminder",
            "--student",
            "stu-a",
            "--due",
            "2040-01-09",
            "--provenance",
            "teacher_confirmed"
        ])
        .outcome(),
        "applied"
    );
    assert_eq!(
        s.run(&[
            "remind",
            "open",
            "r-b",
            "--text",
            "someone else's",
            "--student",
            "stu-b",
            "--provenance",
            "planned"
        ])
        .outcome(),
        "applied"
    );
    assert_eq!(
        s.run(&[
            "remind",
            "open",
            "r-done",
            "--text",
            "done soon",
            "--provenance",
            "planned"
        ])
        .outcome(),
        "applied"
    );
    assert_eq!(s.run(&["remind", "close", "r-done"]).outcome(), "applied");
    assert_eq!(
        s.run(&["remind", "close", "r-done"]).outcome(),
        "already_applied"
    );

    let form = s.file("form.md", "# Invented counseling form\n");
    let prepare = [
        "counsel",
        "prepare",
        "stu-a",
        "2040-01-05",
        "--purpose",
        "invented purpose",
        "--form",
        &form,
        "--stored-at",
        "counsel/stu-a-2040-01-05.md",
    ];
    assert_eq!(s.run(&prepare).outcome(), "applied");
    assert_eq!(s.run(&prepare).outcome(), "already_applied");
    let result = s.file("result.md", "Invented result.");
    assert_eq!(
        s.run(&[
            "counsel",
            "result",
            "stu-a",
            "2040-01-05",
            "--result",
            &result
        ])
        .outcome(),
        "applied"
    );
    assert_eq!(
        s.run(&[
            "counsel",
            "result",
            "stu-a",
            "2040-01-05",
            "--result",
            &result
        ])
        .outcome(),
        "already_applied"
    );
    assert_eq!(
        s.run(&["counsel", "close", "stu-a", "2040-01-05"])
            .outcome(),
        "applied"
    );
    assert_eq!(
        s.run(&["counsel", "close", "stu-a", "2040-01-05"])
            .outcome(),
        "already_applied"
    );

    let out = s.run(&["show", "counseling", "stu-a|2040-01-05"]);
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert!(
        out.stdout
            .contains("stored_at: counsel/stu-a-2040-01-05.md\n"),
        "{}",
        out.stdout
    );
    assert!(out.stdout.contains("status: closed\n"));
    let out = s.run(&["show", "student", "stu-a"]);
    assert!(out.stdout.contains("status: active\n"), "{}", out.stdout);
    assert!(out.stdout.contains("class_slot: slot-2\n"));
    assert!(
        out.stdout
            .contains("surface: - works in book 1234\n- likes invented puzzles\n")
    );
    let out = s.run(&[
        "show",
        "observation",
        "stu-a|dailytest|2040-01-02|2040-01-02T09:00:00Z",
    ]);
    assert!(out.stdout.contains("summary: 8 of 10\n"), "{}", out.stdout);
    assert!(out.stdout.contains("record_id: rec-1\n"));

    let out = s.run(&["brief", "stu-a"]);
    assert_eq!(out.code, 0, "{}", out.stderr);
    let brief = out.stdout;
    assert!(brief.len() <= 6000);
    assert!(brief.contains("class_slot: slot-2\n"), "{brief}");
    assert!(
        brief.contains("- book_no=1234 course_key=CK-12 label=Invented Book 2-1 (full label)\n"),
        "{brief}"
    );
    assert!(!brief.contains("book_no=99"));
    assert!(brief.contains("- prestudy 2040-01-02 2040-01-02T09:30:00Z: read pages 3 to 5\n"));
    assert!(
        brief.contains(
            "- 2040-01-02 teacher_confirmed: An invented note of the day. Second line.\n"
        )
    );
    assert!(brief.contains("- r-a (student) due 2040-01-09: invented own reminder\n"));
    assert!(brief.contains("- r-class (class): invented class reminder\n"));
    assert!(!brief.contains("r-b") && !brief.contains("r-done"));
    assert!(brief.contains("- 2040-01-05 closed: invented purpose\n"));

    let out = s.run(&["roster"]);
    assert_eq!(
        out.stdout,
        "stu-a\tclass_slot=slot-2\tmemory_as_of=-\nstu-b\tclass_slot=none\tmemory_as_of=-\n"
    );

    let due = s.run(&["due", "stu-a", "2040-01-02"]).json();
    assert_eq!(
        due,
        json!({
            "student": "stu-a",
            "lesson_date": "2040-01-02",
            "memory_as_of": null,
            "have": [
                {"kind": "dailytest", "observed_at": "2040-01-02T09:00:00Z"},
                {"kind": "prestudy", "observed_at": "2040-01-02T09:30:00Z"}
            ],
            "due": ["dailyrecord", "section_results", "clinic"],
            "bindings": [{"book_no": "1234", "course_key": "CK-12", "book_label": "Invented Book 2-1 (full label)"}],
            "written_grading": [],
        })
    );

    let out = s.run(&["day-close", "2040-01-02", "stu-a", "stu-b", "stu-none"]);
    assert_eq!(out.code, 1, "{}", out.stderr);
    let lines: Vec<Value> = out
        .stdout
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(
        lines[0],
        json!({"action": "close_lesson_day", "key": "stu-a", "outcome": "applied"})
    );
    assert_eq!(lines[1]["error"]["code"], "nothing_read");
    assert_eq!(lines[2]["error"]["code"], "student_missing");
    let out = s.run(&["day-close", "2040-01-02", "stu-a"]);
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(out.json()["outcome"], "already_applied");
    assert_eq!(
        s.run(&["due", "stu-a", "2040-01-02"]).json()["memory_as_of"],
        "2040-01-02"
    );
    assert!(
        s.run(&["brief", "stu-a"])
            .stdout
            .contains("memory_as_of: 2040-01-02\n")
    );
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names"]
fn refusals_carry_the_engines_code() {
    let s = Scratch::new();
    let out = s.run(&[
        "observed",
        "stu-x",
        "clinic",
        "2040-01-02",
        "--at",
        "2040-01-02T09:00:00Z",
        "--summary",
        "x",
    ]);
    assert_eq!(out.code_of_error(), "submission_criteria");
    assert!(out.stderr.contains("student_missing"));
    let out = s.run(&[
        "student",
        "stu-x",
        "--name",
        "Invented",
        "--status",
        "active",
        "--student-id",
        "abc",
    ]);
    assert_eq!(out.code_of_error(), "invalid_parameter");
    assert_eq!(
        s.run(&[
            "student", "stu-x", "--name", "Invented", "--status", "unknown"
        ])
        .code_of_error(),
        "invalid_parameter"
    );
    assert_eq!(
        s.run(&[
            "student", "stu-x", "--name", "Invented", "--status", "active"
        ])
        .outcome(),
        "applied"
    );
    assert_eq!(
        s.run(&["remind", "close", "r-none"]).code_of_error(),
        "submission_criteria"
    );
    assert_eq!(
        s.run(&["unbind", "stu-x", "5"]).code_of_error(),
        "submission_criteria"
    );
    assert_eq!(
        s.run(&[
            "counsel",
            "result",
            "stu-x",
            "2040-01-05",
            "--result",
            &s.file("r.md", "r")
        ])
        .code_of_error(),
        "submission_criteria"
    );
    let form = s.file("form.md", "form");
    assert_eq!(
        s.run(&[
            "counsel",
            "prepare",
            "stu-x",
            "2040-01-05",
            "--purpose",
            "one",
            "--form",
            &form
        ])
        .outcome(),
        "applied"
    );
    assert_eq!(
        s.run(&[
            "counsel",
            "prepare",
            "stu-x",
            "2040-01-05",
            "--purpose",
            "two",
            "--form",
            &form
        ])
        .code_of_error(),
        "revision_conflict"
    );
    assert_eq!(
        s.run(&[
            "note",
            "stu-x",
            "2040-01-02",
            "--provenance",
            "nonsense",
            "--text",
            "t"
        ])
        .code_of_error(),
        "invalid_parameter"
    );
    assert_eq!(
        s.run(&["brief", "stu-none"]).code_of_error(),
        "student_missing"
    );
    assert_eq!(
        s.run(&["due", "stu-none", "2040-01-02"]).code_of_error(),
        "student_missing"
    );
    assert_eq!(
        s.run(&["show", "reminder", "r-none"]).code_of_error(),
        "unavailable"
    );
    assert_eq!(
        s.run(&["show", "lesson", "x"]).code_of_error(),
        "invalid_input"
    );
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names"]
fn brief_stays_within_6000_bytes_on_a_full_store() {
    let s = Scratch::new();
    assert_eq!(
        s.run(&[
            "student",
            "stu-f",
            "--name",
            "Invented Full",
            "--status",
            "active",
            "--class-slot",
            &"c".repeat(100)
        ])
        .outcome(),
        "applied"
    );
    assert_eq!(
        s.run(&["surface", "stu-f", "--text", &"가".repeat(666)])
            .outcome(),
        "applied"
    );
    for book in 1..=10 {
        let book = book.to_string();
        assert_eq!(
            s.run(&[
                "bind",
                "stu-f",
                &book,
                "--label",
                &"L".repeat(600),
                "--course-key",
                &"K".repeat(40),
                "--provenance",
                "server_observed"
            ])
            .outcome(),
            "applied"
        );
    }
    let long = s.file("long.txt", &"o".repeat(1500));
    for day in 1..=20 {
        let date = format!("2040-01-{day:02}");
        let at = format!("{date}T10:00:00Z");
        assert_eq!(
            s.run(&[
                "observed",
                "stu-f",
                "dailyrecord",
                &date,
                "--at",
                &at,
                "--summary",
                &long
            ])
            .outcome(),
            "applied"
        );
    }
    let note = s.file("note.txt", &"n".repeat(8000));
    for day in 1..=5 {
        let date = format!("2040-01-{day:02}");
        assert_eq!(
            s.run(&[
                "note",
                "stu-f",
                &date,
                "--provenance",
                "local_state",
                "--text",
                &note
            ])
            .outcome(),
            "applied"
        );
    }
    for r in 0..30 {
        let id = format!("r-{r:02}");
        assert_eq!(
            s.run(&[
                "remind",
                "open",
                &id,
                "--text",
                &"t".repeat(600),
                "--student",
                "stu-f",
                "--due",
                "2040-02-01",
                "--provenance",
                "planned"
            ])
            .outcome(),
            "applied"
        );
    }
    let form = s.file("form.md", "form");
    for day in 1..=4 {
        let date = format!("2040-03-{day:02}");
        assert_eq!(
            s.run(&[
                "counsel",
                "prepare",
                "stu-f",
                &date,
                "--purpose",
                &"p".repeat(600),
                "--form",
                &form
            ])
            .outcome(),
            "applied"
        );
    }
    for i in 1..=6 {
        assert_eq!(
            s.run(&[
                "inquiry",
                "log",
                "stu-f",
                "2040-03-05",
                "--channel",
                "call",
                "--asker",
                "parent",
                "--topic",
                "schedule",
                "--summary",
                &format!("ask {i} {}", "q".repeat(200)),
            ])
            .outcome(),
            "applied"
        );
    }
    // Eight grades with the longest label: six lines print, two are counted.
    for n in 1..=8 {
        assert_eq!(
            s.run(&[
                "grade",
                "stu-f",
                "1234567890",
                &format!("98765432{n:02}"),
                "--server-score",
                "100",
                "--observed-at",
                READ_AT,
                "--label",
                &"T".repeat(200),
                "--taken",
                &format!("2040-03-{n:02}"),
            ])
            .outcome(),
            "applied"
        );
    }
    let out = s.run(&["brief", "stu-f"]);
    assert_eq!(out.code, 0, "{}", out.stderr);
    let brief = out.stdout;
    // The name is historical: the bound is BRIEF_MAX, 6,800 bytes.
    assert!(brief.len() <= 6800, "{}", brief.len());
    eprintln!("the full brief is {} bytes", brief.len());
    let parts: Vec<&str> = brief.split("\n\n").collect();
    assert_eq!(parts.len(), 8);
    // Each section's bytes: the split took the blank line between two
    // sections, the newline ending one and the separator opening the next.
    let mut total = 0;
    for (index, (part, budget)) in parts
        .iter()
        .zip([1000, 700, 2000, 1200, 800, 400, 300, 400])
        .enumerate()
    {
        let size = part.len() + usize::from(index > 0) + usize::from(index < 7);
        assert!(size <= budget, "{size} {part}");
        total += size;
    }
    assert_eq!(total, brief.len());
    assert!(
        parts[2]
            .lines()
            .nth(1)
            .unwrap()
            .starts_with("- dailyrecord 2040-01-20 2040-01-20T10:00:00Z: ooo")
    );
    assert!(
        parts[3]
            .lines()
            .nth(1)
            .unwrap()
            .starts_with("- 2040-01-05 local_state: nnn")
    );
    assert!(parts[4].starts_with("## grades (6 first)\n"), "{}", parts[4]);
    assert_eq!(parts[4].lines().count(), 8, "{}", parts[4]);
    assert!(
        parts[4]
            .lines()
            .nth(1)
            .unwrap()
            .starts_with("- 1234567890/9876543208 server 100 | 2040-03-08: TTT"),
        "{}",
        parts[4]
    );
    assert!(parts[4].trim_end().ends_with("\n(+2 more)"));
    assert!(parts[5].trim_end().ends_with("more)"));
    assert!(parts[7].trim_end().ends_with("more)"));
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names"]
fn import_twice_creates_nothing_the_second_time() {
    let s = Scratch::new();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/import-class");
    let fixture = fixture.to_str().unwrap();
    let report = |out: &Out| -> Value {
        // The fixture holds rows that cannot be read: exit 1, a report.
        assert_eq!(out.code, 1, "{}", out.stderr);
        serde_json::from_str(out.stdout.trim()).unwrap_or_else(|_| panic!("{}", out.stdout))
    };
    let first = report(&s.run(&["import", fixture]));
    for (slug, student) in first["students"].as_object().unwrap() {
        assert_eq!(student["refused"], 0, "{slug}: {first}");
    }
    assert_eq!(first["class_reminders"]["refused"], 0, "{first}");
    assert_eq!(first["students"]["stu-a"]["created"], 11, "{first}");
    assert_eq!(first["parse"].as_array().unwrap().len(), 7, "{first}");

    let before = s.run(&["show", "student", "stu-a"]).stdout;
    let second = report(&s.run(&["import", fixture]));
    let students = second["students"].as_object().unwrap();
    assert_eq!(students.len(), 5, "{second}");
    for (slug, student) in students {
        assert_eq!(student["created"], 0, "{slug}: {second}");
        assert_eq!(student["refused"], 0, "{slug}: {second}");
        assert!(student["already_applied"].as_u64().unwrap() > 0, "{slug}");
    }
    assert_eq!(
        second["class_reminders"],
        json!({"created": 0, "already_applied": 2, "refused": 0})
    );
    // No object's revision moved.
    assert_eq!(s.run(&["show", "student", "stu-a"]).stdout, before);
    let roster = s.run(&["roster"]).stdout;
    assert!(
        roster.contains("stu-a\tclass_slot=Slot One\tmemory_as_of=2040-01-05\n"),
        "{roster}"
    );
    assert!(
        roster.contains("stu-d\tclass_slot=Slot Three\tmemory_as_of=-\n"),
        "{roster}"
    );
    let brief = s.run(&["brief", "stu-a"]).stdout;
    assert!(brief.contains("book_no=1001 course_key=CK-1B"), "{brief}");
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names, built at or after e1-serve-mcp-roles"]
fn a_work_role_reads_no_memory_on_the_second_core() {
    let s = Scratch::new();
    let form = s.file("form.md", "Invented form\n");
    let writes: [Vec<&str>; 7] = [
        vec![
            "student",
            "stu-a",
            "--name",
            "Invented Student",
            "--status",
            "active",
        ],
        vec![
            "bind",
            "stu-a",
            "1234",
            "--label",
            "Invented Book 2-1",
            "--provenance",
            "planned",
        ],
        vec![
            "observed",
            "stu-a",
            "dailytest",
            "2040-01-02",
            "--at",
            "2040-01-02T09:00:00Z",
            "--summary",
            "invented summary",
        ],
        vec![
            "note",
            "stu-a",
            "2040-01-02",
            "--provenance",
            "teacher_confirmed",
            "--text",
            "invented note",
        ],
        vec![
            "remind",
            "open",
            "r-1",
            "--text",
            "invented reminder",
            "--student",
            "stu-a",
            "--provenance",
            "planned",
        ],
        vec![
            "counsel",
            "prepare",
            "stu-a",
            "2040-01-05",
            "--purpose",
            "invented purpose",
            "--form",
            &form,
        ],
        vec![
            "inquiry",
            "log",
            "stu-a",
            "2040-01-05",
            "--channel",
            "call",
            "--asker",
            "parent",
            "--topic",
            "schedule",
            "--summary",
            "invented ask",
        ],
    ];
    for write in &writes {
        assert_eq!(s.run(write).outcome(), "applied", "{write:?}");
    }
    let ask = |command: &str, request: &Value, role: Option<&str>| -> Value {
        let mut process = Command::new(&s.engine);
        process.arg("--store").arg(&s.store).arg(command);
        match role {
            Some(role) => process.env("ONT_ROLE", role),
            None => process.env_remove("ONT_ROLE"),
        };
        let mut child = process
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        {
            use std::io::Write;
            let mut stdin = child.stdin.take().unwrap();
            stdin.write_all(request.to_string().as_bytes()).unwrap();
        }
        let out = child.wait_with_output().unwrap();
        serde_json::from_slice(&out.stdout).unwrap()
    };
    for ty in [
        "student",
        "textbook_binding",
        "observation",
        "lesson_note",
        "reminder",
        "counseling",
        "inquiry",
    ] {
        let request = json!({"object_type": ty});
        for role in [Some("lead"), None] {
            let answer = ask("search", &request, role);
            assert_eq!(answer["status"], "refused", "{ty} {role:?}: {answer}");
            assert_eq!(answer["code"], "unavailable", "{ty} {role:?}: {answer}");
        }
        let answer = ask("search", &request, Some("academy"));
        assert_eq!(answer["status"], "ok", "{ty}: {answer}");
        assert_eq!(
            answer["result"]["objects"].as_array().map(Vec::len),
            Some(1),
            "{ty}: {answer}"
        );
    }
    let answer = ask(
        "describe",
        &json!({"domain": "academy_memory"}),
        Some("lead"),
    );
    assert_eq!(answer["code"], "unknown_domain", "{answer}");
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names"]
fn an_inquiry_through_every_subcommand() {
    let s = Scratch::new();
    assert_eq!(
        s.run(&[
            "student",
            "stu-a",
            "--name",
            "Invented Student",
            "--status",
            "active",
        ])
        .outcome(),
        "applied"
    );
    let form = s.file("form.md", "Invented form\n");
    assert_eq!(
        s.run(&[
            "counsel",
            "prepare",
            "stu-a",
            "2040-01-05",
            "--purpose",
            "invented purpose",
            "--form",
            &form,
        ])
        .outcome(),
        "applied"
    );

    let log_one = [
        "inquiry",
        "log",
        "stu-a",
        "2040-01-05",
        "--channel",
        "call",
        "--asker",
        "parent",
        "--topic",
        "schedule",
        "--summary",
        "move Thursday class earlier",
        "--lesson-date",
        "2040-01-06",
        "--counseling",
        "2040-01-05",
    ];
    assert_eq!(
        s.run(&log_one).json(),
        json!({"action": "log_inquiry", "key": "stu-a|2040-01-05|1", "outcome": "applied"})
    );
    assert_eq!(
        s.run(&log_one).json(),
        json!({"action": "log_inquiry", "key": "stu-a|2040-01-05|1", "outcome": "already_applied"})
    );

    let key = "stu-a|2040-01-05|1";
    assert_eq!(
        s.run(&["inquiry", "approval-request", key]).json(),
        json!({"action": "request_approval", "key": key, "outcome": "applied"})
    );
    assert_eq!(
        s.run(&["inquiry", "approval-request", key]).outcome(),
        "already_applied"
    );

    let approve = [
        "inquiry",
        "approve",
        key,
        "--by",
        "vice_principal",
        "--provenance",
        "human_confirmed",
        "--channel",
        "in_person",
    ];
    assert_eq!(s.run(&approve).outcome(), "applied");
    assert_eq!(s.run(&approve).outcome(), "already_applied");

    let decide = [
        "inquiry",
        "decide",
        key,
        "accepted",
        "--by",
        "teacher",
        "--provenance",
        "human_confirmed",
        "--outcome",
        "agreed to earlier slot",
    ];
    assert_eq!(s.run(&decide).outcome(), "applied");
    assert_eq!(s.run(&decide).outcome(), "already_applied");

    let done = [
        "inquiry",
        "done",
        key,
        "--outcome",
        "moved slot and informed parent",
    ];
    assert_eq!(s.run(&done).outcome(), "applied");
    assert_eq!(s.run(&done).outcome(), "already_applied");

    let shown = s.run(&["show", "inquiry", key]);
    assert_eq!(shown.code, 0, "{}", shown.stderr);
    assert!(shown.stdout.contains("state: done\n"), "{}", shown.stdout);
    assert!(
        shown
            .stdout
            .contains("outcome: moved slot and informed parent\n"),
        "{}",
        shown.stdout
    );

    // Remind open with --kind, --lesson-date, --inquiry.
    assert_eq!(
        s.run(&[
            "remind",
            "open",
            "r-inq-1",
            "--text",
            "confirm Thursday arrival",
            "--student",
            "stu-a",
            "--provenance",
            "planned",
            "--kind",
            "follow_up",
            "--lesson-date",
            "2040-01-06",
            "--inquiry",
            key,
        ])
        .outcome(),
        "applied"
    );
    let rem = s.run(&["show", "reminder", "r-inq-1"]);
    assert!(rem.stdout.contains("kind: follow_up\n"), "{}", rem.stdout);
    assert!(
        rem.stdout.contains("lesson_date: 2040-01-06\n"),
        "{}",
        rem.stdout
    );
    assert!(
        rem.stdout.contains(&format!("inquiry: {key}\n")),
        "{}",
        rem.stdout
    );

    // Second inquiry declined directly from open.
    assert_eq!(
        s.run(&[
            "inquiry",
            "log",
            "stu-a",
            "2040-01-05",
            "--channel",
            "messenger",
            "--asker",
            "student",
            "--topic",
            "materials",
            "--summary",
            "skip workbook unit",
        ])
        .json(),
        json!({"action": "log_inquiry", "key": "stu-a|2040-01-05|2", "outcome": "applied"})
    );
    assert_eq!(
        s.run(&[
            "inquiry",
            "decide",
            "stu-a|2040-01-05|2",
            "declined",
            "--by",
            "teacher",
            "--provenance",
            "human_confirmed",
            "--outcome",
            "unit is required for next test",
        ])
        .outcome(),
        "applied"
    );

    let list = s.run(&["inquiry", "list", "--student", "stu-a"]);
    assert_eq!(list.code, 0, "{}", list.stderr);
    let lines: Vec<&str> = list.stdout.lines().collect();
    assert_eq!(lines.len(), 2, "{}", list.stdout);
    assert!(lines[0].starts_with("stu-a|2040-01-05|2 declined materials student:"));
    assert!(lines[1].starts_with("stu-a|2040-01-05|1 done schedule parent:"));

    let filtered = s.run(&["inquiry", "list", "--state", "done"]);
    assert_eq!(filtered.stdout.lines().count(), 1);
    assert!(filtered.stdout.contains("stu-a|2040-01-05|1"));

    // PII guard refuses phone and stored name.
    assert_eq!(
        s.run(&[
            "inquiry",
            "log",
            "stu-a",
            "2040-01-05",
            "--channel",
            "call",
            "--asker",
            "parent",
            "--topic",
            "other",
            "--summary",
            "call 010-0000-0000",
        ])
        .code_of_error(),
        "pii_in_text"
    );
    assert_eq!(
        s.run(&[
            "inquiry",
            "log",
            "stu-a",
            "2040-01-05",
            "--channel",
            "call",
            "--asker",
            "parent",
            "--topic",
            "other",
            "--summary",
            "Invented Student asked for break",
        ])
        .code_of_error(),
        "pii_in_text"
    );
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names"]
fn inquiry_refusals_carry_the_engines_code() {
    let s = Scratch::new();
    // Missing student.
    let out = s.run(&[
        "inquiry",
        "log",
        "stu-none",
        "2040-01-05",
        "--channel",
        "call",
        "--asker",
        "parent",
        "--topic",
        "schedule",
        "--summary",
        "move class",
    ]);
    assert_eq!(out.code_of_error(), "submission_criteria");
    assert!(out.stderr.contains("student_missing"), "{}", out.stderr);

    assert_eq!(
        s.run(&[
            "student",
            "stu-a",
            "--name",
            "Invented Student",
            "--status",
            "active",
        ])
        .outcome(),
        "applied"
    );
    // Missing counseling.
    let out = s.run(&[
        "inquiry",
        "log",
        "stu-a",
        "2040-01-05",
        "--channel",
        "call",
        "--asker",
        "parent",
        "--topic",
        "schedule",
        "--summary",
        "move class",
        "--counseling",
        "2040-01-05",
    ]);
    assert_eq!(out.code_of_error(), "submission_criteria");
    assert!(out.stderr.contains("counseling_missing"), "{}", out.stderr);

    // Log a real inquiry.
    assert_eq!(
        s.run(&[
            "inquiry",
            "log",
            "stu-a",
            "2040-01-05",
            "--channel",
            "call",
            "--asker",
            "parent",
            "--topic",
            "schedule",
            "--summary",
            "move class",
        ])
        .outcome(),
        "applied"
    );
    let key = "stu-a|2040-01-05|1";

    // approve before approval-request -> inquiry_not_pending.
    let out = s.run(&[
        "inquiry",
        "approve",
        key,
        "--by",
        "vice_principal",
        "--provenance",
        "human_confirmed",
        "--channel",
        "call",
    ]);
    assert_eq!(out.code_of_error(), "submission_criteria");
    assert!(out.stderr.contains("inquiry_not_pending"), "{}", out.stderr);

    // done before accepted -> inquiry_not_accepted.
    let out = s.run(&["inquiry", "done", key, "--outcome", "done early"]);
    assert_eq!(out.code_of_error(), "submission_criteria");
    assert!(
        out.stderr.contains("inquiry_not_accepted"),
        "{}",
        out.stderr
    );

    // Move to pending_approval.
    assert_eq!(
        s.run(&["inquiry", "approval-request", key]).outcome(),
        "applied"
    );

    // approve with unconfirmed -> approver_unconfirmed.
    let out = s.run(&[
        "inquiry",
        "approve",
        key,
        "--by",
        "vice_principal",
        "--provenance",
        "unconfirmed",
        "--channel",
        "call",
    ]);
    assert_eq!(out.code_of_error(), "submission_criteria");
    assert!(
        out.stderr.contains("approver_unconfirmed"),
        "{}",
        out.stderr
    );

    // decide accepted while pending_approval without approval -> approval_missing.
    let out = s.run(&[
        "inquiry",
        "decide",
        key,
        "accepted",
        "--by",
        "teacher",
        "--provenance",
        "human_confirmed",
    ]);
    assert_eq!(out.code_of_error(), "submission_criteria");
    assert!(out.stderr.contains("approval_missing"), "{}", out.stderr);

    // decide with unconfirmed -> decider_unconfirmed.
    let out = s.run(&[
        "inquiry",
        "decide",
        key,
        "declined",
        "--by",
        "teacher",
        "--provenance",
        "unconfirmed",
    ]);
    assert_eq!(out.code_of_error(), "submission_criteria");
    assert!(out.stderr.contains("decider_unconfirmed"), "{}", out.stderr);

    // decide with invalid decision value -> decision_invalid.
    let out = s.run(&[
        "inquiry",
        "decide",
        key,
        "open",
        "--by",
        "teacher",
        "--provenance",
        "human_confirmed",
    ]);
    assert_eq!(out.code_of_error(), "submission_criteria");
    assert!(out.stderr.contains("decision_invalid"), "{}", out.stderr);

    // remind open with missing inquiry -> inquiry_missing.
    let out = s.run(&[
        "remind",
        "open",
        "r-bad-inq",
        "--text",
        "follow up",
        "--provenance",
        "planned",
        "--inquiry",
        "stu-a|2040-01-05|99",
    ]);
    assert_eq!(out.code_of_error(), "submission_criteria");
    assert!(out.stderr.contains("inquiry_missing"), "{}", out.stderr);
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names"]
fn a_taken_inquiry_key_takes_the_next_counter() {
    let s = Scratch::new();
    assert_eq!(
        s.run(&[
            "student",
            "stu-a",
            "--name",
            "Invented Student",
            "--status",
            "active",
        ])
        .outcome(),
        "applied"
    );
    for i in 1..=10 {
        let out = s.run(&[
            "inquiry",
            "log",
            "stu-a",
            "2040-01-05",
            "--channel",
            "call",
            "--asker",
            "parent",
            "--topic",
            "schedule",
            "--summary",
            &format!("ask number {i}"),
        ]);
        assert_eq!(
            out.json(),
            json!({
                "action": "log_inquiry",
                "key": format!("stu-a|2040-01-05|{i}"),
                "outcome": "applied"
            })
        );
    }
    // Verify numeric descending order: |10 comes before |9 and |2.
    let list = s.run(&["inquiry", "list", "--student", "stu-a"]);
    assert_eq!(list.code, 0, "{}", list.stderr);
    let lines: Vec<&str> = list.stdout.lines().collect();
    assert_eq!(lines.len(), 10);
    assert!(lines[0].starts_with("stu-a|2040-01-05|10 "), "{}", lines[0]);
    assert!(lines[1].starts_with("stu-a|2040-01-05|9 "), "{}", lines[1]);
    assert!(lines[9].starts_with("stu-a|2040-01-05|1 "), "{}", lines[9]);
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names"]
fn brief_lists_open_inquiries() {
    let s = Scratch::new();
    assert_eq!(
        s.run(&[
            "student",
            "stu-a",
            "--name",
            "Invented Student",
            "--status",
            "active",
        ])
        .outcome(),
        "applied"
    );
    // 1: open, 2: pending_approval, 3: accepted, 4: declined, 5: done.
    for (i, summary) in [
        (1, "stays open"),
        (2, "waits approval"),
        (3, "accepted ask"),
        (4, "declined ask"),
        (5, "done ask"),
    ] {
        assert_eq!(
            s.run(&[
                "inquiry",
                "log",
                "stu-a",
                "2040-01-05",
                "--channel",
                "call",
                "--asker",
                "parent",
                "--topic",
                "schedule",
                "--summary",
                summary,
            ])
            .json()["key"],
            format!("stu-a|2040-01-05|{i}")
        );
    }
    assert_eq!(
        s.run(&["inquiry", "approval-request", "stu-a|2040-01-05|2"])
            .outcome(),
        "applied"
    );
    assert_eq!(
        s.run(&[
            "inquiry",
            "decide",
            "stu-a|2040-01-05|3",
            "accepted",
            "--by",
            "teacher",
            "--provenance",
            "human_confirmed",
        ])
        .outcome(),
        "applied"
    );
    assert_eq!(
        s.run(&[
            "inquiry",
            "decide",
            "stu-a|2040-01-05|4",
            "declined",
            "--by",
            "teacher",
            "--provenance",
            "human_confirmed",
        ])
        .outcome(),
        "applied"
    );
    assert_eq!(
        s.run(&[
            "inquiry",
            "decide",
            "stu-a|2040-01-05|5",
            "accepted",
            "--by",
            "teacher",
            "--provenance",
            "human_confirmed",
        ])
        .outcome(),
        "applied"
    );
    assert_eq!(
        s.run(&[
            "inquiry",
            "done",
            "stu-a|2040-01-05|5",
            "--outcome",
            "finished",
        ])
        .outcome(),
        "applied"
    );

    let out = s.run(&["brief", "stu-a"]);
    assert_eq!(out.code, 0, "{}", out.stderr);
    let parts: Vec<&str> = out.stdout.split("\n\n").collect();
    assert_eq!(parts.len(), 8, "{}", out.stdout);
    let section = parts[7];
    assert!(section.starts_with("## inquiries (open)\n"), "{section}");
    let lines: Vec<&str> = section.lines().skip(1).collect();
    assert_eq!(
        lines,
        vec![
            "- 2040-01-05|3 accepted schedule parent: accepted ask",
            "- 2040-01-05|2 pending_approval schedule parent: waits approval",
            "- 2040-01-05|1 open schedule parent: stays open",
        ]
    );
    assert!(!section.contains("declined ask"));
    assert!(!section.contains("done ask"));

    // Version 3 store: brief leaves out the section and exits 0; new verbs answer engine refusal.
    let v3_schema = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../edu-academy-ontology/tests/fixtures/academy-memory-v3.schema.json");
    let v3 = Scratch::with_schema(&v3_schema);
    assert_eq!(
        v3.run(&[
            "student",
            "stu-v3",
            "--name",
            "Invented V3",
            "--status",
            "active",
        ])
        .outcome(),
        "applied"
    );
    let out = v3.run(&["brief", "stu-v3"]);
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(
        out.stdout.lines().filter(|l| l.starts_with("## ")).count(),
        6
    );
    assert!(!out.stdout.contains("## inquiries"));
    assert_eq!(v3.run(&["inquiry", "list"]).code_of_error(), "unavailable");
    assert_eq!(v3.run(&["scan"]).code_of_error(), "unavailable");
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names"]
fn scan_reports_phone_forms_without_their_text() {
    let s = Scratch::new();
    assert_eq!(
        s.run(&[
            "student",
            "stu-a",
            "--name",
            "Invented Student",
            "--status",
            "active",
        ])
        .outcome(),
        "applied"
    );
    // Clean store -> exit 0, hits 0.
    let clean = s.run(&["scan"]);
    assert_eq!(clean.code, 0, "{}", clean.stderr);
    assert_eq!(clean.json(), json!({"scanned": 0, "hits": 0, "keys": []}));

    // Write a synthetic phone form into an inquiry directly through `ont action apply`,
    // since the CLI refuses it.
    let ns = json!({"instance": "vps://palantirkc", "account": "root"});
    let answer = s.ont(
        &["action", "apply"],
        &json!({
            "action_type": "log_inquiry",
            "request_id": "test-direct-inq-1",
            "parameters": {
                "inquiry": {"object_type": "inquiry", "namespace": ns, "native_key": "stu-a|2040-01-05|1"},
                "student": {"object_type": "student", "namespace": ns, "native_key": "stu-a"},
                "received_on": "2040-01-05",
                "channel": "call",
                "asker_role": "parent",
                "topic": "schedule",
                "summary": "call back 010-0000-0000"
            }
        }),
    );
    assert_eq!(answer["status"], "ok", "{answer}");

    // Kinded reminder with phone form -> scanned and reported.
    assert_eq!(
        s.run(&[
            "remind",
            "open",
            "r-kinded",
            "--text",
            "callback +82 10-0000-0000",
            "--student",
            "stu-a",
            "--provenance",
            "planned",
            "--kind",
            "parent_notice",
        ])
        .outcome(),
        "applied"
    );
    // Unkinded reminder with phone form -> not scanned.
    assert_eq!(
        s.run(&[
            "remind",
            "open",
            "r-plain",
            "--text",
            "legacy 010-0000-0000",
            "--student",
            "stu-a",
            "--provenance",
            "planned",
        ])
        .outcome(),
        "applied"
    );

    let out = s.run(&["scan"]);
    assert_eq!(out.code, 1, "{}", out.stderr);
    let report: Value = serde_json::from_str(out.stdout.trim()).unwrap();
    assert_eq!(
        report,
        json!({
            "scanned": 2,
            "hits": 2,
            "keys": ["r-kinded", "stu-a|2040-01-05|1"]
        })
    );
    assert!(!out.stdout.contains("010-0000-0000"));
    assert!(!out.stdout.contains("+82"));

    // Readers redact phone forms in inquiry summary/outcome.
    let list = s.run(&["inquiry", "list"]);
    assert!(list.stdout.contains("[redacted]"), "{}", list.stdout);
    assert!(!list.stdout.contains("010-0000-0000"));
    let brief = s.run(&["brief", "stu-a"]);
    assert!(
        brief.stdout.contains("call back [redacted]"),
        "{}",
        brief.stdout
    );
    let show = s.run(&["show", "inquiry", "stu-a|2040-01-05|1"]);
    assert!(
        show.stdout.contains("summary: call back [redacted]\n"),
        "{}",
        show.stdout
    );
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names"]
fn an_apply_names_the_session_of_the_environment() {
    let s = Scratch::new();
    assert_eq!(
        s.run_with_session(
            "sess-invented:42",
            &[
                "student",
                "stu-a",
                "--name",
                "Invented Student",
                "--status",
                "active",
            ],
        )
        .outcome(),
        "applied"
    );
    assert_eq!(
        s.run_with_session(
            "sess-invented:42",
            &[
                "inquiry",
                "log",
                "stu-a",
                "2040-01-05",
                "--channel",
                "call",
                "--asker",
                "parent",
                "--topic",
                "schedule",
                "--summary",
                "move class",
            ],
        )
        .outcome(),
        "applied"
    );
    assert_eq!(
        s.run_with_session("bad session!", &["surface", "stu-a", "--text", "facts"])
            .outcome(),
        "applied"
    );

    let log = s.ont(&["log"], &json!({"domain": "academy_memory"}));
    assert_eq!(log["status"], "ok", "{log}");
    let rows = log["result"]["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 3, "{log}");
    let find_row = |action: &str| {
        rows.iter()
            .find(|r| r["action_type"] == action)
            .unwrap_or_else(|| panic!("missing {action} in {log}"))
    };
    assert_eq!(
        find_row("register_student")["actor"]["session"],
        "sess-invented:42"
    );
    assert_eq!(find_row("register_student")["actor"]["role"], "academy");
    assert_eq!(
        find_row("log_inquiry")["actor"]["session"],
        "sess-invented:42"
    );
    assert_eq!(find_row("log_inquiry")["actor"]["role"], "academy");
    assert!(
        find_row("set_surface")["actor"]["session"].is_null(),
        "{}",
        find_row("set_surface")
    );
}

// ---------------------------------------------------------------- grade

const REQ_A: &str = "act-rq-00000000000000000000000000000001";
const REQ_B: &str = "act-rq-00000000000000000000000000000002";
const READ_AT: &str = "2040-01-02T08:00:00Z";
const SAID_AT: &str = "2040-01-03T04:05:06Z";
const BASIS: &str = "teacher_graded_written_answers";

fn grade_student(s: &Scratch) {
    assert_eq!(
        s.run(&[
            "student",
            "stu-a",
            "--name",
            "Invented Student",
            "--status",
            "active"
        ])
        .outcome(),
        "applied"
    );
}

/// The rows of `sql_student_grades` for `stu-a`.
fn grade_rows(s: &Scratch) -> Vec<Value> {
    let answer = s.ont(
        &["fn", "sql_student_grades"],
        &json!({"parameters": {"student": "stu-a"}}),
    );
    answer["answer"]
        .as_array()
        .unwrap_or_else(|| panic!("{answer}"))
        .clone()
}

fn grade_answer(testing_no: &str, outcome: &str, applied: &[&str]) -> Value {
    json!({"action": "grade", "key": format!("stu-a|11|{testing_no}"), "outcome": outcome,
           "applied": applied})
}

fn grade_final(s: &Scratch, score: &str, request: &str, said: &str) -> Out {
    s.run(&[
        "grade",
        "stu-a",
        "11",
        "9000001",
        "--written",
        "--final-score",
        score,
        "--basis",
        BASIS,
        "--provenance",
        "teacher_confirmed",
        "--request",
        request,
        "--said-at",
        said,
    ])
}

const WITHDRAW: [&str; 8] = [
    "grade",
    "stu-a",
    "11",
    "9000001",
    "--withdraw",
    "--provenance",
    "teacher_confirmed",
    "--request",
];

fn grade_withdraw(s: &Scratch, request: &str) -> Out {
    let mut args = WITHDRAW.to_vec();
    args.push(request);
    s.run(&args)
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names"]
fn grade_writes_and_keeps_the_final_score() {
    let s = Scratch::new();
    // A version 4 store refuses the function; this one is version 5.
    grade_student(&s);
    assert_eq!(
        s.run_with_session(
            "sess-invented:7",
            &[
                "grade",
                "stu-a",
                "11",
                "9000001",
                "--server-score",
                "62",
                "--observed-at",
                READ_AT,
                "--label",
                "Invented Test",
                "--taken",
                "2040-01-02",
            ],
        )
        .json(),
        grade_answer("9000001", "applied", &["open_grade", "record_server_score"])
    );
    // The written mark: the test waits for the teacher's grading.
    let out = s.run(&[
        "grade",
        "stu-a",
        "11",
        "9000001",
        "--written",
        "--provenance",
        "teacher_confirmed",
        "--request",
        REQ_A,
        "--said-at",
        SAID_AT,
    ]);
    assert_eq!(
        out.json(),
        grade_answer("9000001", "applied", &["mark_written_items"])
    );
    let rows = grade_rows(&s);
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0]["grade_state"], "written_pending");
    assert_eq!(rows[0]["score_of_record"], "");
    assert_eq!(rows[0]["server_score"], "62");
    assert_eq!(rows[0]["test_label"], "Invented Test");

    // The teacher's final score, repeating --written: the mark is not
    // repeated and the final score is stored.
    let out = grade_final(&s, "46", REQ_A, SAID_AT);
    assert_eq!(
        out.json(),
        grade_answer("9000001", "applied", &["record_final_score"])
    );
    let rows = grade_rows(&s);
    assert_eq!(rows[0]["grade_state"], "final");
    assert_eq!(rows[0]["score_of_record"], "46");
    assert_eq!(rows[0]["server_score"], "62");
    assert_eq!(rows[0]["basis"], BASIS);
    assert_eq!(rows[0]["final_request"], REQ_A);
    // The same words again, and the mark again under a new request, change nothing.
    assert_eq!(
        grade_final(&s, "46", REQ_A, SAID_AT).json(),
        grade_answer("9000001", "already_applied", &[])
    );
    let out = s.run(&[
        "grade",
        "stu-a",
        "11",
        "9000001",
        "--written",
        "--provenance",
        "teacher_confirmed",
        "--request",
        REQ_B,
        "--said-at",
        "2040-01-04T00:00:00Z",
    ]);
    assert_eq!(out.json(), grade_answer("9000001", "already_applied", &[]));

    // A server re-read keeps the teacher's final score.
    let out = s.run(&[
        "grade",
        "stu-a",
        "11",
        "9000001",
        "--server-score",
        "57",
        "--observed-at",
        "2040-01-05T08:00:00Z",
    ]);
    assert_eq!(
        out.json(),
        grade_answer("9000001", "applied", &["record_server_score"])
    );
    let rows = grade_rows(&s);
    assert_eq!(rows[0]["score_of_record"], "46");
    assert_eq!(rows[0]["server_score"], "57");

    // A correction, and the correction back to the first value: each applies.
    assert_eq!(
        grade_final(&s, "70", REQ_B, "2040-01-06T00:00:00Z").json(),
        grade_answer("9000001", "applied", &["record_final_score"])
    );
    assert_eq!(grade_rows(&s)[0]["score_of_record"], "70");
    assert_eq!(
        grade_final(&s, "46", REQ_A, SAID_AT).json(),
        grade_answer("9000001", "applied", &["record_final_score"])
    );
    assert_eq!(grade_rows(&s)[0]["score_of_record"], "46");

    // A negative score reaches the engine, which refuses it; nothing changes.
    let out = s.run(&[
        "grade",
        "stu-a",
        "11",
        "9000002",
        "--server-score",
        "-1",
        "--observed-at",
        READ_AT,
    ]);
    assert_eq!(out.code_of_error(), "submission_criteria");
    assert!(out.stderr.contains("score_negative"), "{}", out.stderr);
    assert_eq!(grade_rows(&s).len(), 1);
    // A student the store does not hold.
    let out = s.run(&[
        "grade",
        "stu-x",
        "11",
        "9000001",
        "--server-score",
        "1",
        "--observed-at",
        READ_AT,
    ]);
    assert_eq!(out.code_of_error(), "submission_criteria");
    assert!(out.stderr.contains("student_missing"), "{}", out.stderr);

    // The first call's session rides on its batch's actions.
    let log = s.ont(&["log"], &json!({"domain": "academy_memory"}));
    assert_eq!(log["status"], "ok", "{log}");
    let rows = log["result"]["rows"].as_array().unwrap();
    let open = rows
        .iter()
        .find(|r| r["action_type"] == "open_grade")
        .unwrap_or_else(|| panic!("{log}"));
    assert_eq!(open["actor"]["session"], "sess-invented:7");
    let marks = rows
        .iter()
        .filter(|r| r["action_type"] == "record_final_score")
        .count();
    assert_eq!(marks, 3, "{log}");
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names"]
fn grade_withdraw_removes_a_wrong_grade() {
    let s = Scratch::new();
    grade_student(&s);
    let write = |testing_no: &str, score: &str| {
        s.run(&[
            "grade",
            "stu-a",
            "11",
            testing_no,
            "--server-score",
            score,
            "--observed-at",
            READ_AT,
        ])
    };
    assert_eq!(
        write("9000001", "91").json(),
        grade_answer("9000001", "applied", &["open_grade", "record_server_score"])
    );
    assert_eq!(write("9000002", "50").outcome(), "applied");
    assert_eq!(grade_rows(&s).len(), 2);

    // Alone: the word is required.
    let out = s.run(&["grade", "stu-a", "11", "9000001", "--withdraw"]);
    assert_eq!(out.code_of_error(), "usage");
    assert_eq!(grade_rows(&s).len(), 2);
    let out = grade_withdraw(&s, REQ_A);
    assert_eq!(
        out.json(),
        grade_answer("9000001", "applied", &["withdraw_grade"])
    );
    let rows = grade_rows(&s);
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0]["testing_no"], "9000002");
    // Withdrawing again, and a grade that never existed, apply nothing.
    assert_eq!(
        grade_withdraw(&s, REQ_A).json(),
        grade_answer("9000001", "already_applied", &[])
    );
    let mut never = WITHDRAW.to_vec();
    never[3] = "9000009";
    never.push(REQ_A);
    assert_eq!(
        s.run(&never).json(),
        grade_answer("9000009", "already_applied", &[])
    );
    // The action log keeps what the grade held.
    let log = s.ont(&["log"], &json!({"domain": "academy_memory"}));
    let rows = log["result"]["rows"].as_array().unwrap();
    for action in ["open_grade", "record_server_score", "withdraw_grade"] {
        assert!(rows.iter().any(|r| r["action_type"] == action), "{action}");
    }
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names"]
fn grade_after_a_withdrawal_writes_again() {
    let s = Scratch::new();
    grade_student(&s);
    let first = grade_final(&s, "78", REQ_A, SAID_AT);
    assert_eq!(first.code, 0, "{}", first.stderr);
    assert_eq!(
        first.json(),
        grade_answer(
            "9000001",
            "applied",
            &["open_grade", "mark_written_items", "record_final_score"]
        )
    );
    assert_eq!(grade_withdraw(&s, REQ_B).outcome(), "applied");
    assert!(grade_rows(&s).is_empty());
    // The same words after the withdrawal: a new batch id, so it is applied
    // and not replayed as the first batch.
    let again = grade_final(&s, "78", REQ_A, SAID_AT);
    assert_eq!(again.code, 0, "{}", again.stderr);
    assert_eq!(
        again.json(),
        grade_answer(
            "9000001",
            "applied",
            &["open_grade", "mark_written_items", "record_final_score"]
        )
    );
    let rows = grade_rows(&s);
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0]["score_of_record"], "78");
    assert_eq!(rows[0]["grade_state"], "final");
    // Withdrawn and written again: held now.
    assert_eq!(
        grade_final(&s, "78", REQ_A, SAID_AT).json(),
        grade_answer("9000001", "already_applied", &[])
    );
}

// ---------------------------------------------------------------- grade reads

/// The server side of one test attempt of `stu-a`, with its label and date.
fn grade_server(s: &Scratch, testing_no: &str, score: &str, label: &str, taken: &str) {
    assert_eq!(
        s.run(&[
            "grade",
            "stu-a",
            "11",
            testing_no,
            "--server-score",
            score,
            "--observed-at",
            READ_AT,
            "--label",
            label,
            "--taken",
            taken,
        ])
        .outcome(),
        "applied"
    );
}

/// The written (서술형) mark of an attempt, on the teacher's word.
fn grade_written(s: &Scratch, testing_no: &str, request: &str) {
    assert_eq!(
        s.run(&[
            "grade",
            "stu-a",
            "11",
            testing_no,
            "--written",
            "--provenance",
            "teacher_confirmed",
            "--request",
            request,
            "--said-at",
            SAID_AT,
        ])
        .outcome(),
        "applied"
    );
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names"]
fn brief_prints_the_score_of_record() {
    let s = Scratch::new();
    grade_student(&s);
    // Before any grade the section says none, after the notes.
    let out = s.run(&["brief", "stu-a"]);
    assert_eq!(out.code, 0, "{}", out.stderr);
    let parts: Vec<&str> = out.stdout.split("\n\n").collect();
    assert_eq!(parts.len(), 8, "{}", out.stdout);
    assert_eq!(parts[4], "## grades (6 first)\nnone");
    assert!(parts[3].starts_with("## notes (3 newest)\n"));

    // Final 67 against the server's 83; a written test still waiting; a
    // test the server scored alone.
    grade_server(&s, "9000001", "83", "Invented Test", "2040-11-27");
    assert_eq!(
        grade_final(&s, "67", REQ_A, SAID_AT).outcome(),
        "applied"
    );
    grade_server(&s, "9000002", "70", "Second Invented Test", "2040-11-20");
    grade_written(&s, "9000002", REQ_B);
    grade_server(&s, "9000003", "55", "Third Invented Test", "2040-11-10");
    let out = s.run(&["brief", "stu-a"]);
    assert_eq!(out.code, 0, "{}", out.stderr);
    let parts: Vec<&str> = out.stdout.split("\n\n").collect();
    assert_eq!(parts.len(), 8, "{}", out.stdout);
    assert_eq!(
        parts[4],
        "## grades (6 first)\n\
         - 11/9000002 서술형 채점 대기 | server 70 reference | 2040-11-20: Second Invented Test\n\
         - 11/9000001 final 67 teacher_confirmed | server 83 reference | 2040-11-27: Invented Test\n\
         - 11/9000003 server 55 | 2040-11-10: Third Invented Test"
    );

    // A server re-read keeps the teacher's final score in the line.
    assert_eq!(
        s.run(&[
            "grade",
            "stu-a",
            "11",
            "9000001",
            "--server-score",
            "85",
            "--observed-at",
            "2040-01-04T08:00:00Z",
        ])
        .outcome(),
        "applied"
    );
    let brief = s.run(&["brief", "stu-a"]).stdout;
    assert!(
        brief.contains(
            "- 11/9000001 final 67 teacher_confirmed | server 85 reference | 2040-11-27: Invented Test\n"
        ),
        "{brief}"
    );
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names"]
fn due_names_written_grading() {
    let s = Scratch::new();
    grade_student(&s);
    let due = |s: &Scratch| s.run(&["due", "stu-a", "2040-01-02"]).json();
    assert_eq!(due(&s)["written_grading"], json!([]));

    grade_server(&s, "9000001", "83", "Invented Test", "2040-11-27");
    assert_eq!(
        grade_final(&s, "67", REQ_A, SAID_AT).outcome(),
        "applied"
    );
    grade_server(&s, "9000002", "70", "Second Invented Test", "2040-11-20");
    grade_server(&s, "9000003", "55", "Third Invented Test", "2040-11-10");
    // Final and server-only grades are not waiting.
    assert_eq!(due(&s)["written_grading"], json!([]));

    grade_written(&s, "9000002", REQ_B);
    // A grade with only the written mark: label, date and score are "".
    assert_eq!(
        s.run(&[
            "grade",
            "stu-a",
            "11",
            "9000004",
            "--written",
            "--provenance",
            "teacher_confirmed",
            "--request",
            REQ_B,
            "--said-at",
            SAID_AT,
        ])
        .json(),
        grade_answer("9000004", "applied", &["open_grade", "mark_written_items"])
    );
    let answer = due(&s);
    assert_eq!(
        answer["written_grading"],
        json!([
            {"ass_no": "11", "testing_no": "9000002", "test_label": "Second Invented Test",
             "taken_date": "2040-11-20", "server_score": "70"},
            {"ass_no": "11", "testing_no": "9000004", "test_label": "",
             "taken_date": "", "server_score": ""}
        ])
    );
    // The other members stay as they were.
    assert_eq!(answer["student"], "stu-a");
    assert_eq!(answer["due"].as_array().unwrap().len(), 5);
    assert_eq!(answer["bindings"], json!([]));

    // The teacher's final score takes the test out of the list.
    assert_eq!(
        s.run(&[
            "grade",
            "stu-a",
            "11",
            "9000002",
            "--final-score",
            "58",
            "--basis",
            BASIS,
            "--provenance",
            "teacher_confirmed",
            "--request",
            REQ_B,
            "--said-at",
            SAID_AT,
        ])
        .outcome(),
        "applied"
    );
    let waiting: Vec<Value> = due(&s)["written_grading"].as_array().unwrap().clone();
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0]["testing_no"], "9000004");
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names"]
fn brief_leaves_out_grades_on_v4() {
    let v4_schema = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../edu-academy-ontology/tests/fixtures/academy-memory-v4.schema.json");
    let v4 = Scratch::with_schema(&v4_schema);
    assert_eq!(
        v4.run(&[
            "student",
            "stu-v4",
            "--name",
            "Invented V4",
            "--status",
            "active",
        ])
        .outcome(),
        "applied"
    );
    let out = v4.run(&["brief", "stu-v4"]);
    assert_eq!(out.code, 0, "{}", out.stderr);
    let headings: Vec<&str> = out
        .stdout
        .lines()
        .filter(|l| l.starts_with("## "))
        .collect();
    assert_eq!(
        headings,
        [
            "## student",
            "## bindings (active)",
            "## observations (12 newest)",
            "## notes (3 newest)",
            "## reminders (open)",
            "## counselings (2 newest)",
            "## inquiries (open)",
        ]
    );
    assert!(!out.stdout.contains("grades"), "{}", out.stdout);
    let due = v4.run(&["due", "stu-v4", "2040-01-02"]);
    assert_eq!(due.code, 0, "{}", due.stderr);
    let answer = due.json();
    let members: Vec<&str> = answer
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert!(!members.contains(&"written_grading"), "{members:?}");
    assert_eq!(members.len(), 6, "{members:?}");
    // `grades` is refused as the engine refuses the function.
    assert_eq!(
        v4.run(&["grades", "stu-v4"]).code_of_error(),
        "unknown_function"
    );
}

#[test]
#[ignore = "needs the engine EDU_ONT_BIN names"]
fn grades_lists_every_row() {
    let s = Scratch::new();
    grade_student(&s);
    // A student with no grade prints nothing and exits 0.
    let out = s.run(&["grades", "stu-a"]);
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(out.stdout, "");
    // A student the store does not hold.
    assert_eq!(
        s.run(&["grades", "stu-none"]).code_of_error(),
        "student_missing"
    );
    assert_eq!(s.run(&["grades", "Bad Slug"]).code_of_error(), "invalid_input");
    assert_eq!(s.run(&["grades"]).code_of_error(), "usage");

    // Eight grades: more than a brief prints.
    for n in 1..=8 {
        grade_server(
            &s,
            &format!("90000{n:02}"),
            &format!("{}", 50 + n),
            &format!("Invented Test {n}"),
            &format!("2040-03-{n:02}"),
        );
    }
    assert_eq!(
        grade_final(&s, "67", REQ_A, SAID_AT).outcome(),
        "applied"
    );
    grade_written(&s, "9000003", REQ_B);
    let out = s.run(&["grades", "stu-a"]);
    assert_eq!(out.code, 0, "{}", out.stderr);
    let lines: Vec<Value> = out
        .stdout
        .lines()
        .map(|l| serde_json::from_str(l).unwrap_or_else(|_| panic!("{l}")))
        .collect();
    // Every row of the function, in its order, each with every column.
    assert_eq!(lines, grade_rows(&s));
    assert_eq!(lines.len(), 8);
    assert_eq!(lines[0]["grade_state"], "written_pending");
    assert_eq!(lines[0]["testing_no"], "9000003");
    assert!(lines[0]["written_at"].as_str().unwrap().ends_with('Z'));
    assert!(lines.iter().all(|l| l.as_object().unwrap().len() == 14));
    let final_row = lines.iter().find(|l| l["testing_no"] == "9000001").unwrap();
    assert_eq!(final_row["score_of_record"], "67");
    assert_eq!(final_row["server_score"], "51");
    // The brief prints six of the eight and counts the rest.
    let brief = s.run(&["brief", "stu-a"]).stdout;
    let parts: Vec<&str> = brief.split("\n\n").collect();
    assert_eq!(parts[4].lines().count(), 8, "{}", parts[4]);
    assert!(parts[4].ends_with("(+2 more)"), "{}", parts[4]);
}
