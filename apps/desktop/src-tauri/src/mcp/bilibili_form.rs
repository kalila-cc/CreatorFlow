//! Review jobs own their upload tab. Never accept a tab, URL, work or account from the caller.
use super::replacement;
use crate::{
    models::{Chapter, FillReport, PlatformId, PublishJobMode, PublishJobStatus, Work},
    state::AppState,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::Read;

pub(super) const INSPECT: &str = "bilibili_inspect_form";
pub(super) const REFILL: &str = "bilibili_refill_form";
const FIELDS: &[&str] = &[
    "title",
    "description",
    "tags",
    "topic",
    "category",
    "chapters",
    "cover",
];

fn job_schema() -> Value {
    json!({"type":"string","minLength":1,"maxLength":128,
        "description":"ID of a ready_to_publish Bilibili review job from list_publish_jobs. Keep the original tab open."})
}

pub(super) fn inspect_tool() -> Value {
    json!({
        "name": INSPECT,
        "description":"Read the original Bilibili review form without focusing, editing or refreshing it. Use reconnect:true if unbound. Cover status cannot confirm image content.",
        "annotations":{"readOnlyHint":true,"openWorldHint":true},
        "inputSchema":{"type":"object","additionalProperties":false,"required":["jobId"],
            "properties":{"jobId":job_schema(),"reconnect":{"type":"boolean","default":false,
                "description":"Verify the video and reconnect the original tab after an extension restart or legacy upload. Text edits are allowed."},
                "confirmFileName":{"type":"string","minLength":1,"maxLength":512,
                "description":"Only with reconnect:true after sourceUnavailable and explicit user confirmation. Use the exact original filename matching the work and page."}}}
    })
}

pub(super) fn refill_tool() -> Value {
    json!({
        "name": REFILL,
        "description":"Inspect first. Apply selected work fields or overrides to the original Bilibili tab. May focus it and overwrite edits. No video upload, draft save or submission. Check fillReport and form before retrying partial writes.",
        "annotations":{"readOnlyHint":false,"destructiveHint":true,"idempotentHint":false,"openWorldHint":true},
        "inputSchema":{"type":"object","additionalProperties":false,"required":["jobId","fields"],
            "properties":{
                "jobId":job_schema(),
                "overrides":{"type":"object","additionalProperties":false,
                    "description":"Page-only values for selected fields except cover. Changes persist on the page and leave the library unchanged.",
                    "properties":{
                        "title":{"type":"string","minLength":1,"maxLength":80},
                        "description":{"type":"string","minLength":1,"maxLength":2000},
                        "tags":{"type":"array","minItems":1,"maxItems":10,"items":{"type":"string","minLength":1,"maxLength":20}},
                        "topic":{"type":"string","minLength":1,"maxLength":100},
                        "category":{"type":"array","minItems":1,"maxItems":2,"items":{"type":"string","minLength":1,"maxLength":40}},
                        "chapters":{"type":"array","minItems":1,"maxItems":100,"items":{"type":"object","additionalProperties":false,"required":["time","title"],"properties":{
                            "time":{"type":"string"},"title":{"type":"string"},"description":{"type":"string"}
                        }}}
                    }},
                "fields":{"type":"array","items":{"type":"string","enum":FIELDS},"uniqueItems":true,"minItems":1,"maxItems":FIELDS.len()},
                "tagMode":{"type":"string","enum":["append","replace"],"default":"append",
                    "description":"For tags only. append keeps manual tags. replace may remove ordinary tags. Both preserve an existing different topic."}
            }}
    })
}

fn error(kind: &str, message: &str) -> Value {
    json!({"kind":kind, "message":message})
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Arguments {
    job_id: String,
    #[serde(default)]
    reconnect: bool,
    confirm_file_name: Option<String>,
    #[serde(default)]
    overrides: serde_json::Map<String, Value>,
    #[serde(default)]
    fields: Vec<String>,
    #[serde(default = "append")]
    tag_mode: String,
}

fn append() -> String {
    "append".into()
}

fn valid_text(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.chars().count() <= max
}

// Only update the in-memory work sent to this particular form. Never accept
// media paths, job identity, publish settings or arbitrary Work patches.
fn apply_overrides(req: &Arguments, work: &mut Work) -> Result<(), Value> {
    let config = &mut work.platforms.bilibili;
    for (field, value) in &req.overrides {
        let invalid = || {
            error(
                "invalidArguments",
                &format!("请核对 overrides.{field} 的格式、长度及对应 fields。"),
            )
        };
        let text = |max| {
            value
                .as_str()
                .filter(|s| valid_text(s, max))
                .map(str::to_owned)
                .ok_or_else(invalid)
        };
        let list = |count, max| -> Result<Vec<String>, Value> {
            let items = value
                .as_array()
                .filter(|items| !items.is_empty() && items.len() <= count)
                .ok_or_else(invalid)?;
            items
                .iter()
                .map(|item| {
                    item.as_str()
                        .filter(|s| valid_text(s, max))
                        .map(str::to_owned)
                        .ok_or_else(invalid)
                })
                .collect()
        };
        match field.as_str() {
            "title" => config.title_override = Some(text(80)?),
            "description" => config.description_override = Some(text(2000)?),
            "tags" => config.tags_override = Some(list(10, 20)?),
            "topic" => config.activity_tag = Some(text(100)?),
            "category" => config.category = list(2, 40)?,
            "chapters" => {
                let chapters: Vec<Chapter> =
                    serde_json::from_value(value.clone()).map_err(|_| invalid())?;
                if chapters.is_empty()
                    || chapters.len() > 100
                    || chapters.iter().any(|c| {
                        !valid_text(&c.title, 80)
                            || !valid_text(&c.time, 12)
                            || c.description
                                .as_deref()
                                .is_some_and(|s| s.chars().count() > 500)
                    })
                {
                    return Err(invalid());
                }
                work.common.chapters = chapters;
                config.enable_chapters = Some(true);
            }
            _ => return Err(invalid()),
        }
    }
    Ok(())
}

fn validate(name: &str, args: Value) -> Result<Arguments, Value> {
    let invalid = || {
        error(
            "invalidArguments",
            "请提供原任务 jobId。fields 须非空且不重复，overrides 仅限已选的非封面字段，tagMode 仅用于 tags。",
        )
    };
    let has_mode = args.get("tagMode").is_some();
    let has_fields = args.get("fields").is_some() || args.get("overrides").is_some();
    if (name != INSPECT && args.get("reconnect").is_some())
        || (args.get("confirmFileName").is_some()
            && (args["reconnect"] != true
                || !args["confirmFileName"]
                    .as_str()
                    .is_some_and(|s| valid_text(s, 512))))
    {
        return Err(invalid());
    }
    let req: Arguments = serde_json::from_value(args).map_err(|_| invalid())?;
    let fields: HashSet<&str> = req.fields.iter().map(String::as_str).collect();
    if req.job_id.trim().is_empty()
        || req.job_id.chars().count() > 128
        || (name == INSPECT && has_fields)
        || (name == REFILL && fields.is_empty())
        || fields.len() != req.fields.len()
        || fields.iter().any(|f| !FIELDS.contains(f))
        || req
            .overrides
            .keys()
            .any(|key| key == "cover" || !fields.contains(key.as_str()))
        || (has_mode && !fields.contains("tags"))
        || !matches!(req.tag_mode.as_str(), "append" | "replace")
    {
        return Err(invalid());
    }
    Ok(req)
}

// Hash every byte, bounding memory in Chrome and Rust. These hashes stay on
// the local extension channel; neither file paths nor digests are MCP results.
pub(super) fn video_identity(
    video: &crate::models::VideoMeta,
    confirmed: Option<&str>,
) -> std::io::Result<Value> {
    const BLOCK: usize = 4 * 1024 * 1024;
    let mut file = std::fs::File::open(&video.local_path)?;
    let meta = file.metadata()?;
    let size = meta.len();
    if !meta.is_file()
        || size == 0
        || size > 16 * 1024 * 1024 * 1024
        || video.size_bytes.is_some_and(|bytes| bytes != size)
    {
        return Err(std::io::Error::other("invalid video"));
    }
    let mut buffer = vec![0; BLOCK];
    let mut hashes = Vec::new();
    let mut remaining = size;
    while remaining != 0 {
        let count = remaining.min(BLOCK as u64) as usize;
        file.read_exact(&mut buffer[..count])?;
        hashes.push(format!("{:x}", Sha256::digest(&buffer[..count])));
        remaining -= count as u64;
    }
    let end = file.metadata()?;
    if end.len() != size || end.modified()? != meta.modified()? {
        return Err(std::io::Error::other("video changed"));
    }
    Ok(
        json!({"fileName":video.file_name, "sizeBytes":size,
        "blockSize":BLOCK,"hashes":hashes,"confirmed":confirmed.is_some()}),
    )
}

// Project the extension reply onto known fields, never relay raw browser data.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Form {
    title: Option<String>,
    description: Option<String>,
    category: Option<String>,
    tags: Option<Vec<String>>,
    topic: Option<String>,
    remaining_tag_slots: Option<u8>,
    cover_ready: bool,
    cover_preview_present: Option<bool>,
    video_ready: bool,
    chapter_control_text: Option<String>,
    chapter_editor_open: Option<bool>,
    dialog_open: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    replacement: Option<replacement::Control>,
}

pub(super) async fn call(state: &AppState, name: &str, args: Value) -> Result<Value, Value> {
    let replacing = name == replacement::TOOL;
    let request = replacing.then(|| replacement::parse(&args)).transpose()?;
    let req = if replacing {
        validate(INSPECT, json!({"jobId":args["jobId"]}))?
    } else {
        validate(name, args)?
    };
    let db = state.db.clone();
    let job_id = req.job_id.clone();
    let (job, mut work) = tokio::task::spawn_blocking(move || {
        let job = db.get_publish_job(&job_id)?;
        let work = db.get_work(&job.work_id)?;
        Ok::<_, crate::error::AppError>((job, work))
    })
    .await
    .ok()
    .and_then(Result::ok)
    .ok_or_else(|| error("job", "无法读取原任务和作品，请核对 jobId。"))?;
    if job.platform != PlatformId::Bilibili
        || job.mode != PublishJobMode::Review
        || job.status != PublishJobStatus::ReadyToPublish
        || job.account_id != work.account_id
        || !job
            .tab_id
            .is_some_and(|id| (0..=i32::MAX as i64).contains(&id))
    {
        return Err(error(
            "job",
            "只支持同账号下已上传、等待人工终审且关联原标签页的 B 站任务。",
        ));
    }

    let mut payload = json!({"jobId":job.id,"workId":job.work_id,"tabId":job.tab_id});
    if req.reconnect || name == REFILL || replacing {
        let video = work.common.video.clone();
        if req.confirm_file_name.is_some() && req.confirm_file_name != video.file_name {
            return Err(error("invalidArguments", "确认的文件名与原任务不符。"));
        }
        let confirmation = req.confirm_file_name.clone();
        let key = if req.reconnect {
            "identity"
        } else {
            "sourceCheck"
        };
        payload[key] =
            tokio::task::spawn_blocking(move || video_identity(&video, confirmation.as_deref()))
                .await
                .ok()
                .and_then(Result::ok)
                .ok_or_else(|| error("source", "无法完整核对作品库中的视频源，未接管。"))?;
    }
    if name == REFILL {
        apply_overrides(&req, &mut work)?;
        payload["work"] = json!(work);
        payload["fields"] = json!(req.fields);
        payload["tagMode"] = json!(req.tag_mode);
    }
    let candidate = if let Some(request) = request {
        Some(replacement::prepare(state, request, &job, &work, &mut payload).await?)
    } else {
        None
    };
    let mut reply = state
        .request_bilibili(Some(&job.account_id), name, &payload, true)
        .await?;
    if let Some(reason) = reply.get("error") {
        let message = match reason.as_str() {
            Some("replacementUnavailable") => "原页没有唯一、可验证的更换视频入口，未使用新增分 P 的上传控件。",
            Some("pickerNotRouted") => "更换入口没有调用可确认的视频选择器，未交付新文件。请检查原页。",
            Some("pickerChanged") => "换片控件或页面状态发生变化，未写入文件。请重新检查。",
            Some("transferFailed") => "新视频传输或内容校验失败，未触发更换。",
            Some("replacementUnknown") => "换片已触发但尚不能确认结果，勿重复上传。用 verifyOnly 核对原任务。",
            Some("noReplacement") => "当前文档没有可核对的换片记录，未发起上传。",
            Some("unbound") => "原页尚未绑定。请用同一 jobId 调用 bilibili_inspect_form 并传 reconnect:true，核对成功后再补填。",
            Some("missingVideo") => "原页无法唯一识别已上传视频的文件名，未接管。请保留原页。",
            Some("videoMismatch") => "原页视频与作品库源文件不一致，未接管。",
            Some("sourceUnavailable") => "页面只保留了匹配的文件名，无法校验文件内容。请用户确认原页视频后，再通过 confirmFileName 提供完整原文件名。",
            Some("unreachable") => "无法联系原标签页，请确认标签页仍然打开、扩展已获授权。未接管。",
            Some("busy") => "浏览器正在填表，请在完成后核对。",
            Some("pageChanged") => "原投稿页已关闭、刷新或无法确认属于此任务，已停止。",
            Some("notReady") => "视频未就绪或页面需要登录、验证或关闭弹窗，请核对原页。",
            Some("chapterDialog") => "原投稿页仍有章节编辑器打开，请先核对并关闭章节窗口。没有改动其他字段。",
            Some("draftPrompt") => "原页显示恢复投稿或草稿的提示。请核对是否为本稿，未点击任何按钮。",
            Some("emptyUpload") => "原标签页当前只显示上传入口，未发现视频或编辑中的稿件。未重新上传。",
            Some("dialogOpen") => "原投稿页有未关闭的弹窗。请核对弹窗，未填写或点击。",
            Some("covers") => "需要可读取的 4:3 和 16:9 两张封面，未开始补填。",
            Some("disabled") => "扩展连接或配对账号发生变化。",
            _ => "无法确认原页操作结果，请核对原页，勿自动重试。",
        };
        let mut failure = error("browser", message);
        if let Some(code) = reason.as_str().filter(|s| {
            matches!(
                *s,
                "busy"
                    | "replacementUnavailable"
                    | "transferFailed"
                    | "replacementUnknown"
                    | "noReplacement"
                    | "pickerChanged"
                    | "pickerNotRouted"
                    | "unbound"
                    | "missingVideo"
                    | "videoMismatch"
                    | "sourceUnavailable"
                    | "unreachable"
                    | "pageChanged"
                    | "notReady"
                    | "chapterDialog"
                    | "draftPrompt"
                    | "emptyUpload"
                    | "dialogOpen"
                    | "covers"
                    | "disabled"
            )
        }) {
            failure["code"] = json!(code);
        }
        return Err(failure);
    }
    let invalid = || {
        error(
            "response",
            "无法确认原页返回的数据，请核对原页，勿自动重试。",
        )
    };
    let form: Form = serde_json::from_value(reply["form"].take()).map_err(|_| invalid())?;
    let mut result = json!({"jobId":job.id, "workId":job.work_id, "tabId":job.tab_id, "form":form});
    if let Some(candidate) = candidate {
        replacement::finish(
            state,
            job.clone(),
            work.clone(),
            candidate,
            &reply,
            &mut result,
        )
        .await?;
    }
    if req.reconnect {
        result["reconnected"] = json!(reply["reconnected"] == true);
        if let Some(method) = reply["sourceMatch"].as_str().filter(|s| {
            matches!(
                *s,
                "content" | "confirmedName" | "originalUpload" | "document"
            )
        }) {
            result["sourceMatch"] = json!(method);
        }
    }
    if name == REFILL {
        let report: FillReport =
            serde_json::from_value(reply["fillReport"].take()).map_err(|_| invalid())?;
        if report.work_id != job.work_id
            || report.platform != PlatformId::Bilibili
            || report.steps.len() != req.fields.len()
            || !req
                .fields
                .iter()
                .all(|field| report.steps.iter().any(|s| s.step == *field))
        {
            return Err(invalid());
        }
        result["fillReport"] = json!(report);
    }
    Ok(result)
}
