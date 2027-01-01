//! Opt-in local upgrades for the standalone server and unpacked Chrome extension.
mod store;
pub mod supervisor;
#[cfg(test)]
mod tests;

use crate::{
    error::{AppError, AppResult},
    models::WsEvent,
    state::{AppState, ConnectedExtensionEntry},
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    io::Error,
    path::{Path, PathBuf},
    sync::atomic::{AtomicI32, Ordering},
    sync::LazyLock,
    time::Duration,
};
use store::*;
use tokio::sync::{Notify, RwLock, RwLockReadGuard};

pub fn import_build(root: &Path, dist: &Path, init: bool) -> std::io::Result<Value> {
    Ok(json!(store::import(root, dist, init)?))
}

static INSTANCE: LazyLock<String> = LazyLock::new(|| uuid::Uuid::new_v4().to_string());

#[derive(Default)]
pub struct Updates {
    pub root: Option<PathBuf>,
    pub can_restart: bool,
    gate: RwLock<()>,
    exit_code: AtomicI32,
    pub shutdown: Notify,
}

impl Updates {
    pub(crate) fn lease(&self) -> AppResult<RwLockReadGuard<'_, ()>> {
        let guard = self.gate.try_read().map_err(|_| busy())?;
        if self.restarting() {
            return Err(busy());
        }
        Ok(guard)
    }

    pub fn restarting(&self) -> bool {
        self.exit_code() != 0
    }

    pub fn exit_code(&self) -> i32 {
        self.exit_code.load(Ordering::Acquire)
    }

    fn request_restart(&self, code: i32) {
        self.exit_code.store(code, Ordering::Release);
        self.shutdown.notify_one();
    }
}

fn busy() -> AppError {
    AppError::ServiceUnavailable(
        "CreatorFlow is busy or restarting. Wait and check_updates.".into(),
    )
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct Worker {
    marker: String,
    busy: bool,
    probe: Option<String>,
}

const TOOLS: &[(&str, &str)] = &[
    ("check_updates", "Compare the active and locally staged CreatorFlow builds, extension connection and blocking jobs. Never downloads anything."),
    ("verify_installation", "Verify the running server, extension files and Chrome connection. After an update, also check matchesStaged and the selected SHA-256."),
    ("update_server", "Apply staged.server.sha256 from check_updates to the managed server. After restart_requested, reconnect and call verify_installation to confirm the update."),
    ("restart_server", "Restart the current managed build. Pass instanceId from check_updates as expectedInstanceId. Verify that only the instance ID changed."),
    ("update_extension", "Apply the staged unpacked Chrome build and wait for a fresh worker. Pass staged.extension.sha256 from check_updates. Does not refresh tabs."),
    ("reload_extension", "Reload the current managed Chrome extension and wait for reconnection. Does not install files or refresh tabs."),
];

pub fn is_tool(name: &str) -> bool {
    TOOLS.iter().any(|(tool, _)| name == *tool)
}

fn mutates(name: &str) -> bool {
    matches!(
        name,
        "update_server" | "restart_server" | "update_extension" | "reload_extension"
    )
}

pub fn contains_update_tool(value: &Value) -> bool {
    contains(value, is_tool)
}

pub fn contains_mutation(value: &Value) -> bool {
    contains(value, mutates)
}

fn contains(value: &Value, predicate: fn(&str) -> bool) -> bool {
    match value {
        Value::Array(items) => items.iter().any(|v| contains(v, predicate)),
        _ => {
            value["method"] == "tools/call"
                && value["params"]["name"].as_str().is_some_and(predicate)
        }
    }
}

pub fn tool(name: &str) -> Value {
    let description = TOOLS.iter().find(|(tool, _)| *tool == name).unwrap().1;
    let mut schema = json!({"type":"object","properties":{},"additionalProperties":false});
    if name.starts_with("update_") {
        schema["properties"]["sha256"] = json!({"type":"string","pattern":"^[0-9a-f]{64}$"});
        schema["required"] = json!(["sha256"]);
    }
    if name == "restart_server" {
        schema["properties"]["expectedInstanceId"] = json!({"type":"string","format":"uuid"});
        schema["required"] = json!(["expectedInstanceId"]);
    }
    if name.starts_with("update_") || name == "restart_server" {
        schema["properties"]["preserveReviewJobs"] = json!({
            "type":"array","items":{"type":"string","minLength":1,"maxLength":128},
            "minItems":1,"maxItems":500,"uniqueItems":true,
            "description":"Pass all pending Bilibili review job IDs for the connected account to keep them during restart or update. Other active jobs block the operation. Inspect the original tab before editing."
        });
    }
    json!({"name":name,"description":description,"inputSchema":schema,
           "annotations":{"readOnlyHint":!mutates(name),"openWorldHint":false}})
}

fn sessions(state: &AppState) -> AppResult<Vec<ConnectedExtensionEntry>> {
    let map = state.extension_sessions.read().map_err(|_| busy())?;
    Ok(map
        .values()
        .filter(|s| !s.tx.is_closed())
        .cloned()
        .collect())
}

fn matches(entry: &ConnectedExtensionEntry, release: &Release) -> bool {
    entry
        .managed
        .as_ref()
        .is_some_and(|m| m.marker == marker(release))
        && entry.info.extension_version.as_ref() == Some(&release.extension.version)
}

async fn inspect(state: AppState, root: PathBuf, verify: bool) -> AppResult<Value> {
    tokio::task::spawn_blocking(move || {
        let _lease = state.updates.lease()?;
        let active: Release = read(&root.join(ACTIVE))?;
        let staged: Release = read(&root.join(STAGED))?;
        require(active.installation == staged.installation, "wrong installation")?;
        let connected = sessions(&state)?;
        let status = match connected.as_slice() {
            [] => "offline",
            [one] if matches(one, &active) => "connected",
            [one] if one.managed.is_none() => "unmanaged",
            [_] => "different_build_or_installation",
            _ => "multiple_profiles",
        };
        let matched = status == "connected";
        let blocker = state.db.upgrade_blocker()?.map(|(id,status)| json!({"jobId":id,"status":status}));
        let mut report = json!({
            "managed":true,"active":active,"staged":staged,
            "instanceId":INSTANCE.as_str(),"restartSupported":state.updates.can_restart,
            "matchesStaged":{"server":active.server==staged.server,"extension":active.extension==staged.extension},
            "extensionConnected":matched, "extensionStatus":status, "connections":connected.len(),
            "extensionBusy":connected.iter().any(|s| s.managed.as_ref().is_some_and(|w|w.busy)),
            "blockingJob":blocker,"lastServerUpdate":read::<Value>(&root.join(LAST)).ok()
        });
        if verify {
            let server = digest(&std::env::current_exe()?)? == active.server.sha256 &&
                env!("CARGO_PKG_VERSION") == active.server.version;
            let chrome = verify_chrome(&root, &active);
            report["serverVerified"] = json!(server);
            report["extensionFilesVerified"] = json!(chrome.is_ok());
            if let Err(e) = chrome { report["extensionError"] = json!(e.to_string()); }
            report["verified"] = json!(server && matched && report["extensionFilesVerified"] == true);
        }
        Ok(report)
    }).await.map_err(|e|AppError::Internal(e.to_string()))?
}

fn review_ids(mut ids: Vec<String>) -> std::io::Result<Vec<String>> {
    ids.sort();
    require(
        !ids.is_empty()
            && ids.len() <= 500
            && ids
                .iter()
                .all(|id| !id.trim().is_empty() && id.len() <= 128)
            && ids.windows(2).all(|pair| pair[0] != pair[1]),
        "Invalid review IDs",
    )?;
    Ok(ids)
}

pub async fn call(state: &AppState, name: &str, mut args: Value) -> AppResult<Value> {
    let reviews = if name.starts_with("update_") || name == "restart_server" {
        args.as_object_mut()
            .and_then(|o| o.remove("preserveReviewJobs"))
            .map(|value| {
                let ids = serde_json::from_value(value)
                    .map_err(|_| AppError::BadRequest("Expected Bilibili review IDs".into()))?;
                review_ids(ids).map_err(|e| AppError::BadRequest(e.to_string()))
            })
            .transpose()?
    } else {
        None
    };
    let pin = if name.starts_with("update_") {
        let Some(hash) = args["sha256"].as_str() else {
            return Err(AppError::BadRequest(
                "pass sha256 from check_updates".into(),
            ));
        };
        require(
            args == json!({"sha256":hash}),
            "unexpected update arguments",
        )?;
        hash.to_owned()
    } else if name == "restart_server" {
        if args != json!({"expectedInstanceId":INSTANCE.as_str()}) {
            return Err(AppError::BadRequest("Pass only the current expectedInstanceId from check_updates and optional preserveReviewJobs".into()));
        }
        String::new()
    } else {
        require(args == json!({}), "no arguments allowed")?;
        String::new()
    };
    let Some(root) = state.updates.root.clone() else {
        let hint = "Use the managed creatorflow-server launcher. See docs/upgrades.md.";
        if mutates(name) {
            return Err(AppError::Forbidden(hint.into()));
        }
        return Ok(
            json!({"managed":false,"verified":false,"version":env!("CARGO_PKG_VERSION"),"hint":hint}),
        );
    };
    if !mutates(name) {
        return inspect(state.clone(), root, name == "verify_installation").await;
    }
    // A client disconnect must not cancel a swap between backup and verification.
    let state = state.clone();
    let name = name.to_owned();
    tokio::spawn(async move {
        let _upgrade = state.updates.gate.try_write().map_err(|_| busy())?;
        if state.updates.restarting() {
            return Err(busy());
        }
        if let Some((job, status)) = state.db.upgrade_blocker()?.filter(|_| reviews.is_none()) {
            return Err(AppError::ServiceUnavailable(format!(
                "Upgrade deferred: {job} ({status}). Finish the job before retrying."
            )));
        }
        let active: Release = read(&root.join(ACTIVE))?;
        let connected = sessions(&state)?;
        let check_reviews = || -> AppResult<()> {
            if let Some(ids) = &reviews {
                let [session] = connected.as_slice() else {
                    return Err(AppError::ServiceUnavailable(
                        "Connect exactly one managed Chrome profile".into(),
                    ));
                };
                require(
                    matches(session, &active)
                        && session.info.bilibili_form
                        && state
                            .db
                            .matches_idle_reviews(&session.info.account_id, ids)?,
                    "Expected exactly the specified idle Bilibili review jobs on this profile",
                )?;
            }
            Ok(())
        };
        check_reviews()?;
        if name == "restart_server" {
            require(
                state.updates.can_restart,
                "Restart requires a compatible managed launcher. Service left running.",
            )?;
            let folder = root.clone();
            let current = active.server.clone();
            tokio::task::spawn_blocking(move || {
                server_path(&folder, &current)?;
                require(
                    digest(&std::env::current_exe()?)? == current.sha256,
                    "Running server differs from active build",
                )
            })
            .await
            .map_err(|e| AppError::Internal(e.to_string()))??;
            check_idle(&state, &connected).await?;
            check_reviews()?;
            state.updates.request_restart(supervisor::RELOAD_CURRENT);
            return Ok(
                json!({"status":"restart_requested","previousInstanceId":INSTANCE.as_str(),
                "sha256":active.server.sha256,"next":"verify_installation"}),
            );
        }
        let staged: Release = read(&root.join(STAGED))?;
        require(
            active.installation == staged.installation,
            "wrong installation",
        )?;
        if name == "update_server" {
            require(
                pin == staged.server.sha256,
                "stale server selection: check_updates again",
            )?;
            if active.server.sha256 == staged.server.sha256 {
                return Ok(json!({"status":"unchanged"}));
            }
            let folder = root.clone();
            let candidate = staged.server.clone();
            tokio::task::spawn_blocking(move || server_path(&folder, &candidate))
                .await
                .map_err(|e| AppError::Internal(e.to_string()))??;
            check_idle(&state, &connected).await?;
            check_reviews()?;
            write(&root.join(REQUEST), &staged.server)?;
            state.updates.request_restart(supervisor::RESTART);
            return Ok(
                json!({"status":"restart_requested","sha256":pin,"next":"verify_installation"}),
            );
        }
        let [session] = connected.as_slice() else {
            return Err(AppError::ServiceUnavailable(
                "Connect exactly one managed Chrome profile".into(),
            ));
        };
        require(
            matches(session, &active),
            "Wrong or legacy extension. Load the managed Chrome directory once.",
        )?;
        let mut target = active.clone();
        if name == "update_extension" {
            require(
                pin == staged.extension.sha256,
                "stale extension selection: check_updates again",
            )?;
            target.extension = staged.extension;
        }
        verify_chrome(&root, &active)?;
        let changed = target.extension != active.extension;
        if !changed && name == "update_extension" {
            return Ok(json!({"status":"unchanged"}));
        }
        check_idle(&state, &connected).await?;
        check_reviews()?;
        if changed {
            switch_chrome(&root, &target)?;
        }
        let result = reload(&state, session, &active, &target)
            .await
            .and_then(|_| {
                if changed {
                    verify_chrome(&root, &target)?;
                    write(&root.join(ACTIVE), &target)?;
                }
                Ok(())
            });
        if changed {
            recover_chrome(&root, if result.is_ok() { &target } else { &active })?;
        }
        result?;
        Ok(json!({"status":"reconnected","extension":target.extension}))
    })
    .await
    .map_err(|e| AppError::Internal(e.to_string()))?
}

// A side-panel upload may have started since the last periodic heartbeat.
// Ask each managed worker on its own socket and fail closed on a lost reply.
async fn check_idle(state: &AppState, connected: &[ConnectedExtensionEntry]) -> AppResult<()> {
    let probe = uuid::Uuid::new_v4().simple().to_string();
    for session in connected {
        let Some(worker) = &session.managed else {
            continue;
        };
        let request = json!({
            "clientId": session.info.client_id, "accountId": session.info.account_id,
            "marker": worker.marker, "probe": probe
        });
        session
            .tx
            .send(WsEvent::new("extension.checkIdle", request))
            .map_err(|_| busy())?;
    }
    let wait = async {
        loop {
            let current = sessions(state)?;
            if connected.len() != current.len() {
                return Err(busy());
            }
            let mut pending = false;
            for old in connected {
                let same = current
                    .iter()
                    .find(|s| {
                        s.tx.same_channel(&old.tx)
                            && s.info.account_id == old.info.account_id
                            && s.info.client_id == old.info.client_id
                    })
                    .ok_or_else(busy)?;
                if let Some(worker) = &old.managed {
                    let reply = same
                        .managed
                        .as_ref()
                        .filter(|w| w.marker == worker.marker)
                        .ok_or_else(busy)?;
                    if reply.probe.as_ref() != Some(&probe) {
                        pending = true;
                    } else if reply.busy {
                        return Err(busy());
                    }
                }
            }
            if !pending {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(4), wait)
        .await
        .map_err(|_| busy())?
}

async fn reload(
    state: &AppState,
    old: &ConnectedExtensionEntry,
    active: &Release,
    target: &Release,
) -> AppResult<()> {
    let request = json!({
        "clientId": old.info.client_id,
        "accountId": old.info.account_id,
        "marker": marker(active)
    });
    old.tx
        .send(WsEvent::new("extension.reload", request))
        .map_err(|_| busy())?;
    // A heartbeat or reconnect from the same worker is not proof of a reload.
    let wait = async {
        loop {
            tokio::time::sleep(Duration::from_millis(125)).await;
            let connected = sessions(state)?;
            if let [new] = connected.as_slice() {
                if !new.tx.same_channel(&old.tx)
                    && new.info.client_id != old.info.client_id
                    && new.info.account_id == old.info.account_id
                    && matches(new, target)
                {
                    return Ok(());
                }
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(15), wait).await.map_err(|_| {
        Error::other("Chrome reload unconfirmed. Check Developer mode in chrome://extensions, then manually reload CreatorFlow if needed.")
    })?
}
