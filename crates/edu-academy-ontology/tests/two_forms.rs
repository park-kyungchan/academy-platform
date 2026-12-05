//! The ledger store in either form: a present-core file and the second core's
//! directory, as `ont store convert` makes it from that file. Every store is
//! synthetic, made here in a root of its own; all payloads are invented.
use edu_academy_core::{
    js::{Fault, Js, Result},
    workflow::{
        ledger::{AttemptLedger, AttemptTarget},
        ledger_cases::{self, Clock},
        state::FieldState,
        store::{Store, ledger_sibling},
    },
};
use edu_academy_ontology::{EngineLedger, SCHEMA, open_store_with_ids};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    os::unix::fs::{DirBuilderExt, symlink},
    path::{Path, PathBuf},
};

/// The engine answers only the real and effective user ids 0 and 0.
const IDS: (u32, u32) = (0, 0);

fn hash(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}
fn text(path: &Path) -> String {
    path.to_str().unwrap().to_string()
}
fn engine(args: &[String], stdin: &[u8]) -> Value {
    let out = ont::run(args, stdin, IDS.0, IDS.1);
    serde_json::from_str(out.stdout.trim()).unwrap_or_else(|_| panic!("{out:?}"))
}
fn mkdir(path: &Path) {
    fs::DirBuilder::new().mode(0o700).create(path).unwrap();
}
/// Convert `<sibling>/academy.sqlite` in place when it is a regular file: the
/// engine's `store convert` beside it, then the directory takes the file's name.
fn convert(sibling: &Path) {
    let file = sibling.join("academy.sqlite");
    if !fs::symlink_metadata(&file).unwrap().file_type().is_file() {
        return;
    }
    let converted = sibling.join("academy.sqlite.converted");
    let answer = engine(
        &[
            "--store".into(),
            text(&file),
            "store".into(),
            "convert".into(),
            text(&converted),
        ],
        b"",
    );
    assert_eq!(answer["status"], "ok", "{answer}");
    fs::remove_file(&file).unwrap();
    for name in ["academy.sqlite-wal", "academy.sqlite-shm"] {
        let side = sibling.join(name);
        if side.exists() {
            fs::remove_file(side).unwrap();
        }
    }
    fs::rename(converted, &file).unwrap();
}
/// The names below `path`, recursively, sorted.
fn names(path: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for entry in fs::read_dir(path).unwrap() {
        let entry = entry.unwrap().path();
        if fs::symlink_metadata(&entry).unwrap().is_dir() {
            found.extend(names(&entry));
        }
        found.push(entry);
    }
    found.sort();
    found
}
fn copy_tree(from: &Path, to: &Path) {
    mkdir(to);
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap().path();
        let target = to.join(entry.file_name().unwrap());
        if fs::symlink_metadata(&entry).unwrap().is_dir() {
            copy_tree(&entry, &target);
        } else {
            fs::copy(&entry, &target).unwrap();
        }
    }
}
fn is_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).unwrap().file_type().is_dir()
}
fn is_file(path: &Path) -> bool {
    fs::symlink_metadata(path).unwrap().file_type().is_file()
}
fn target(group: &str, field: &str, record: &str) -> AttemptTarget {
    AttemptTarget {
        group: group.into(),
        source_namespace: "invented".into(),
        teacher_id: "11".into(),
        scope_student_id: group.into(),
        request_lesson_date: "2040-01-04".into(),
        field: field.into(),
        record_key: record.into(),
        request_ref: "request".into(),
        occurrence: [
            "invented".into(),
            group.into(),
            "2040-01-03".into(),
            format!("C-{record}"),
        ],
    }
}
fn unavailable_without_code(result: Result<Store>) {
    let fault: Fault = result.err().expect("the open must be refused");
    assert_eq!(fault.message, "workflow_ledger_unavailable");
    assert!(
        !fault.properties.has("engineCode"),
        "{:?}",
        fault.properties
    );
}

#[test]
fn shared_cases_on_the_second_form() {
    let factory = |root: &Path, owner: &Path| {
        drop(open_store_with_ids(root, owner, &Clock, IDS)?);
        let sibling = ledger_sibling(root).unwrap();
        convert(&sibling);
        assert!(is_dir(&sibling.join("academy.sqlite")));
        open_store_with_ids(root, owner, &Clock, IDS)
    };
    ledger_cases::run(&factory);
    ledger_cases::run_ledgered(&factory);
}

#[test]
fn both_forms_answer_alike() {
    let owner = ledger_cases::root("two-forms-alike");
    drop(open_store_with_ids(&owner.join("a"), &owner, &Clock, IDS).unwrap());
    let a = EngineLedger::with_ids(owner.join("a.ledger/academy.sqlite"), &Clock, IDS);
    let first = target("S1", "homework", "R1");
    let second = target("S1", "progress", "R2");
    let third = target("S2", "homework", "R3");
    let digest = hash("execution");
    assert!(a.begin("k1", &first, &digest, &Clock).unwrap());
    assert!(!a.begin("k1", &first, &digest, &Clock).unwrap());
    assert!(a.begin("k2", &second, &digest, &Clock).unwrap());
    assert!(a.begin("k3", &third, &digest, &Clock).unwrap());
    assert!(
        a.record_outcome(
            "k2",
            &hash("outcome"),
            FieldState::ReconciliationRequired,
            &Clock
        )
        .unwrap()
    );
    assert!(
        a.record_reconciliation(
            "k2",
            &hash("reconciliation"),
            FieldState::ReconciledPersisted,
            &Clock
        )
        .unwrap()
    );
    copy_tree(&owner.join("a"), &owner.join("b"));
    copy_tree(&owner.join("a.ledger"), &owner.join("b.ledger"));
    convert(&owner.join("b.ledger"));
    assert!(is_file(&owner.join("a.ledger/academy.sqlite")));
    assert!(is_dir(&owner.join("b.ledger/academy.sqlite")));
    let b = EngineLedger::with_ids(owner.join("b.ledger/academy.sqlite"), &Clock, IDS);
    let reads = |ledger: &EngineLedger| {
        let mut seen = Vec::new();
        for key in ["k1", "k2", "k3", "k4", "absent"] {
            seen.push(format!("{:?}", ledger.attempt(key)));
        }
        for group in ["S1", "S2", "S3"] {
            seen.push(format!("{:?}", AttemptLedger::attempts(ledger, group, 10)));
        }
        for t in [&first, &second, &third] {
            seen.push(format!("{:?}", ledger.open_on(t)));
        }
        seen
    };
    let before = reads(&a);
    assert!(before.iter().any(|r| r.starts_with("Ok(Some(")));
    assert!(before.contains(&"Ok(None)".to_string()));
    assert_eq!(before, reads(&b));
    let long = "k".repeat(8193);
    let calls = |ledger: &EngineLedger| {
        vec![
            format!("{:?}", ledger.begin("k1", &first, &digest, &Clock)),
            format!("{:?}", ledger.begin("k4", &first, &digest, &Clock)),
            format!(
                "{:?}",
                ledger.record_outcome(
                    "k3",
                    &hash("outcome"),
                    FieldState::ReconciliationRequired,
                    &Clock
                )
            ),
            format!(
                "{:?}",
                ledger.record_reconciliation(
                    "k3",
                    &hash("reconciliation"),
                    FieldState::ReconciledNotPersisted,
                    &Clock
                )
            ),
            format!("{:?}", ledger.begin(&long, &third, &digest, &Clock)),
        ]
    };
    let present = calls(&a);
    assert_eq!(present[0], "Ok(false)");
    assert!(present[1].starts_with("Err(") && present[1].contains("workflow_attempt_fenced"));
    assert_eq!(present[2], "Ok(true)");
    assert_eq!(present[3], "Ok(true)");
    assert!(present[4].starts_with("Err("));
    let refused = a.begin(&long, &third, &digest, &Clock).unwrap_err();
    assert_eq!(refused.message, "workflow_ledger_unavailable");
    assert_eq!(
        refused.properties.get("engineCode"),
        &Js::from("execution_key_too_large")
    );
    assert_eq!(present, calls(&b));
    let after = reads(&a);
    assert_ne!(before, after);
    assert_eq!(after, reads(&b));
    assert!(is_file(&owner.join("a.ledger/academy.sqlite")));
    assert!(is_dir(&owner.join("b.ledger/academy.sqlite")));
    fs::remove_dir_all(owner).unwrap();
}

#[test]
fn the_open_reads_the_form_from_the_path() {
    let owner = ledger_cases::root("two-forms-path");
    let root = owner.join("store");
    let sibling = owner.join("store.ledger");
    let path = sibling.join("academy.sqlite");
    drop(open_store_with_ids(&root, &owner, &Clock, IDS).unwrap());
    assert!(is_file(&path));
    drop(open_store_with_ids(&root, &owner, &Clock, IDS).unwrap());
    assert!(is_file(&path));
    let first = target("S1", "homework", "R1");
    let present = EngineLedger::with_ids(path.clone(), &Clock, IDS);
    assert!(
        present
            .begin("k1", &first, &hash("execution"), &Clock)
            .unwrap()
    );
    let elsewhere = owner.join("elsewhere");
    let answer = engine(
        &[
            "--store".into(),
            text(&path),
            "store".into(),
            "convert".into(),
            text(&elsewhere),
        ],
        b"",
    );
    assert_eq!(answer["status"], "ok", "{answer}");
    convert(&sibling);
    assert!(is_dir(&path));
    let listed = names(&sibling);
    drop(open_store_with_ids(&root, &owner, &Clock, IDS).unwrap());
    assert!(is_dir(&path));
    assert_eq!(listed, names(&sibling));
    let converted = EngineLedger::with_ids(path.clone(), &Clock, IDS);
    let other = EngineLedger::with_ids(elsewhere.clone(), &Clock, IDS);
    let attempt = format!("{:?}", converted.attempt("k1"));
    assert!(attempt.starts_with("Ok(Some("), "{attempt}");
    assert_eq!(attempt, format!("{:?}", other.attempt("k1")));
    assert_eq!(
        format!("{:?}", AttemptLedger::attempts(&converted, "S1", 10)),
        format!("{:?}", AttemptLedger::attempts(&other, "S1", 10))
    );
    assert_eq!(
        format!("{:?}", converted.open_on(&first)),
        format!("{:?}", other.open_on(&first))
    );

    let linked = ledger_cases::root("two-forms-symlink");
    let linked_sibling = linked.join("store.ledger");
    mkdir(&linked_sibling);
    symlink(&elsewhere, linked_sibling.join("academy.sqlite")).unwrap();
    let held = names(&elsewhere);
    let fault = open_store_with_ids(&linked.join("store"), &linked, &Clock, IDS)
        .err()
        .expect("a symlink is opened by the present core and refused");
    assert_eq!(fault.message, "workflow_ledger_unavailable");
    assert!(
        fs::symlink_metadata(linked_sibling.join("academy.sqlite"))
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert_eq!(held, names(&elsewhere));
    fs::remove_dir_all(linked).unwrap();
    fs::remove_dir_all(owner).unwrap();
}

#[test]
fn a_second_form_store_of_another_schema_is_refused() {
    let owner = ledger_cases::root("two-forms-other-schema");
    let sibling = owner.join("store.ledger");
    mkdir(&sibling);
    let schema = owner.join("other.schema.json");
    let other = format!("{SCHEMA}\n");
    fs::write(&schema, &other).unwrap();
    let path = sibling.join("academy.sqlite");
    let installed = engine(
        &[
            "--store".into(),
            text(&path),
            "--now".into(),
            "1".into(),
            "schema".into(),
            "install".into(),
            text(&schema),
        ],
        b"",
    );
    assert_eq!(installed["status"], "ok", "{installed}");
    convert(&sibling);
    assert!(is_dir(&path));
    unavailable_without_code(open_store_with_ids(
        &owner.join("store"),
        &owner,
        &Clock,
        IDS,
    ));
    let described = engine(
        &[
            "--sql-store".into(),
            text(&path),
            "--now".into(),
            "5".into(),
            "describe".into(),
        ],
        b"{}",
    );
    assert_eq!(described["status"], "ok", "{described}");
    let domains = described["result"]["domains"].as_array().unwrap();
    assert_eq!(domains.len(), 1, "{described}");
    assert_eq!(domains[0]["domain"], "academy");
    assert_eq!(domains[0]["sha256"], hash(&other).as_str());
    assert_ne!(hash(&other), hash(SCHEMA));
    fs::remove_dir_all(owner).unwrap();

    let empty = ledger_cases::root("two-forms-empty");
    let sibling = empty.join("store.ledger");
    mkdir(&sibling);
    mkdir(&sibling.join("academy.sqlite"));
    unavailable_without_code(open_store_with_ids(
        &empty.join("store"),
        &empty,
        &Clock,
        IDS,
    ));
    assert!(is_dir(&sibling.join("academy.sqlite")));
    assert!(!sibling.join("academy.sqlite/academy.sqlite").exists());
    assert_eq!(
        names(&sibling.join("academy.sqlite")),
        Vec::<PathBuf>::new()
    );
    fs::remove_dir_all(empty).unwrap();
}
