//! Replace one video in an existing review tab. Old media stays usable until
//! the new content, single file row and upload completion have all been proved.
use super::bilibili_form::video_identity;
use crate::{
    error::{AppError, AppResult},
    media_library,
    models::{PublishJob, VideoMeta, Work},
    state::AppState,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use uuid::Uuid;

pub(crate) const TOOL: &str = "bilibili_replace_video";
pub fn requested(v: &Value) -> bool {
    v.as_array().map_or_else(
        || v["method"] == "tools/call" && v["params"]["name"] == TOOL,
        |a| a.iter().any(requested),
    )
}
pub(super) fn tool() -> Value {
    json!({"name":TOOL,
    "description":"Replace one Bilibili review video after reconnect:true inspection verifies content or a same-document receipt (document). Filename confirmation alone is insufficient. No submission. For uploading or unknown results, use verifyOnly:true with the same file, never re-upload. Recheck fields and covers.",
    "annotations":{"readOnlyHint":false,"destructiveHint":true,"openWorldHint":true,"idempotentHint":false},
    "inputSchema":{"type":"object","additionalProperties":false,"required":["jobId","localPath"],"properties":{
    "jobId":{"type":"string","minLength":1,"maxLength":128},
    "localPath":{"type":"string","description":"Absolute local path to the approved MP4 (max 512 MiB)."},
    "verifyOnly":{"type":"boolean","default":false,"description":"Check the pending replacement without uploading. Verified completion updates only the video in the library."}}}})
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Control {
    available: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Request {
    job_id: String,
    local_path: PathBuf,
    #[serde(default)]
    verify_only: bool,
}
fn fail(code: &str, message: &str) -> Value {
    let kind = if code == "invalidArguments" {
        code
    } else {
        "replacement"
    };
    json!({"kind":kind,"code":code,"message":message})
}
pub(super) fn parse(args: &Value) -> Result<Request, Value> {
    let invalid = || {
        fail(
            "invalidArguments",
            "仅接受原页 jobId、本地 MP4 绝对路径 localPath 和可选 verifyOnly。",
        )
    };
    let req: Request = serde_json::from_value(args.clone()).map_err(|_| invalid())?;
    let s = req.local_path.to_str().ok_or_else(invalid)?;
    if req.job_id.trim().is_empty()
        || !req.local_path.is_absolute()
        || s.starts_with(r"\\")
        || s.starts_with("//")
        || !s.to_ascii_lowercase().ends_with(".mp4")
        || s.chars().any(char::is_control)
        || (cfg!(windows) && s.chars().skip(2).any(|ch| ch == ':'))
    {
        return Err(invalid());
    }
    Ok(req)
}

// The existing asset endpoint can serve this one file, to this work only, for
// the lifetime of the active MCP call. No path or URL is accepted by that route.
#[derive(Clone, Default)]
pub(crate) struct Assets(Arc<Mutex<HashMap<String, (String, String, PathBuf)>>>);
impl Assets {
    pub(crate) fn resolve(&self, work: &Work, token: &str) -> AppResult<PathBuf> {
        self.0
            .lock()
            .ok()
            .and_then(|m| {
                m.get(&work.id)
                    .filter(|(key, acc, _)| key == token && acc == &work.account_id)
                    .map(|v| v.2.clone())
            })
            .ok_or_else(|| AppError::NotFound("Inactive replacement".into()))
    }
}
pub(super) struct Candidate {
    assets: Assets,
    id: String,
    source: PathBuf,
    video: VideoMeta,
    proof: Value,
    token: String,
}
impl Drop for Candidate {
    fn drop(&mut self) {
        if let Ok(mut m) = self.assets.0.lock() {
            m.remove(&self.id);
        }
    }
}
fn identify(path: &Path) -> std::io::Result<(VideoMeta, Value)> {
    let mut f = std::fs::File::open(path)?;
    let meta = f.metadata()?;
    let mut header = [0; 12];
    if !meta.is_file()
        || meta.len() > 512 * 1024 * 1024
        || meta.len() < 32
        || f.read_exact(&mut header).is_err()
        || &header[4..8] != b"ftyp"
    {
        return Err(std::io::Error::other("invalid MP4"));
    }
    let video = VideoMeta {
        local_path: path.to_string_lossy().into_owned(),
        file_name: path.file_name().and_then(|v| v.to_str()).map(str::to_owned),
        size_bytes: Some(meta.len()),
        ..Default::default()
    };
    let identity = video_identity(&video, None)?;
    Ok((video, identity))
}
pub(super) async fn prepare(
    state: &AppState,
    req: Request,
    job: &PublishJob,
    work: &Work,
    payload: &mut Value,
) -> Result<Candidate, Value> {
    let path = req.local_path.clone();
    let (mut video, proof) = tokio::task::spawn_blocking(move || identify(&path))
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or_else(|| {
            fail(
                "invalidVideo",
                "请选择有效、可完整读取且不超过 512 MiB 的 MP4。",
            )
        })?;
    if proof["hashes"] == payload["sourceCheck"]["hashes"] {
        return Err(fail(
            "sameVideo",
            "新文件与作品库中的视频内容相同，未重复上传。",
        ));
    }
    let settings = state
        .db
        .get_settings()
        .map_err(|_| fail("settings", "无法读取媒体库设置。"))?;
    let root = state.current_media_dir();
    let folder =
        media_library::resolve_work_folder(&root, settings.media_library.folder_structure, work);
    let key = format!(
        "{:x}",
        Sha256::digest(proof["hashes"].to_string().as_bytes())
    );
    let dest = folder.join(format!(
        "{}_video_{}.mp4",
        media_library::work_short_id(&work.id),
        &key[..24]
    ));
    video.local_path = dest.to_string_lossy().into_owned();
    if !req.verify_only {
        let check=state.request_bilibili(Some(&job.account_id),super::bilibili_form::INSPECT,
            &json!({"jobId":job.id,"workId":work.id,"tabId":job.tab_id,"identity":payload["sourceCheck"]}),true).await?;
        if !matches!(check["sourceMatch"].as_str(), Some("content" | "document"))
            || check["form"]["videoReady"] != true
            || check["form"]["dialogOpen"] == true
        {
            return Err(fail("sourceCheck","无法核验原视频内容或页面未就绪，请用 bilibili_inspect_form 加 reconnect:true 检查。"));
        }
        if check["form"]["replacement"]["available"] != true {
            return Err(fail(
                "replacementUnavailable",
                "扩展未提供唯一换片控件，未操作原页。",
            ));
        }
    }
    let token = Uuid::new_v4().to_string();
    let assets = state.replacement_assets.clone();
    {
        let mut map = assets.0.lock().map_err(|_| fail("busy", "换片服务忙。"))?;
        if map.contains_key(&work.id) {
            return Err(fail("busy", "作品正在换片，请勿重复操作。"));
        }
        map.insert(
            work.id.clone(),
            (
                token.clone(),
                job.account_id.clone(),
                req.local_path.clone(),
            ),
        );
    }
    let mut next = work.clone();
    next.common.video = video.clone();
    payload["work"] = json!(next);
    payload["replacement"] = proof.clone();
    payload["verifyOnly"] = json!(req.verify_only);
    payload["assetToken"] = json!(token);
    Ok(Candidate {
        assets,
        id: work.id.clone(),
        source: req.local_path,
        video,
        proof,
        token,
    })
}

fn persist(root: PathBuf, source: &Path, video: &VideoMeta, proof: &Value) -> std::io::Result<()> {
    let dest = Path::new(&video.local_path);
    let dir = dest.parent().ok_or_else(|| std::io::Error::other("path"))?;
    std::fs::create_dir_all(dir)?;
    if !dir.canonicalize()?.starts_with(root.canonicalize()?) || dest.is_symlink() {
        return Err(std::io::Error::other("outside media root"));
    }
    let created = match std::fs::File::create_new(dest) {
        Ok(mut f) => {
            let res = std::fs::File::open(source)
                .and_then(|mut input| std::io::copy(&mut input, &mut f))
                .and_then(|_| f.sync_all());
            drop(f);
            if let Err(e) = res {
                let _ = std::fs::remove_file(dest);
                return Err(e);
            }
            true
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => false,
        Err(e) => return Err(e),
    };
    if !video_identity(video, None).is_ok_and(|p| p["hashes"] == proof["hashes"]) {
        if created {
            let _ = std::fs::remove_file(dest);
        }
        return Err(std::io::Error::other("hash mismatch"));
    }
    Ok(())
}
pub(super) async fn finish(
    state: &AppState,
    job: PublishJob,
    work: Work,
    c: Candidate,
    reply: &Value,
    result: &mut Value,
) -> Result<(), Value> {
    let unknown = || {
        fail(
            "replacementUnknown",
            "未能确认新视频。请用同一文件及 verifyOnly:true 核对，不要重传。",
        )
    };
    if reply["assetToken"] != c.token {
        return Err(unknown());
    }
    if reply["status"] == "uploading" {
        result["status"] = json!("uploading");
        result["next"] = json!("Use verifyOnly:true with the same file, never re-upload.");
        return Ok(());
    }
    if reply["status"] != "replaced"
        || result["form"]["videoReady"] != true
        || reply["proof"]["hashes"] != c.proof["hashes"]
        || reply["proof"]["sizeBytes"] != c.proof["sizeBytes"]
        || reply["proof"]["blockSize"] != c.proof["blockSize"]
    {
        return Err(unknown());
    }
    let db = state.db.clone();
    let root = state.current_media_dir();
    let updated = tokio::task::spawn_blocking(move || {
        persist(root, &c.source, &c.video, &c.proof)?;
        db.commit_review_video(&job, &work.common.video, c.video.clone())
    })
    .await
    .ok()
    .and_then(Result::ok)
    .ok_or_else(|| fail("commit", "网页已换片，作品库未同步。先检查原任务，勿重传。"))?;
    if let Ok(settings) = state.db.get_settings() {
        media_library::refresh_existing_sidecar_if_enabled(
            &state.current_media_dir(),
            &settings,
            &updated,
        )
        .await;
    }
    state.broadcast("work.updated", json!({"work":updated}));
    result["video"] = json!(updated.common.video);
    result["status"] = json!("replaced");
    if let Some(method @ ("content" | "document")) = reply["sourceMatch"].as_str() {
        result["sourceMatch"] = json!(method);
    }
    Ok(())
}
