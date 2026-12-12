import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BilibiliQueryPanel } from "../src/sidepanel/components/BilibiliQueryPanel";
import { sendBackgroundMessage, type RunnerStatusSnapshot } from "../src/shared/messages";
import { createDefaultExtensionSettings, saveExtensionSettings } from "../src/shared/storage";

vi.mock("../src/shared/messages", () => ({ sendBackgroundMessage: vi.fn() }));

const host = document.createElement("div");
let root: Root;
let settings = createDefaultExtensionSettings();
let runner: RunnerStatusSnapshot;

function render() {
  root.render(createElement(BilibiliQueryPanel, {
    settings, runner, onOpenOptions: vi.fn(),
    onSettings: next => { settings = next; render(); },
    onStatus: next => { runner = next; render(); },
  }));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(host);
  settings = createDefaultExtensionSettings();
  runner = {
    accountId: settings.accountId, accountName: settings.accountName, enabled: true,
    connected: true, activeJobId: null, activePlatform: null, activeStage: null, activeJobs: [],
  };
  const store = {};
  vi.stubGlobal("chrome", { storage: { local: {
    get: async () => store,
    set: async (patch: object) => Object.assign(store, patch),
  } } });
  act(render);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function click(label: string) {
  const button = [...host.querySelectorAll("button")].find(b => b.textContent === label);
  expect(button?.disabled).toBe(false);
  await act(async () => button!.click());
}

it("requires explicit activation, checks once and does not retry login or risk errors", async () => {
  expect(host.querySelector("details")?.open).toBe(false);
  host.querySelector("summary")!.click();
  expect(sendBackgroundMessage).not.toHaveBeenCalled();
  vi.mocked(sendBackgroundMessage).mockResolvedValueOnce({ ...runner, bilibiliQueryStatus: "login" });
  await click("启用并检查");
  expect(settings.enableBilibiliQuery).toBe(true);
  const staleDraft = { ...settings };
  expect(sendBackgroundMessage).toHaveBeenCalledWith({ type: "BG_CHECK_BILIBILI_QUERY" });
  expect(host.querySelector("a")?.href).toBe("https://member.bilibili.com/");
  vi.mocked(sendBackgroundMessage).mockResolvedValueOnce({ ...runner, bilibiliQueryStatus: "blocked" });
  await click("检查连接");
  expect(host.textContent).toContain("访问受限");
  await click("停用查询");
  expect(settings.enableBilibiliQuery).toBe(false);
  expect((await saveExtensionSettings(staleDraft)).enableBilibiliQuery).toBe(false);
  expect(sendBackgroundMessage).toHaveBeenCalledTimes(2);
});

it("hides stale success when disconnected and still allows disabling", async () => {
  settings.enableBilibiliQuery = true;
  runner.bilibiliQueryStatus = "ready";
  act(render);
  expect(host.textContent).toContain("查询可用");
  runner.connected = false;
  act(render);
  expect(host.textContent).toContain("桌面端未连接");
  expect(host.textContent).not.toContain("检查连接");
  await click("停用查询");
  settings.localApiUrl = "https://example.org";
  runner.connected = true;
  act(render);
  expect(host.textContent).not.toContain("启用并检查");
  expect(sendBackgroundMessage).not.toHaveBeenCalled();
});

it("does not enable or query a different account if pairing changed after render", async () => {
  await saveExtensionSettings({ accountId: "another-account" });
  await click("启用并检查");
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(settings.enableBilibiliQuery).toBeFalsy();
  expect(sendBackgroundMessage).not.toHaveBeenCalled();
});
