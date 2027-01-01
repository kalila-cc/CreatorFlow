//! Stable launcher: never overwrite the running Windows executable. A candidate
//! binds and checks its database, but cannot serve requests until committed.
use super::store::*;
use crate::state::AppConfig;
use rusqlite::{Connection, DatabaseName, OpenFlags};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io::{Error, Result},
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

pub const RESTART: i32 = 42;
pub const RELOAD_CURRENT: i32 = 43;
const TRIAL: &str = "trial.json";

#[derive(Serialize, Deserialize)]
struct Trial {
    db: PathBuf,
    snapshot: Uuid,
    candidate: Build,
}

fn backup(from: &Path, to: &Path) -> Result<()> {
    let db = Connection::open_with_flags(from, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(Error::other)?;
    db.backup(DatabaseName::Main, to, None)
        .map_err(Error::other)
}

fn recover(root: &Path, active: &Release) -> Result<()> {
    recover_database(root, active, &AppConfig::from_env().db_path)?;
    recover_chrome(root, active)
}

fn recover_database(root: &Path, active: &Release, db: &Path) -> Result<()> {
    let journal = root.join(TRIAL);
    if journal.try_exists()? {
        let trial: Trial = read(&journal)?;
        if active.server != trial.candidate {
            let current = db.canonicalize()?;
            require(
                current == trial.db,
                "restart with the original CREATORFLOW_DB_PATH to restore the snapshot",
            )?;
            backup(&root.join(format!("{}.sqlite", trial.snapshot)), &current)?;
        }
        fs::remove_file(journal)?;
    }
    Ok(())
}

fn spawn(root: &Path, build: &Build, trial: Option<Uuid>) -> Result<Child> {
    let mut cmd = Command::new(server_path(root, build)?);
    cmd.arg("--worker")
        .arg(root)
        .env("CREATORFLOW_LAUNCHER_RESTART", "1")
        .env("CREATORFLOW_EXTENSION_DIST", root.join("Chrome"));
    if let Some(token) = trial {
        cmd.arg(token.to_string());
    }
    cmd.spawn()
}

fn try_promote(root: &Path, active: &Release) -> Result<Child> {
    let build: Build = read(&root.join(REQUEST))?;
    require(build.sha256 != active.server.sha256, "already installed")?;
    server_path(root, &build)?;
    let trial = Trial {
        db: AppConfig::from_env().db_path.canonicalize()?,
        snapshot: Uuid::new_v4(),
        candidate: build,
    };
    backup(&trial.db, &root.join(format!("{}.sqlite", trial.snapshot)))?;
    write(&root.join(TRIAL), &trial)?;
    let mut child = spawn(root, &trial.candidate, Some(trial.snapshot))?;
    let ready = root.join(format!("{}.ready", trial.snapshot));
    let result = (|| {
        let start = Instant::now();
        loop {
            require(
                child.try_wait()?.is_none(),
                "candidate exited during startup",
            )?;
            if ready.try_exists()? {
                let reported: Build = read(&ready)?;
                require(
                    reported == trial.candidate,
                    "candidate returned an unexpected build",
                )?;
                let mut release = active.clone();
                release.server = reported;
                // This atomic write is the commit point observed by the child.
                write(&root.join(ACTIVE), &release)?;
                return Ok(());
            }
            require(
                start.elapsed() < Duration::from_secs(30),
                "startup timed out",
            )?;
            thread::sleep(Duration::from_millis(100));
        }
    })();
    let _ = fs::remove_file(&ready);
    if let Err(e) = result {
        let _ = child.kill();
        child.wait()?;
        return Err(e);
    }
    Ok(child)
}

pub fn worker_ready(root: &Path, token: Uuid) -> Result<()> {
    let trial: Trial = read(&root.join(TRIAL))?;
    require(trial.snapshot == token, "wrong startup transaction")?;
    let current = Build {
        version: env!("CARGO_PKG_VERSION").into(),
        sha256: digest(&std::env::current_exe()?)?,
    };
    write(&root.join(format!("{token}.ready")), &current)?;
    let start = Instant::now();
    while read::<Release>(&root.join(ACTIVE))?.server != current {
        require(
            start.elapsed() < Duration::from_secs(35),
            "launcher did not commit",
        )?;
        thread::sleep(Duration::from_millis(80));
    }
    Ok(())
}

pub fn lock(root: &Path, name: &str) -> Result<File> {
    let f = File::options()
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join(name))?;
    f.try_lock()
        .map_err(|_| Error::other("managed installation is already running"))?;
    Ok(f)
}

pub fn supervise(root: &Path) -> Result<ExitStatus> {
    run(root, None)
}

/// One-time migration from a stopped launcher whose running worker predates
/// preserveReviewJobs. The CLI never stops processes or writes job states.
pub fn start_updated(
    root: &Path,
    pin: &str,
    account: &str,
    ids: Vec<String>,
) -> Result<ExitStatus> {
    let ids = super::review_ids(ids)?;
    run(root, Some((pin, account, ids)))
}

fn validate_migration(
    root: &Path,
    active: &Release,
    pin: &str,
    account: &str,
    ids: &[String],
) -> Result<Build> {
    let staged: Release = read(&root.join(STAGED))?;
    require(
        !root.join(REQUEST).try_exists()?
            && active.installation == staged.installation
            && staged.server.sha256 == pin
            && staged.server.sha256 != active.server.sha256
            && digest(&std::env::current_exe()?)? == pin,
        "Expected the pinned staged server build for this installation",
    )?;
    server_path(root, &active.server)?;
    server_path(root, &staged.server)?;
    verify_chrome(root, active)?;
    let config = AppConfig::from_env();
    require(
        config
            .host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback()),
        "Expected loopback host",
    )?;
    let db = Connection::open_with_flags(
        config.db_path.canonicalize()?,
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(Error::other)?;
    require(
        !account.trim().is_empty()
            && crate::db::Database::check_idle_reviews(&db, account, ids).map_err(Error::other)?,
        "Review jobs changed or other jobs are active",
    )?;
    Ok(staged.server)
}

fn run(root: &Path, upgrade: Option<(&str, &str, Vec<String>)>) -> Result<ExitStatus> {
    let root = root.canonicalize()?;
    let _launcher = lock(&root, "launcher.lock")?;
    let worker = lock(&root, "worker.lock")?;
    let mut active: Release = read(&root.join(ACTIVE))?;
    recover(&root, &active)?;
    if let Some((pin, account, ids)) = &upgrade {
        let target = validate_migration(&root, &active, pin, account, ids)?;
        write(&root.join(REQUEST), &target)?;
    }
    drop(worker);
    let mut child = if upgrade.is_some() {
        promote_or_restore(&root, &active)?
    } else {
        spawn(&root, &active.server, None)?
    };
    loop {
        let status = child.wait()?;
        if status.code() == Some(RELOAD_CURRENT) {
            // Reuse the exact active build. Do not consume any upgrade request.
            active = read(&root.join(ACTIVE))?;
            child = spawn(&root, &active.server, None)?;
            continue;
        }
        if status.code() != Some(RESTART) {
            return Ok(status);
        }
        // The extension may have changed while the child was running.
        active = read(&root.join(ACTIVE))?;
        child = promote_or_restore(&root, &active)?;
    }
}

fn promote_or_restore(root: &Path, active: &Release) -> Result<Child> {
    let requested = read::<Build>(&root.join(REQUEST)).ok();
    let child = match try_promote(root, active) {
        Ok(child) => {
            let _ = write(
                &root.join(LAST),
                &serde_json::json!({"status":"started","requested":requested}),
            );
            let _ = fs::remove_file(root.join(TRIAL));
            child
        }
        Err(err) => {
            eprintln!("CreatorFlow server upgrade failed, restoring previous build: {err}");
            recover(root, active)?;
            let _ = write(
                &root.join(LAST),
                &serde_json::json!({"status":"rolled_back","requested":requested,"error":err.to_string()}),
            );
            spawn(root, &active.server, None)?
        }
    };
    let _ = fs::remove_file(root.join(REQUEST));
    Ok(child)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_migration_restores_only_the_original_database_before_commit() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let db = root.join("test.sqlite");
        let other = root.join("other.sqlite");
        let build = |s: &str| Build {
            version: "1".into(),
            sha256: s.repeat(64),
        };
        let mut active = Release {
            installation: "test".into(),
            server: build("a"),
            extension: build("b"),
        };
        let trial = Trial {
            db: {
                Connection::open(&db)
                    .unwrap()
                    .execute_batch("PRAGMA user_version=7")
                    .unwrap();
                db.canonicalize().unwrap()
            },
            snapshot: Uuid::new_v4(),
            candidate: build("c"),
        };
        let snapshot = root.join(format!("{}.sqlite", trial.snapshot));
        backup(&db, &snapshot).unwrap();
        let version = || {
            Connection::open(&db)
                .unwrap()
                .query_row("PRAGMA user_version", [], |r| r.get::<_, i32>(0))
                .unwrap()
        };
        for committed in [false, true] {
            write(&root.join(TRIAL), &trial).unwrap();
            Connection::open(&db)
                .unwrap()
                .execute_batch("PRAGMA user_version=8")
                .unwrap();
            if committed {
                active.server = trial.candidate.clone();
            } else {
                Connection::open(&other).unwrap();
                assert!(recover_database(root, &active, &other).is_err());
                assert_eq!(version(), 8);
            }
            recover_database(root, &active, &db).unwrap();
            assert_eq!(version(), if committed { 8 } else { 7 });
            assert!(!root.join(TRIAL).exists());
        }
    }
}
