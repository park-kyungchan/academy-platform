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
            json!({"domain":"academy_memory","version":4,"sha256":format!("{:x}", Sha256::digest(ACADEMY_MEMORY_SCHEMA.as_bytes()))}),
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
    assert_eq!(s["version"], 4);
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
    ];
    links.sort();
    assert_eq!(names(&s["link_types"]), links);
    let mut functions = vec![
        "sql_observation_coverage",
        "sql_roster_overview",
        "sql_student_brief",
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
                || def["type"] == "boolean";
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
    fs::write(&v4_file, ACADEMY_MEMORY_SCHEMA).unwrap();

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
