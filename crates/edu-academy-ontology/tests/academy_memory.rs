//! The schema `academy_memory` checked, installed and applied by the pinned
//! `ont-sql` engine on disposable directory stores: invented students and texts
//! only. A `roles.json` inside each store directory lists `uid:0` and the owner
//! of the store directory with the role `academy`, which the schema's one grant
//! needs.
use edu_academy_ontology::ACADEMY_MEMORY_SCHEMA;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    cell::Cell,
    fs,
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
};

static NEXT: AtomicU64 = AtomicU64::new(0);
const NOW: u64 = 2_000_000_000;

fn namespace() -> Value {
    json!({"instance":"vps://palantirkc","account":"root"})
}
fn id(ty: &str, key: &str) -> Value {
    json!({"object_type":ty,"namespace":namespace(),"native_key":key})
}
fn student(slug: &str) -> Value {
    id("student", slug)
}
fn utc(minute: u32) -> String {
    format!("2040-01-01T{:02}:{:02}:00Z", minute / 60, minute % 60)
}

struct Env {
    root: PathBuf,
    rid: Cell<u64>,
}
impl Env {
    fn new() -> Self {
        let parent = PathBuf::from(
            std::env::var("S10_TEST_ROOT").expect("explicit synthetic root required"),
        );
        let root = parent.join(format!(
            "academy-memory-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        let store = root.join("store");
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&store)
            .unwrap();
        let owner = fs::metadata(&store).unwrap().uid();
        let mut principals = serde_json::Map::new();
        for uid in [0, owner] {
            principals.insert(format!("uid:{uid}"), json!(["academy", "lead"]));
        }
        let roles = store.join("roles.json");
        fs::write(&roles, json!({"principals": principals}).to_string()).unwrap();
        fs::set_permissions(&roles, fs::Permissions::from_mode(0o644)).unwrap();
        let env = Self {
            root,
            rid: Cell::new(0),
        };
        let file = env.root.join("academy-memory.schema.json");
        fs::write(&file, ACADEMY_MEMORY_SCHEMA).unwrap();
        let file = file.display().to_string();
        let (code, ans) = env.run(&["schema", "check", &file], b"");
        assert_eq!(code, 0, "{ans}");
        assert_eq!(ans["clean"], json!(true), "{ans}");
        assert_eq!(ans["violations"], json!([]), "{ans}");
        let (code, ans) = env.run(&["schema", "install", &file], b"");
        assert_eq!(code, 0, "{ans}");
        assert_eq!(
            ans["result"]["pin"],
            json!({"domain":"academy_memory","version":5,"sha256":format!("{:x}", Sha256::digest(ACADEMY_MEMORY_SCHEMA.as_bytes()))}),
            "{ans}"
        );
        env
    }
    fn store(&self) -> PathBuf {
        self.root.join("store")
    }
    fn context(&self, role: Option<&str>) -> ont::Context {
        let mut ctx = ont::Context::new(self.store(), NOW);
        ctx.role = role.map(str::to_string);
        ctx
    }
    fn run(&self, args: &[&str], stdin: &[u8]) -> (i32, Value) {
        let mut all: Vec<String> = vec![
            "--store".into(),
            self.store().display().to_string(),
            "--now".into(),
            NOW.to_string(),
        ];
        all.extend(args.iter().map(|s| (*s).to_string()));
        let out = ont::run(&all, stdin, 0, 0);
        assert_eq!(out.stderr, "");
        (out.code, serde_json::from_str(out.stdout.trim()).unwrap())
    }
    /// An action applied with the role `academy`, which the schema's grant needs.
    fn apply(&self, action: &str, parameters: Value) -> Value {
        self.apply_as(action, parameters, Some("academy"))
    }
    /// An action applied with the role given in the body's member `role`, which
    /// overrides an inherited `ONT_ROLE`; with `None` the body claims no role.
    fn apply_as(&self, action: &str, parameters: Value, role: Option<&str>) -> Value {
        let n = self.rid.get() + 1;
        self.rid.set(n);
        let mut body = json!({"action_type":action,"parameters":parameters,"request_id":format!("memory-{n}")});
        if let Some(role) = role {
            body["role"] = json!(role);
        }
        self.run(
            &["action", "apply", "--client", "edu-academy"],
            body.to_string().as_bytes(),
        )
        .1
    }
    fn applied(&self, action: &str, parameters: Value) {
        let ans = self.apply(action, parameters);
        assert_eq!(ans["result"]["outcome"], "applied", "{action}: {ans}");
    }
    fn refused(&self, action: &str, parameters: Value, code: &str, failed: &[&str]) {
        let ans = self.apply(action, parameters);
        assert_eq!(ans["status"], "refused", "{action}: {ans}");
        assert_eq!(ans["code"], code, "{action}: {ans}");
        if !failed.is_empty() {
            assert_eq!(ans["failed"], json!(failed), "{action}: {ans}");
        }
    }
    /// The rows of a view after its two header lines.
    fn rows(&self, view: &str, args: Value) -> Vec<String> {
        let req = ont::render::RenderRequest::parse(
            json!({"op":"render","view":view,"args":args})
                .to_string()
                .as_bytes(),
        )
        .unwrap();
        let ans = ont::render::render(&self.context(Some("academy")), &req).unwrap();
        let result = match ans {
            ont::Answer::Enveloped { result, .. } | ont::Answer::Plain(result) => result,
            ont::Answer::Failed { result, .. } => panic!("render {view} failed: {result}"),
        };
        let md = result["markdown"].as_str().unwrap();
        let rows: Vec<String> = md
            .lines()
            .filter(|l| l.starts_with('|') && !l.starts_with("| (+"))
            .skip(2)
            .map(str::to_string)
            .collect();
        assert_eq!(
            result["rows"].as_u64().unwrap() as usize,
            rows.len(),
            "{md}"
        );
        rows
    }
    fn register(&self, slug: &str, status: &str) {
        self.applied(
            "register_student",
            json!({"student":student(slug),"slug":slug,"name":format!("Invented {slug}"),"status":status,"student_id":"77001","class_slot":"Mon 16","updated_at":utc(1)}),
        );
    }
    fn search_objects(&self, ty: &str) -> Vec<Value> {
        let req =
            ont::search::SearchRequest::parse(json!({"object_type":ty}).to_string().as_bytes())
                .unwrap();
        let ans = ont::search::search(&self.context(Some("academy")), &req).unwrap();
        let result = match ans {
            ont::Answer::Enveloped { result, .. } | ont::Answer::Plain(result) => result,
            ont::Answer::Failed { result, .. } => panic!("search {ty} failed: {result}"),
        };
        result["objects"].as_array().unwrap().clone()
    }
    fn fields(&self, ty: &str, key: &str) -> Value {
        let raw = self
            .search_objects(ty)
            .into_iter()
            .find(|o| o["id"]["native_key"] == key)
            .unwrap_or_else(|| panic!("missing {ty} {key}"))["head"]["fields"]
            .clone();
        let map = raw
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v["value"].clone()))
            .collect();
        Value::Object(map)
    }
}
impl Drop for Env {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.root).unwrap();
    }
}

#[test]
fn file_declares_the_interface() {
    let s: Value = serde_json::from_str(ACADEMY_MEMORY_SCHEMA).unwrap();
    assert_eq!(s["format"], "ontology-schema/v1");
    assert_eq!(s["domain"], "academy_memory");
    assert_eq!(s["version"], 5);
    assert_eq!(s["namespace"], namespace());
    assert_eq!(s["scope_keys"], json!([]));
    assert_eq!(s["sources"], json!({}));
    let read: Value = serde_json::from_str(edu_academy_ontology::ACADEMY_READ_SCHEMA).unwrap();
    for shared in ["iso_date", "key_digits"] {
        assert_eq!(s["value_types"][shared], read["value_types"][shared]);
    }
    let names = |v: &Value| -> Vec<String> { v.as_object().unwrap().keys().cloned().collect() };
    let mut types = vec![
        "student",
        "textbook_binding",
        "observation",
        "lesson_note",
        "reminder",
        "counseling",
        "inquiry",
        "assessment_grade",
    ];
    types.sort();
    assert_eq!(names(&s["object_types"]), types);
    let mut actions = vec![
        "register_student",
        "set_surface",
        "bind_textbook",
        "retire_binding",
        "record_observation",
        "write_lesson_note",
        "open_reminder",
        "close_reminder",
        "prepare_counseling",
        "record_counseling",
        "close_counseling",
        "close_lesson_day",
        "log_inquiry",
        "request_approval",
        "record_approval",
        "decide_inquiry",
        "complete_inquiry",
        "open_grade",
        "record_server_score",
        "mark_written_items",
        "record_final_score",
        "withdraw_grade",
    ];
    actions.sort();
    assert_eq!(names(&s["action_types"]), actions);
    let mut views = vec![
        "student_card",
        "student_bindings",
        "student_observations",
        "student_notes",
        "student_reminders",
        "student_counselings",
        "roster",
        "open_reminders",
        "observations",
        "counselings",
    ];
    views.sort();
    assert_eq!(names(&s["views"]), views);
    let mut links = vec![
        "binding_student",
        "observation_student",
        "note_student",
        "reminder_student",
        "counseling_student",
        "inquiry_student",
        "reminder_inquiry",
        "grade_student",
    ];
    links.sort();
    assert_eq!(names(&s["link_types"]), links);
    let mut functions = vec![
        "sql_observation_coverage",
        "sql_roster_overview",
        "sql_student_brief",
        "sql_student_grades",
    ];
    functions.sort();
    assert_eq!(names(&s["functions"]), functions);
    for name in &functions {
        assert_eq!(s["functions"][name]["kind"], "sql", "{name}");
    }
    let mut sorted_types: Vec<Value> = types.iter().map(|t| json!(t)).collect();
    sorted_types.sort_by_key(|v| v.to_string());
    let grants = s["grants"].as_array().unwrap();
    assert_eq!(grants.len(), 1);
    let mut grant = grants[0].clone();
    for list in ["read", "derive", "actions", "functions"] {
        let mut v = grant[list].as_array().unwrap().clone();
        v.sort_by_key(|x| x.to_string());
        grant[list] = json!(v);
    }
    assert_eq!(
        grant,
        json!({"principal":"agent","scope":{},"role":"academy","read":sorted_types,"derive":sorted_types,"actions":actions,"functions":functions})
    );
    for (name, ty) in s["object_types"].as_object().unwrap() {
        for (prop, def) in ty["properties"].as_object().unwrap() {
            let bounded = def["max_bytes"].is_u64()
                || def["type"].get("ref").is_some()
                || def["type"].get("value_type").is_some()
                || def["type"] == "boolean"
                || def["type"] == "integer";
            assert!(bounded, "{name}.{prop} has no bound");
        }
    }
    let inquiry_props = s["object_types"]["inquiry"]["properties"]
        .as_object()
        .unwrap();
    for forbidden in [
        "name",
        "phone",
        "phone_number",
        "address",
        "message",
        "message_body",
    ] {
        assert!(
            !inquiry_props.contains_key(forbidden),
            "inquiry must not declare property {forbidden}"
        );
    }
    for text_prop in ["summary", "outcome"] {
        assert_eq!(inquiry_props[text_prop]["type"], "string", "{text_prop}");
        assert_eq!(inquiry_props[text_prop]["max_bytes"], 600, "{text_prop}");
    }
    // No action calls anything outside the store: SQL-only functions, no source.
    for (name, action) in s["action_types"].as_object().unwrap() {
        for rule in action["rules"].as_array().unwrap() {
            let kinds: Vec<&String> = rule.as_object().unwrap().keys().collect();
            assert!(
                kinds.iter().all(|k| [
                    "create_object",
                    "modify_object",
                    "create_or_modify_object",
                    "delete_object",
                    "set"
                ]
                .contains(&k.as_str())),
                "{name}: {kinds:?}"
            );
        }
    }
}

#[test]
fn an_action_needs_the_academy_role() {
    let env = Env::new();
    let parameters = json!({"student":student("stu-a"),"slug":"stu-a","status":"active"});
    // The role is claimed by the body member, which overrides an inherited
    // `ONT_ROLE`; a call claiming no role is the engine's own case.
    let ans = env.apply_as("register_student", parameters.clone(), Some("nobody"));
    assert_eq!(ans["status"], "refused", "{ans}");
    assert_eq!(ans["code"], "role_not_admitted", "{ans}");
    assert_eq!(ans["detail"], "role_not_listed", "{ans}");
    let ans = env.apply_as("register_student", parameters.clone(), Some("lead"));
    assert_eq!(ans["status"], "refused", "{ans}");
    assert_eq!(ans["code"], "not_granted", "{ans}");
    let ans = env.apply_as("register_student", parameters, Some("academy"));
    assert_eq!(ans["result"]["outcome"], "applied", "{ans}");
    // On ont-sql a read binds its role: without `academy` it answers `unavailable`.
    let req =
        ont::search::SearchRequest::parse(json!({"object_type":"student"}).to_string().as_bytes())
            .unwrap();
    for denied in [None, Some("lead")] {
        let err = ont::search::search(&env.context(denied), &req).unwrap_err();
        match err {
            ont::Failure::Refused(r) => assert_eq!(r.code, "unavailable", "role={denied:?}: {r:?}"),
            other => panic!("expected refused unavailable for role={denied:?}, got {other:?}"),
        }
    }
    let ans = ont::search::search(&env.context(Some("academy")), &req).unwrap();
    let result = match ans {
        ont::Answer::Enveloped { result, .. } | ont::Answer::Plain(result) => result,
        ont::Answer::Failed { result, .. } => panic!("search failed: {result}"),
    };
    let objects = result["objects"].as_array().unwrap();
    assert_eq!(objects.len(), 1, "{result}");
    assert_eq!(objects[0]["id"]["native_key"], "stu-a", "{result}");
}

#[test]
fn refusals_name_their_criterion() {
    let env = Env::new();
    let ghost = student("invented-ghost");
    let binding = id("textbook_binding", "invented-ghost|12");
    let counseling = id("counseling", "invented-ghost|2040-01-05");
    let missing = "submission_criteria";
    for (action, parameters) in [
        ("set_surface", json!({"student":ghost,"surface":"s"})),
        (
            "bind_textbook",
            json!({"binding":binding,"student":ghost,"book_no":"12","status":"active"}),
        ),
        (
            "record_observation",
            json!({"observation":id("observation","o-1"),"student":ghost,"kind":"dailyrecord","lesson_date":"2040-01-02","observed_at":utc(2),"summary":"s"}),
        ),
        (
            "write_lesson_note",
            json!({"note":id("lesson_note","invented-ghost|2040-01-02"),"student":ghost,"lesson_date":"2040-01-02","text":"t","provenance":"local_state"}),
        ),
        (
            "open_reminder",
            json!({"reminder":id("reminder","r-1"),"student":ghost,"text":"t"}),
        ),
        (
            "prepare_counseling",
            json!({"counseling":counseling,"student":ghost,"date":"2040-01-05"}),
        ),
        (
            "close_lesson_day",
            json!({"student":ghost,"lesson_date":"2040-01-02","updated_at":utc(3)}),
        ),
    ] {
        env.refused(action, parameters, missing, &["student_missing"]);
    }
    env.refused(
        "retire_binding",
        json!({"student":ghost,"binding":binding}),
        missing,
        &["student_missing", "binding_missing"],
    );
    env.register("invented-a", "active");
    let a = student("invented-a");
    env.refused(
        "retire_binding",
        json!({"student":a,"binding":id("textbook_binding","invented-a|12")}),
        missing,
        &["binding_missing"],
    );
    env.refused(
        "close_reminder",
        json!({"reminder":id("reminder","r-none")}),
        missing,
        &["reminder_not_open"],
    );
    env.applied(
        "open_reminder",
        json!({"reminder":id("reminder","r-class"),"text":"Bring the class sheets","due":"2040-01-09"}),
    );
    env.applied(
        "close_reminder",
        json!({"reminder":id("reminder","r-class"),"updated_at":utc(4)}),
    );
    env.refused(
        "close_reminder",
        json!({"reminder":id("reminder","r-class")}),
        missing,
        &["reminder_not_open"],
    );
    for action in ["record_counseling", "close_counseling"] {
        let mut parameters = json!({"counseling":id("counseling","invented-a|2040-01-05")});
        if action == "record_counseling" {
            parameters["result"] = json!("r");
        }
        env.refused(action, parameters, missing, &["counseling_missing"]);
    }
    let prepared = json!({"counseling":id("counseling","invented-a|2040-01-05"),"student":a,"date":"2040-01-05","purpose":"p"});
    env.applied("prepare_counseling", prepared.clone());
    let ans = env.apply("prepare_counseling", prepared);
    assert_eq!(ans["status"], "refused", "{ans}");
    env.refused(
        "record_observation",
        json!({"observation":id("observation","o-2"),"student":a,"kind":"dailyrecord","lesson_date":"2040-01-02","observed_at":utc(5),"summary":"x".repeat(1501)}),
        "invalid_parameter",
        &[],
    );
    env.refused(
        "register_student",
        json!({"student":student("invented-b"),"slug":"invented-b","status":"graduated"}),
        "invalid_parameter",
        &[],
    );
}

#[test]
fn views_read_the_memory_newest_first() {
    let env = Env::new();
    env.register("invented-a", "active");
    env.register("invented-b", "onboarding");
    env.register("invented-c", "paused");
    let a = student("invented-a");
    env.applied(
        "set_surface",
        json!({"student":a,"surface":"Starts from the second unit."}),
    );
    env.applied(
        "close_lesson_day",
        json!({"student":a,"lesson_date":"2040-01-20","updated_at":utc(30)}),
    );
    let card = env.rows("student_card", json!({"student":"invented-a"}));
    assert_eq!(
        card,
        [
            "| invented-a | Invented invented-a | active | Mon 16 | 77001 | (missing) | (missing) | 2040-01-20 | 2040-01-01T00:30:00Z | Starts from the second unit. |"
        ]
    );
    assert_eq!(
        env.rows("roster", json!({})),
        [
            "| invented-a | Invented invented-a | active | Mon 16 | 2040-01-20 |",
            "| invented-b | Invented invented-b | onboarding | Mon 16 | (missing) |"
        ]
    );

    for (no, status) in [("12", "active"), ("13", "candidate"), ("14", "active")] {
        env.applied(
            "bind_textbook",
            json!({"binding":id("textbook_binding",&format!("invented-a|{no}")),"student":a,"book_no":no,"book_label":format!("Invented book {no}"),"status":status,"provenance":"server_observed","observed_at":utc(6)}),
        );
    }
    env.applied(
        "retire_binding",
        json!({"student":a,"binding":id("textbook_binding","invented-a|14")}),
    );
    let bindings = env.rows("student_bindings", json!({"student":"invented-a"}));
    assert_eq!(bindings.len(), 1, "{bindings:?}");
    assert!(
        bindings[0].starts_with("| invented-a\\|12 | 12 |") && bindings[0].contains("| active |"),
        "{bindings:?}"
    );

    for n in 0..13 {
        env.applied(
            "record_observation",
            json!({"observation":id("observation",&format!("o-{n}")),"student":a,"kind":"dailyrecord","lesson_date":"2040-01-02","observed_at":utc(100 + n),"tool":"invented_tool","record_id":format!("R{n}"),"summary":format!("Record {n}")}),
        );
    }
    let observations = env.rows("student_observations", json!({"student":"invented-a"}));
    assert_eq!(observations.len(), 12);
    assert!(
        observations[0].contains("| R12 | Record 12 |"),
        "{observations:?}"
    );
    assert!(
        observations[11].contains("| R1 | Record 1 |"),
        "{observations:?}"
    );
    let global_observations = env.rows("observations", json!({}));
    assert_eq!(global_observations.len(), 13);
    assert!(
        global_observations[0]
            .starts_with("| invented-a | 2040-01-02 | dailyrecord | invented_tool | Record 12 |"),
        "{global_observations:?}"
    );
    assert!(
        env.rows("student_observations", json!({"student":"invented-b"}))
            .is_empty()
    );

    for day in ["2040-01-02", "2040-01-09", "2040-01-16", "2040-01-23"] {
        env.applied(
            "write_lesson_note",
            json!({"note":id("lesson_note",&format!("invented-a|{day}")),"student":a,"lesson_date":day,"text":format!("Note of {day}"),"provenance":"teacher_confirmed","written_at":utc(40)}),
        );
    }
    let notes = env.rows("student_notes", json!({"student":"invented-a"}));
    assert_eq!(notes.len(), 3);
    assert!(notes[0].starts_with("| 2040-01-23 |"), "{notes:?}");
    assert!(notes[2].starts_with("| 2040-01-09 |"), "{notes:?}");

    for (key, who) in [("r-1", Some(&a)), ("r-2", Some(&a)), ("r-class", None)] {
        let mut parameters =
            json!({"reminder":id("reminder",key),"text":format!("Remember {key}")});
        if let Some(who) = who {
            parameters["student"] = who.clone();
        }
        env.applied("open_reminder", parameters);
    }
    env.applied(
        "close_reminder",
        json!({"reminder":id("reminder","r-2"),"updated_at":utc(50)}),
    );
    let reminders = env.rows("student_reminders", json!({"student":"invented-a"}));
    assert_eq!(reminders.len(), 1);
    assert!(
        reminders[0].starts_with("| r-1 | Remember r-1 |"),
        "{reminders:?}"
    );
    let open = env.rows("open_reminders", json!({}));
    assert_eq!(open.len(), 2, "{open:?}");
    assert!(open[0].starts_with("| r-1 | invented-a |"), "{open:?}");
    assert!(open[1].starts_with("| r-class | (missing) |"), "{open:?}");

    for date in ["2040-01-05", "2040-02-05", "2040-03-05"] {
        env.applied(
            "prepare_counseling",
            json!({"counseling":id("counseling",&format!("invented-a|{date}")),"student":a,"date":date,"purpose":"Invented purpose","form":"Invented form"}),
        );
    }
    let latest = id("counseling", "invented-a|2040-03-05");
    env.applied(
        "record_counseling",
        json!({"counseling":latest,"result":"Invented result"}),
    );
    let counselings = env.rows("student_counselings", json!({"student":"invented-a"}));
    assert_eq!(counselings.len(), 2);
    assert!(
        counselings[0].starts_with("| 2040-03-05 | held | Invented purpose |"),
        "{counselings:?}"
    );
    assert!(
        counselings[0].ends_with("| Invented result |"),
        "{counselings:?}"
    );
    assert!(
        counselings[1].starts_with("| 2040-02-05 | prepared |"),
        "{counselings:?}"
    );
    env.applied("close_counseling", json!({"counseling":latest}));
    let counselings = env.rows("student_counselings", json!({"student":"invented-a"}));
    assert!(
        counselings[0].starts_with("| 2040-03-05 | closed |"),
        "{counselings:?}"
    );
    let global_counselings = env.rows("counselings", json!({}));
    assert_eq!(global_counselings.len(), 3);
    assert!(
        global_counselings[0].starts_with(
            "| invented-a | 2040-03-05 | closed | Invented purpose | Invented result |"
        ),
        "{global_counselings:?}"
    );
}

#[test]
fn sql_functions_return_prefiltered_summaries() {
    let parent =
        PathBuf::from(std::env::var("S10_TEST_ROOT").expect("explicit synthetic root required"));
    let root = parent.join(format!(
        "academy-memory-sql-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::SeqCst)
    ));
    let sql_dir = root.join("sql");
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&sql_dir)
        .unwrap();
    let owner = fs::metadata(&sql_dir).unwrap().uid();
    let mut principals = serde_json::Map::new();
    for uid in [0, owner] {
        principals.insert(format!("uid:{uid}"), json!(["academy", "lead"]));
    }
    let roles = sql_dir.join("roles.json");
    fs::write(&roles, json!({"principals": principals}).to_string()).unwrap();
    fs::set_permissions(&roles, fs::Permissions::from_mode(0o644)).unwrap();

    let run_sql = |args: &[&str], stdin: &[u8]| -> (i32, Value) {
        let mut all: Vec<String> = vec![
            "--sql-store".into(),
            sql_dir.display().to_string(),
            "--now".into(),
            NOW.to_string(),
        ];
        all.extend(args.iter().map(|s| (*s).to_string()));
        let out = ont::run(&all, stdin, 0, 0);
        assert_eq!(out.stderr, "");
        (out.code, serde_json::from_str(out.stdout.trim()).unwrap())
    };

    let schema_file = root.join("academy-memory.schema.json");
    fs::write(&schema_file, ACADEMY_MEMORY_SCHEMA).unwrap();
    let (code, ans) = run_sql(
        &["schema", "install", &schema_file.display().to_string()],
        b"",
    );
    assert_eq!(code, 0, "{ans}");

    let rid = Cell::new(0u64);
    let apply = |action: &str, parameters: Value| {
        let n = rid.get() + 1;
        rid.set(n);
        let body = json!({
            "action_type": action,
            "parameters": parameters,
            "request_id": format!("sql-{n}"),
            "role": "academy",
        });
        let (c, a) = run_sql(
            &["action", "apply", "--client", "edu-academy"],
            body.to_string().as_bytes(),
        );
        assert_eq!(c, 0, "{action}: {a}");
        assert_eq!(a["result"]["outcome"], "applied", "{action}: {a}");
    };

    apply(
        "register_student",
        json!({"student":student("syn-alpha"),"slug":"syn-alpha","name":"Synthetic Alpha","status":"active","class_slot":"Mon 16","memory_as_of":"2040-01-10","updated_at":utc(1)}),
    );
    apply(
        "register_student",
        json!({"student":student("syn-beta"),"slug":"syn-beta","name":"Synthetic Beta","status":"onboarding","class_slot":"Tue 18","updated_at":utc(2)}),
    );
    apply(
        "bind_textbook",
        json!({"binding":id("textbook_binding","syn-alpha|101"),"student":student("syn-alpha"),"book_no":"101","status":"active"}),
    );
    apply(
        "bind_textbook",
        json!({"binding":id("textbook_binding","syn-alpha|102"),"student":student("syn-alpha"),"book_no":"102","status":"candidate"}),
    );
    apply(
        "open_reminder",
        json!({"reminder":id("reminder","rem-1"),"student":student("syn-alpha"),"text":"Check homework"}),
    );
    apply(
        "open_reminder",
        json!({"reminder":id("reminder","rem-2"),"student":student("syn-alpha"),"text":"Closed item"}),
    );
    apply("close_reminder", json!({"reminder":id("reminder","rem-2")}));
    apply(
        "write_lesson_note",
        json!({"note":id("lesson_note","syn-alpha|2040-01-12"),"student":student("syn-alpha"),"lesson_date":"2040-01-12","text":"Synthetic note","provenance":"teacher_confirmed"}),
    );
    apply(
        "record_observation",
        json!({"observation":id("observation","o-1"),"student":student("syn-alpha"),"kind":"section_results","lesson_date":"2040-01-10","observed_at":utc(10),"tool":"academy_textbook_section_results","summary":"Unit 1"}),
    );
    apply(
        "record_observation",
        json!({"observation":id("observation","o-2"),"student":student("syn-alpha"),"kind":"section_results","lesson_date":"2040-01-11","observed_at":utc(11),"tool":"academy_textbook_section_results_get","summary":"Unit 2"}),
    );
    apply(
        "record_observation",
        json!({"observation":id("observation","o-3"),"student":student("syn-alpha"),"kind":"dailytest","lesson_date":"2040-01-11","observed_at":utc(12),"tool":"academy_dailytest_history_get","summary":"Dailytest"}),
    );
    apply(
        "record_observation",
        json!({"observation":id("observation","o-4"),"student":student("syn-beta"),"kind":"dailyrecord","lesson_date":"2040-01-11","observed_at":utc(13),"tool":"academy_dailyrecord_get","summary":"Dailyrecord"}),
    );

    let call_fn = |name: &str, parameters: Value| -> Value {
        let mut ctx = ont::Context::new(sql_dir.clone(), NOW);
        ctx.role = Some("academy".into());
        let body = json!({"domain": "academy_memory", "parameters": parameters});
        let req = ont::function::FnRequest::parse_stdin(name, body.to_string().as_bytes()).unwrap();
        let ans = ont::function::call_sql(&ctx, &req, &sql_dir)
            .unwrap_or_else(|e| panic!("{name}: {e:?}"));
        match ans {
            ont::Answer::Plain(v) => v["answer"].clone(),
            ont::Answer::Enveloped { result, .. } => result["answer"].clone(),
            ont::Answer::Failed { result, .. } => panic!("{name} failed: {result}"),
        }
    };

    assert_eq!(
        call_fn("sql_roster_overview", json!({})),
        json!([
            {"slug":"syn-beta","name":"Synthetic Beta","status":"onboarding","class_slot":"Tue 18","memory_as_of":"","active_bindings":0,"open_reminders":0,"observations_count":1},
            {"slug":"syn-alpha","name":"Synthetic Alpha","status":"active","class_slot":"Mon 16","memory_as_of":"2040-01-10","active_bindings":1,"open_reminders":1,"observations_count":3}
        ])
    );
    assert_eq!(
        call_fn("sql_student_brief", json!({"student":"syn-alpha"})),
        json!([
            {"slug":"syn-alpha","name":"Synthetic Alpha","status":"active","class_slot":"Mon 16","memory_as_of":"2040-01-10","active_bindings":1,"open_reminders":1,"open_inquiries":0,"notes_count":1,"observations_count":3,"latest_lesson_date":"2040-01-12"}
        ])
    );
    assert_eq!(
        call_fn("sql_student_brief", json!({"student":"syn-missing"})),
        json!([])
    );
    assert_eq!(
        call_fn("sql_observation_coverage", json!({})),
        json!([
            {"kind":"section_results","normalized_tool":"academy_textbook_results_get","obs_count":2},
            {"kind":"dailyrecord","normalized_tool":"academy_dailyrecord_get","obs_count":1},
            {"kind":"dailytest","normalized_tool":"academy_assessment_results_get","obs_count":1}
        ])
    );

    fs::remove_dir_all(&root).unwrap();
}

const ACADEMY_MEMORY_V3_SCHEMA: &str = include_str!("fixtures/academy-memory-v3.schema.json");
const ACADEMY_MEMORY_V4_SCHEMA: &str = include_str!("fixtures/academy-memory-v4.schema.json");

#[test]
fn an_inquiry_goes_through_its_states() {
    let env = Env::new();
    env.register("invented-a", "active");
    let a = student("invented-a");
    let counseling = id("counseling", "invented-a|2040-01-05");
    env.applied(
        "prepare_counseling",
        json!({"counseling":counseling,"student":a,"date":"2040-01-05","purpose":"Invented purpose"}),
    );

    // Path 1: open -> pending_approval -> record_approval -> accepted -> done.
    let q1_key = "invented-a|2040-01-06|1";
    let q1 = id("inquiry", q1_key);
    env.applied(
        "log_inquiry",
        json!({
            "inquiry": q1,
            "student": a,
            "received_on": "2040-01-06",
            "channel": "phone_message",
            "asker_role": "parent",
            "topic": "schedule",
            "lesson_date": "2040-01-08",
            "summary": "Parent asked to move next lesson slot.",
            "counseling": counseling,
            "updated_at": utc(10),
        }),
    );
    let obj = env.fields("inquiry", q1_key);
    assert_eq!(obj["state"], "open");
    assert_eq!(obj["counseling"], counseling);
    assert_eq!(obj["lesson_date"], "2040-01-08");

    env.applied(
        "request_approval",
        json!({"inquiry": q1, "updated_at": utc(11)}),
    );
    let obj = env.fields("inquiry", q1_key);
    assert_eq!(obj["state"], "pending_approval");
    assert_eq!(obj["approval_needed"], true);

    env.applied(
        "record_approval",
        json!({
            "inquiry": q1,
            "approved_role": "vice_principal",
            "approved_provenance": "human_confirmed",
            "approved_channel": "in_person",
            "approved_at": utc(12),
            "updated_at": utc(12),
        }),
    );
    let obj = env.fields("inquiry", q1_key);
    assert_eq!(obj["state"], "pending_approval");
    assert_eq!(obj["approved_role"], "vice_principal");
    assert_eq!(obj["approved_provenance"], "human_confirmed");
    assert_eq!(obj["approved_channel"], "in_person");
    assert_eq!(obj["approved_at"], utc(12));

    env.applied(
        "decide_inquiry",
        json!({
            "inquiry": q1,
            "decision": "accepted",
            "decided_role": "teacher",
            "decided_provenance": "human_confirmed",
            "decided_at": utc(13),
            "outcome": "Slot move approved for next week.",
            "updated_at": utc(13),
        }),
    );
    let obj = env.fields("inquiry", q1_key);
    assert_eq!(obj["state"], "accepted");
    assert_eq!(obj["decided_role"], "teacher");
    assert_eq!(obj["decided_provenance"], "human_confirmed");
    assert_eq!(obj["decided_at"], utc(13));
    assert_eq!(obj["outcome"], "Slot move approved for next week.");

    env.applied(
        "complete_inquiry",
        json!({
            "inquiry": q1,
            "outcome": "Lesson moved and schedule updated.",
            "resolved_on": "2040-01-08",
            "updated_at": utc(14),
        }),
    );
    let obj = env.fields("inquiry", q1_key);
    assert_eq!(obj["state"], "done");
    assert_eq!(obj["outcome"], "Lesson moved and schedule updated.");
    assert_eq!(obj["resolved_on"], "2040-01-08");

    // Path 2: direct open -> accepted -> done (no approval required).
    let q2_key = "invented-a|2040-01-06|2";
    let q2 = id("inquiry", q2_key);
    env.applied(
        "log_inquiry",
        json!({
            "inquiry": q2,
            "student": a,
            "received_on": "2040-01-06",
            "channel": "messenger",
            "asker_role": "student",
            "topic": "materials",
            "summary": "Student asked for extra practice pages.",
        }),
    );
    env.applied(
        "decide_inquiry",
        json!({
            "inquiry": q2,
            "decision": "accepted",
            "decided_role": "teacher",
            "decided_provenance": "self_reported",
            "decided_at": utc(20),
        }),
    );
    assert_eq!(env.fields("inquiry", q2_key)["state"], "accepted");
    env.applied(
        "complete_inquiry",
        json!({
            "inquiry": q2,
            "outcome": "Extra practice pages handed out.",
            "resolved_on": "2040-01-07",
        }),
    );
    assert_eq!(env.fields("inquiry", q2_key)["state"], "done");

    // Path 3: open -> declined.
    let q3_key = "invented-a|2040-01-06|3";
    let q3 = id("inquiry", q3_key);
    env.applied(
        "log_inquiry",
        json!({
            "inquiry": q3,
            "student": a,
            "received_on": "2040-01-06",
            "channel": "call",
            "asker_role": "parent",
            "topic": "assessment",
            "summary": "Parent asked to skip monthly test.",
        }),
    );
    env.applied(
        "decide_inquiry",
        json!({
            "inquiry": q3,
            "decision": "declined",
            "decided_role": "teacher",
            "decided_provenance": "human_confirmed",
            "decided_at": utc(21),
            "outcome": "Monthly test is required.",
        }),
    );
    let obj = env.fields("inquiry", q3_key);
    assert_eq!(obj["state"], "declined");
    assert_eq!(obj["outcome"], "Monthly test is required.");

    // Path 4: pending_approval -> declined without record_approval.
    let q4_key = "invented-a|2040-01-06|4";
    let q4 = id("inquiry", q4_key);
    env.applied(
        "log_inquiry",
        json!({
            "inquiry": q4,
            "student": a,
            "received_on": "2040-01-06",
            "channel": "other",
            "asker_role": "vice_principal",
            "topic": "other",
            "summary": "Special exception request.",
        }),
    );
    env.applied("request_approval", json!({"inquiry": q4}));
    env.applied(
        "decide_inquiry",
        json!({
            "inquiry": q4,
            "decision": "declined",
            "decided_role": "owner",
            "decided_provenance": "human_confirmed",
            "decided_at": utc(22),
            "outcome": "Declined without approval.",
        }),
    );
    assert_eq!(env.fields("inquiry", q4_key)["state"], "declined");
}

#[test]
fn an_inquiry_refuses_each_forbidden_order() {
    let env = Env::new();
    let ghost = student("invented-ghost");
    env.register("invented-a", "active");
    let a = student("invented-a");
    let missing_crit = "submission_criteria";

    // log_inquiry: student_missing, counseling_missing, revision_conflict.
    env.refused(
        "log_inquiry",
        json!({
            "inquiry": id("inquiry", "invented-ghost|2040-01-06|1"),
            "student": ghost,
            "received_on": "2040-01-06",
            "channel": "call",
            "asker_role": "parent",
            "topic": "schedule",
            "summary": "Ask for ghost student.",
        }),
        missing_crit,
        &["student_missing"],
    );
    env.refused(
        "log_inquiry",
        json!({
            "inquiry": id("inquiry", "invented-a|2040-01-06|bad-c"),
            "student": a,
            "received_on": "2040-01-06",
            "channel": "call",
            "asker_role": "parent",
            "topic": "schedule",
            "summary": "Ask referencing missing counseling.",
            "counseling": id("counseling", "invented-a|2040-01-99"),
        }),
        missing_crit,
        &["counseling_missing"],
    );

    let q_open = id("inquiry", "invented-a|2040-01-06|open");
    let log_open = json!({
        "inquiry": q_open,
        "student": a,
        "received_on": "2040-01-06",
        "channel": "messenger",
        "asker_role": "parent",
        "topic": "lesson_content",
        "summary": "Initial open inquiry.",
    });
    env.applied("log_inquiry", log_open.clone());
    env.refused("log_inquiry", log_open, "revision_conflict", &[]);

    // Prepare inquiries in each of the other 4 states.
    let q_pending = id("inquiry", "invented-a|2040-01-06|pending");
    env.applied(
        "log_inquiry",
        json!({
            "inquiry": q_pending,
            "student": a,
            "received_on": "2040-01-06",
            "channel": "messenger",
            "asker_role": "parent",
            "topic": "schedule",
            "summary": "Pending approval inquiry.",
        }),
    );
    env.applied("request_approval", json!({"inquiry": q_pending}));

    let q_accepted = id("inquiry", "invented-a|2040-01-06|accepted");
    env.applied(
        "log_inquiry",
        json!({
            "inquiry": q_accepted,
            "student": a,
            "received_on": "2040-01-06",
            "channel": "call",
            "asker_role": "student",
            "topic": "materials",
            "summary": "Accepted inquiry.",
        }),
    );
    env.applied(
        "decide_inquiry",
        json!({
            "inquiry": q_accepted,
            "decision": "accepted",
            "decided_role": "teacher",
            "decided_provenance": "human_confirmed",
            "decided_at": utc(30),
        }),
    );

    let q_declined = id("inquiry", "invented-a|2040-01-06|declined");
    env.applied(
        "log_inquiry",
        json!({
            "inquiry": q_declined,
            "student": a,
            "received_on": "2040-01-06",
            "channel": "call",
            "asker_role": "parent",
            "topic": "assessment",
            "summary": "Declined inquiry.",
        }),
    );
    env.applied(
        "decide_inquiry",
        json!({
            "inquiry": q_declined,
            "decision": "declined",
            "decided_role": "teacher",
            "decided_provenance": "human_confirmed",
            "decided_at": utc(31),
        }),
    );

    let q_done = id("inquiry", "invented-a|2040-01-06|done");
    env.applied(
        "log_inquiry",
        json!({
            "inquiry": q_done,
            "student": a,
            "received_on": "2040-01-06",
            "channel": "in_person",
            "asker_role": "parent",
            "topic": "other",
            "summary": "Completed inquiry.",
        }),
    );
    env.applied(
        "decide_inquiry",
        json!({
            "inquiry": q_done,
            "decision": "accepted",
            "decided_role": "teacher",
            "decided_provenance": "human_confirmed",
            "decided_at": utc(32),
        }),
    );
    env.applied(
        "complete_inquiry",
        json!({
            "inquiry": q_done,
            "outcome": "Done.",
            "resolved_on": "2040-01-07",
        }),
    );

    let q_none = id("inquiry", "invented-a|2040-01-06|none");

    // request_approval: inquiry_not_open for missing, pending, accepted, declined, done.
    for target in [&q_none, &q_pending, &q_accepted, &q_declined, &q_done] {
        env.refused(
            "request_approval",
            json!({"inquiry": target}),
            missing_crit,
            &["inquiry_not_open"],
        );
    }

    // record_approval: inquiry_not_pending for missing, open, accepted, declined, done;
    // approver_unconfirmed for provenance unconfirmed.
    for target in [&q_none, &q_open, &q_accepted, &q_declined, &q_done] {
        env.refused(
            "record_approval",
            json!({
                "inquiry": target,
                "approved_role": "vice_principal",
                "approved_provenance": "human_confirmed",
                "approved_channel": "in_person",
                "approved_at": utc(40),
            }),
            missing_crit,
            &["inquiry_not_pending"],
        );
    }
    env.refused(
        "record_approval",
        json!({
            "inquiry": q_pending,
            "approved_role": "vice_principal",
            "approved_provenance": "unconfirmed",
            "approved_channel": "in_person",
            "approved_at": utc(41),
        }),
        missing_crit,
        &["approver_unconfirmed"],
    );

    // decide_inquiry: inquiry_not_decidable, decision_invalid, decider_unconfirmed, approval_missing.
    env.refused(
        "decide_inquiry",
        json!({
            "inquiry": q_none,
            "decision": "declined",
            "decided_role": "teacher",
            "decided_provenance": "human_confirmed",
            "decided_at": utc(50),
        }),
        missing_crit,
        &["inquiry_not_decidable"],
    );
    for target in [&q_accepted, &q_declined, &q_done] {
        env.refused(
            "decide_inquiry",
            json!({
                "inquiry": target,
                "decision": "accepted",
                "decided_role": "teacher",
                "decided_provenance": "human_confirmed",
                "decided_at": utc(50),
            }),
            missing_crit,
            &["inquiry_not_decidable"],
        );
    }
    for bad_decision in ["open", "pending_approval", "done"] {
        env.refused(
            "decide_inquiry",
            json!({
                "inquiry": q_open,
                "decision": bad_decision,
                "decided_role": "teacher",
                "decided_provenance": "human_confirmed",
                "decided_at": utc(51),
            }),
            missing_crit,
            &["decision_invalid"],
        );
    }
    env.refused(
        "decide_inquiry",
        json!({
            "inquiry": q_open,
            "decision": "accepted",
            "decided_role": "teacher",
            "decided_provenance": "unconfirmed",
            "decided_at": utc(52),
        }),
        missing_crit,
        &["decider_unconfirmed"],
    );
    env.refused(
        "decide_inquiry",
        json!({
            "inquiry": q_pending,
            "decision": "accepted",
            "decided_role": "teacher",
            "decided_provenance": "human_confirmed",
            "decided_at": utc(53),
        }),
        missing_crit,
        &["approval_missing"],
    );

    // complete_inquiry: inquiry_not_accepted for missing, open, pending, declined, done.
    for target in [&q_none, &q_open, &q_pending, &q_declined, &q_done] {
        env.refused(
            "complete_inquiry",
            json!({
                "inquiry": target,
                "outcome": "Attempted completion.",
                "resolved_on": "2040-01-08",
            }),
            missing_crit,
            &["inquiry_not_accepted"],
        );
    }
}

#[test]
fn a_reminder_keeps_its_kind_when_reopened() {
    let env = Env::new();
    env.register("invented-a", "active");
    let a = student("invented-a");

    // Naming a nonexistent inquiry is refused with inquiry_missing.
    env.refused(
        "open_reminder",
        json!({
            "reminder": id("reminder", "rem-bad-q"),
            "student": a,
            "text": "Follow up on missing inquiry",
            "kind": "follow_up",
            "inquiry": id("inquiry", "invented-a|2040-01-06|missing"),
        }),
        "submission_criteria",
        &["inquiry_missing"],
    );

    // Create an inquiry and attach reminders of each valid kind.
    let q = id("inquiry", "invented-a|2040-01-06|1");
    env.applied(
        "log_inquiry",
        json!({
            "inquiry": q,
            "student": a,
            "received_on": "2040-01-06",
            "channel": "phone_message",
            "asker_role": "parent",
            "topic": "assessment",
            "summary": "Check quiz score discrepancy.",
        }),
    );

    for (idx, kind) in ["follow_up", "parent_notice", "grade_write", "discrepancy"]
        .iter()
        .enumerate()
    {
        let key = format!("rem-kind-{idx}");
        env.applied(
            "open_reminder",
            json!({
                "reminder": id("reminder", &key),
                "student": a,
                "text": format!("Reminder for {kind}"),
                "kind": kind,
                "lesson_date": "2040-01-06",
                "inquiry": q,
            }),
        );
        let r = env.fields("reminder", &key);
        assert_eq!(r["kind"], *kind);
        assert_eq!(r["lesson_date"], "2040-01-06");
        assert_eq!(r["inquiry"], q);
    }

    // Close and reopen leaving kind, lesson_date and inquiry out: all three are preserved.
    let rem = id("reminder", "rem-kind-0");
    env.applied(
        "close_reminder",
        json!({"reminder": rem, "updated_at": utc(60)}),
    );
    assert_eq!(env.fields("reminder", "rem-kind-0")["status"], "closed");

    env.applied(
        "open_reminder",
        json!({
            "reminder": rem,
            "text": "Reopened follow-up text",
            "updated_at": utc(61),
        }),
    );
    let reopened = env.fields("reminder", "rem-kind-0");
    assert_eq!(reopened["status"], "open");
    assert_eq!(reopened["text"], "Reopened follow-up text");
    assert_eq!(reopened["kind"], "follow_up");
    assert_eq!(reopened["lesson_date"], "2040-01-06");
    assert_eq!(reopened["inquiry"], q);
}

#[test]
fn the_brief_counts_open_inquiries() {
    let env = Env::new();
    env.register("syn-alpha", "active");
    env.register("syn-beta", "active");
    let alpha = student("syn-alpha");
    let beta = student("syn-beta");

    // 1. open (counted)
    env.applied(
        "log_inquiry",
        json!({
            "inquiry": id("inquiry", "syn-alpha|2040-01-06|1"),
            "student": alpha,
            "received_on": "2040-01-06",
            "channel": "call",
            "asker_role": "parent",
            "topic": "schedule",
            "summary": "Open inquiry.",
        }),
    );
    // 2. pending_approval (counted)
    let q_pending = id("inquiry", "syn-alpha|2040-01-06|2");
    env.applied(
        "log_inquiry",
        json!({
            "inquiry": q_pending,
            "student": alpha,
            "received_on": "2040-01-06",
            "channel": "call",
            "asker_role": "parent",
            "topic": "schedule",
            "summary": "Pending approval inquiry.",
        }),
    );
    env.applied("request_approval", json!({"inquiry": q_pending}));

    // 3. accepted (counted)
    let q_accepted = id("inquiry", "syn-alpha|2040-01-06|3");
    env.applied(
        "log_inquiry",
        json!({
            "inquiry": q_accepted,
            "student": alpha,
            "received_on": "2040-01-06",
            "channel": "messenger",
            "asker_role": "student",
            "topic": "materials",
            "summary": "Accepted inquiry.",
        }),
    );
    env.applied(
        "decide_inquiry",
        json!({
            "inquiry": q_accepted,
            "decision": "accepted",
            "decided_role": "teacher",
            "decided_provenance": "human_confirmed",
            "decided_at": utc(70),
        }),
    );

    // 4. declined (not counted)
    let q_declined = id("inquiry", "syn-alpha|2040-01-06|4");
    env.applied(
        "log_inquiry",
        json!({
            "inquiry": q_declined,
            "student": alpha,
            "received_on": "2040-01-06",
            "channel": "call",
            "asker_role": "parent",
            "topic": "assessment",
            "summary": "Declined inquiry.",
        }),
    );
    env.applied(
        "decide_inquiry",
        json!({
            "inquiry": q_declined,
            "decision": "declined",
            "decided_role": "teacher",
            "decided_provenance": "human_confirmed",
            "decided_at": utc(71),
        }),
    );

    // 5. done (not counted)
    let q_done = id("inquiry", "syn-alpha|2040-01-06|5");
    env.applied(
        "log_inquiry",
        json!({
            "inquiry": q_done,
            "student": alpha,
            "received_on": "2040-01-06",
            "channel": "in_person",
            "asker_role": "parent",
            "topic": "lesson_content",
            "summary": "Done inquiry.",
        }),
    );
    env.applied(
        "decide_inquiry",
        json!({
            "inquiry": q_done,
            "decision": "accepted",
            "decided_role": "teacher",
            "decided_provenance": "human_confirmed",
            "decided_at": utc(72),
        }),
    );
    env.applied(
        "complete_inquiry",
        json!({
            "inquiry": q_done,
            "outcome": "Handled.",
            "resolved_on": "2040-01-07",
        }),
    );

    // 6. Another student's open inquiry (not counted for syn-alpha)
    env.applied(
        "log_inquiry",
        json!({
            "inquiry": id("inquiry", "syn-beta|2040-01-06|1"),
            "student": beta,
            "received_on": "2040-01-06",
            "channel": "call",
            "asker_role": "parent",
            "topic": "other",
            "summary": "Beta open inquiry.",
        }),
    );

    let call_brief = |slug: &str| -> Value {
        let body = json!({"domain": "academy_memory", "parameters": {"student": slug}});
        let req =
            ont::function::FnRequest::parse_stdin("sql_student_brief", body.to_string().as_bytes())
                .unwrap();
        let ans = ont::function::call_sql(&env.context(Some("academy")), &req, &env.store())
            .unwrap_or_else(|e| panic!("sql_student_brief: {e:?}"));
        match ans {
            ont::Answer::Plain(v) => v["answer"].clone(),
            ont::Answer::Enveloped { result, .. } => result["answer"].clone(),
            ont::Answer::Failed { result, .. } => panic!("sql_student_brief failed: {result}"),
        }
    };

    let alpha_brief = call_brief("syn-alpha");
    assert_eq!(alpha_brief[0]["open_inquiries"], 3, "{alpha_brief}");
    let beta_brief = call_brief("syn-beta");
    assert_eq!(beta_brief[0]["open_inquiries"], 1, "{beta_brief}");
}

#[test]
fn a_restore_of_the_backup_returns_version_3() {
    let parent =
        PathBuf::from(std::env::var("S10_TEST_ROOT").expect("explicit synthetic root required"));
    let root = parent.join(format!(
        "academy-memory-rollback-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::SeqCst)
    ));
    let store = root.join("store");
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&store)
        .unwrap();
    let owner = fs::metadata(&store).unwrap().uid();
    let mut principals = serde_json::Map::new();
    for uid in [0, owner] {
        principals.insert(format!("uid:{uid}"), json!(["academy", "lead"]));
    }
    let roles = store.join("roles.json");
    fs::write(&roles, json!({"principals": principals}).to_string()).unwrap();
    fs::set_permissions(&roles, fs::Permissions::from_mode(0o644)).unwrap();

    let run = |args: &[&str], stdin: &[u8]| -> (i32, Value) {
        let mut all: Vec<String> = vec![
            "--store".into(),
            store.display().to_string(),
            "--now".into(),
            NOW.to_string(),
        ];
        all.extend(args.iter().map(|s| (*s).to_string()));
        let out = ont::run(&all, stdin, 0, 0);
        assert_eq!(out.stderr, "");
        (out.code, serde_json::from_str(out.stdout.trim()).unwrap())
    };

    let v3_file = root.join("academy-memory-v3.schema.json");
    fs::write(&v3_file, ACADEMY_MEMORY_V3_SCHEMA).unwrap();
    let v4_file = root.join("academy-memory-v4.schema.json");
    fs::write(&v4_file, ACADEMY_MEMORY_V4_SCHEMA).unwrap();

    // 1. Install version 3 and write objects.
    let (code, ans) = run(&["schema", "install", &v3_file.display().to_string()], b"");
    assert_eq!(code, 0, "{ans}");
    assert_eq!(ans["result"]["pin"]["version"], 3, "{ans}");

    let rid = Cell::new(0u64);
    let apply = |action: &str, parameters: Value| {
        let n = rid.get() + 1;
        rid.set(n);
        let body = json!({
            "action_type": action,
            "parameters": parameters,
            "request_id": format!("rb-{n}"),
            "role": "academy",
        });
        let (c, a) = run(
            &["action", "apply", "--client", "edu-academy"],
            body.to_string().as_bytes(),
        );
        assert_eq!(c, 0, "{action}: {a}");
        assert_eq!(a["result"]["outcome"], "applied", "{action}: {a}");
    };

    apply(
        "register_student",
        json!({"student":student("rb-stu"),"slug":"rb-stu","name":"Rollback Student","status":"active","updated_at":utc(1)}),
    );
    apply(
        "open_reminder",
        json!({"reminder":id("reminder","rb-rem"),"student":student("rb-stu"),"text":"Keep across backup","updated_at":utc(2)}),
    );

    let heads_snapshot = || -> Vec<(String, String, String)> {
        let mut ctx = ont::Context::new(store.clone(), NOW);
        ctx.role = Some("academy".into());
        let mut out = Vec::new();
        for ty in ["student", "reminder"] {
            let req = ont::search::SearchRequest::parse(
                json!({"object_type": ty}).to_string().as_bytes(),
            )
            .unwrap();
            let ans = ont::search::search(&ctx, &req).unwrap();
            let result = match ans {
                ont::Answer::Enveloped { result, .. } | ont::Answer::Plain(result) => result,
                ont::Answer::Failed { result, .. } => panic!("search {ty} failed: {result}"),
            };
            for obj in result["objects"].as_array().unwrap() {
                out.push((
                    ty.to_string(),
                    obj["id"]["native_key"].as_str().unwrap().to_string(),
                    obj["head"]["revision"].as_str().unwrap().to_string(),
                ));
            }
        }
        out.sort();
        out
    };

    let before_heads = heads_snapshot();
    assert_eq!(before_heads.len(), 2, "{before_heads:?}");

    // 2. Plan v4 against v3: additive, non-breaking, 0 heads affected.
    let (code, plan) = run(&["schema", "plan", &v4_file.display().to_string()], b"");
    assert_eq!(code, 0, "{plan}");
    assert_eq!(plan["breaking"], false, "{plan}");
    for change in plan["changes"].as_array().unwrap() {
        let kind = change["kind"].as_str().unwrap();
        assert!(
            kind == "added" || kind == "changed",
            "unexpected plan change kind {kind}: {change}"
        );
        if let Some(heads) = change.get("heads").and_then(|v| v.as_u64()) {
            assert_eq!(heads, 0, "expected 0 heads for {change}");
        }
    }

    // 3. Take timestamped backup via `ont backup` (not academy_memory-install.sqlite).
    let (code, bkp) = run(&["backup"], b"");
    assert_eq!(code, 0, "{bkp}");
    let backup_path = bkp["result"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .find_map(|f| {
            let p = f["path"].as_str()?;
            if p.contains("academy_memory-") && !p.ends_with("academy_memory-install.sqlite") {
                Some(PathBuf::from(p))
            } else {
                None
            }
        })
        .unwrap_or_else(|| panic!("no timestamped academy_memory backup in {bkp}"));
    assert!(
        backup_path.is_file(),
        "missing backup {}",
        backup_path.display()
    );

    // 4. Install version 4 and write one inquiry.
    let (code, inst4) = run(&["schema", "install", &v4_file.display().to_string()], b"");
    assert_eq!(code, 0, "{inst4}");
    assert_eq!(inst4["result"]["pin"]["version"], 4, "{inst4}");
    apply(
        "log_inquiry",
        json!({
            "inquiry": id("inquiry", "rb-stu|2040-01-06|1"),
            "student": student("rb-stu"),
            "received_on": "2040-01-06",
            "channel": "call",
            "asker_role": "parent",
            "topic": "schedule",
            "summary": "Written on v4 before rollback.",
        }),
    );

    let describe_version = || -> u64 {
        let mut ctx = ont::Context::new(store.clone(), NOW);
        ctx.role = Some("academy".into());
        let req = ont::describe::DescribeRequest::parse(b"{}").unwrap();
        let ans = ont::describe::describe(&ctx, &req).unwrap();
        let result = match ans {
            ont::Answer::Enveloped { result, .. } | ont::Answer::Plain(result) => result,
            ont::Answer::Failed { result, .. } => panic!("describe failed: {result}"),
        };
        result["domains"]
            .as_array()
            .unwrap_or_else(|| panic!("missing domains in {result}"))
            .iter()
            .find(|d| d["domain"] == "academy_memory")
            .unwrap_or_else(|| panic!("missing academy_memory in {result}"))["version"]
            .as_u64()
            .unwrap()
    };

    // Confirm describe reports version 4.
    assert_eq!(describe_version(), 4);

    // 5. Restore: replace domain file with timestamped backup and remove -wal and -shm.
    let domain_db = store.join("academy_memory.sqlite");
    assert!(domain_db.is_file(), "missing {}", domain_db.display());
    fs::copy(&backup_path, &domain_db).unwrap();
    for suffix in ["-wal", "-shm"] {
        let sidecar = store.join(format!("academy_memory.sqlite{suffix}"));
        if sidecar.exists() {
            fs::remove_file(&sidecar).unwrap();
        }
    }

    // 6. Reopen: describe reports version 3 and every head & revision matches pre-backup state.
    assert_eq!(describe_version(), 3);
    assert_eq!(heads_snapshot(), before_heads);

    // The v4-only inquiry type is no longer present.
    let mut ctx = ont::Context::new(store.clone(), NOW);
    ctx.role = Some("academy".into());
    let req =
        ont::search::SearchRequest::parse(json!({"object_type": "inquiry"}).to_string().as_bytes())
            .unwrap();
    assert!(ont::search::search(&ctx, &req).is_err());

    fs::remove_dir_all(&root).unwrap();
}

// ---- Teacher-final grades (version 5): specs/academy-memory/grade.md ----

const TEACHER_WORD: &str = "teacher_confirmed";
const REQ_WRITTEN: &str = "act-rq-00000000000000000000000000000001";
const REQ_FINAL: &str = "act-rq-00000000000000000000000000000002";
const REQ_FIX: &str = "act-rq-0123456789abcdef0123456789abcdef";

fn grade_id(slug: &str, ass_no: &str, testing_no: &str) -> Value {
    id("assessment_grade", &format!("{slug}|{ass_no}|{testing_no}"))
}

impl Env {
    fn open_grade(&self, slug: &str, ass_no: &str, testing_no: &str) -> Value {
        let grade = grade_id(slug, ass_no, testing_no);
        self.applied(
            "open_grade",
            json!({"grade":grade,"student":student(slug),"ass_no":ass_no,"testing_no":testing_no}),
        );
        grade
    }
    fn server_score(&self, grade: &Value, score: i64, minute: u32) {
        self.applied(
            "record_server_score",
            json!({"grade":grade,"server_score":score,"server_observed_at":utc(minute)}),
        );
    }
    fn written(&self, grade: &Value, minute: u32) {
        self.applied(
            "mark_written_items",
            json!({"grade":grade,"provenance":TEACHER_WORD,"written_request":REQ_WRITTEN,"written_at":utc(minute)}),
        );
    }
    fn final_score(&self, grade: &Value, score: i64, request: &str, minute: u32) {
        self.applied(
            "record_final_score",
            json!({"grade":grade,"final_score":score,"basis":"teacher_graded_written_answers","provenance":TEACHER_WORD,"final_request":request,"final_at":utc(minute)}),
        );
    }
    /// The rows of `sql_student_grades` for a slug, read with the role `academy`.
    fn grades(&self, slug: &str) -> Vec<Value> {
        let body = json!({"domain":"academy_memory","parameters":{"student":slug}});
        let req = ont::function::FnRequest::parse_stdin(
            "sql_student_grades",
            body.to_string().as_bytes(),
        )
        .unwrap();
        let ans = ont::function::call_sql(&self.context(Some("academy")), &req, &self.store())
            .unwrap_or_else(|e| panic!("sql_student_grades: {e:?}"));
        let answer = match ans {
            ont::Answer::Plain(v) => v["answer"].clone(),
            ont::Answer::Enveloped { result, .. } => result["answer"].clone(),
            ont::Answer::Failed { result, .. } => panic!("sql_student_grades failed: {result}"),
        };
        answer.as_array().unwrap().clone()
    }
    fn grade_exists(&self, key: &str) -> bool {
        self.search_objects("assessment_grade")
            .iter()
            .any(|o| o["id"]["native_key"] == key)
    }
    /// The parameters of every applied action of a type, oldest first, from `ont log`.
    fn logged(&self, action: &str) -> Vec<Value> {
        let req = ont::log::LogRequest::parse(
            json!({"action_type":action,"outcome":"applied","parameters":true,"limit":100})
                .to_string()
                .as_bytes(),
        )
        .unwrap();
        let ans = ont::log::log(&self.context(Some("academy")), &req).unwrap();
        let result = match ans {
            ont::Answer::Enveloped { result, .. } | ont::Answer::Plain(result) => result,
            ont::Answer::Failed { result, .. } => panic!("log {action} failed: {result}"),
        };
        let rows = result["rows"]
            .as_array()
            .unwrap_or_else(|| panic!("no rows in {result}"));
        assert_eq!(result["withheld"], 0, "{result}");
        let mut out: Vec<Value> = rows.iter().map(|r| r["parameters"].clone()).collect();
        out.reverse();
        out
    }
}

#[test]
fn grade_schema_declares_version_5() {
    let s: Value = serde_json::from_str(ACADEMY_MEMORY_SCHEMA).unwrap();
    let v4: Value = serde_json::from_str(ACADEMY_MEMORY_V4_SCHEMA).unwrap();
    assert_eq!(s["version"], 5);
    assert_eq!(v4["version"], 4);

    // R1: every version 4 member is kept as it was; version 5 only adds.
    for section in [
        "object_types",
        "action_types",
        "views",
        "functions",
        "link_types",
    ] {
        for (name, def) in v4[section].as_object().unwrap() {
            assert_eq!(s[section][name], *def, "{section}.{name} changed");
        }
    }
    for (name, def) in v4["value_types"].as_object().unwrap() {
        assert_eq!(s["value_types"][name], *def, "value_types.{name} changed");
    }
    let added = |section: &str| -> Vec<String> {
        let mut names: Vec<String> = s[section]
            .as_object()
            .unwrap()
            .keys()
            .filter(|k| v4[section].get(k.as_str()).is_none())
            .cloned()
            .collect();
        names.sort();
        names
    };
    assert_eq!(added("object_types"), ["assessment_grade"]);
    assert_eq!(added("link_types"), ["grade_student"]);
    assert_eq!(added("functions"), ["sql_student_grades"]);
    assert_eq!(added("views"), Vec::<String>::new());
    assert_eq!(
        added("action_types"),
        [
            "mark_written_items",
            "open_grade",
            "record_final_score",
            "record_server_score",
            "withdraw_grade"
        ]
    );
    assert_eq!(
        added("value_types"),
        ["grade_basis", "grade_request_key", "grade_utc"]
    );
    // The single academy grant keeps its lists and adds the new names.
    let grants = s["grants"].as_array().unwrap();
    assert_eq!(grants.len(), 1);
    let old = &v4["grants"][0];
    let new = &grants[0];
    for key in ["principal", "scope", "role"] {
        assert_eq!(new[key], old[key], "grant {key}");
    }
    let with = |grant: &Value, list: &str, extra: &[&str]| -> Vec<String> {
        let mut v: Vec<String> = grant[list]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().unwrap().to_string())
            .collect();
        v.extend(extra.iter().map(|x| x.to_string()));
        v.sort();
        v
    };
    for (list, extra) in [
        ("read", vec!["assessment_grade"]),
        ("derive", vec!["assessment_grade"]),
        (
            "actions",
            vec![
                "open_grade",
                "record_server_score",
                "mark_written_items",
                "record_final_score",
                "withdraw_grade",
            ],
        ),
        ("functions", vec!["sql_student_grades"]),
    ] {
        assert_eq!(
            with(new, list, &[]),
            with(old, list, &extra),
            "grant {list}"
        );
    }

    // R2: the value types, the properties and their forms.
    assert_eq!(
        s["value_types"]["grade_basis"]["enum"],
        json!([
            "teacher_graded_written_answers",
            "teacher_regraded",
            "other"
        ])
    );
    assert_eq!(
        s["value_types"]["grade_utc"]["pattern"],
        "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$"
    );
    assert_eq!(
        s["value_types"]["grade_request_key"]["pattern"],
        "^act-rq-[0-9a-f]{32}$"
    );
    let props = s["object_types"]["assessment_grade"]["properties"]
        .as_object()
        .unwrap();
    let mut names: Vec<&str> = props.keys().map(String::as_str).collect();
    names.sort();
    let mut expected = vec![
        "student",
        "ass_no",
        "testing_no",
        "test_label",
        "taken_date",
        "server_score",
        "server_observed_at",
        "written_items",
        "written_request",
        "written_at",
        "final_score",
        "basis",
        "final_request",
        "final_at",
    ];
    expected.sort();
    assert_eq!(names, expected);
    for required in ["student", "ass_no", "testing_no"] {
        assert_eq!(props[required]["required"], true, "{required}");
    }
    for (prop, ty) in [
        ("server_score", json!("integer")),
        ("final_score", json!("integer")),
        ("written_items", json!("boolean")),
        ("server_observed_at", json!({"value_type":"grade_utc"})),
        ("written_at", json!({"value_type":"grade_utc"})),
        ("final_at", json!({"value_type":"grade_utc"})),
        ("written_request", json!({"value_type":"grade_request_key"})),
        ("final_request", json!({"value_type":"grade_request_key"})),
        ("basis", json!({"value_type":"grade_basis"})),
        ("taken_date", json!({"value_type":"iso_date"})),
        ("student", json!({"ref":"student"})),
    ] {
        assert_eq!(props[prop]["type"], ty, "{prop}");
    }
    assert_eq!(props["test_label"]["max_bytes"], 200);
    assert_eq!(s["link_types"]["grade_student"]["from"], "assessment_grade");
    assert_eq!(s["link_types"]["grade_student"]["to"], "student");
    assert_eq!(
        s["link_types"]["grade_student"]["names"],
        json!({"forward":"grade_student","reverse":"assessment_grades"})
    );
    assert_eq!(s["functions"]["sql_student_grades"]["kind"], "sql");
    // No view: the function is the one reader of the score of record.
    for (name, view) in s["views"].as_object().unwrap() {
        assert_ne!(view["object_type"], "assessment_grade", "view {name}");
    }
}

#[test]
fn only_open_grade_sets_identity() {
    let env = Env::new();
    env.register("stu-g1", "active");
    let key = "stu-g1|1001|9000001";
    let grade = grade_id("stu-g1", "1001", "9000001");
    let open = json!({"grade":grade,"student":student("stu-g1"),"ass_no":"1001","testing_no":"9000001","test_label":"Invented test A","taken_date":"2040-02-10"});
    env.applied("open_grade", open.clone());
    assert_eq!(
        env.fields("assessment_grade", key),
        json!({"student":student("stu-g1"),"ass_no":"1001","testing_no":"9000001","test_label":"Invented test A","taken_date":"2040-02-10"})
    );
    // An existing key is refused whatever else changes; a missing student is refused.
    env.refused("open_grade", open, "revision_conflict", &[]);
    let mut other =
        json!({"grade":grade,"student":student("stu-g1"),"ass_no":"1","testing_no":"2"});
    env.refused("open_grade", other.clone(), "revision_conflict", &[]);
    other["grade"] = grade_id("stu-ghost", "1001", "9000001");
    other["student"] = student("stu-ghost");
    env.refused(
        "open_grade",
        other,
        "submission_criteria",
        &["student_missing"],
    );
    assert!(!env.grade_exists("stu-ghost|1001|9000001"));

    // The schema: open_grade alone creates a grade, and no rule on a grade sets its identity.
    let s: Value = serde_json::from_str(ACADEMY_MEMORY_SCHEMA).unwrap();
    for (name, action) in s["action_types"].as_object().unwrap() {
        for rule in action["rules"].as_array().unwrap() {
            let writes_grade = ["create_object", "modify_object", "create_or_modify_object"]
                .iter()
                .any(|k| rule[k] == "assessment_grade");
            if !writes_grade {
                continue;
            }
            if name == "open_grade" {
                assert!(rule.get("create_object").is_some(), "{name}: {rule}");
                continue;
            }
            assert!(rule.get("create_object").is_none(), "{name}: {rule}");
            assert!(
                rule.get("create_or_modify_object").is_none(),
                "{name}: {rule}"
            );
            for identity in ["student", "ass_no", "testing_no"] {
                assert!(
                    rule["set"].get(identity).is_none(),
                    "{name} sets {identity}"
                );
            }
        }
    }
    // Every other action leaves the identity as opened, whatever it writes.
    env.server_score(&grade, 91, 5);
    env.written(&grade, 6);
    env.final_score(&grade, 78, REQ_FINAL, 7);
    let fields = env.fields("assessment_grade", key);
    for (member, value) in [
        ("student", student("stu-g1")),
        ("ass_no", json!("1001")),
        ("testing_no", json!("9000001")),
    ] {
        assert_eq!(fields[member], value, "{member}");
    }
}

#[test]
fn a_server_reread_keeps_the_teachers_final_score() {
    let env = Env::new();
    env.register("stu-g1", "active");
    let key = "stu-g1|1001|9000001";
    let grade = env.open_grade("stu-g1", "1001", "9000001");
    env.applied(
        "record_server_score",
        json!({"grade":grade,"test_label":"Invented test A","taken_date":"2040-02-10","server_score":91,"server_observed_at":utc(5)}),
    );
    env.written(&grade, 6);
    env.final_score(&grade, 74, REQ_FINAL, 7);
    let teacher = |f: &Value| -> Value {
        json!({
            "written_items": f["written_items"], "written_request": f["written_request"],
            "written_at": f["written_at"], "final_score": f["final_score"],
            "basis": f["basis"], "final_request": f["final_request"], "final_at": f["final_at"],
        })
    };
    let before = env.fields("assessment_grade", key);
    assert_eq!(before["final_score"], 74);
    assert_eq!(before["server_score"], 91);

    // R4: a re-read changes the server members only; a description left out stays.
    env.server_score(&grade, 88, 20);
    let after = env.fields("assessment_grade", key);
    assert_eq!(after["server_score"], 88);
    assert_eq!(after["server_observed_at"], utc(20));
    assert_eq!(teacher(&after), teacher(&before));
    assert_eq!(after["test_label"], "Invented test A");
    assert_eq!(after["taken_date"], "2040-02-10");
    assert_eq!(after["student"], before["student"]);
    // A description given is changed.
    env.applied(
        "record_server_score",
        json!({"grade":grade,"test_label":"Invented test A (retake)","server_score":88,"server_observed_at":utc(21)}),
    );
    let after = env.fields("assessment_grade", key);
    assert_eq!(after["test_label"], "Invented test A (retake)");
    assert_eq!(after["taken_date"], "2040-02-10");
    assert_eq!(teacher(&after), teacher(&before));
    let rows = env.grades("stu-g1");
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0]["grade_state"], "final");
    assert_eq!(rows[0]["score_of_record"], "74");
    assert_eq!(rows[0]["server_score"], "88");

    // R4 refusals: a missing grade, a negative score; nothing is written.
    let reread =
        |g: Value, score: i64| json!({"grade":g,"server_score":score,"server_observed_at":utc(30)});
    env.refused(
        "record_server_score",
        reread(grade_id("stu-g1", "1001", "9999999"), 80),
        "submission_criteria",
        &["grade_missing"],
    );
    env.refused(
        "record_server_score",
        reread(grade.clone(), -1),
        "submission_criteria",
        &["score_negative"],
    );
    env.applied("record_server_score", reread(grade.clone(), 0));
    assert_eq!(env.fields("assessment_grade", key)["server_score"], 0);
    assert_eq!(env.grades("stu-g1")[0]["score_of_record"], "74");

    // R6: a later final score replaces its four members; the log keeps the earlier value.
    env.applied(
        "record_final_score",
        json!({"grade":grade,"final_score":72,"basis":"teacher_regraded","provenance":TEACHER_WORD,"final_request":REQ_FIX,"final_at":utc(40)}),
    );
    let fixed = env.fields("assessment_grade", key);
    assert_eq!(fixed["final_score"], 72);
    assert_eq!(fixed["basis"], "teacher_regraded");
    assert_eq!(fixed["final_request"], REQ_FIX);
    assert_eq!(fixed["final_at"], utc(40));
    assert_eq!(fixed["written_request"], REQ_WRITTEN);
    assert_eq!(fixed["server_score"], 0);
    assert_eq!(env.grades("stu-g1")[0]["score_of_record"], "72");
    let finals: Vec<(i64, String)> = env
        .logged("record_final_score")
        .iter()
        .map(|p| {
            (
                p["final_score"].as_i64().unwrap(),
                p["final_request"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    assert_eq!(
        finals,
        vec![(74, REQ_FINAL.to_string()), (72, REQ_FIX.to_string())]
    );
}

#[test]
fn a_teacher_write_needs_its_word_and_form() {
    let env = Env::new();
    env.register("stu-g1", "active");
    let key = "stu-g1|1001|9000001";
    let grade = env.open_grade("stu-g1", "1001", "9000001");
    env.server_score(&grade, 91, 5);
    let snapshot = || env.fields("assessment_grade", key);
    let untouched = snapshot();
    let mark = |provenance: &str, request: &str, at: &str| json!({"grade":grade,"provenance":provenance,"written_request":request,"written_at":at});
    let fin = |provenance: &str, score: i64, basis: &str, request: &str, at: &str| json!({"grade":grade,"final_score":score,"basis":basis,"provenance":provenance,"final_request":request,"final_at":at});

    // grade_unconfirmed: any provenance but the teacher's own word, enum values included.
    for provenance in ["server_observed", "unconfirmed", "local_state", "planned"] {
        env.refused(
            "mark_written_items",
            mark(provenance, REQ_WRITTEN, &utc(6)),
            "submission_criteria",
            &["grade_unconfirmed"],
        );
        env.refused(
            "record_final_score",
            fin(provenance, 74, "other", REQ_FINAL, &utc(7)),
            "submission_criteria",
            &["grade_unconfirmed"],
        );
    }
    // A value outside the enum, a request key or a time of the wrong form: invalid_parameter.
    env.refused(
        "mark_written_items",
        mark("teacher", REQ_WRITTEN, &utc(6)),
        "invalid_parameter",
        &[],
    );
    for bad in [
        "act-rq-0123",
        "act-rq-0123456789ABCDEF0123456789ABCDEF",
        "req-0123456789abcdef0123456789abcdef",
        "act-rq-0123456789abcdef0123456789abcdef0",
        "",
    ] {
        env.refused(
            "mark_written_items",
            mark(TEACHER_WORD, bad, &utc(6)),
            "invalid_parameter",
            &[],
        );
        env.refused(
            "record_final_score",
            fin(TEACHER_WORD, 74, "other", bad, &utc(7)),
            "invalid_parameter",
            &[],
        );
    }
    for bad in [
        "2040-01-01 00:06:00",
        "2040-01-01T00:06:00",
        "2040-01-01T00:06:00+09:00",
        "",
    ] {
        env.refused(
            "mark_written_items",
            mark(TEACHER_WORD, REQ_WRITTEN, bad),
            "invalid_parameter",
            &[],
        );
        env.refused(
            "record_final_score",
            fin(TEACHER_WORD, 74, "other", REQ_FINAL, bad),
            "invalid_parameter",
            &[],
        );
    }
    env.refused(
        "record_final_score",
        fin(TEACHER_WORD, 74, "guess", REQ_FINAL, &utc(7)),
        "invalid_parameter",
        &[],
    );
    // A negative final score; zero is a score.
    env.refused(
        "record_final_score",
        fin(TEACHER_WORD, -1, "other", REQ_FINAL, &utc(7)),
        "submission_criteria",
        &["score_negative"],
    );
    assert_eq!(snapshot(), untouched, "a refusal wrote");

    // A missing grade: record_final_score names it; mark_written_items reads the
    // grade in its grade_already_final criterion, so the engine answers
    // rule_reference_unavailable.
    let ghost = grade_id("stu-g1", "1001", "9999999");
    env.refused(
        "record_final_score",
        json!({"grade":ghost,"final_score":74,"basis":"other","provenance":TEACHER_WORD,"final_request":REQ_FINAL,"final_at":utc(7)}),
        "submission_criteria",
        &["grade_missing"],
    );
    env.refused(
        "mark_written_items",
        json!({"grade":ghost,"provenance":TEACHER_WORD,"written_request":REQ_WRITTEN,"written_at":utc(6)}),
        "rule_reference_unavailable",
        &[],
    );
    assert!(!env.grade_exists("stu-g1|1001|9999999"));

    // Each writes only its own members.
    env.applied("mark_written_items", {
        let mut p = mark(TEACHER_WORD, REQ_WRITTEN, &utc(6));
        p["test_label"] = json!("Invented test A");
        p
    });
    let marked = snapshot();
    assert_eq!(marked["written_items"], true);
    assert_eq!(marked["written_request"], REQ_WRITTEN);
    assert_eq!(marked["written_at"], utc(6));
    assert_eq!(marked["test_label"], "Invented test A");
    assert_eq!(marked["server_score"], 91);
    for absent in ["final_score", "basis", "final_request", "final_at"] {
        assert!(
            marked.get(absent).is_none_or(Value::is_null),
            "{absent}: {marked}"
        );
    }
    assert_eq!(env.grades("stu-g1")[0]["grade_state"], "written_pending");

    env.applied(
        "record_final_score",
        fin(
            TEACHER_WORD,
            0,
            "teacher_graded_written_answers",
            REQ_FINAL,
            &utc(7),
        ),
    );
    let finished = snapshot();
    assert_eq!(finished["final_score"], 0);
    assert_eq!(finished["basis"], "teacher_graded_written_answers");
    assert_eq!(finished["final_request"], REQ_FINAL);
    assert_eq!(finished["final_at"], utc(7));
    for kept in [
        "written_items",
        "written_request",
        "written_at",
        "server_score",
        "server_observed_at",
        "test_label",
    ] {
        assert_eq!(finished[kept], marked[kept], "{kept}");
    }
    let rows = env.grades("stu-g1");
    assert_eq!(rows[0]["grade_state"], "final");
    assert_eq!(rows[0]["score_of_record"], "0");

    // grade_already_final: a mark after a final score is refused.
    env.refused(
        "mark_written_items",
        mark(TEACHER_WORD, REQ_FIX, &utc(8)),
        "submission_criteria",
        &["grade_already_final"],
    );
    assert_eq!(snapshot(), finished);
}

#[test]
fn withdraw_grade_needs_the_teachers_word() {
    let env = Env::new();
    env.register("stu-g1", "active");
    let key = "stu-g1|1001|9000001";
    let grade = env.open_grade("stu-g1", "1001", "9000001");
    env.server_score(&grade, 91, 5);
    env.written(&grade, 6);
    env.final_score(&grade, 74, REQ_FINAL, 7);
    let withdraw = |provenance: &str, request: &str| json!({"grade":grade,"provenance":provenance,"request":request});
    for provenance in ["server_observed", "unconfirmed", "local_state", "planned"] {
        env.refused(
            "withdraw_grade",
            withdraw(provenance, REQ_FIX),
            "submission_criteria",
            &["grade_unconfirmed"],
        );
    }
    env.refused(
        "withdraw_grade",
        withdraw("teacher", REQ_FIX),
        "invalid_parameter",
        &[],
    );
    env.refused(
        "withdraw_grade",
        withdraw(TEACHER_WORD, "act-rq-XYZ"),
        "invalid_parameter",
        &[],
    );
    env.refused(
        "withdraw_grade",
        json!({"grade":grade,"provenance":TEACHER_WORD}),
        "invalid_parameter",
        &[],
    );
    assert!(env.grade_exists(key), "a refusal deleted the grade");
    assert_eq!(env.grades("stu-g1")[0]["score_of_record"], "74");

    // A missing grade.
    env.refused(
        "withdraw_grade",
        json!({"grade":grade_id("stu-g1","1001","9999999"),"provenance":TEACHER_WORD,"request":REQ_FIX}),
        "submission_criteria",
        &["grade_missing"],
    );

    // On the teacher's word the grade goes; the log keeps what it held.
    env.applied("withdraw_grade", withdraw(TEACHER_WORD, REQ_FIX));
    assert!(!env.grade_exists(key));
    assert_eq!(env.grades("stu-g1"), Vec::<Value>::new());
    let finals = env.logged("record_final_score");
    assert_eq!(finals.len(), 1);
    assert_eq!(finals[0]["final_score"], 74);
    assert_eq!(finals[0]["final_request"], REQ_FINAL);
    let withdrawn = env.logged("withdraw_grade");
    assert_eq!(withdrawn.len(), 1);
    assert_eq!(withdrawn[0]["request"], REQ_FIX);
    env.refused(
        "withdraw_grade",
        withdraw(TEACHER_WORD, REQ_FIX),
        "submission_criteria",
        &["grade_missing"],
    );

    // The key is free again: a later server read writes the server side anew,
    // with no teacher member of the grade withdrawn.
    let again = env.open_grade("stu-g1", "1001", "9000001");
    env.server_score(&again, 91, 9);
    let fields = env.fields("assessment_grade", key);
    assert_eq!(fields["server_score"], 91);
    for absent in ["written_items", "final_score", "final_request"] {
        assert!(
            fields.get(absent).is_none_or(Value::is_null),
            "{absent}: {fields}"
        );
    }
    assert_eq!(env.grades("stu-g1")[0]["grade_state"], "server_only");
}

#[test]
fn grades_report_the_score_of_record_pending_first() {
    let env = Env::new();
    env.register("stu-g1", "active");
    env.register("stu-g2", "active");
    let rows = env.grades("stu-g1");
    assert_eq!(rows, Vec::<Value>::new());

    // A: final 78 over server 91, taken 2040-02-10.
    let a = env.open_grade("stu-g1", "1001", "9000001");
    env.applied(
        "record_server_score",
        json!({"grade":a,"test_label":"Invented test A","taken_date":"2040-02-10","server_score":91,"server_observed_at":utc(5)}),
    );
    env.written(&a, 6);
    env.final_score(&a, 78, REQ_FINAL, 7);
    // B: written, not graded yet, the oldest date.
    let b = env.open_grade("stu-g1", "1001", "9000002");
    env.applied(
        "record_server_score",
        json!({"grade":b,"test_label":"Invented test B","taken_date":"2040-01-05","server_score":70,"server_observed_at":utc(8)}),
    );
    env.written(&b, 9);
    // C: the server's score alone, the newest date of the settled grades.
    let c = env.open_grade("stu-g1", "1002", "9000003");
    env.applied(
        "record_server_score",
        json!({"grade":c,"test_label":"Invented test C","taken_date":"2040-03-01","server_score":88,"server_observed_at":utc(10)}),
    );
    // D: no taken date; final, so its date is that of final_at.
    let d = env.open_grade("stu-g1", "1002", "9000004");
    env.written(&d, 11);
    env.applied(
        "record_final_score",
        json!({"grade":d,"final_score":55,"basis":"teacher_regraded","provenance":TEACHER_WORD,"final_request":REQ_FIX,"final_at":"2040-02-20T09:00:00Z"}),
    );
    // E: no taken date; the server's reading gives the date.
    let e = env.open_grade("stu-g1", "1003", "9000005");
    env.applied(
        "record_server_score",
        json!({"grade":e,"server_score":0,"server_observed_at":"2040-01-20T09:00:00Z"}),
    );
    // F: written, newest of the pending.
    let f = env.open_grade("stu-g1", "1003", "9000006");
    env.applied(
        "record_server_score",
        json!({"grade":f,"test_label":"Invented test F","taken_date":"2040-04-01","server_score":95,"server_observed_at":utc(12)}),
    );
    env.written(&f, 13);
    // G: opened only: no score, no date.
    env.open_grade("stu-g1", "1004", "9000007");
    // Another student's grade is not in the rows.
    let other = env.open_grade("stu-g2", "1001", "9000008");
    env.server_score(&other, 50, 14);

    let rows = env.grades("stu-g1");
    let order: Vec<(&str, &str, &str)> = rows
        .iter()
        .map(|r| {
            (
                r["testing_no"].as_str().unwrap(),
                r["grade_state"].as_str().unwrap(),
                r["score_of_record"].as_str().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        order,
        vec![
            ("9000006", "written_pending", ""),
            ("9000002", "written_pending", ""),
            ("9000003", "server_only", "88"),
            ("9000004", "final", "55"),
            ("9000001", "final", "78"),
            ("9000005", "server_only", "0"),
            ("9000007", "server_only", ""),
        ],
        "{rows:?}"
    );
    assert_eq!(
        rows[4],
        json!({
            "ass_no":"1001","testing_no":"9000001","test_label":"Invented test A","taken_date":"2040-02-10",
            "grade_state":"final","score_of_record":"78","final_score":"78","server_score":"91",
            "basis":"teacher_graded_written_answers","final_request":REQ_FINAL,"final_at":utc(7),
            "written_request":REQ_WRITTEN,"server_observed_at":utc(5),"written_at":utc(6)
        })
    );
    // A written test keeps the server's score as reference, never as the record.
    assert_eq!(rows[1]["server_score"], "70");
    assert_eq!(rows[1]["final_score"], "");
    assert_eq!(rows[1]["final_at"], "");
    assert_eq!(rows[1]["written_at"], utc(9));
    // Scores are text; none is the empty text.
    assert_eq!(rows[6]["server_score"], "");
    assert_eq!(rows[6]["test_label"], "");
    assert_eq!(rows[6]["taken_date"], "");

    // A final score ends the wait: B moves to its date.
    env.final_score(&b, 66, REQ_FINAL, 15);
    let rows = env.grades("stu-g1");
    assert_eq!(rows[0]["testing_no"], "9000006");
    assert_eq!(rows[1]["testing_no"], "9000003");
    assert_eq!(rows[1]["grade_state"], "server_only");
    let b_row = rows.iter().find(|r| r["testing_no"] == "9000002").unwrap();
    assert_eq!(b_row["grade_state"], "final");
    assert_eq!(b_row["score_of_record"], "66");

    // At most 200 rows, the pending grade among them however many settled ones follow.
    for n in 0..200 {
        env.open_grade("stu-g1", "2000", &format!("{}", 7_000_000 + n));
    }
    let rows = env.grades("stu-g1");
    assert_eq!(rows.len(), 200);
    assert_eq!(rows[0]["testing_no"], "9000006");
    assert_eq!(rows[0]["grade_state"], "written_pending");
}

#[test]
fn a_restore_of_the_backup_returns_version_4() {
    let parent =
        PathBuf::from(std::env::var("S10_TEST_ROOT").expect("explicit synthetic root required"));
    let root = parent.join(format!(
        "academy-memory-rollback-v5-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::SeqCst)
    ));
    let store = root.join("store");
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&store)
        .unwrap();
    let owner = fs::metadata(&store).unwrap().uid();
    let mut principals = serde_json::Map::new();
    for uid in [0, owner] {
        principals.insert(format!("uid:{uid}"), json!(["academy", "lead"]));
    }
    let roles = store.join("roles.json");
    fs::write(&roles, json!({"principals": principals}).to_string()).unwrap();
    fs::set_permissions(&roles, fs::Permissions::from_mode(0o644)).unwrap();

    let run = |args: &[&str], stdin: &[u8]| -> (i32, Value) {
        let mut all: Vec<String> = vec![
            "--store".into(),
            store.display().to_string(),
            "--now".into(),
            NOW.to_string(),
        ];
        all.extend(args.iter().map(|s| (*s).to_string()));
        let out = ont::run(&all, stdin, 0, 0);
        assert_eq!(out.stderr, "");
        (out.code, serde_json::from_str(out.stdout.trim()).unwrap())
    };
    let v4_file = root.join("academy-memory-v4.schema.json");
    fs::write(&v4_file, ACADEMY_MEMORY_V4_SCHEMA).unwrap();
    let v5_file = root.join("academy-memory-v5.schema.json");
    fs::write(&v5_file, ACADEMY_MEMORY_SCHEMA).unwrap();

    // 1. Install version 4 and write objects.
    let (code, ans) = run(&["schema", "install", &v4_file.display().to_string()], b"");
    assert_eq!(code, 0, "{ans}");
    assert_eq!(ans["result"]["pin"]["version"], 4, "{ans}");
    let rid = Cell::new(0u64);
    let apply = |action: &str, parameters: Value| {
        let n = rid.get() + 1;
        rid.set(n);
        let body = json!({
            "action_type": action,
            "parameters": parameters,
            "request_id": format!("rb5-{n}"),
            "role": "academy",
        });
        let (c, a) = run(
            &["action", "apply", "--client", "edu-academy"],
            body.to_string().as_bytes(),
        );
        assert_eq!(c, 0, "{action}: {a}");
        assert_eq!(a["result"]["outcome"], "applied", "{action}: {a}");
    };
    apply(
        "register_student",
        json!({"student":student("rb-stu"),"slug":"rb-stu","name":"Rollback Student","status":"active","updated_at":utc(1)}),
    );
    apply(
        "log_inquiry",
        json!({
            "inquiry": id("inquiry", "rb-stu|2040-01-06|1"),
            "student": student("rb-stu"),
            "received_on": "2040-01-06",
            "channel": "call",
            "asker_role": "parent",
            "topic": "schedule",
            "summary": "Kept across the backup.",
        }),
    );
    let heads_snapshot = || -> Vec<(String, String, String)> {
        let mut ctx = ont::Context::new(store.clone(), NOW);
        ctx.role = Some("academy".into());
        let mut out = Vec::new();
        for ty in ["student", "inquiry"] {
            let req = ont::search::SearchRequest::parse(
                json!({"object_type": ty}).to_string().as_bytes(),
            )
            .unwrap();
            let ans = ont::search::search(&ctx, &req).unwrap();
            let result = match ans {
                ont::Answer::Enveloped { result, .. } | ont::Answer::Plain(result) => result,
                ont::Answer::Failed { result, .. } => panic!("search {ty} failed: {result}"),
            };
            for obj in result["objects"].as_array().unwrap() {
                out.push((
                    ty.to_string(),
                    obj["id"]["native_key"].as_str().unwrap().to_string(),
                    obj["head"]["revision"].as_str().unwrap().to_string(),
                ));
            }
        }
        out.sort();
        out
    };
    let before_heads = heads_snapshot();
    assert_eq!(before_heads.len(), 2, "{before_heads:?}");

    // 2. Plan v5 against v4: additive, non-breaking, nothing uncovered, 0 heads affected.
    let (code, plan) = run(&["schema", "plan", &v5_file.display().to_string()], b"");
    assert_eq!(code, 0, "{plan}");
    assert_eq!(plan["breaking"], false, "{plan}");
    let changes = plan["changes"].as_array().unwrap();
    assert!(!changes.is_empty(), "{plan}");
    for change in changes {
        let kind = change["kind"].as_str().unwrap();
        assert!(
            kind == "added" || kind == "changed",
            "unexpected plan change kind {kind}: {change}"
        );
        if let Some(heads) = change.get("heads").and_then(|v| v.as_u64()) {
            assert_eq!(heads, 0, "expected 0 heads for {change}");
        }
    }
    assert_eq!(plan["uncovered"], json!([]), "{plan}");

    // 3. Take the timestamped backup via `ont backup`.
    let (code, bkp) = run(&["backup"], b"");
    assert_eq!(code, 0, "{bkp}");
    let backup_path = bkp["result"]["files"]
        .as_array()
        .unwrap()
        .iter()
        .find_map(|f| {
            let p = f["path"].as_str()?;
            if p.contains("academy_memory-") && !p.ends_with("academy_memory-install.sqlite") {
                Some(PathBuf::from(p))
            } else {
                None
            }
        })
        .unwrap_or_else(|| panic!("no timestamped academy_memory backup in {bkp}"));
    assert!(
        backup_path.is_file(),
        "missing backup {}",
        backup_path.display()
    );

    // 4. Install version 5 and write a grade.
    let (code, inst5) = run(&["schema", "install", &v5_file.display().to_string()], b"");
    assert_eq!(code, 0, "{inst5}");
    assert_eq!(inst5["result"]["pin"]["version"], 5, "{inst5}");
    let grade = grade_id("rb-stu", "1001", "9000001");
    apply(
        "open_grade",
        json!({"grade":grade,"student":student("rb-stu"),"ass_no":"1001","testing_no":"9000001"}),
    );
    apply(
        "record_server_score",
        json!({"grade":grade,"server_score":91,"server_observed_at":utc(2)}),
    );
    let describe_version = || -> u64 {
        let mut ctx = ont::Context::new(store.clone(), NOW);
        ctx.role = Some("academy".into());
        let req = ont::describe::DescribeRequest::parse(b"{}").unwrap();
        let ans = ont::describe::describe(&ctx, &req).unwrap();
        let result = match ans {
            ont::Answer::Enveloped { result, .. } | ont::Answer::Plain(result) => result,
            ont::Answer::Failed { result, .. } => panic!("describe failed: {result}"),
        };
        result["domains"]
            .as_array()
            .unwrap_or_else(|| panic!("missing domains in {result}"))
            .iter()
            .find(|d| d["domain"] == "academy_memory")
            .unwrap_or_else(|| panic!("missing academy_memory in {result}"))["version"]
            .as_u64()
            .unwrap()
    };
    assert_eq!(describe_version(), 5);

    // 5. Restore: put the backup back and remove -wal and -shm.
    let domain_db = store.join("academy_memory.sqlite");
    assert!(domain_db.is_file(), "missing {}", domain_db.display());
    fs::copy(&backup_path, &domain_db).unwrap();
    for suffix in ["-wal", "-shm"] {
        let sidecar = store.join(format!("academy_memory.sqlite{suffix}"));
        if sidecar.exists() {
            fs::remove_file(&sidecar).unwrap();
        }
    }

    // 6. Reopen: version 4, every head and revision as at the backup, no grade type.
    assert_eq!(describe_version(), 4);
    assert_eq!(heads_snapshot(), before_heads);
    let mut ctx = ont::Context::new(store.clone(), NOW);
    ctx.role = Some("academy".into());
    let req = ont::search::SearchRequest::parse(
        json!({"object_type": "assessment_grade"})
            .to_string()
            .as_bytes(),
    )
    .unwrap();
    assert!(ont::search::search(&ctx, &req).is_err());

    fs::remove_dir_all(&root).unwrap();
}
