/// <reference types="vitest/jsdom" />
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as bilibili from "../src/content/adapters/bilibili";
import { douyinAdapter } from "../src/content/adapters/registry";
import type { ContentRequest, PageAutomationState } from "../src/shared/messages";
import { createFullFillOptions, createTestWork } from "./fixtures/mock-work";

type Response = { ok: boolean; state?: PageAutomationState; error?: string };
let listener: (message: ContentRequest, sender: object, respond: (data: Response) => void) => boolean;
const work = createTestWork();
work.common.tags = ["视频创作"];
const options = createFullFillOptions({
  fillTitle: true, fillDescription: true, fillTags: true,
  uploadCover: false, uploadVideoSmallOnly: false, fillOriginal: false,
  fillExtra: false, fillSchedule: false, fillChapters: false,
});
const prefill = { type: "PREFILL_BILIBILI", work, options, runId: "upload" } as const;
const fill = { ...prefill, type: "EXECUTE_FILL", platform: "bilibili" } as const;
const cancel = { type: "CANCEL_BILIBILI_PREFILL", runId: prefill.runId } as const;
const probe = { type: "CHECK_PAGE_STATE", platform: "bilibili" } as const;
const initialUrl = window.location.href;
const otherSite = "https://example.org/editor";
const otherPlatform = "https://creator.douyin.com/creator-micro/content/post/video";

function send(message: ContentRequest) {
  return new Promise<Response>((resolve) => listener(message, {}, resolve));
}

const title = () => document.querySelector<HTMLInputElement>(".video-title input")!;
const tag = () => document.querySelector<HTMLInputElement>(".tag-input-wrp input")!;
function setUploadStatus(text: string) {
  document.querySelector(".upload-status-intro")!.textContent = text;
}

describe("B 站内容脚本上传预填消息", () => {
  beforeAll(async () => {
    const onMessage = { addListener: vi.fn() };
    vi.stubGlobal("chrome", { runtime: { onMessage, sendMessage: async () => {} } });
    await import("../src/content/index");
    expect(onMessage.addListener).toHaveBeenCalledTimes(1);
    listener = onMessage.addListener.mock.calls[0][0];
  });
  beforeEach(() => {
    vi.useFakeTimers();
    jsdom.reconfigure({ url: "https://member.bilibili.com/platform/upload/video/frame" });
    document.body.innerHTML = `
      <div class="file-item">demo.mp4 <span class="upload-status-intro">已上传 35% 12MB/s</span></div>
      <div class="cover-slot"></div>
      <div class="video-title"><input class="input-val" placeholder="请输入稿件标题" value="demo"></div>
      <textarea placeholder="填写更全面的简介"></textarea>
      <div class="tag-input-wrp"><div class="tag-pre-wrp"></div><input class="input-val"></div>
      <button>立即投稿</button>`;
  });
  afterEach(async () => {
    await send(cancel);
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });
  afterAll(() => {
    delete window.__CREATORFLOW_CONTENT_LOADED__;
    jsdom.reconfigure({ url: initialUrl });
    vi.unstubAllGlobals();
  });

  it("refuses to fill or click on a document other than the one that received the upload", async () => {
    const submit = vi.fn();
    document.querySelector("button")!.addEventListener("click", submit);
    const own = (await send(probe)).state?.documentId;
    expect(own).toEqual(expect.any(String));
    const refused = await send({ ...fill, expectedDocumentId: "another-page" });
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining("刷新或跳转") });
    expect(title().value).toBe("demo");
    const click = await send({ type: "EXECUTE_PUBLISH_CLICK", platform: "bilibili", expectedDocumentId: "another-page" });
    expect(click).toMatchObject({ ok: false, error: expect.stringContaining("刷新或跳转") });
    expect(submit).not.toHaveBeenCalled();
    expect((await send(probe)).state?.documentId).toBe(own);
  });

  const target = { jobId: "job-1", accountId: "acc-1", workId: work.id };
  const inspect = { ...target, type: "INSPECT_BILIBILI_FORM" } as const;
  const identity = {
    fileName: "demo.mp4", sizeBytes: 3, blockSize: 4194304,
    hashes: ["ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"], confirmed: false,
  };
  it("does not silently adopt a same-name legacy upload or a different upload", async () => {
    setUploadStatus("已上传 100% 上传完成");
    expect(await send(inspect)).toMatchObject({error: "unbound"});
    expect(await send({...inspect, identity})).toMatchObject({error: "sourceUnavailable"});
    expect(await send({...inspect, identity: {...identity, fileName: "other.mp4", confirmed:true}})).toMatchObject({error:"videoMismatch"});
    document.querySelector(".file-item")!.insertAdjacentHTML("afterend", '<div class="file-item">demo.mp4</div>');
    expect(await send({...inspect, identity})).toMatchObject({error:"missingVideo"});
  });

  it("never reuses document proof after a refresh, even for the same tab and job", async () => {
    setUploadStatus("上传完成");
    const background = vi.spyOn(chrome.runtime, "sendMessage");
    const confirmed = { ...identity, confirmed: true };
    background.mockResolvedValueOnce({ previousProof: identity });
    expect(await send({ ...inspect, identity })).toMatchObject({ error: "sourceUnavailable" });
    expect(await send(inspect)).toMatchObject({ error: "unbound" });
    background.mockResolvedValueOnce({ previousProof: { ...identity, hashes: ["other"] } });
    expect(await send({ ...inspect, identity: confirmed })).toMatchObject({ error: "videoMismatch" });
    background.mockResolvedValueOnce({ previousProof: identity });
    try {
      expect(await send({ ...inspect, identity: confirmed })).toMatchObject({ sourceMatch: "confirmedName" });
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  it("distinguishes a recovery prompt, a chapter editor and an empty uploader without clicking", async () => {
    const clicked = vi.fn();
    document.body.innerHTML = '<div role="dialog"><button>恢复草稿</button></div>';
    document.querySelector("button")!.addEventListener("click", clicked);
    expect(await send({ ...inspect, identity })).toMatchObject({ error: "draftPrompt" });
    document.body.innerHTML = '<button class="chapter-setting-close">关闭</button>';
    document.querySelector("button")!.addEventListener("click", clicked);
    expect(await send({ ...inspect, identity })).toMatchObject({ error: "chapterDialog" });
    document.body.innerHTML = '<input type="file" accept="video/*">';
    expect(await send({ ...inspect, identity })).toMatchObject({ error: "emptyUpload" });
    expect(clicked).not.toHaveBeenCalled();
  });

  it("matches video contents despite text edits and stops if the selected video changes", async () => {
    setUploadStatus("已上传 100% 上传完成");
    title().value = "a manually edited title";
    const input = document.createElement("input");
    input.type = "file";
    document.body.append(input);
    const select = (bytes: string) => Object.defineProperty(input, "files", { configurable:true, value: [{
      name:"demo.mp4", type:"video/mp4", size:3,
      slice: () => ({arrayBuffer:async () => new TextEncoder().encode(bytes).buffer}),
    }] });
    select("abc");
    const submit = vi.fn();
    document.querySelector("button")!.onclick = submit;
    const checksum = vi.spyOn(crypto, "subtle", "get").mockReturnValue((await import("node:crypto")).webcrypto.subtle as unknown as SubtleCrypto);
    try {
      select("bad");
      expect(await send({...inspect,identity:{...identity,confirmed:true}})).toMatchObject({error:"videoMismatch"});
      select("abc");
      expect(await send({...inspect, identity})).toMatchObject({reconnected:true, sourceMatch:"content", form:{title:"a manually edited title"}});
      expect(await send(inspect)).toMatchObject({reconnected:false, sourceMatch:"content"});
      select("bad");
      expect(await send(inspect)).toMatchObject({error:"pageChanged"});
      expect(submit).not.toHaveBeenCalled();
    } finally {
      checksum.mockRestore();
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  it("requires a matching document receipt when the file is released after a successful check", async () => {
    setUploadStatus("上传完成");
    const input = document.createElement("input");
    input.type = "file";
    document.body.append(input);
    Object.defineProperty(input, "files", { configurable: true, value: [{
      name: "demo.mp4", type: "video/mp4", size: 3,
      slice: () => ({ arrayBuffer: async () => new TextEncoder().encode("abc").buffer }),
    }] });
    vi.spyOn(crypto, "subtle", "get").mockReturnValue((await import("node:crypto")).webcrypto.subtle as unknown as SubtleCrypto);
    try {
      expect(await send({ ...inspect, identity })).toMatchObject({ sourceMatch: "content" });
      Object.defineProperty(input, "files", { value: [] });
      expect(await send({ ...inspect, identity })).toMatchObject({ error: "sourceUnavailable" });
      const background = vi.spyOn(chrome.runtime, "sendMessage");
      background.mockResolvedValueOnce({ proof: identity });
      expect(await send({ ...inspect, identity })).toMatchObject({ sourceMatch: "document", reconnected: false });
      background.mockResolvedValueOnce({ proof: { ...identity, hashes: ["0".repeat(64)] } });
      expect(await send({ ...inspect, identity })).toMatchObject({ error: "videoMismatch" });
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  it("checks the original upload receipt when the page has released its file", async () => {
    setUploadStatus("已上传 100% 上传完成");
    const background = vi.spyOn(chrome.runtime, "sendMessage");
    background.mockResolvedValueOnce({ error: "pageChanged" });
    expect(await send({ ...inspect, identity })).toMatchObject({ error: "pageChanged" });
    background.mockResolvedValueOnce({ proof: { ...identity, hashes: ["different"] } });
    expect(await send({ ...inspect, identity })).toMatchObject({ error: "videoMismatch" });
    background.mockResolvedValueOnce({ proof: identity });
    title().value = "另一个标题";
    try {
      expect(await send({ ...inspect, identity })).toMatchObject({
        reconnected: true, sourceMatch: "document", form: { title: "另一个标题" },
      });
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });

  it("distinguishes explicit filename confirmation from content verification", async () => {
    setUploadStatus("上传完成");
    try {
      expect(await send({ ...inspect, identity: { ...identity, confirmed: true } })).toMatchObject({
        reconnected: true, sourceMatch: "confirmedName",
      });
    } finally {
      window.dispatchEvent(new Event("pagehide"));
    }
  });
  async function bind() {
    setUploadStatus("已上传 100% 上传完成");
    const owned = createTestWork({ accountId: target.accountId });
    const done = send({
      ...fill, work: owned, reviewJobId: target.jobId, expectedDocumentId: (await send(probe)).state?.documentId,
      options: { ...options, fillTags: false },
    });
    await vi.runAllTimersAsync();
    expect((await done).ok).toBe(true);
    vi.spyOn(chrome.runtime, "sendMessage").mockResolvedValueOnce({ proof: identity });
    expect(await send({ ...inspect, identity })).toMatchObject({ sourceMatch: "document" });
    return owned;
  }

  it("reads back manual chips and adds only the requested topic and missing tags", async () => {
    const owned = await bind();
    const submit = vi.fn();
    document.querySelector("button")!.addEventListener("click", submit);
    title().value = "手改的标题";
    const pre = document.querySelector(".tag-pre-wrp")!;
    const chip = (text: string, topic = false) => {
      const item = document.createElement("div");
      item.className = "label-item-v2-container";
      item.innerHTML = (topic ? '<i class="topic-icon"></i>' : "") +
        '<p class="label-item-v2-content">' + text + '</p><button class="close"></button>';
      item.querySelector("button")!.onclick = () => item.remove();
      pre.append(item);
    };
    chip("手改标签");
    document.body.insertAdjacentHTML("beforeend",
      '<div class="tag-topic-list"><div class="hot-tag-item"><span>自然观察</span></div></div>');
    const select = vi.fn(() => chip("自然观察", true));
    document.querySelector(".hot-tag-item")!.addEventListener("click", select);
    tag().addEventListener("keydown", event => {
      if (event.key === "Enter") { chip(tag().value); tag().value = ""; }
    });
    expect(await send(inspect)).toMatchObject({ form: {
      title: "手改的标题", tags: ["手改标签"], remainingTagSlots: 9, videoReady: true,
    } });
    owned.platforms.bilibili.activityTag = "自然观察";
    owned.platforms.bilibili.tagsOverride = ["摄影"];
    owned.common.video.localPath = "moved/demo.mp4";
    const request = { ...target, type: "REFILL_BILIBILI_FORM", work: owned, sourceCheck: identity, fields: ["tags", "topic"], tagMode: "append" } satisfies ContentRequest;
    for (const mode of ["append", "append", "replace"] as const) {
      const response = send({ ...request, tagMode: mode });
      await vi.runAllTimersAsync();
      expect(await response).toMatchObject({
        form: { title: "手改的标题", tags: mode === "replace" ? ["摄影"] : ["手改标签", "摄影"], topic: "自然观察" },
        fillReport: { successCount: 2, steps: [
          { step: mode === "replace" ? "tags" : "topic" },
          { step: mode === "replace" ? "topic" : "tags" },
        ] },
      });
    }
    expect(select).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
  });

  it("only allows the original ready review document and refuses incomplete cover pairs", async () => {
    const owned = await bind();
    const request = { ...target, type: "REFILL_BILIBILI_FORM", work: owned, sourceCheck: identity, fields: ["title"], tagMode: "append" } satisfies ContentRequest;
    title().value = "do not replace";
    expect(await send({ ...request, accountId: "other" })).toEqual({ error: "pageChanged" });
    expect(await send({ ...request, jobId: "other" })).toEqual({ error: "pageChanged" });
    expect(await send({ ...request, fields: ["cover"] })).toEqual({ error: "covers" });
    expect(await send({ ...request, sourceCheck: undefined })).toEqual({ error: "videoMismatch" });
    expect(await send({ ...request, sourceCheck: { ...identity, hashes: ["0".repeat(64)] } })).toEqual({ error: "videoMismatch" });
    setUploadStatus("已上传 35% 12MB/s");
    expect(await send(request)).toEqual({ error: "notReady" });
    setUploadStatus("上传完成");
    document.querySelector(".file-item")!.replaceWith(document.createElement("div"));
    expect(await send(request)).toEqual({ error: "pageChanged" });
    expect(title().value).toBe("do not replace");
  });

  it("uses the live probe and honors the requested fields without touching submit", async () => {
    const submit = vi.fn();
    document.querySelector("button")!.addEventListener("click", submit);
    expect((await send(probe)).state).toMatchObject({
      uploadPhase: "uploading", uploadProgress: 35, bilibiliMetadataReady: true,
    });
    const response = await send({ ...prefill, options: { ...options, fillTags: false } });
    expect(response.ok).toBe(true);
    expect(title().value).toBe(work.common.title);
    expect(document.querySelector("textarea")!.value).toBe(work.common.description);
    expect(tag().value).toBe("");
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(["readonly", "disabled", "hidden"])("does not arm for a %s title", async (attribute) => {
    title().setAttribute(attribute, "");
    const { state } = await send(probe);
    expect(state?.uploadPhase).toBe("uploading");
    expect(state?.bilibiliMetadataReady).not.toBe(true);
    expect((await send(prefill)).ok).toBe(false);
    expect(title().value).toBe("demo");
  });

  it.each([
    ["captcha", '<div class="geetest_panel">安全验证</div>'],
    ["login", '<div class="bili-mini-login-wrapper">扫码登录</div>'],
  ])("refuses a %s challenge even if upload progress is still visible", async (_, modal) => {
    document.body.insertAdjacentHTML("beforeend", modal);
    expect((await send(prefill)).ok).toBe(false);
    expect(title().value).toBe("demo");
  });

  it("rechecks the upload phase if processing starts between probe and dispatch", async () => {
    setUploadStatus("已上传 100% 等待转码");
    expect((await send(probe)).state?.uploadPhase).toBe("processing");
    expect((await send(prefill)).ok).toBe(false);
    expect(title().value).toBe("demo");
  });

  it.each([otherSite, otherPlatform])("refuses early writes on %s", async (url) => {
    jsdom.reconfigure({ url });
    expect((await send(prefill)).ok).toBe(false);
    expect(title().value).toBe("demo");
  });

  it("deduplicates the run, joins a pending tag insertion and reuses it during final fill", async () => {
    const early = vi.spyOn(bilibili, "prefillBilibiliMetadata");
    const final = vi.spyOn(bilibili.bilibiliAdapter, "fill");
    const submitted: string[] = [];
    tag().addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      submitted.push(tag().value);
      const chip = document.createElement("div");
      chip.className = "label-item-v2-container";
      chip.textContent = tag().value;
      document.querySelector(".tag-pre-wrp")!.append(chip);
      tag().value = "";
    });
    expect((await send(prefill)).ok).toBe(true);
    await send({ ...cancel, runId: "older" });
    expect((await send(prefill)).ok).toBe(true);
    expect(early).toHaveBeenCalledTimes(1);
    expect(tag().value).toBe(work.common.tags[0]);
    setUploadStatus("已上传 100% 上传完成");
    const pending = send(fill);
    expect(final).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect((await pending).ok).toBe(true);
    expect(final).toHaveBeenCalledTimes(1);
    expect(submitted).toEqual(work.common.tags);
  });

  it.each(["cancel", "captcha", "upload failure", "navigation", "other platform", "other work"])(
    "aborts the joined final fill on %s", async (reason) => {
      const final = vi.spyOn(bilibili.bilibiliAdapter, "fill");
      const other = vi.spyOn(douyinAdapter, "fill");
      expect((await send(prefill)).ok).toBe(true);
      setUploadStatus("已上传 100% 上传完成");
      if (reason === "other platform") jsdom.reconfigure({ url: otherPlatform });
      const pending = send(reason === "other work" ? { ...fill, work: { ...work, id: "another" } } : fill);
      if (reason === "cancel") await send(cancel);
      if (reason === "captcha") document.body.insertAdjacentHTML("beforeend", '<div class="geetest_panel">安全验证</div>');
      if (reason === "upload failure") setUploadStatus("42% 视频上传失败，点击重试");
      if (reason === "navigation") jsdom.reconfigure({ url: otherSite });
      await vi.runAllTimersAsync();
      expect((await pending).ok).toBe(false);
      expect(final).not.toHaveBeenCalled();
      expect(other).not.toHaveBeenCalled();
    },
  );
});
