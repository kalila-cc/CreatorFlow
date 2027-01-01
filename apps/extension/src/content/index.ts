import {
  createDefaultFillOptions,
  detectPlatformFromUrl,
  type BinaryAssetPayload,
  type FillContext,
  type FillStepResult,
} from "@creatorflow/shared";
import { base64ToUint8Array } from "../shared/binary";
import { BILIBILI_FORM_FIELDS, type ContentRequest, type ReviewIdentity, type ReviewRequest, type ReviewTarget, type SerializedBinaryAsset } from "../shared/messages";
import { getAdapter, getAdapterForUrl } from "./adapters/registry";
import { bilibiliAdapter, readBilibiliForm, prefillBilibiliMetadata, watchBilibiliEdits, type BilibiliFillContext } from "./adapters/bilibili";
import { fillSmallVideoUpload } from "./adapters/shared";
import {
  executeOptInPublishClick,
  inspectPlatformPageState,
} from "./core/automation-probes";
import { inspectPageDiagnostics, isElementVisible, runStep } from "./core/dom-engine";
import { displayedName, replacementControl, selectReplacement, videoRows } from "./bilibili-replace";
import { readReviewVideo, hashVideo, sameSource, verifyReviewVideo, type ReviewProof } from "./bilibili-review";

declare global {
  interface Window {
    __CREATORFLOW_CONTENT_LOADED__?: boolean;
  }
}

// A reload or navigation starts a new content script with a new id. The background
// compares it with the id of the page that received the upload before filling or clicking.
const documentId =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
const PAGE_CHANGED_ERROR = "投稿页在上传后已刷新或跳转，原视频上传已中断。为避免填到其他稿件，已停止，请重新执行";

function decodeAsset(asset?: SerializedBinaryAsset | null): BinaryAssetPayload | null {
  if (!asset || !asset.base64) return null;
  return {
    bytes: base64ToUint8Array(asset.base64),
    fileName: asset.fileName,
    mimeType: asset.mimeType,
  };
}

interface PendingVideoTransfer {
  fileName: string;
  mimeType: string;
  totalBytes: number;
  chunks: Uint8Array[];
  createdAt: number;
}

const pendingVideoTransfers = new Map<string, PendingVideoTransfer>();

// One content script per document. Join only the prefill of this exact upload.
let pendingPrefill: {
  runId: string;
  workId: string;
  controller: AbortController;
  edits: ReturnType<typeof watchBilibiliEdits>;
  done: Promise<void>;
} | undefined;

function cancelPrefill() {
  pendingPrefill?.controller.abort();
  pendingPrefill = undefined;
}

function pruneStaleVideoTransfers(): void {
  const cutoff = Date.now() - 5 * 60 * 1000;
  for (const [id, session] of pendingVideoTransfers.entries()) {
    if (session.createdAt < cutoff) {
      session.chunks.length = 0;
      pendingVideoTransfers.delete(id);
    }
  }
}

function consumeTransferredVideoFile(transferId?: string): File | null {
  if (!transferId) return null;
  const session = pendingVideoTransfers.get(transferId);
  if (!session) return null;
  pendingVideoTransfers.delete(transferId);
  const parts = session.chunks.map((c) => {
    // Pass exact backing slice to File constructor without concatenating all chunks into one buffer
    return c.byteOffset === 0 && c.byteLength === c.buffer.byteLength
      ? (c.buffer as ArrayBuffer)
      : (c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength) as ArrayBuffer);
  });
  session.chunks.length = 0;
  return new File(parts, session.fileName, {
    type: session.mimeType || "video/mp4",
    lastModified: Date.now(),
  });
}

// A document-local binding can only be created by the original fill or a
// verified inspection. Refill requests can never establish this binding.
let review: (ReviewTarget & {
  current: () => boolean; sourceMatch: string; proof?: ReviewProof;
}) | undefined;
let reviewBusy = false;
let uploadedSource: { workId: string; proof: ReviewProof } | undefined;
let sourceRevision = 0;

async function receipt(target: ReviewTarget, proof?: ReviewProof | null):
Promise<{ proof?: ReviewProof; previousProof?: ReviewProof; error?: string }> {
  const { accountId, jobId, workId } = target;
  const response = await chrome.runtime.sendMessage({
    type: "BG_REVIEW_PROOF", target: { accountId, jobId, workId }, proof,
  });
  return response ?? {};
}

function bindReview(target: ReviewTarget, proof?: ReviewProof, verifyVideo?: () => boolean, sourceMatch = "originalUpload") {
  const url = location.href;
  const title = document.querySelector('input[placeholder*="稿件标题"], .video-title input.input-val');
  const files = Array.from(document.querySelectorAll(".file-item"));
  const names = files.map(file => file.querySelector(".file-name, .filename")?.textContent);
  review = {
    ...target, sourceMatch, proof,
    current: () => location.href === url && !!title?.isConnected && (!verifyVideo || verifyVideo()) &&
      files.length === document.querySelectorAll(".file-item").length &&
      files.every((file, i) => file.isConnected && names[i] === file.querySelector(".file-name, .filename")?.textContent),
  };
}

function reviewDialog() {
  if (Array.from(document.querySelectorAll<HTMLElement>('iframe[src*="scene=chapter"], .chapter-setting-close')).some(isElementVisible)) {
    return "chapterDialog";
  }
  const dialogs = Array.from(document.querySelectorAll<HTMLElement>('.bcc-dialog, [role="dialog"], .cover-editor'))
    .filter(isElementVisible);
  if (dialogs.some(el => /恢复草稿|恢复上次|是否恢复|继续上次|未完成的投稿/.test(el.textContent ?? ""))) return "draftPrompt";
  return dialogs.length ? "dialogOpen" : undefined;
}

type ReplaceRequest = Extract<ReviewRequest,{type:"REPLACE_BILIBILI_VIDEO"}>;
interface PendingReplacement extends ReviewTarget {
  url: string;
  before: ReviewIdentity;
  after: ReviewIdentity;
  revision: number;
  oldFile?: File;
  started: number;
  progressed: boolean;
  changedName: boolean;
}
let pendingReplacement: PendingReplacement | undefined;

function reviewSnapshot() {
  const { videoReady, coverReady } = inspectPlatformPageState("bilibili", document);
  const dialog = reviewDialog();
  return { ...readBilibiliForm(document), videoReady, coverReady,
    chapterEditorOpen: dialog === "chapterDialog", dialogOpen: !!dialog,
    replacement: replacementControl(document).report };
}

async function verifyReplacement(message: ReplaceRequest) {
  const pending = pendingReplacement;
  if (!pending || pending.jobId !== message.jobId || pending.accountId !== message.accountId ||
      pending.workId !== message.workId || !sameSource(pending.before,message.sourceCheck) ||
      !sameSource(pending.after,message.replacement) ||
      pending.after.fileName !== message.replacement.fileName) return {error:"noReplacement"};
  const stillHere = () => location.href === pending.url && sourceRevision === pending.revision &&
    pending === pendingReplacement;
  const {assetToken} = message;
  const end = Date.now() + (message.verifyOnly ? 1000 : 3700);
  do {
    if (!stillHere()) return {error:"pageChanged"};
    const state = inspectPlatformPageState("bilibili", document);
    const rows = videoRows(document);
    if (rows.length > 1 || state.uploadError || state.needsLogin || state.hasCaptcha || reviewDialog()) {
      return {error:"replacementUnknown"};
    }
    if (!state.videoReady) pending.progressed = true;
    const name = pending.after.fileName;
    const row = rows[0];
    const changed = row && name && displayedName(row,name);
    if (changed && state.videoReady && (pending.progressed || pending.changedName) && Date.now()-pending.started>1400) {
      // The old "add" input can retain its original File after the row was
      // replaced using a separate picker. Clear only that exact stale value.
      for (const input of document.querySelectorAll<HTMLInputElement>('input[type="file"]')) {
        if (pending.oldFile && input.files?.length===1 && input.files[0]===pending.oldFile && pending.changedName) {
          input.value="";
        }
      }
      const match = await verifyReviewVideo(document, pending.after, pending.after);
      if ("error" in match) return {error:"replacementUnknown"};
      if (!stillHere() || !match.current() || !inspectPlatformPageState("bilibili",document).videoReady ||
          reviewDialog() || !displayedName(row,name)) return {error:"replacementUnknown"};
      const { sizeBytes, hashes, blockSize } = pending.after;
      const proof = {sizeBytes,hashes,blockSize};
      const target = {jobId:pending.jobId,accountId:pending.accountId,workId:pending.workId};
      const stored = await receipt(target,proof);
      if (stored.error || !stillHere() || !match.current()) return {error:"replacementUnknown"};
      bindReview(target,proof,match.current,match.sourceMatch);
      pendingReplacement=undefined;
      return {status:"replaced",form:reviewSnapshot(),proof,assetToken,sourceMatch:match.sourceMatch};
    }
    await new Promise(resolve=>setTimeout(resolve,240));
  } while(Date.now()<end);
  if (!stillHere() || Date.now()-pending.started > 30*60_000) return {error:"replacementUnknown"};
  return {status:"uploading",form:reviewSnapshot(),assetToken};
}

async function replaceVideo(message: ReplaceRequest) {
  if (reviewBusy || pendingPrefill) return {error:"busy"};
  reviewBusy=true;
  try {
    if (message.verifyOnly) return await verifyReplacement(message);
    if (pendingReplacement) return {error:"replacementUnknown"};
    const original=review;
    const previous=message.sourceCheck;
    const next=message.replacement;
    if (!original || !original.proof || original.jobId!==message.jobId || original.accountId!==message.accountId ||
        original.workId!==message.workId || original.sourceMatch==="confirmedName" ||
        !sameSource(original.proof,previous) || sameSource(previous,next)) return {error:"videoMismatch"};
    const ready=()=>{
      const state=inspectPlatformPageState("bilibili",document);
      return review===original && original.current() && state.videoReady && !state.uploadError &&
        !state.hasCaptcha && !state.needsLogin && !reviewDialog();
    };
    if (!ready()) return {error:"notReady"};
    const file=consumeTransferredVideoFile(message.transferId);
    if (!file || file.name!==next.fileName || file.size!==next.sizeBytes ||
        !sameSource(await hashVideo(file),next)) return {error:"transferFailed"};
    // Recheck after transferring the candidate. Only Chrome's receipt for this
    // exact document can stand in for a File that the uploader released.
    const saved = await receipt(message);
    if (saved.error || saved.previousProof) return {error:"pageChanged"};
    const prior = await verifyReviewVideo(document, { ...previous, confirmed: false }, saved.proof);
    if ("error" in prior) return {error:prior.error};
    const old = readReviewVideo(document);
    if (!old?.row || !prior.current()) return {error:"pageChanged"};
    const before=sourceRevision;
    const url=location.href;
    const changedName=!displayedName(old.row,file.name) && old.file?.name!==file.name;
    if (!ready()) return {error:"notReady"};
    const target = {jobId:message.jobId,workId:message.workId,accountId:message.accountId};
    const selection = await selectReplacement(document, file, () => ready() && prior.current(), async nonce => {
      const response=await chrome.runtime.sendMessage({type:"BG_REVIEW_PICKER",target,nonce});
      return response?.picker ?? "invalid";
    });
    if (!selection.ok) return { error: selection.error };
    if (sourceRevision!==before+1 || url!==location.href) return {error:"replacementUnknown"};
    pendingReplacement={jobId:message.jobId,workId:message.workId,accountId:message.accountId,url,
      before:previous,after:next,revision:sourceRevision,oldFile:old.file,started:Date.now(),progressed:false,changedName};
    return await verifyReplacement(message);
  } finally { reviewBusy=false; }
}


async function reviewForm(message: ReviewRequest) {
  if (message.type === "REPLACE_BILIBILI_VIDEO") return replaceVideo(message);
  if (reviewBusy || pendingPrefill) return { error: "busy" };
  let reconnected = false;
  if (!review || (message.type === "INSPECT_BILIBILI_FORM" && message.identity)) {
    if (message.type !== "INSPECT_BILIBILI_FORM" || !message.identity) return { error: "unbound" };
    const existing = review;
    if (existing && (existing.jobId !== message.jobId || existing.workId !== message.workId ||
        existing.accountId !== message.accountId || !existing.current())) return { error: "pageChanged" };
    if (existing?.proof && !sameSource(existing.proof, message.identity)) return { error: "videoMismatch" };
    if (location.origin !== "https://member.bilibili.com" ||
        !/^\/platform\/upload\/video(?:\/frame)?\/?$/.test(location.pathname) ||
        new URLSearchParams(location.search).has("aid")) return { error: "pageChanged" };
    const state = inspectPlatformPageState("bilibili", document);
    if (state.needsLogin || state.hasCaptcha || state.uploadError) return { error: "notReady" };
    const dialog = reviewDialog();
    if (dialog) return { error: dialog };
    if (!state.videoReady) {
      const empty = !document.querySelector('.file-item, .upload-file-item, .video-upload-item, .video-title input, input[placeholder*="稿件标题"]') &&
        Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]')).some(input =>
          !input.files?.length && /video|\.mp4/i.test(input.accept));
      return { error: empty ? "emptyUpload" : "notReady" };
    }
    const identity = message.identity;
    const revision = sourceRevision;
    reviewBusy = true;
    try {
      const saved = await receipt(message);
      if (saved.error) return { error: saved.error };
      if (saved.previousProof && !sameSource(identity, saved.previousProof)) return { error: "videoMismatch" };
      const match = await verifyReviewVideo(document, identity, saved.proof);
      if ("error" in match) return { error: match.error };
      const { jobId, workId, accountId } = message;
      if (match.sourceMatch === "content") {
        const { hashes, sizeBytes, blockSize } = identity;
        await receipt(message, { hashes, sizeBytes, blockSize });
      }
      if (revision !== sourceRevision || !match.current() || !inspectPlatformPageState("bilibili", document).videoReady) {
        return { error: "pageChanged" };
      }
      bindReview({ jobId, workId, accountId }, identity, match.current, match.sourceMatch);
      reconnected = !existing;
    } finally {
      reviewBusy = false;
    }
  }
  const original = review;
  const current = () => original && review === original && original.jobId === message.jobId &&
    original.workId === message.workId && original.accountId === message.accountId && original.current();
  if (!current()) return { error: "pageChanged" };
  if (message.type === "REFILL_BILIBILI_FORM") {
    if (!original?.proof) return { error: "unbound" };
    if (!message.sourceCheck || !sameSource(original.proof, message.sourceCheck)) return { error: "videoMismatch" };
  }
  const state = inspectPlatformPageState("bilibili", document);
  if (state.needsLogin || state.hasCaptcha || state.uploadError) return { error: "notReady" };
  const snapshot = reviewSnapshot;
  if (message.type === "INSPECT_BILIBILI_FORM") return { form: snapshot(), reconnected, sourceMatch: original?.sourceMatch };
  const { work, fields, tagMode } = message;
  if (work.id !== message.workId || work.accountId !== message.accountId ||
      !fields.length || fields.some(f => !BILIBILI_FORM_FIELDS.includes(f))) return { error: "pageChanged" };
  if (fields.includes("cover") && (!message.fourByThreeCoverAsset?.base64 || !message.landscapeCoverAsset?.base64)) {
    return { error: "covers" };
  }
  const ready = () => {
    const page = inspectPlatformPageState("bilibili", document);
    return current() && page.videoReady && !page.needsLogin && !page.hasCaptcha && !page.uploadError &&
      !reviewDialog();
  };
  if (!ready()) return { error: reviewDialog() ?? "notReady" };
  reviewBusy = true;
  try {
    const ctx: BilibiliFillContext = {
      work, doc: document,
      review: {
        fields: new Set(fields), appendTags: tagMode !== "replace",
        assertCurrent: () => { if (!ready()) throw new Error("投稿页状态已变化"); },
      },
      options: {
        fillTitle: fields.includes("title"), fillDescription: fields.includes("description"),
        fillTags: fields.includes("tags"), fillChapters: fields.includes("chapters"),
        uploadCover: fields.includes("cover"), fillExtra: fields.includes("category"),
        fillOriginal: false, fillSchedule: false, uploadVideoSmallOnly: false,
      },
      fourByThreeCoverAsset: decodeAsset(message.fourByThreeCoverAsset),
      landscapeCoverAsset: decodeAsset(message.landscapeCoverAsset),
    };
    const fillReport = await bilibiliAdapter.fill(ctx);
    if (!current()) return { error: "pageChanged" };
    return { form: snapshot(), fillReport };
  } finally {
    reviewBusy = false;
  }
}

if (!window.__CREATORFLOW_CONTENT_LOADED__) {
  window.__CREATORFLOW_CONTENT_LOADED__ = true;
  window.addEventListener("pagehide", () => { sourceRevision++; pendingReplacement=undefined; review = undefined; uploadedSource = undefined; });
  document.addEventListener("change", event => {
    const input = event.target;
    if (input instanceof HTMLInputElement && input.type === "file" &&
        Array.from(input.files ?? []).some(file => file.type.startsWith("video/") || /\.(mp4|mov|mkv|avi|webm|flv)$/i.test(file.name))) {
      if (review) void receipt(review, null).catch(() => {});
      sourceRevision++;
      pendingReplacement=undefined;
      uploadedSource = undefined;
      review = undefined;
    }
  }, true);

  chrome.runtime.onMessage.addListener((message: ContentRequest, _sender, sendResponse) => {
    if (!message || typeof message.type !== "string") {
      return false;
    }

    if (message.type === "VIDEO_TRANSFER_START") {
      pruneStaleVideoTransfers();
      pendingVideoTransfers.set(message.transferId, {
        fileName: message.fileName,
        mimeType: message.mimeType,
        totalBytes: message.totalBytes,
        chunks: [],
        createdAt: Date.now(),
      });
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "VIDEO_TRANSFER_CHUNK") {
      const session = pendingVideoTransfers.get(message.transferId);
      if (!session) {
        sendResponse({ ok: false, error: "视频分片传输会话不存在或已过期" });
        return false;
      }
      try {
        session.chunks.push(base64ToUint8Array(message.base64));
        sendResponse({ ok: true });
      } catch (err) {
        pendingVideoTransfers.delete(message.transferId);
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return false;
    }

    if (message.type === "VIDEO_TRANSFER_ABORT") {
      const session = pendingVideoTransfers.get(message.transferId);
      if (session) {
        session.chunks.length = 0;
        pendingVideoTransfers.delete(message.transferId);
      }
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "PING_PLATFORM") {
      const adapter = getAdapterForUrl(window.location.href);
      const platform = adapter?.id ?? detectPlatformFromUrl(window.location.href);
      sendResponse({
        platform,
        url: window.location.href,
        title: document.title,
      });
      return false;
    }

    if (message.type === "CAPTURE_CURRENT_URL") {
      sendResponse({
        ok: true,
        url: window.location.href,
        title: document.title,
      });
      return false;
    }

    if (message.type === "DIAGNOSE_PAGE") {
      try {
        const data = inspectPageDiagnostics(document);
        sendResponse({ ok: true, data });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return false;
    }

    if (message.type === "INSPECT_BILIBILI_FORM" || message.type === "REFILL_BILIBILI_FORM" || message.type === "REPLACE_BILIBILI_VIDEO") {
      reviewForm(message).then(sendResponse, () => sendResponse({ error: "unknown" }));
      return true;
    }

    if (message.type === "CHECK_PAGE_STATE") {
      try {
        const state = inspectPlatformPageState(message.platform, document);
        sendResponse({ ok: true, state: { ...state, documentId } });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return false;
    }

    if (message.type === "EXECUTE_PUBLISH_CLICK") {
      if (message.expectedDocumentId && message.expectedDocumentId !== documentId) {
        sendResponse({ ok: false, error: PAGE_CHANGED_ERROR });
        return false;
      }
      executeOptInPublishClick(message.platform, document)
        .then((result) => sendResponse({ ok: true, result }))
        .catch((err) => {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      return true;
    }

    if (message.type === "CANCEL_BILIBILI_PREFILL") {
      if (pendingPrefill?.runId === message.runId) cancelPrefill();
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "PREFILL_BILIBILI") {
      try {
        if (pendingPrefill?.runId !== message.runId) {
          const state = inspectPlatformPageState("bilibili", document);
          if (getAdapterForUrl(window.location.href)?.id !== "bilibili" ||
              state.uploadPhase !== "uploading" || !state.uploading || !state.bilibiliMetadataReady) {
            sendResponse({ ok: false, error: "投稿表单尚不可用，等待正式填充" });
            return false;
          }
          cancelPrefill();
          const controller = new AbortController();
          const edits = watchBilibiliEdits(document, controller.signal);
          const timeout = setTimeout(() => controller.abort(), 12_000);
          const done = prefillBilibiliMetadata({
            work: message.work, options: message.options,
            customSelectors: message.customSelectors, doc: document, bilibiliEdits: edits,
          }, controller.signal)
            .catch(() => { /* The final fill will inspect every field again. */ })
            .finally(() => clearTimeout(timeout));
          pendingPrefill = { runId: message.runId, workId: message.work.id, controller, edits, done };
        }
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
      return false;
    }

    if (message.type === "EXECUTE_UPLOAD_VIDEO") {
      if (review) void receipt(review, null).catch(() => {});
      sourceRevision++;
      pendingReplacement=undefined;
      uploadedSource = undefined;
      review = undefined;
      cancelPrefill();
      const run = async () => {
        const videoFile = consumeTransferredVideoFile(message.videoTransferId);
        const ctx: FillContext & { videoFile?: File | null } = {
          work: message.work,
          options: {
            ...createDefaultFillOptions(),
            fillTitle: false,
            fillDescription: false,
            fillTags: false,
            uploadCover: false,
            fillOriginal: false,
            fillChapters: false,
            fillExtra: false,
            fillSchedule: false,
            uploadVideoSmallOnly: true,
          },
          videoAsset: decodeAsset(message.videoAsset),
          videoFile,
          customSelectors: message.customSelectors,
          doc: document,
        };

        const step = await runStep("video", "上传视频文件", async () => {
          const res = await fillSmallVideoUpload(message.platform, ctx);
          if (typeof res !== "string" && res.status === "success") {
            return {
              ...res,
              message: `${res.message}，请待平台上传解析完成后再点击「一键智能填充」`,
            };
          }
          return res;
        });

        if (message.platform === "bilibili" && videoFile && step.status === "success") {
          const revision = sourceRevision;
          const proof = await hashVideo(videoFile).catch(() => null);
          if (proof && revision === sourceRevision) uploadedSource = { workId: message.work.id, proof };
        }
        return { ok: true, step, documentId };
      };

      run()
        .then((res) => sendResponse(res))
        .catch((err) => {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        });

      return true;
    }

    if (message.type === "EXECUTE_FILL") {
      const run = async () => {
        if (reviewBusy) throw new Error("原页补填进行中，请稍后再试");
        if (review && review.workId !== message.work.id) review = undefined;
        if (message.expectedDocumentId && message.expectedDocumentId !== documentId) {
          throw new Error(PAGE_CHANGED_ERROR);
        }
        const adapter = getAdapterForUrl(window.location.href) ?? getAdapter(message.platform);
        if (!adapter) {
          throw new Error(`未找到平台适配器: ${message.platform}`);
        }

        const prefill = pendingPrefill;
        if (prefill && prefill.runId === message.runId) {
          if (adapter.id !== "bilibili" || message.platform !== "bilibili" ||
              prefill.workId !== message.work.id) {
            cancelPrefill();
            throw new Error("投稿页或作品已变化，停止填写");
          }
          await prefill.done;
          if (pendingPrefill !== prefill) throw new Error("上传期间的预填任务已取消");
          const state = inspectPlatformPageState("bilibili", document);
          if (getAdapterForUrl(window.location.href)?.id !== "bilibili" ||
              state.needsLogin || state.hasCaptcha || state.uploadError) {
            cancelPrefill();
            throw new Error(state.reason || "投稿页状态已变化，停止填写");
          }
        } else {
          cancelPrefill();
        }
        const videoFile = consumeTransferredVideoFile(message.videoTransferId);
        const ctx: BilibiliFillContext & { videoFile?: File | null } = {
          work: message.work,
          options: message.options,
          bilibiliEdits: pendingPrefill?.edits,
          coverAsset: decodeAsset(message.coverAsset),
          fourByThreeCoverAsset: decodeAsset(message.fourByThreeCoverAsset),
          landscapeCoverAsset: decodeAsset(message.landscapeCoverAsset),
          portraitCoverAsset: decodeAsset(message.portraitCoverAsset),
          videoAsset: decodeAsset(message.videoAsset),
          videoFile,
          customSelectors: message.customSelectors,
          doc: document,
          onStepProgress: (step: FillStepResult) => {
            chrome.runtime
              .sendMessage({
                type: "FILL_STEP_PROGRESS",
                runId: message.runId,
                workId: message.work.id,
                platform: adapter.id,
                step,
              })
              .catch(() => {
                // Ignore if Side Panel closed mid-fill
              });
          },
        };

        try {
          const report = await adapter.fill(ctx);
          if (message.reviewJobId && message.work.accountId && adapter.id === "bilibili" &&
              message.platform === "bilibili" && message.expectedDocumentId === documentId) {
            const target = { jobId: message.reviewJobId, workId: message.work.id, accountId: message.work.accountId };
            const proof = uploadedSource?.workId === target.workId ? uploadedSource.proof : undefined;
            bindReview(target, proof);
            if (proof) await receipt(target, proof).catch(() => {});
          }
          return { ok: true, report };
        } finally {
          if (prefill && prefill === pendingPrefill) cancelPrefill();
        }
      };

      run()
        .then((res) => sendResponse(res))
        .catch((err) => {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        });

      return true;
    }

    return false;
  });
}
