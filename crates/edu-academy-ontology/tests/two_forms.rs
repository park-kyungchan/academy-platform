//! The ledger store as an `ont-sql` directory store: shared cases, copied
//! store parity, and refusal of symlinks, legacy regular files, mismatched
//! schema bytes, and externally planted empty directories. Every store is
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

/// The engine CLI answers only the real and effective user ids 0 and 0.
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
fn refused_unavailable(result: Result<Store>) -> Fault {
    let fault: Fault = result.err().expect("the open must be refused");
    assert_eq!(fault.message, "workflow_ledger_unavailable");
    fault
}

#[test]
fn shared_cases_on_the_sql_dir() {
    let factory = |root: &Path, owner: &Path| {
        let store = open_store_with_ids(root, owner, &Clock, IDS)?;
        let sibling = ledger_sibling(root).unwrap();
        assert!(is_dir(&sibling.join("academy.sqlite")));
        Ok(store)
    };
    ledger_cases::run(&factory);
    ledger_cases::run_ledgered(&factory);
}

#[test]
fn sql_dir_and_copy_answer_alike() {
    let owner = ledger_cases::root("sql-dir-alike");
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
    assert!(is_dir(&owner.join("a.ledger/academy.sqlite")));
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
    let first_answers = calls(&a);
    assert_eq!(first_answers[0], "Ok(false)");
    assert!(
        first_answers[1].starts_with("Err(")
            && first_answers[1].contains("workflow_attempt_fenced")
    );
    assert_eq!(first_answers[2], "Ok(true)");
    assert_eq!(first_answers[3], "Ok(true)");
    assert!(first_answers[4].starts_with("Err("));
    let refused = a.begin(&long, &third, &digest, &Clock).unwrap_err();
    assert_eq!(refused.message, "workflow_ledger_unavailable");
    assert_eq!(
        refused.properties.get("engineCode"),
        &Js::from("execution_key_too_large")
    );
    assert_eq!(first_answers, calls(&b));
    let after = reads(&a);
    assert_ne!(before, after);
    assert_eq!(after, reads(&b));
    assert!(is_dir(&owner.join("a.ledger/academy.sqlite")));
    assert!(is_dir(&owner.join("b.ledger/academy.sqlite")));
    fs::remove_dir_all(owner).unwrap();
}

#[test]
fn open_refuses_symlinks_and_files_without_mutating() {
    let owner = ledger_cases::root("sql-dir-path");
    let root = owner.join("store");
    let sibling = owner.join("store.ledger");
    let path = sibling.join("academy.sqlite");
    drop(open_store_with_ids(&root, &owner, &Clock, IDS).unwrap());
    assert!(is_dir(&path));
    let listed = names(&sibling);
    drop(open_store_with_ids(&root, &owner, &Clock, IDS).unwrap());
    assert!(is_dir(&path));
    assert_eq!(listed, names(&sibling));

    let linked = ledger_cases::root("sql-dir-symlink");
    let linked_sibling = linked.join("store.ledger");
    mkdir(&linked_sibling);
    symlink(&path, linked_sibling.join("academy.sqlite")).unwrap();
    let held = names(&path);
    refused_unavailable(open_store_with_ids(
        &linked.join("store"),
        &linked,
        &Clock,
        IDS,
    ));
    assert!(
        fs::symlink_metadata(linked_sibling.join("academy.sqlite"))
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert_eq!(held, names(&path));
    fs::remove_dir_all(linked).unwrap();

    let legacy_file = ledger_cases::root("sql-dir-legacy-file");
    let file_sibling = legacy_file.join("store.ledger");
    mkdir(&file_sibling);
    fs::write(file_sibling.join("academy.sqlite"), b"legacy").unwrap();
    refused_unavailable(open_store_with_ids(
        &legacy_file.join("store"),
        &legacy_file,
        &Clock,
        IDS,
    ));
    assert_eq!(
        fs::read(file_sibling.join("academy.sqlite")).unwrap(),
        b"legacy"
    );
    fs::remove_dir_all(legacy_file).unwrap();
    fs::remove_dir_all(owner).unwrap();
}

#[test]
fn store_of_another_schema_or_empty_dir_is_refused() {
    let owner = ledger_cases::root("sql-dir-other-schema");
    let sibling = owner.join("store.ledger");
    mkdir(&sibling);
    let schema = owner.join("other.schema.json");
    let other = format!("{SCHEMA}\n");
    fs::write(&schema, &other).unwrap();
    let path = sibling.join("academy.sqlite");
    mkdir(&path);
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
    assert!(is_dir(&path));
    let fault = refused_unavailable(open_store_with_ids(
        &owner.join("store"),
        &owner,
        &Clock,
        IDS,
    ));
    assert_eq!(
        fault.properties.get("engineCode"),
        &Js::from("schema_version_conflict")
    );
    let described = engine(
        &[
            "--store".into(),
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

    let empty = ledger_cases::root("sql-dir-empty");
    let sibling = empty.join("store.ledger");
    mkdir(&sibling);
    mkdir(&sibling.join("academy.sqlite"));
    let fault = refused_unavailable(open_store_with_ids(
        &empty.join("store"),
        &empty,
        &Clock,
        IDS,
    ));
    assert!(
        !fault.properties.has("engineCode"),
        "{:?}",
        fault.properties
    );
    assert!(is_dir(&sibling.join("academy.sqlite")));
    assert!(!sibling.join("academy.sqlite/academy.sqlite").exists());
    assert_eq!(
        names(&sibling.join("academy.sqlite")),
        Vec::<PathBuf>::new()
    );
    fs::remove_dir_all(empty).unwrap();
}
