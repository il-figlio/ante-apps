use super::*;

struct Fixture {
    dir: PathBuf,
    repo: PathBuf,
    store: CheckpointStore,
}

impl Fixture {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("ante-turn-test-{}", uuid::Uuid::new_v4()));
        let repo = dir.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        run_git(&repo, &["init"]).unwrap();
        run_git(&repo, &["config", "user.name", "Test"]).unwrap();
        run_git(&repo, &["config", "user.email", "test@example.invalid"]).unwrap();
        run_git(&repo, &["config", "core.autocrlf", "false"]).unwrap();
        std::fs::write(repo.join("a.txt"), "original\n").unwrap();
        std::fs::write(repo.join("delete.txt"), "remove me\n").unwrap();
        run_git(&repo, &["add", "."]).unwrap();
        run_git(&repo, &["commit", "-m", "initial"]).unwrap();
        Self {
            store: CheckpointStore::new(dir.join("checkpoints")),
            dir,
            repo,
        }
    }
    fn cwd(&self) -> &str {
        self.repo.to_str().unwrap()
    }
    fn write(&self, path: &str, text: &str) {
        let path = self.repo.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn records_shell_changes_and_preserves_the_index_head_and_saved_result() {
    let f = Fixture::new();
    f.write("a.txt", "user change\n");
    f.write("user.txt", "existing untracked work\n");
    run_git(&f.repo, &["add", "a.txt"]).unwrap();
    let index = std::fs::read(f.repo.join(".git/index")).unwrap();
    let head = run_git(&f.repo, &["rev-parse", "HEAD"]).unwrap();
    f.store.begin_turn("session", f.cwd(), "first").unwrap();
    // No structured edit events: the actual file state is authoritative.
    f.write("a.txt", "user change\nagent change\n");
    f.write("new.txt", "one\ntwo\n");
    std::fs::remove_file(f.repo.join("delete.txt")).unwrap();
    f.store.finish_turn("session", f.cwd(), "first").unwrap();
    let status = f.store.status("session", f.cwd()).unwrap();
    assert_eq!(
        status
            .files
            .iter()
            .map(|file| file.relative.as_str())
            .collect::<Vec<_>>(),
        ["a.txt", "delete.txt", "new.txt"]
    );
    assert_eq!(
        (status.files[0].additions, status.files[0].deletions),
        (1, 0)
    );
    for file in &status.files {
        assert!(
            file.exact && file.undoable,
            "{} ({}): exact {}, undoable {}; saved: {:?}",
            file.relative,
            file.status,
            file.exact,
            file.undoable,
            std::fs::read_to_string(f.store.session_dir("session").join("turn-review.json"))
        );
    }
    assert_eq!(std::fs::read(f.repo.join(".git/index")).unwrap(), index);
    assert_eq!(run_git(&f.repo, &["rev-parse", "HEAD"]).unwrap(), head);

    f.write("a.txt", "a later editor change\n");
    // Reopening the store proves the review survives a restart and never reads
    // later contents as though they were this turn's result.
    let reopened = CheckpointStore::new(f.dir.join("checkpoints"));
    let diff = reopened.file_diff("session", f.cwd(), "a.txt").unwrap();
    assert_eq!(diff.original, "user change\n");
    assert_eq!(diff.current, "user change\nagent change\n");
    let status = reopened.status("session", f.cwd()).unwrap();
    assert!(status.files[0].exact);
    assert!(!status.files[0].undoable);
    assert!(reopened.undo("session", f.cwd(), None).is_err());
    assert!(f.repo.join("new.txt").exists());
    assert!(!f.repo.join("delete.txt").exists());
}

#[test]
fn a_repository_without_commits_has_no_head_and_that_is_no_failure() {
    let f = Fixture::new();
    let empty = f.dir.join("empty");
    std::fs::create_dir_all(&empty).unwrap();
    run_git(&empty, &["init"]).unwrap();
    assert_eq!(read_head(&empty), Ok(None));
    let head = run_git(&f.repo, &["rev-parse", "HEAD"]).unwrap();
    assert_eq!(read_head(&f.repo), Ok(Some(String::from_utf8(head).unwrap().trim().into())));
    // A failure says why.
    std::fs::write(f.repo.join(".git/config"), "[broken").unwrap();
    assert!(read_head(&f.repo).unwrap_err().contains("config"));
}

#[test]
fn the_head_at_the_start_of_a_turn_is_read_once_more_after_a_failure_only() {
    let started = |answers: Vec<Result<Option<String>, String>>| {
        let mut left = answers.into_iter();
        let head = head_at_start(|| left.next().unwrap());
        (head, left.count())
    };
    let commit = || Ok(Some("abc".to_string()));
    let failed = || Err("no".to_string());
    assert_eq!(started(vec![commit(), failed()]), (Some("abc".into()), 1));
    assert_eq!(started(vec![Ok(None), commit()]), (None, 1));
    assert_eq!(started(vec![failed(), commit()]), (Some("abc".into()), 0));
    assert_eq!(started(vec![failed(), failed(), commit()]), (None, 1));
}

#[test]
fn each_turn_has_a_fresh_baseline_and_noop_turns_clear_the_old_card() {
    let f = Fixture::new();
    f.store.begin_turn("session", f.cwd(), "first").unwrap();
    f.write("a.txt", "first turn\n");
    f.store.finish_turn("session", f.cwd(), "first").unwrap();
    f.write("a.txt", "external edit between turns\n");
    f.store.begin_turn("session", f.cwd(), "second").unwrap();
    f.write("a.txt", "external edit between turns\nsecond turn\n");
    f.store.finish_turn("session", f.cwd(), "second").unwrap();
    let diff = f.store.file_diff("session", f.cwd(), "a.txt").unwrap();
    assert_eq!(diff.original, "external edit between turns\n");
    assert_eq!(diff.current, "external edit between turns\nsecond turn\n");
    let status = f.store.status("session", f.cwd()).unwrap();
    assert_eq!(
        (status.files[0].additions, status.files[0].deletions),
        (1, 0)
    );
    f.store.begin_turn("session", f.cwd(), "third").unwrap();
    f.store.finish_turn("session", f.cwd(), "third").unwrap();
    assert!(f.store.status("session", f.cwd()).unwrap().files.is_empty());
    assert!(f.dir.join("checkpoints/session/turns/first.json").exists());
    assert!(run_git(
        &f.repo,
        &["rev-parse", &turn_ref("session", "first", "after")]
    )
    .is_ok());
}

#[test]
fn what_the_person_did_after_an_interrupted_turn_is_not_undone_with_the_next() {
    let f = Fixture::new();
    f.store.begin_turn("session", f.cwd(), "first").unwrap();
    f.write("a.txt", "agent\n");
    f.store
        .capture("session", f.cwd(), &["a.txt".into()])
        .unwrap();
    // The app quits. The person goes on by hand, and then sends the next message.
    let reopened = CheckpointStore::new(f.dir.join("checkpoints"));
    f.write("a.txt", "agent\nmine\n");
    f.write("mine.txt", "mine\n");
    reopened.begin_turn("session", f.cwd(), "next").unwrap();
    f.write("made.txt", "agent\n");
    reopened.finish_turn("session", f.cwd(), "next").unwrap();
    let files = reopened.status("session", f.cwd()).unwrap().files;
    assert_eq!(files.iter().map(|file| (file.relative.as_str(), file.undoable)).collect::<Vec<_>>(), [("made.txt", true)]);
    reopened.undo("session", f.cwd(), None).unwrap();
    assert_eq!(std::fs::read_to_string(f.repo.join("a.txt")).unwrap(), "agent\nmine\n");
    assert!(f.repo.join("mine.txt").exists() && !f.repo.join("made.txt").exists());
    // The interrupted one is a record of its own, without an Undo.
    let first: SavedTurn =
        serde_json::from_slice(&std::fs::read(reopened.session_dir("session").join("turns/first.json")).unwrap()).unwrap();
    assert!(first.turn.shared && first.turn.head.is_none() && first.turn.after.is_some());
    assert_eq!(first.turn.edited.iter().collect::<Vec<_>>(), ["a.txt"]);
}

#[test]
fn recovers_edits_when_an_older_version_replaced_an_unfinished_baseline() {
    for committed in [false, true] {
        let f = Fixture::new();
        f.store.begin_turn("session", f.cwd(), "first").unwrap();
        f.write("a.txt", "session edit\n");
        f.write("foreign.txt", "other session\n");
        // Simulate the old Continue path losing the active metadata, but
        // leaving its original Git-backed baseline reference intact.
        let mut review = read_review(&f.store.session_dir("session"))
            .unwrap()
            .unwrap();
        review.active = None;
        write_review(&f.store.session_dir("session"), &review).unwrap();
        if committed {
            run_git(&f.repo, &["add", "a.txt"]).unwrap();
            run_git(&f.repo, &["commit", "-m", "accept edit"]).unwrap();
        }
        f.store.begin_turn("session", f.cwd(), "continue").unwrap();
        f.store.finish_turn("session", f.cwd(), "continue").unwrap();
        assert!(f.store.status("session", f.cwd()).unwrap().files.is_empty());
        f.store
            .recover_orphaned_turn("session", f.cwd(), &["removed-fixture.txt".into()])
            .unwrap();
        assert!(f.store.status("session", f.cwd()).unwrap().files.is_empty());
        f.store
            .recover_orphaned_turn("session", f.cwd(), &["a.txt".into()])
            .unwrap();
        let reopened = CheckpointStore::new(f.dir.join("checkpoints"));
        let status = reopened.status("session", f.cwd()).unwrap();
        if committed {
            assert!(status.files.is_empty());
        } else {
            assert_eq!(status.files.len(), 1);
            assert_eq!(status.files[0].relative, "a.txt");
            assert!(!status.files[0].undoable);
            let diff = reopened.file_diff("session", f.cwd(), "a.txt").unwrap();
            assert_eq!(diff.original, "original\n");
            assert_eq!(diff.current, "session edit\n");
        }
    }
}

#[test]
fn overlapping_turns_keep_exact_diffs_but_cannot_restore_shared_work() {
    let f = Fixture::new();
    f.write("a.txt", "top\n\nbottom\n");
    f.store.begin_turn("a", f.cwd(), "first").unwrap();
    f.store.begin_turn("b", f.cwd(), "second").unwrap();
    f.write("a.txt", "top edited by a\n\nbottom edited by b\n");
    for id in ["a", "b"] {
        f.store.capture(id, f.cwd(), &["a.txt".into()]).unwrap();
    }
    f.store.finish_turn("a", f.cwd(), "first").unwrap();
    f.store.finish_turn("b", f.cwd(), "second").unwrap();
    for id in ["a", "b"] {
        let status = f.store.status(id, f.cwd()).unwrap();
        assert_eq!(
            (status.files[0].additions, status.files[0].deletions),
            (2, 2)
        );
        assert!(status.files[0].exact);
        assert!(!status.files[0].undoable);
        assert!(f.store.undo(id, f.cwd(), None).is_err());
        assert_eq!(
            f.store.file_diff(id, f.cwd(), "a.txt").unwrap().current,
            "top edited by a\n\nbottom edited by b\n"
        );
    }
}

#[test]
fn shared_turns_only_review_files_with_their_own_successful_edit_events() {
    let f = Fixture::new();
    f.store.begin_turn("reader", f.cwd(), "first").unwrap();
    f.store.begin_turn("writer", f.cwd(), "second").unwrap();
    f.write("a.txt", "edited by the writer\n");
    f.store
        .capture("writer", f.cwd(), &["a.txt".into()])
        .unwrap();
    // A prepared/failed edit is not evidence that the reader changed a file.
    f.store
        .prepare("reader", f.cwd(), &["a.txt".into()])
        .unwrap();
    // The reader's temporary test fixture is removed before it finishes.
    f.write("temporary.txt", "temporary test\n");
    f.store
        .capture("reader", f.cwd(), &["temporary.txt".into()])
        .unwrap();
    std::fs::remove_file(f.repo.join("temporary.txt")).unwrap();
    f.store.finish_turn("reader", f.cwd(), "first").unwrap();
    f.store.finish_turn("writer", f.cwd(), "second").unwrap();

    let reopened = CheckpointStore::new(f.dir.join("checkpoints"));
    assert!(reopened.status("reader", f.cwd()).unwrap().files.is_empty());
    let status = reopened.status("writer", f.cwd()).unwrap();
    assert_eq!(status.files.len(), 1);
    assert_eq!(status.files[0].relative, "a.txt");
    assert!(!status.files[0].undoable);
    // The complete workspace recording is retained separately from attribution.
    assert_eq!(
        reopened
            .file_diff("reader", f.cwd(), "a.txt")
            .unwrap()
            .current,
        "edited by the writer\n"
    );
}

#[test]
fn shared_turns_with_different_edits_do_not_claim_each_others_files() {
    let f = Fixture::new();
    f.store.begin_turn("a", f.cwd(), "first").unwrap();
    f.store.begin_turn("b", f.cwd(), "second").unwrap();
    f.write("a.txt", "edited by a\n");
    // Windows strips trailing spaces from file names, so only the leading
    // space can be exercised there.
    let literal = if cfg!(windows) {
        " literal name .txt"
    } else {
        " literal name .txt "
    };
    f.write(literal, "edited by b\n");
    f.store.capture("a", f.cwd(), &["a.txt".into()]).unwrap();
    f.store
        .capture(
            "b",
            f.cwd(),
            &[f.repo.join(literal).to_string_lossy().into()],
        )
        .unwrap();
    f.store.finish_turn("a", f.cwd(), "first").unwrap();
    f.store.finish_turn("b", f.cwd(), "second").unwrap();
    for (id, relative) in [("a", "a.txt"), ("b", literal)] {
        let status = f.store.status(id, f.cwd()).unwrap();
        assert_eq!(status.files.len(), 1);
        assert_eq!(status.files[0].relative, relative);
    }
}

#[test]
fn old_shared_recordings_without_edit_evidence_do_not_claim_workspace_changes() {
    let f = Fixture::new();
    f.store.begin_turn("reader", f.cwd(), "first").unwrap();
    f.store.begin_turn("writer", f.cwd(), "second").unwrap();
    f.write("a.txt", "foreign change\n");
    f.store.finish_turn("reader", f.cwd(), "first").unwrap();
    let path = f.dir.join("checkpoints/reader/turn-review.json");
    let mut review: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    review["latest"].as_object_mut().unwrap().remove("edited");
    std::fs::write(path, serde_json::to_vec(&review).unwrap()).unwrap();
    let reopened = CheckpointStore::new(f.dir.join("checkpoints"));
    assert!(reopened.status("reader", f.cwd()).unwrap().files.is_empty());
}

#[test]
fn nested_turns_share_work_but_sibling_path_prefixes_do_not() {
    let f = Fixture::new();
    f.write("nested/a.txt", "child baseline\n");
    f.write("nested-other/a.txt", "sibling baseline\n");
    let child = f.repo.join("nested");
    let sibling = f.repo.join("nested-other");
    let child_cwd = child.to_str().unwrap();
    let sibling_cwd = sibling.to_str().unwrap();

    f.store.begin_turn("child", child_cwd, "first").unwrap();
    f.store.begin_turn("sibling", sibling_cwd, "first").unwrap();
    f.write("nested/a.txt", "independent child change\n");
    f.store.finish_turn("child", child_cwd, "first").unwrap();
    let status = f.store.status("child", child_cwd).unwrap();
    assert_eq!(status.files.len(), 1);
    assert!(status.files[0].undoable);
    f.store
        .finish_turn("sibling", sibling_cwd, "first")
        .unwrap();

    f.store.begin_turn("parent", f.cwd(), "second").unwrap();
    f.store.begin_turn("child", child_cwd, "second").unwrap();
    f.write("nested/a.txt", "shared parent and child change\n");
    f.store
        .capture("parent", f.cwd(), &["nested/a.txt".into()])
        .unwrap();
    f.store
        .capture("child", child_cwd, &["a.txt".into()])
        .unwrap();
    f.store.finish_turn("parent", f.cwd(), "second").unwrap();
    f.store.finish_turn("child", child_cwd, "second").unwrap();
    for (id, cwd) in [("parent", f.cwd()), ("child", child_cwd)] {
        let status = f.store.status(id, cwd).unwrap();
        assert_eq!(status.files.len(), 1);
        assert!(status.files[0].exact);
        assert!(!status.files[0].undoable);
        assert!(f.store.undo(id, cwd, None).is_err());
    }
}

#[test]
fn undo_restores_only_recorded_files_and_keep_retains_history() {
    let f = Fixture::new();
    f.write("user.txt", "user baseline\n");
    f.store.begin_turn("session", f.cwd(), "first").unwrap();
    f.write("a.txt", "agent\n");
    f.write("user.txt", "user baseline\nagent addition\n");
    f.write("new.txt", "created\n");
    std::fs::remove_file(f.repo.join("delete.txt")).unwrap();
    f.store.finish_turn("session", f.cwd(), "first").unwrap();
    f.write("unrelated.txt", "later work\n");
    let index = std::fs::read(f.repo.join(".git/index")).unwrap();
    f.store.keep("session", f.cwd(), Some("a.txt")).unwrap();
    f.store.undo("session", f.cwd(), None).unwrap();
    assert_eq!(
        std::fs::read_to_string(f.repo.join("a.txt")).unwrap(),
        "agent\n"
    );
    assert_eq!(
        std::fs::read_to_string(f.repo.join("user.txt")).unwrap(),
        "user baseline\n"
    );
    assert_eq!(
        std::fs::read_to_string(f.repo.join("delete.txt")).unwrap(),
        "remove me\n"
    );
    assert!(f.repo.join("unrelated.txt").exists());
    assert!(!f.repo.join("new.txt").exists());
    assert!(f.store.status("session", f.cwd()).unwrap().files.is_empty());
    assert_eq!(std::fs::read(f.repo.join(".git/index")).unwrap(), index);
    assert!(f.dir.join("checkpoints/session/turns/first.json").exists());
    f.store.forget("session").unwrap();
    assert!(run_git(
        &f.repo,
        &["for-each-ref", &format!("{}session/", crate::desktop_storage::CHECKPOINT_REFS)]
    )
    .unwrap()
    .is_empty());
}

#[test]
fn failures_and_incomplete_turns_never_fall_back_to_the_previous_result() {
    let f = Fixture::new();
    f.store.begin_turn("session", f.cwd(), "first").unwrap();
    f.write("a.txt", "first\n");
    f.store.finish_turn("session", f.cwd(), "first").unwrap();
    f.store.begin_turn("session", f.cwd(), "second").unwrap();
    assert!(f
        .store
        .status("session", f.cwd())
        .unwrap_err()
        .contains("without a final"));
    // Stale completion from a cancelled turn must not settle a newer turn.
    f.store.finish_turn("session", f.cwd(), "first").unwrap();
    assert!(f.store.status("session", f.cwd()).is_err());
    run_git(&f.repo, &["config", "core.sparseCheckout", "true"]).unwrap();
    assert!(f.store.finish_turn("session", f.cwd(), "second").is_err());
    assert!(f
        .store
        .status("session", f.cwd())
        .unwrap_err()
        .contains("sparse"));
    run_git(&f.repo, &["config", "core.sparseCheckout", "false"]).unwrap();
    f.store.begin_turn("session", f.cwd(), "third").unwrap();
    f.store.finish_turn("session", f.cwd(), "third").unwrap();
    assert!(f.store.status("session", f.cwd()).unwrap().files.is_empty());
}

#[test]
fn records_empty_binary_and_unusual_paths_without_the_old_file_limit() {
    let f = Fixture::new();
    f.write(".gitignore", "ignored/\n");
    f.store.begin_turn("session", f.cwd(), "first").unwrap();
    f.write("ignored/file.txt", "ignored\n");
    for index in 0..501 {
        f.write(&format!("new/{index}.txt"), "");
    }
    f.write("binary.bin", "\0binary");
    let path = if cfg!(windows) {
        "café name.txt"
    } else {
        "café\tname\n.txt"
    };
    f.write(path, "new\n");
    f.store.finish_turn("session", f.cwd(), "first").unwrap();
    let status = f.store.status("session", f.cwd()).unwrap();
    assert_eq!(status.files.len(), 503);
    assert!(status
        .files
        .iter()
        .any(|file| file.relative == path && file.additions == 1));
    assert!(
        f.store
            .file_diff("session", f.cwd(), "binary.bin")
            .unwrap()
            .binary
    );
    assert_eq!(
        f.store.file_diff("session", f.cwd(), path).unwrap().current,
        "new\n"
    );
}

#[test]
fn commits_during_the_turn_clear_review_but_preserve_the_recorded_diff() {
    let f = Fixture::new();
    f.store.begin_turn("session", f.cwd(), "first").unwrap();
    f.write("a.txt", "committed during the turn\n");
    run_git(&f.repo, &["add", "."]).unwrap();
    run_git(&f.repo, &["commit", "-m", "agent changes"]).unwrap();
    f.store.finish_turn("session", f.cwd(), "first").unwrap();
    assert!(run_git(&f.repo, &["status", "--porcelain"])
        .unwrap()
        .is_empty());
    assert!(f.store.status("session", f.cwd()).unwrap().files.is_empty());
    let diff = f.store.file_diff("session", f.cwd(), "a.txt").unwrap();
    assert_eq!(diff.original, "original\n");
    assert_eq!(diff.current, "committed during the turn\n");
}

#[test]
fn commits_after_the_turn_clear_modified_created_and_deleted_files() {
    let f = Fixture::new();
    f.store.begin_turn("session", f.cwd(), "first").unwrap();
    f.write("a.txt", "agent change\n");
    f.write("new.txt", "new file\n");
    std::fs::remove_file(f.repo.join("delete.txt")).unwrap();
    f.store.finish_turn("session", f.cwd(), "first").unwrap();
    assert_eq!(f.store.status("session", f.cwd()).unwrap().files.len(), 3);

    // The commit can include further edits made after the recorded turn.
    f.write("a.txt", "agent change\nuser addition\n");
    run_git(&f.repo, &["add", "-A"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "accept changes"]).unwrap();
    assert!(f.store.status("session", f.cwd()).unwrap().files.is_empty());
    assert_eq!(
        f.store
            .file_diff("session", f.cwd(), "a.txt")
            .unwrap()
            .current,
        "agent change\n"
    );
    assert!(f.dir.join("checkpoints/session/turns/first.json").exists());
}

#[test]
fn unrelated_and_partial_commits_preserve_pending_files_and_exact_counts() {
    let f = Fixture::new();
    f.store.begin_turn("session", f.cwd(), "first").unwrap();
    f.write("a.txt", "agent change\n");
    f.write("new.txt", "new file\n");
    f.store.finish_turn("session", f.cwd(), "first").unwrap();

    f.write("unrelated.txt", "other work\n");
    run_git(&f.repo, &["add", "unrelated.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "unrelated work"]).unwrap();
    assert_eq!(f.store.status("session", f.cwd()).unwrap().files.len(), 2);

    run_git(&f.repo, &["add", "a.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "accept one file"]).unwrap();
    let status = f.store.status("session", f.cwd()).unwrap();
    assert_eq!(status.files.len(), 1);
    assert_eq!(status.files[0].relative, "new.txt");
    assert_eq!(
        (status.files[0].additions, status.files[0].deletions),
        (1, 0)
    );
    assert!(status.files[0].exact);
    assert!(!status.files[0].undoable);
}

#[test]
fn committing_only_part_of_a_files_changes_keeps_it_pending() {
    let f = Fixture::new();
    f.store.begin_turn("session", f.cwd(), "first").unwrap();
    f.write("a.txt", "first change\nsecond change\n");
    f.store.finish_turn("session", f.cwd(), "first").unwrap();
    f.write("a.txt", "first change\n");
    run_git(&f.repo, &["add", "a.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "accept part of the file"]).unwrap();
    f.write("a.txt", "first change\nsecond change\n");
    let status = f.store.status("session", f.cwd()).unwrap();
    assert_eq!(status.files.len(), 1);
    assert_eq!(status.files[0].relative, "a.txt");
    assert_eq!(
        (status.files[0].additions, status.files[0].deletions),
        (2, 1)
    );
}

#[test]
fn committed_results_do_not_reappear_after_later_edits_or_restarts() {
    let f = Fixture::new();
    f.store.begin_turn("session", f.cwd(), "first").unwrap();
    f.write("a.txt", "agent change\n");
    f.store.finish_turn("session", f.cwd(), "first").unwrap();
    run_git(&f.repo, &["add", "a.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "accept changes"]).unwrap();
    // A later edit must not keep the already committed turn's card alive.
    f.write("a.txt", "later editor change\n");
    assert!(f.store.status("session", f.cwd()).unwrap().files.is_empty());

    run_git(&f.repo, &["add", "a.txt"]).unwrap();
    run_git(&f.repo, &["commit", "-m", "later work"]).unwrap();
    f.write("a.txt", "another editor change\n");
    let reopened = CheckpointStore::new(f.dir.join("checkpoints"));
    assert!(reopened
        .status("session", f.cwd())
        .unwrap()
        .files
        .is_empty());
    assert_eq!(
        reopened
            .file_diff("session", f.cwd(), "a.txt")
            .unwrap()
            .current,
        "agent change\n"
    );
}

#[test]
fn commits_clear_review_in_nested_workspaces_and_repositories_without_head() {
    let f = Fixture::new();
    let nested = f.repo.join("nested");
    let unborn = f.dir.join("unborn");
    std::fs::create_dir(&nested).unwrap();
    std::fs::create_dir(&unborn).unwrap();
    run_git(&unborn, &["init"]).unwrap();
    run_git(&unborn, &["config", "user.name", "Test"]).unwrap();
    run_git(&unborn, &["config", "user.email", "test@example.invalid"]).unwrap();

    for (session, root) in [("nested", nested), ("unborn", unborn)] {
        let cwd = root.to_str().unwrap();
        let pending = "café pending.txt";
        f.store.begin_turn(session, cwd, "first").unwrap();
        std::fs::write(root.join("committed.txt"), "accepted\n").unwrap();
        std::fs::write(root.join(pending), "pending\n").unwrap();
        f.store.finish_turn(session, cwd, "first").unwrap();
        run_git(&root, &["add", "committed.txt"]).unwrap();
        run_git(&root, &["commit", "-m", "accept one file"]).unwrap();
        let status = f.store.status(session, cwd).unwrap();
        assert_eq!(status.files.len(), 1);
        assert_eq!(status.files[0].relative, pending);
        run_git(&root, &["add", pending]).unwrap();
        run_git(&root, &["commit", "-m", "accept remaining work"]).unwrap();
        assert!(f.store.status(session, cwd).unwrap().files.is_empty());
    }
}

#[test]
fn linked_worktrees_have_independent_recordings_and_indexes() {
    let f = Fixture::new();
    let linked = f.dir.join("linked");
    run_git(
        &f.repo,
        &["worktree", "add", "-b", "linked", linked.to_str().unwrap()],
    )
    .unwrap();
    let cwd = linked.to_str().unwrap();
    let git_dir = run_git(&linked, &["rev-parse", "--absolute-git-dir"]).unwrap();
    let index_path = PathBuf::from(String::from_utf8(git_dir).unwrap().trim()).join("index");
    let index = std::fs::read(&index_path).unwrap();
    f.store.begin_turn("main", f.cwd(), "first").unwrap();
    f.store.begin_turn("linked", cwd, "second").unwrap();
    f.write("a.txt", "main change\n");
    std::fs::write(linked.join("delete.txt"), "linked change\n").unwrap();
    f.store.finish_turn("main", f.cwd(), "first").unwrap();
    f.store.finish_turn("linked", cwd, "second").unwrap();
    assert_eq!(
        f.store.status("main", f.cwd()).unwrap().files[0].relative,
        "a.txt"
    );
    let status = f.store.status("linked", cwd).unwrap();
    assert_eq!(status.files.len(), 1);
    assert_eq!(status.files[0].relative, "delete.txt");
    assert!(status.files[0].undoable);
    assert_eq!(std::fs::read(&index_path).unwrap(), index);
    f.store.undo("linked", cwd, None).unwrap();
    assert_eq!(
        std::fs::read_to_string(f.repo.join("a.txt")).unwrap(),
        "main change\n"
    );
}

#[cfg(unix)]
#[test]
fn preserves_literal_paths_and_records_modes_and_symlinks_safely() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let f = Fixture::new();
    run_git(&f.repo, &["config", "core.fileMode", "true"]).unwrap();
    let path = " literal => name .txt ";
    f.write(path, "baseline\n");
    f.store.begin_turn("session", f.cwd(), "first").unwrap();
    f.write(path, "changed\n");
    std::fs::set_permissions(f.repo.join("a.txt"), std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::rename(f.repo.join("delete.txt"), f.repo.join("renamed.txt")).unwrap();
    symlink("a.txt", f.repo.join("link.txt")).unwrap();
    f.store.finish_turn("session", f.cwd(), "first").unwrap();
    let status = f.store.status("session", f.cwd()).unwrap();
    assert_eq!(status.files.len(), 5);
    let link = status
        .files
        .iter()
        .find(|file| file.relative == "link.txt")
        .unwrap();
    assert!(link.exact);
    assert!(!link.undoable);
    let diff = f.store.file_diff("session", f.cwd(), path).unwrap();
    assert_eq!(diff.original, "baseline\n");
    assert_eq!(diff.current, "changed\n");
    f.store.undo("session", f.cwd(), Some(path)).unwrap();
    assert_eq!(
        std::fs::read_to_string(f.repo.join(path)).unwrap(),
        "baseline\n"
    );
    f.store.undo("session", f.cwd(), Some("a.txt")).unwrap();
    assert_eq!(file_mode(&f.repo.join("a.txt")).unwrap() & 0o111, 0);
    for path in ["../a.txt", "/a.txt", "a/../a.txt", "./a.txt", ".git/config"] {
        assert!(f.store.file_diff("session", f.cwd(), path).is_err());
    }
}

#[test]
fn checkpoints_scope_nested_workspaces_and_repositories_without_head() {
    let f = Fixture::new();
    f.write("nested/a.txt", "nested\n");
    let cwd = f.repo.join("nested");
    let cwd = cwd.to_str().unwrap();
    f.store.begin_turn("nested", cwd, "first").unwrap();
    f.write("nested/a.txt", "nested\nchanged\n");
    f.write("a.txt", "outside scope\n");
    f.store.finish_turn("nested", cwd, "first").unwrap();
    let status = f.store.status("nested", cwd).unwrap();
    assert_eq!(status.files.len(), 1);
    assert_eq!(status.files[0].relative, "a.txt");
    assert_eq!(
        f.store.file_diff("nested", cwd, "a.txt").unwrap().current,
        "nested\nchanged\n"
    );
    f.store.undo("nested", cwd, None).unwrap();
    assert_eq!(
        std::fs::read_to_string(f.repo.join("a.txt")).unwrap(),
        "outside scope\n"
    );

    let unborn = f.dir.join("unborn");
    std::fs::create_dir(&unborn).unwrap();
    run_git(&unborn, &["init"]).unwrap();
    let cwd = unborn.to_str().unwrap();
    f.store.begin_turn("unborn", cwd, "first").unwrap();
    std::fs::write(unborn.join("new.txt"), "new\n").unwrap();
    f.store.finish_turn("unborn", cwd, "first").unwrap();
    assert_eq!(f.store.status("unborn", cwd).unwrap().files[0].additions, 1);
    f.store.undo("unborn", cwd, None).unwrap();
    assert!(!unborn.join("new.txt").exists());
}

#[test]
fn only_the_newest_turns_keep_their_checkpoints() {
    let f = Fixture::new();
    for n in 0..KEPT_TURNS + 3 {
        let id = format!("turn-{n}");
        f.store.begin_turn("session", f.cwd(), &id).unwrap();
        f.write("a.txt", &format!("version {n}\n"));
        f.store.finish_turn("session", f.cwd(), &id).unwrap();
    }
    let turns = f.dir.join("checkpoints/session/turns");
    assert_eq!(std::fs::read_dir(&turns).unwrap().count(), KEPT_TURNS);
    let refs = run_git(
        &f.repo,
        &["for-each-ref", &format!("{}session/", crate::desktop_storage::CHECKPOINT_REFS)],
    )
    .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&refs).lines().count(),
        KEPT_TURNS * 2
    );
    assert!(!turns.join("turn-2.json").exists() && turns.join("turn-3.json").exists());
    f.store.undo("session", f.cwd(), None).unwrap();
    assert_eq!(
        std::fs::read_to_string(f.repo.join("a.txt")).unwrap(),
        format!("version {}\n", KEPT_TURNS + 1)
    );
}

/// Each changes what Git ignores, or makes Git see an ignored file.
#[test]
fn a_file_that_git_ignored_before_the_turn_is_never_deleted_by_undo() {
    type Turn = fn(&Fixture);
    let cases: [(&str, Turn); 6] = [
        ("the top .gitignore", |f| f.write(".gitignore", "")),
        ("one in a folder", |f| f.write("sub/.gitignore", "!*.key\n")),
        ("info/exclude", |f| f.write(".git/info/exclude", "")),
        ("core.excludesFile", |f| drop(run_git(&f.repo, &["config", "--unset", "core.excludesFile"]).unwrap())),
        ("git add -f", |f| drop(run_git(&f.repo, &["add", "-f", ".env", "data/db", "sub/a.key", "local.txt", "mine.txt"]).unwrap())),
        ("all of them", |f| {
            f.write(".gitignore", "");
            f.write("sub/.gitignore", "!*.key\n");
            f.write(".git/info/exclude", "");
            run_git(&f.repo, &["config", "--unset", "core.excludesFile"]).unwrap();
            f.write("data/new.txt", "made in the ignored folder\n");
        }),
    ];
    for (name, turn) in cases {
        let f = Fixture::new();
        f.write(".gitignore", ".env\ndata/\n*.key\n");
        run_git(&f.repo, &["add", "."]).unwrap();
        run_git(&f.repo, &["commit", "-m", "rules"]).unwrap();
        std::fs::write(f.dir.join("global"), "mine.txt\n").unwrap();
        run_git(&f.repo, &["config", "core.excludesFile", f.dir.join("global").to_str().unwrap()]).unwrap();
        // The rules in another file are a setting that is asked about.
        crate::git_settings::allow_for_test(&f.repo);
        f.write(".git/info/exclude", "local.txt\n");
        let mine = [".env", "data/db", "sub/a.key", "local.txt", "mine.txt"];
        for file in mine {
            f.write(file, "mine\n");
        }
        f.store.begin_turn("session", f.cwd(), "one").unwrap();
        turn(&f);
        f.write("made.txt", "agent\n");
        f.write("sub/made.txt", "agent\n");
        f.store.finish_turn("session", f.cwd(), "one").unwrap();
        let status = f.store.status("session", f.cwd()).unwrap();
        for file in &status.files {
            let old = mine.contains(&file.relative.as_str()) || file.relative.starts_with("data/");
            assert_eq!((file.undoable, file.why.is_some()), (!old, old), "{name}: {}", file.relative);
        }
        let shown = status.files.iter().any(|file| file.why.is_some());
        assert_eq!(shown, !matches!(name, "git add -f"), "{name}");
        // Undo of everything, and then of each file alone.
        let some = status.files.iter().any(|file| file.why.is_none());
        let all = f.store.undo("session", f.cwd(), None);
        assert_eq!(all.is_err(), !some, "{name}");
        if let Ok(left) = all {
            assert_eq!(!left.files.is_empty(), shown, "{name}");
            assert!(left.files.iter().all(|file| file.why.is_some()), "{name}");
        }
        for file in &status.files {
            let _ = f.store.undo("session", f.cwd(), Some(&file.relative));
        }
        for file in mine {
            assert_eq!(std::fs::read_to_string(f.repo.join(file)).unwrap(), "mine\n", "{name}: {file}");
        }
        assert!(!f.repo.join("made.txt").exists() && !f.repo.join("sub/made.txt").exists(), "{name}");
    }
}

#[test]
fn a_recording_without_the_list_of_ignored_files_does_not_offer_to_delete() {
    let f = Fixture::new();
    f.store.begin_turn("session", f.cwd(), "one").unwrap();
    f.write("a.txt", "agent\n");
    f.write("new.txt", "agent\n");
    f.store.finish_turn("session", f.cwd(), "one").unwrap();
    let path = f.store.session_dir("session").join("turn-review.json");
    let mut saved: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert!(saved["latest"].as_object_mut().unwrap().remove("ignored").unwrap().is_array());
    std::fs::write(&path, saved.to_string()).unwrap();
    let status = f.store.status("session", f.cwd()).unwrap();
    let new = status.files.iter().find(|file| file.relative == "new.txt").unwrap();
    assert!(!new.undoable && new.why.as_ref().unwrap().contains("not known"));
    // The rest goes back. That one stays, and stays listed.
    let left = f.store.undo("session", f.cwd(), None).unwrap().files;
    assert_eq!(left.iter().map(|file| file.relative.as_str()).collect::<Vec<_>>(), ["new.txt"]);
    assert!(f.store.undo("session", f.cwd(), None).unwrap_err().contains("new.txt"));
    assert!(f.repo.join("new.txt").exists());
    assert_eq!(std::fs::read_to_string(f.repo.join("a.txt")).unwrap(), "original\n");
}

#[test]
fn files_of_a_repository_inside_the_project_are_not_taken_for_new_ones() {
    let f = Fixture::new();
    f.write("inner/mine.txt", "mine\n");
    let inner = f.repo.join("inner");
    run_git(&inner, &["init"]).unwrap();
    run_git(&inner, &["add", "."]).unwrap();
    run_git(&inner, &["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-m", "inner"]).unwrap();
    f.store.begin_turn("session", f.cwd(), "one").unwrap();
    std::fs::remove_dir_all(inner.join(".git")).unwrap();
    f.store.finish_turn("session", f.cwd(), "one").unwrap();
    let status = f.store.status("session", f.cwd()).unwrap();
    assert!(status.files.iter().any(|file| file.relative == "inner/mine.txt" && !file.undoable));
    let _ = f.store.undo("session", f.cwd(), Some("inner/mine.txt"));
    assert_eq!(std::fs::read_to_string(inner.join("mine.txt")).unwrap(), "mine\n");
}

#[test]
fn undo_keeps_what_is_saved_while_it_runs_and_says_what_it_did() {
    let f = Fixture::new();
    f.store.begin_turn("session", f.cwd(), "one").unwrap();
    for file in ["a.txt", "b.txt", "c.txt"] {
        f.write(file, "agent\n");
    }
    f.store.finish_turn("session", f.cwd(), "one").unwrap();
    // Both kinds: one is restored, one deleted. Written after the first look at all of them.
    let error = f
        .store
        .undo_turn_with("session", f.cwd(), None, |file| {
            if file == "a.txt" {
                f.write("a.txt", "mine\n");
                f.write("c.txt", "mine\n");
            }
        })
        .err()
        .unwrap();
    assert_eq!(error, "Not undone: a.txt (it changed meanwhile), c.txt (it changed meanwhile). Undone: b.txt.");
    let read = |file: &str| std::fs::read_to_string(f.repo.join(file)).unwrap();
    assert_eq!((read("a.txt").as_str(), read("c.txt").as_str()), ("mine\n", "mine\n"));
    assert!(!f.repo.join("b.txt").exists());
    let left = f.store.status("session", f.cwd()).unwrap();
    assert_eq!(left.files.iter().map(|file| file.relative.as_str()).collect::<Vec<_>>(), ["a.txt", "c.txt"]);
}

#[test]
fn a_file_that_the_turn_only_moved_here_is_never_deleted_by_undo() {
    let f = Fixture::new();
    f.write(".gitignore", ".env\n");
    f.write(".env", "mine\n");
    std::fs::write(f.dir.join("outside.txt"), "mine\n").unwrap();
    f.store.begin_turn("session", f.cwd(), "one").unwrap();
    std::fs::rename(f.repo.join(".env"), f.repo.join("env.txt")).unwrap();
    std::fs::rename(f.dir.join("outside.txt"), f.repo.join("inside.txt")).unwrap();
    f.write("made.txt", "agent\n");
    f.store.finish_turn("session", f.cwd(), "one").unwrap();
    let files = f.store.status("session", f.cwd()).unwrap().files;
    let undoable: Vec<_> = files.iter().map(|file| (file.relative.as_str(), file.undoable)).collect();
    assert_eq!(undoable, [("env.txt", false), ("inside.txt", false), ("made.txt", true)]);
    assert!(files[0].why.as_ref().unwrap().contains("moved or renamed"));
    for file in &files {
        let _ = f.store.undo("session", f.cwd(), Some(&file.relative));
    }
    for file in ["env.txt", "inside.txt"] {
        assert_eq!(std::fs::read_to_string(f.repo.join(file)).unwrap(), "mine\n");
    }
    assert!(!f.repo.join("made.txt").exists());
}

/// As nbstripout: what is in a line `result: …` never gets to git. The smudge gives back what git has.
#[cfg(unix)]
fn notebooks(f: &Fixture, clean: &str) {
    f.write(".gitattributes", "*.ipynb filter=nb.strip\n*.crlf text eol=crlf\n");
    run_git(&f.repo, &["config", "filter.nb.strip.clean", clean]).unwrap();
    crate::git_settings::allow_for_test(&f.repo);
    run_git(&f.repo, &["config", "filter.nb.strip.smudge", "cat"]).unwrap();
    crate::git_settings::allow_for_test(&f.repo);
    f.write("old.ipynb", "code 1\n");
    run_git(&f.repo, &["add", "."]).unwrap();
    run_git(&f.repo, &["commit", "-m", "notebooks"]).unwrap();
}

#[cfg(unix)]
#[test]
fn undo_moves_to_the_trash_what_git_has_not_all_of() {
    let f = Fixture::new();
    notebooks(&f, "sed /^result/d");
    let trash = f.dir.join("trash");
    std::fs::create_dir_all(&trash).unwrap();
    f.store.begin_turn("session", f.cwd(), "one").unwrap();
    for (file, text) in [("old.ipynb", "code 2\n"), ("new.ipynb", "code 2\n"), ("plain.ipynb", "code\n"), ("made.txt", "agent\n"), ("ends.crlf", "a\r\nb\r\n")] {
        f.write(file, text);
    }
    f.store.finish_turn("session", f.cwd(), "one").unwrap();
    // The person runs both. For git nothing changed.
    f.write("old.ipynb", "code 2\nresult: mine\n");
    f.write("new.ipynb", "code 2\nresult: mine too\n");
    let status = f.store.undo("session", f.cwd(), None).unwrap();
    assert_eq!((status.files.len(), status.trashed), (0, vec!["new.ipynb".to_string(), "old.ipynb".into()]));
    let read = |path: PathBuf| std::fs::read_to_string(path).unwrap();
    assert_eq!(read(f.repo.join("old.ipynb")), "code 1\n");
    assert_eq!(read(trash.join("old.ipynb")), "code 2\nresult: mine\n");
    assert_eq!(read(trash.join("new.ipynb")), "code 2\nresult: mine too\n");
    // What git has whole goes as before, also with other line ends.
    assert_eq!(std::fs::read_dir(&trash).unwrap().count(), 2);
    for file in ["new.ipynb", "plain.ipynb", "made.txt", "ends.crlf"] {
        assert!(!f.repo.join(file).exists(), "{file}");
    }
}

#[cfg(unix)]
#[test]
fn undo_leaves_a_file_that_git_has_not_all_of_when_the_trash_fails() {
    let f = Fixture::new();
    notebooks(&f, "sed /^result/d");
    f.store.begin_turn("session", f.cwd(), "one").unwrap();
    f.write("new.ipynb", "code\n");
    f.write("old.ipynb", "code 2\n");
    f.write("made.txt", "agent\n");
    f.store.finish_turn("session", f.cwd(), "one").unwrap();
    f.write("new.ipynb", "code\nresult: mine\n");
    f.write("old.ipynb", "code 2\nresult: mine\n");
    let error = f.store.undo("session", f.cwd(), None).unwrap_err();
    assert!(error.contains("new.ipynb (Git has not all of it") && error.contains("Undone: made.txt."), "{error}");
    let read = |file: &str| std::fs::read_to_string(f.repo.join(file)).unwrap();
    assert_eq!((read("new.ipynb").as_str(), read("old.ipynb").as_str()), ("code\nresult: mine\n", "code 2\nresult: mine\n"));
}

#[cfg(unix)]
#[test]
fn a_file_in_lfs_is_compared_by_its_pointer_and_never_fetched() {
    use sha2::Digest;
    let f = Fixture::new();
    let bytes = "a picture\n";
    let pointer = format!("version https://git-lfs.github.com/spec/v1\noid sha256:{:x}\nsize {}\n", sha2::Sha256::digest(bytes), bytes.len());
    std::fs::write(f.dir.join("pointer"), &pointer).unwrap();
    f.write(".gitattributes", "*.png filter=lfs\n");
    run_git(&f.repo, &["config", "filter.lfs.clean", &format!("cat '{}'", f.dir.join("pointer").display())]).unwrap();
    crate::git_settings::allow_for_test(&f.repo);
    run_git(&f.repo, &["config", "filter.lfs.smudge", &format!("touch '{}'", f.dir.join("fetched").display())]).unwrap();
    crate::git_settings::allow_for_test(&f.repo);
    f.write("a.png", bytes);
    let oid = run_git(&f.repo, &["hash-object", "-w", "--path=a.png", "--", "a.png"]).unwrap();
    let oid = String::from_utf8(oid).unwrap().trim().to_string();
    assert!(crate::git_whole::has_all(&f.repo, "a.png", &oid));
    f.write("a.png", "other\n");
    assert!(!crate::git_whole::has_all(&f.repo, "a.png", &oid));
    assert!(!f.dir.join("fetched").exists());
}

/// A recording made without the filter would hold a file as it lies there, and Undo would write that back.
#[cfg(unix)]
#[test]
fn a_turn_is_recorded_without_undo_until_the_filters_are_allowed() {
    let f = Fixture::new();
    let ran = f.dir.join("ran");
    run_git(&f.repo, &["config", "core.hooksPath", ".husky"]).unwrap();
    f.store.begin_turn("hooks", f.cwd(), "one").unwrap();
    f.store.finish_turn("hooks", f.cwd(), "one").unwrap();
    f.write(".gitattributes", "*.txt filter=x\n");
    // Written into the file: the app itself asks before it changes these settings any further.
    let config = f.repo.join(".git/config");
    let text = std::fs::read_to_string(&config).unwrap();
    std::fs::write(&config, format!("{text}[filter \"x\"]\n\tclean = \"touch '{}'; cat\"\n", ran.display())).unwrap();
    f.write("new.txt", "one\n");
    let error = f.store.begin_turn("session", f.cwd(), "one").unwrap_err();
    assert!(error.contains("that nobody has allowed yet") && error.contains("no Undo") && !error.contains("filter.x"), "{error}");
    assert!(!ran.exists());
    crate::git_settings::allow_for_test(&f.repo);
    // Changed by the turn itself, as an install does.
    f.store.begin_turn("other", f.cwd(), "one").unwrap();
    std::fs::write(&config, format!("{text}[filter \"x\"]\n\tclean = \"cat; touch '{}'\"\n", ran.display())).unwrap();
    std::fs::remove_file(&ran).unwrap();
    let error = f.store.finish_turn("other", f.cwd(), "one").unwrap_err();
    assert!(error.contains("no Undo") && !error.contains("filter.x") && !ran.exists(), "{error}");
    crate::git_settings::allow_for_test(&f.repo);
    f.store.begin_turn("session", f.cwd(), "two").unwrap();
    assert!(ran.exists());
    f.write("new.txt", "two\n");
    f.store.finish_turn("session", f.cwd(), "two").unwrap();
    // Changed after the Yes: Undo asks before it touches anything.
    run_git(&f.repo, &["config", "filter.x.smudge", "cat"]).unwrap();
    assert!(f.store.undo("session", f.cwd(), None).unwrap_err().starts_with("PROJECT_FILES:"));
    assert_eq!(std::fs::read_to_string(f.repo.join("new.txt")).unwrap(), "two\n");
    crate::git_settings::allow_for_test(&f.repo);
    f.store.undo("session", f.cwd(), None).unwrap();
    assert_eq!(std::fs::read_to_string(f.repo.join("new.txt")).unwrap(), "one\n");
}
