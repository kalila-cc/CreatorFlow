import { ChevronDown, Search } from "lucide-react";
import { useState } from "react";
import { sendBackgroundMessage, type RunnerStatusSnapshot } from "../../shared/messages";
import { isLocalQueryTarget, setBilibiliQueryEnabled, type ExtensionSettings } from "../../shared/storage";

interface Props {
  settings: ExtensionSettings;
  runner: RunnerStatusSnapshot | null;
  onSettings: (settings: ExtensionSettings) => void;
  onStatus: (status: RunnerStatusSnapshot) => void;
  onOpenOptions: () => void;
}

const labels = {
  idle: "已启用 · 待检查",
  checking: "检查中…",
  ready: "查询可用",
  login: "需登录 B 站",
  blocked: "访问受限",
  error: "查询失败",
};

function connectionIssue(settings: ExtensionSettings, runner: RunnerStatusSnapshot | null) {
  if (!isLocalQueryTarget(settings)) return "仅支持本机地址";
  if (!settings.enableBackgroundRunner || runner?.enabled === false) return "后台队列未开启";
  if (!runner) return "等候连接";
  if (!runner.connected) return "桌面端未连接";
  if (runner.accountId !== settings.accountId) return "等待账号配对";
  return null;
}

export function BilibiliQueryPanel({ settings, runner, onSettings, onStatus, onOpenOptions }: Props) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const enabled = !!settings.enableBilibiliQuery;
  const status = runner?.bilibiliQueryStatus ?? "idle";
  const checking = busy || status === "checking";
  const unavailable = connectionIssue(settings, runner);
  const label = unavailable ?? (failed ? "操作失败" : checking ? labels.checking : enabled ? labels[status] : "未启用");
  const needsLogin = enabled && !unavailable && !checking && (status === "login" || status === "blocked");

  async function change(check: boolean) {
    if (busy || (check && (unavailable || checking))) return;
    setBusy(true);
    setFailed(false);
    try {
      if (check !== enabled) {
        const saved = await setBilibiliQueryEnabled(settings, check);
        onSettings(saved);
        if (check && !saved.enableBilibiliQuery) return;
      }
      if (check) onStatus(await sendBackgroundMessage({ type: "BG_CHECK_BILIBILI_QUERY" }));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="group border-b border-slate-200 bg-white text-xs dark:border-slate-800 dark:bg-slate-900">
      <summary className="flex cursor-pointer items-center gap-1.5 px-3 py-2 hover:bg-slate-50 dark:hover:bg-slate-800">
        <Search className="h-3.5 w-3.5 text-slate-500 dark:text-slate-400" />
        <span className="flex-1 font-medium">B 站投稿查询</span>
        <span role="status" className={label === labels.ready
          ? "text-emerald-700 dark:text-emerald-400"
          : failed || needsLogin || unavailable || (enabled && status === "error")
            ? "text-amber-700 dark:text-amber-400" : "text-slate-500 dark:text-slate-400"}>
          {label}
        </span>
        <ChevronDown className="h-3.5 w-3.5 transition-transform group-open:rotate-180" />
      </summary>
      <div className="space-y-2 px-3 pb-3 leading-relaxed text-slate-600 dark:text-slate-300">
        <p className="break-words">创流「{settings.accountName}」与当前 Chrome 配对。查询使用此处登录的 B 站账号，扩展不提取 Cookie。</p>
        <p>启用后，能调用创流 MCP 的客户端可以搜索话题、推荐标签。关键词、标题、简介或分区 ID 会发给 B 站。</p>
        {unavailable ? (
          <p>请启动本机桌面端，在扩展设置中确认账号配对并开启「接收桌面端自动发布队列」。</p>
        ) : (
          <p>每次检查只搜索一次话题「自然观察」。遇到风控请先到创作中心处理，扩展不会自动重试。</p>
        )}
        {enabled && status === "error" && !unavailable && (
          <p>请确认桌面端和扩展都已更新、HTTP MCP 已开启，且当前账号只在一个浏览器中启用查询。</p>
        )}
        {failed && <p role="alert" className="text-rose-600 dark:text-rose-400">操作失败，请刷新侧栏后核对状态。</p>}
        <div className="flex flex-wrap items-center gap-2">
          {unavailable ? (
            <button type="button" onClick={onOpenOptions}>打开扩展设置</button>
          ) : (
            <>
              {needsLogin && (
                <a href="https://member.bilibili.com/" target="_blank" rel="noopener noreferrer" className="text-indigo-600 underline dark:text-indigo-300">
                  {status === "login" ? "去 B 站登录" : "去创作中心处理"}
                </a>
              )}
              <button type="button" disabled={checking} onClick={() => change(true)}
                className="rounded-lg bg-indigo-600 px-3 py-1.5 font-medium text-white hover:bg-indigo-700 disabled:opacity-50">
                {checking ? "检查中…" : enabled ? "检查连接" : "启用并检查"}
              </button>
            </>
          )}
          {enabled && (
            <button type="button" disabled={busy} onClick={() => change(false)} className="ml-auto px-2 py-1 hover:underline disabled:opacity-50">
              停用查询
            </button>
          )}
        </div>
      </div>
    </details>
  );
}
