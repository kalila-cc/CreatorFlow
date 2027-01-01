use super::*;
use std::fs;
use uuid::Uuid;

fn fixture(root: &Path, code: &str) -> Release {
    let src = root.join(Uuid::new_v4().simple().to_string());
    fs::create_dir(&src).unwrap();
    write(
        &src.join("manifest.json"),
        &json!({
            "manifest_version":3, "version":"1.0.0", "short_name":"CreatorFlow",
            "background":{"service_worker":"background.js"}
        }),
    )
    .unwrap();
    for file in [
        "background.js",
        "content.js",
        "options.html",
        "sidepanel.html",
    ] {
        fs::write(src.join(file), code).unwrap();
    }
    write(&src.join("creatorflow-build.json"), &json!({"marker":null})).unwrap();
    let build = Build {
        version: "1.0.0".into(),
        sha256: extension_hash(&src, None).unwrap(),
    };
    let archives = root.join("extensions");
    fs::create_dir_all(&archives).unwrap();
    fs::rename(src, archives.join(&build.sha256)).unwrap();
    Release {
        installation: "a".repeat(32),
        server: build.clone(),
        extension: build,
    }
}

#[test]
fn chrome_card_keeps_the_original_name_and_version_without_internal_ids() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let release = fixture(root, "worker");
    let dist = extension_path(root, &release.extension).unwrap();
    let live = root.join("Chrome");
    fs::rename(prepare_chrome(root, &release).unwrap(), &live).unwrap();
    assert_eq!(
        fs::read(live.join("manifest.json")).unwrap(),
        fs::read(dist.join("manifest.json")).unwrap()
    );
    let metadata = live.join("creatorflow-build.json");
    assert_eq!(
        read::<Value>(&metadata).unwrap()["marker"],
        marker(&release)
    );
    verify_chrome(root, &release).unwrap();
    write(&metadata, &json!({"marker":null})).unwrap();
    assert!(verify_chrome(root, &release).is_err());
}

#[test]
fn legacy_card_can_be_verified_and_upgraded_without_reusing_its_long_version() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let mut old = fixture(root, "old");
    let source = extension_path(root, &old.extension).unwrap();
    fs::remove_file(source.join("creatorflow-build.json")).unwrap();
    old.extension.sha256 = extension_hash(&source, None).unwrap();
    let archive = root.join("extensions").join(&old.extension.sha256);
    fs::rename(source, &archive).unwrap();
    let live = root.join("Chrome");
    extension_hash(&archive, Some(&live)).unwrap();
    let mut legacy: Value = read(&live.join("manifest.json")).unwrap();
    legacy["version_name"] = json!(marker(&old));
    write(&live.join("manifest.json"), &legacy).unwrap();
    verify_chrome(root, &old).unwrap();

    let next = fixture(root, "new");
    switch_chrome(root, &next).unwrap();
    recover_chrome(root, &next).unwrap();
    verify_chrome(root, &next).unwrap();
    let manifest: Value = read(&live.join("manifest.json")).unwrap();
    assert!(manifest.get("version_name").is_none());
}

#[test]
fn interrupted_extension_swap_respects_the_commit_point() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let original = fixture(root, "old");
    let new = fixture(root, "new");
    let live = root.join("Chrome");
    fs::rename(prepare_chrome(root, &original).unwrap(), &live).unwrap();

    // Power loss between the two renames.
    fs::rename(&live, root.join(OLD_CHROME)).unwrap();
    recover_chrome(root, &original).unwrap();
    verify_chrome(root, &original).unwrap();

    // The new files were visible, but the fresh worker did not confirm.
    switch_chrome(root, &new).unwrap();
    recover_chrome(root, &original).unwrap();
    verify_chrome(root, &original).unwrap();
    assert!(!root.join(OLD_CHROME).exists());

    // Committed before cleanup: keep the new files, including on a second recovery.
    switch_chrome(root, &new).unwrap();
    for _ in 0..2 {
        recover_chrome(root, &new).unwrap();
    }
    verify_chrome(root, &new).unwrap();
    fs::write(live.join("background.js"), "changed").unwrap();
    assert!(verify_chrome(root, &new).is_err());
}

#[test]
fn rejects_paths_and_modified_artifacts() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let mut release = fixture(root, "worker");
    let path = extension_path(root, &release.extension).unwrap();
    fs::write(path.join("options.html"), "different").unwrap();
    assert!(extension_path(root, &release.extension).is_err());
    release.extension.sha256 = "../".repeat(21) + "a";
    assert!(extension_path(root, &release.extension).is_err());
    assert!(server_path(root, &release.extension).is_err());
}

#[test]
fn both_upgrade_paths_require_the_same_complete_idle_review_list() {
    let db = rusqlite::Connection::open_in_memory().unwrap();
    db.execute_batch(
        "CREATE TABLE publish_jobs(id, account_id, platform, mode, status, tab_id);
         INSERT INTO publish_jobs VALUES
         ('c','account','bilibili','review','ready_to_publish',3),
         ('a','account','bilibili','review','ready_to_publish',1),
         ('b','account','bilibili','review','ready_to_publish',2),
         ('done','other','other','review','published',NULL);",
    )
    .unwrap();
    let ids = review_ids(vec!["b".into(), "c".into(), "a".into()]).unwrap();
    let matches = |expected: &[String]| {
        crate::db::Database::check_idle_reviews(&db, "account", expected).unwrap()
    };
    assert!(matches(&ids));
    assert!(!matches(&ids[..2]));
    assert!(review_ids(vec!["a".into(), "a".into()]).is_err());
    for change in [
        "account_id='different'",
        "platform='other'",
        "mode='auto_publish'",
        "tab_id=NULL",
        "tab_id=-1",
        "status='uploading'",
        "status='publishing'",
        "status='needs_attention'",
        "status='unknown'",
    ] {
        db.execute_batch(&format!(
            "SAVEPOINT changed; UPDATE publish_jobs SET {change} WHERE id='b';"
        ))
        .unwrap();
        assert!(!matches(&ids), "{change}");
        db.execute_batch("ROLLBACK TO changed; RELEASE changed;")
            .unwrap();
    }
    for tool_name in ["update_server", "update_extension", "restart_server"] {
        assert_eq!(
            tool(tool_name)["inputSchema"]["properties"]["preserveReviewJobs"]["uniqueItems"],
            true
        );
    }
    assert!(tool("reload_extension")["inputSchema"]["properties"]
        .get("preserveReviewJobs")
        .is_none());
}

#[test]
fn read_and_mutation_boundaries_include_batches() {
    let call = |tool: &str| json!({"method":"tools/call","params":{"name":tool}});
    let catalog = crate::mcp::mcp_tools_catalog();
    for (name, _) in TOOLS {
        assert!(contains_update_tool(&call(name)));
        assert_eq!(
            catalog
                .as_array()
                .unwrap()
                .iter()
                .filter(|item| item["name"] == *name)
                .count(),
            1
        );
    }
    assert!(!contains_mutation(&call("check_updates")));
    assert!(!contains_update_tool(&call("update_work")));
    assert!(contains_mutation(&json!([
        call("get_health"),
        call("update_server")
    ])));
    assert!(contains_mutation(&call("update_extension")));
    assert!(contains_mutation(&call("reload_extension")));
    assert!(contains_mutation(&call("restart_server")));
}

#[tokio::test]
async fn old_launcher_cannot_leave_worker_stopped_on_restart() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let release = fixture(root, "worker");
    write(&root.join(ACTIVE), &release).unwrap();
    write(&root.join(STAGED), &release).unwrap();
    let mut state = AppState::initialize(&crate::state::AppConfig {
        db_path: root.join("isolated.sqlite"),
        media_dir: root.join("media"),
        host: "127.0.0.1".into(),
        port: 0,
        allow_seed: false,
    })
    .unwrap();
    std::sync::Arc::get_mut(&mut state.updates).unwrap().root = Some(root.to_owned());
    let report = call(&state, "check_updates", json!({})).await.unwrap();
    assert_eq!(report["restartSupported"], false);
    let result = call(
        &state,
        "restart_server",
        json!({"expectedInstanceId":report["instanceId"]}),
    )
    .await;
    assert!(result
        .unwrap_err()
        .to_string()
        .contains("compatible managed launcher"));
    assert_eq!(state.updates.exit_code(), 0);
    assert!(!root.join(REQUEST).exists());
}

#[tokio::test]
async fn unmanaged_server_has_no_upgrade_side_effects() {
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::initialize(&crate::state::AppConfig {
        db_path: dir.path().join("isolated.sqlite"),
        media_dir: dir.path().join("media"),
        host: "127.0.0.1".into(),
        port: 0,
        allow_seed: false,
    })
    .unwrap();
    assert_eq!(
        call(&state, "check_updates", json!({})).await.unwrap()["managed"],
        false
    );
    for name in [
        "update_server",
        "update_extension",
        "reload_extension",
        "restart_server",
    ] {
        let args = if name == "restart_server" {
            json!({"expectedInstanceId":INSTANCE.as_str()})
        } else if name == "reload_extension" {
            json!({})
        } else {
            json!({"sha256":"a".repeat(64)})
        };
        assert!(matches!(
            call(&state, name, args).await,
            Err(AppError::Forbidden(_))
        ));
    }
    assert!(call(
        &state,
        "update_server",
        json!({"sha256":"b".repeat(64),"url":"ignored"})
    )
    .await
    .is_err());
    assert!(!state.updates.restarting());
}
