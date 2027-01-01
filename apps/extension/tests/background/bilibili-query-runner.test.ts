import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestWork } from "../fixtures/mock-work";
import { AccountRunnerController, probeLocalServer, type RunnerDeps } from "../../src/background/runner";
import { createDefaultExtensionSettings, type ExtensionSettings } from "../../src/shared/storage";

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const result = { code: 0, data: [{ tag: "自然摄影" }] };

class MockSocket {
  readyState = 1;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  sent: Array<{ type: string; payload: unknown }> = [];
  send(text: string) { this.sent.push(JSON.parse(text)); }
  close() { this.readyState = 3; this.onclose?.(); }
  query(requestId: string, accountId = "profile-a", deliver = this.onmessage) {
    const payload = { requestId, accountId, tool: "bilibili_recommend_tags", args: { title: "观鸟" } };
    deliver?.({ data: JSON.stringify({ type: "bilibili.query", payload }) });
  }
  replies() { return this.sent.filter(x => x.type === "bilibili.result").map(x => x.payload); }
}

let runner: AccountRunnerController;
afterEach(() => {
  runner.dispose();
  vi.unstubAllGlobals();
});

async function start(settings: ExtensionSettings, hooks: Partial<RunnerDeps> = {}) {
  const sockets: MockSocket[] = [];
  runner = new AccountRunnerController({
    getSettings: async () => ({ ...settings }),
    createWebSocket: () => {
      const ws = new MockSocket();
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
    inspectActiveTab: async () => ({ platform: null, url: "" }),
    syncSidePanelForTab: async () => {},
    broadcastEvent: vi.fn(),
    sendToTabWithInjection: vi.fn(),
    ...hooks,
  });
  await runner.syncWithSettings();
  await runner.sendHelloOrHeartbeat("extension.hello");
  return sockets;
}

async function setup(overrides: Partial<ExtensionSettings> = {}) {
  const settings = { ...createDefaultExtensionSettings(), accountId: "profile-a", ...overrides };
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(result));
  vi.stubGlobal("fetch", fetch);
  const sockets = await start(settings);
  return { settings, sockets, socket: sockets[0], fetch };
}

describe("managed extension upgrades", () => {
  const marker = "0.2.2 CF." + "a".repeat(32) + "." + "b".repeat(64);
  it("requires the managed build, current socket, account and idle background", async () => {
    const reload = vi.fn();
    const getURL = vi.fn(() => "chrome-extension://example/creatorflow-build.json");
    vi.stubGlobal("chrome", { runtime: { reload, getURL, getManifest: () => ({ version: "0.2.2" }) } });
    const fetch = vi.fn().mockResolvedValue(Response.json({ marker }));
    vi.stubGlobal("fetch", fetch);
    let busy = true;
    const settings = { ...createDefaultExtensionSettings(), accountId: "profile-a" };
    const [socket] = await start(settings, { isSidePanelBusy: () => busy });
    const hello = socket.sent[0].payload as { clientId: string };
    expect(hello).toMatchObject({ managed: { marker, busy: true } });
    expect(getURL).toHaveBeenCalledWith("creatorflow-build.json");
    const probe = "f".repeat(32);
    socket.onmessage?.({ data: JSON.stringify({ type: "extension.checkIdle",
      payload: { clientId: hello.clientId, accountId: settings.accountId, marker, probe } }) });
    await tick();
    expect(socket.sent.at(-1)).toMatchObject({ type: "extension.heartbeat", payload: { managed: { busy: true, probe } } });
    expect(fetch).toHaveBeenCalledOnce();
    const request = async (extra: object) => {
      const payload = { clientId: hello.clientId, accountId: settings.accountId, marker, ...extra };
      socket.onmessage?.({ data: JSON.stringify({ type: "extension.reload", payload }) });
      await tick();
    };
    await request({});
    busy = false;
    await request({ marker: "wrong" });
    await request({ clientId: "stale" });
    await request({ accountId: "another" });
    expect(reload).not.toHaveBeenCalled();
    await request({});
    expect(reload).toHaveBeenCalledOnce();
    settings.localApiUrl = "https://example.com";
    await request({});
    expect(reload).toHaveBeenCalledOnce();
  });

  it("waits for the local service before opening a WebSocket and reconnects after startup", async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new TypeError("connection refused"))
      .mockResolvedValueOnce(Response.json({ appName: "CreatorFlow", status: "ok" }));
    vi.stubGlobal("fetch", fetch);
    const sockets = await start(createDefaultExtensionSettings(), { probeLocalServer });
    expect(sockets).toHaveLength(0);
    expect(String(fetch.mock.calls[0][0])).toBe("http://127.0.0.1:28650/api/v1/health");
    await runner.syncWithSettings();
    expect(sockets).toHaveLength(1);
  });

  it("does not expose self-reload on unmanaged builds", async () => {
    const reload = vi.fn();
    vi.stubGlobal("chrome", { runtime: { reload, getManifest: () => ({ version: "0.2.2" }) } });
    const { socket } = await setup();
    const hello = socket.sent[0].payload as object;
    expect(hello).not.toHaveProperty("managed");
    socket.onmessage?.({ data: JSON.stringify({ type: "extension.reload", payload: { ...hello, marker } }) });
    await tick();
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("Bilibili browser query runner", () => {
  it("streams a replacement only once to the original review tab and never on verification", async () => {
    const accountId="profile-a";
    const work=createTestWork({accountId});
    const send=vi.fn().mockResolvedValue({form:{videoReady:true, replacement:{available:true}}});
    const streamVideo=vi.fn().mockResolvedValue({ok:true,transferId:"candidate"});
    const forbidden=vi.fn();
    const [socket]=await start({...createDefaultExtensionSettings(),accountId},{
      sendToTabWithInjection:send,focusTab:vi.fn(),createTab:forbidden,streamVideo,prepareAssets:forbidden,
      getTab:async id=>({id,url:"https://member.bilibili.com/platform/upload/video/frame"}),
    });
    const dispatch=(verifyOnly:boolean)=>socket.onmessage?.({data:JSON.stringify({type:"bilibili.form",payload:{
      accountId,requestId:"video",tool:"bilibili_replace_video",args:{jobId:"j",workId:work.id,tabId:12,work,
        sourceCheck:{fileName:"original.mp4"},replacement:{fileName:work.common.video.fileName,sizeBytes:work.common.video.sizeBytes},
        assetToken:"a".repeat(36),verifyOnly},
    }})});
    dispatch(false);
    await tick();
    expect(streamVideo).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(12,expect.objectContaining({type:"REPLACE_BILIBILI_VIDEO",transferId:"candidate",verifyOnly:false}),false);
    send.mockClear();
    dispatch(true);
    await tick();
    expect(streamVideo).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith(12,expect.objectContaining({type:"REPLACE_BILIBILI_VIDEO",verifyOnly:true}),false);
    expect(forbidden).not.toHaveBeenCalled();
  });
  it("only reconnects on explicit inspection in the exact original HTTPS tab", async () => {
    const accountId = "profile-a";
    const send = vi.fn().mockResolvedValue({form:{videoReady:true}});
    const focusTab = vi.fn();
    let url = "https://member.bilibili.com/platform/upload/video/frame";
    const [socket] = await start({...createDefaultExtensionSettings(), accountId}, {
      sendToTabWithInjection: send, focusTab, getTab: async id => ({id, url}),
    });
    const identity = {fileName:"source.mp4",sizeBytes:3,hashes:["test"]};
    const dispatch = () => socket.onmessage?.({data:JSON.stringify({type:"bilibili.form",payload:{
      accountId,requestId:"read",tool:"bilibili_inspect_form",args:{jobId:"job",workId:"work",tabId:10,identity},
    }})});
    dispatch();
    await tick();
    expect(send).toHaveBeenCalledWith(10,expect.objectContaining({type:"INSPECT_BILIBILI_FORM",identity}),true);
    url="https://other.invalid/platform/upload/video/frame";
    dispatch();
    await tick();
    expect(send).toHaveBeenCalledOnce();
    expect(focusTab).not.toHaveBeenCalled();
  });
  it("passes both original covers unchanged and rejects requests for marked copies from older servers", async () => {
    const accountId = "profile-a";
    const work = createTestWork({ accountId });
    const assets = {
      fourByThreeCoverAsset: { fileName: "home.png", mimeType: "image/png", sizeBytes: 1, base64: "AQ==" },
      landscapeCoverAsset: { fileName: "wide.jpg", mimeType: "image/jpeg", sizeBytes: 1, base64: "Ag==" },
    };
    const prepareAssets = vi.fn().mockResolvedValue(assets);
    const send = vi.fn().mockResolvedValue({ form: { videoReady: true } });
    const [socket] = await start({ ...createDefaultExtensionSettings(), accountId }, {
      sendToTabWithInjection: send, focusTab: vi.fn(), prepareAssets,
      getTab: async id => ({ id, url: "https://member.bilibili.com/platform/upload/video/frame" }),
    });
    const args = { jobId: "j", tabId: 33, workId: work.id, work, fields: ["cover"], tagMode: "append" };
    const dispatch = (requestId: string, params: object) => socket.onmessage?.({ data: JSON.stringify({
      type: "bilibili.form", payload: { accountId, requestId, tool: "bilibili_refill_form", args: params },
    }) });
    dispatch("legacy", { ...args, testCover: true });
    await tick();
    expect(socket.replies()).toContainEqual({ accountId, requestId: "legacy", reply: { error: "invalidArguments" } });
    expect(prepareAssets).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    dispatch("both", args);
    await tick();
    expect(send).toHaveBeenCalledWith(33, expect.objectContaining({
      type: "REFILL_BILIBILI_FORM", fields: ["cover"], ...assets,
    }), false);
    prepareAssets.mockResolvedValueOnce({ ...assets, landscapeCoverAsset: null });
    dispatch("incomplete", args);
    await tick();
    expect(socket.replies()).toContainEqual({ accountId, requestId: "incomplete", reply: { error: "covers" } });
    expect(send.mock.calls.filter(([, msg]) => msg.type === "REFILL_BILIBILI_FORM")).toHaveLength(1);
  });
  it("routes form requests only to the bound tab, without injection, video streaming or publishing", async () => {
    const accountId = "profile-a";
    const work = createTestWork({ accountId });
    const form = { videoReady: true };
    const send = vi.fn().mockResolvedValue({ form });
    const focusTab = vi.fn();
    const forbidden = vi.fn();
    const [socket] = await start({ ...createDefaultExtensionSettings(), accountId }, {
      sendToTabWithInjection: send, focusTab, createTab: forbidden, streamVideo: forbidden, prepareAssets: forbidden,
      getTab: async id => ({ id, url: "https://member.bilibili.com/platform/upload/video/frame" }),
    });
    expect(socket.sent[0].payload).toMatchObject({ bilibiliForm: true });
    const payload = {
      accountId, requestId: "1", tool: "bilibili_refill_form",
      args: { jobId: "j", tabId: 33, workId: work.id, work, fields: ["tags"], tagMode: "append" },
    };
    const dispatch = (data: object) => socket.onmessage?.({ data: JSON.stringify({ type: "bilibili.form", payload: data }) });
    dispatch({ ...payload, accountId: "wrong" });
    expect(send).not.toHaveBeenCalled();
    dispatch(payload);
    dispatch({ ...payload, requestId: "busy" });
    await tick();
    expect(socket.replies()).toContainEqual({ accountId, requestId: "busy", reply: { error: "busy" } });
    expect(send.mock.calls).toEqual([
      [33, expect.objectContaining({ type: "INSPECT_BILIBILI_FORM", jobId: "j" }), false],
      [33, expect.objectContaining({ type: "REFILL_BILIBILI_FORM", fields: ["tags"], work }), false],
    ]);
    expect(focusTab).toHaveBeenCalledWith(33);
    expect(forbidden).not.toHaveBeenCalled();
    send.mockResolvedValue({ error: "pageChanged" });
    dispatch({ ...payload, requestId: "stale" });
    await tick();
    expect(send).toHaveBeenCalledTimes(3);
    expect(focusTab).toHaveBeenCalledTimes(1);
    expect(socket.replies()).toContainEqual({ accountId, requestId: "stale", reply: { error: "pageChanged" } });
  });

  it("automatically advertises queries on connection and restart without making any test requests", async () => {
    const legacy = { ...createDefaultExtensionSettings(), accountId: "profile-a", enableBilibiliQuery: false };
    const { socket, fetch } = await setup(legacy);
    expect(socket.sent[0].payload).toMatchObject({ accountId: "profile-a", bilibiliQuery: true });
    runner.dispose();
    const [restored] = await start(legacy);
    expect(restored.sent[0].payload).toMatchObject({ accountId: "profile-a", bilibiliQuery: true });
    expect(fetch).not.toHaveBeenCalled();
    restored.query("first");
    await tick();
    expect(fetch).toHaveBeenCalledOnce();
    expect(restored.replies()).toMatchObject([{ requestId: "first", reply: { httpStatus: 200, data: result } }]);
  });

  it.each([{ enableBackgroundRunner: false }, { mode: "external" }] as const)(
    "does not connect or probe when the local queue is unavailable (%o)", async settings => {
      const { sockets, fetch } = await setup(settings);
      expect(sockets).toHaveLength(0);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("does not expose browser queries to a remote API", async () => {
    const { socket, fetch } = await setup({ localApiUrl: "https://example.org" });
    expect(socket.sent[0].payload).toMatchObject({ bilibiliQuery: false });
    socket.query("off");
    await tick();
    expect(fetch).not.toHaveBeenCalled();
    expect(socket.replies()).toMatchObject([{ requestId: "off", reply: { error: "disabled" } }]);
  });

  it("checks the account in both the request and fresh settings", async () => {
    const { socket, settings, fetch } = await setup();
    socket.query("empty", "");
    socket.query("other", "profile-b");
    await tick();
    settings.accountId = "profile-b";
    socket.query("changed");
    await tick();
    expect(fetch).not.toHaveBeenCalled();
    expect(socket.replies()).toEqual([]);
  });

  it("ignores stale socket events and returns results only on the current socket", async () => {
    const { socket, sockets, fetch } = await setup();
    expect(socket.sent[0].payload).toMatchObject({ bilibiliQuery: true });
    const pendingCallback = socket.onmessage;
    await runner.syncWithSettings(true);
    socket.query("stale", "profile-a", pendingCallback);
    sockets[1].query("active");
    await tick();
    expect(fetch).toHaveBeenCalledOnce();
    expect(socket.replies()).toEqual([]);
    expect(sockets[1].replies()).toEqual([{
      accountId: "profile-a", requestId: "active", reply: { httpStatus: 200, data: result },
    }]);
    expect(runner.getStatus().bilibiliQueryStatus).toBe("ready");
  });

  it.each(["disable", "switch", "disconnect"])("aborts the query and drops late results on %s", async reason => {
    const { socket, sockets, fetch, settings } = await setup();
    let finish!: (response: Response) => void;
    fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    socket.query("pending");
    await tick();
    if (reason === "disable") settings.enableBackgroundRunner = false;
    if (reason === "switch") settings.accountId = "profile-b";
    if (reason === "disconnect") socket.close();
    await runner.syncWithSettings();
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    finish(Response.json(result));
    await tick();
    expect(sockets.flatMap(ws => ws.replies())).toEqual([]);
    expect(runner.getStatus().bilibiliQueryStatus).toBe("idle");
  });

  it("limits concurrent queries to four and ignores duplicate active IDs", async () => {
    const { socket, fetch } = await setup();
    for (const id of ["a", "a", "b", "c", "d", "e"]) socket.query(id);
    await tick();
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(socket.replies()).toHaveLength(5);
    expect(socket.replies()).toContainEqual({ requestId: "e", accountId: "profile-a", reply: { error: "busy" } });
  });
});
