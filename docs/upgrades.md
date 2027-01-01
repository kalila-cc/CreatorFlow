# 用 MCP 升级本机服务和 Chrome 扩展

适用于托管的 `creatorflow-server` 和本地解压的 Chrome 扩展。MCP 只应用本地准备好的构建。桌面应用、启动器、stdio 转发程序和商店版扩展需单独更新。

**已有托管安装可直接看[后续升级](#后续升级)。** 日常更新会自动重载扩展，无需刷新投稿页。

## 首次安装

1. 先处理未完成的投稿，保留草稿并备份作品库。记下原端口、数据库路径、媒体目录和配对设置。关闭原服务和使用同一数据库的桌面端。
2. 按[开发指南](development.md)安装依赖。在可信源码的仓库根目录运行以下 PowerShell 命令。安装目录须尚不存在、仅当前用户可写，并与源码、下载目录和媒体库分开。

```powershell
pnpm build:ext
pnpm build:server
$install = Join-Path $env:LOCALAPPDATA "CreatorFlowManaged"
$server = ".\apps\desktop\src-tauri\target\release\creatorflow-server.exe"
& $server --init $install ".\apps\extension\dist"
```

以后用同一启动器运行服务。保留原有的 `CREATORFLOW_PORT`、`CREATORFLOW_DB_PATH` 和 `CREATORFLOW_MEDIA_DIR` 设置。托管服务只监听回环地址。

```powershell
& "$install\creatorflow-launcher.exe" --managed $install
```

在 Chrome 按 `Ctrl + T` 新建标签页，粘贴以下地址并回车。

```text
chrome://extensions/
```

保持开发者模式开启。已从托管目录加载的扩展无需再次添加。若正在使用其他目录的旧版，先停用旧版。首次加载托管扩展时，点击「加载已解压的扩展程序」，选择 `$install\Chrome`。

核对服务地址、API Key 和账号，只连接一个 Chrome 配置。MCP 客户端连接本机服务（默认 `http://127.0.0.1:28650/mcp`），或通过 stdio 转发。若设置了工具白名单，放行下表六个工具。调用 `verify_installation`，确认 `managed` 和 `verified` 均为 `true`。

## 后续升级

从可信的新版本源码构建，指定原安装目录。`--stage` 只准备候选文件，不会切换版本。SHA-256 用于核对选中的文件，无法验证发布者身份。

```powershell
pnpm build:ext
pnpm build:server
$install = Join-Path $env:LOCALAPPDATA "CreatorFlowManaged"
& ".\apps\desktop\src-tauri\target\release\creatorflow-server.exe" --stage $install ".\apps\extension\dist"
```

先检查状态，按需逐个更新。两个组件都要升级时，先更新服务，重连并核验后再更新扩展。每次只发一个 MCP 请求。

| MCP 工具 | 参数 | 操作与核验 |
| --- | --- | --- |
| `check_updates` | `{}` | 对比 `active` 与 `staged`，检查 `blockingJob`、`extensionBusy` 和 `extensionStatus` |
| `update_server` | `{"sha256":"<staged.server.sha256>"}` | 切换服务。收到 `restart_requested` 或短暂断连后，重连并核验 |
| `update_extension` | `{"sha256":"<staged.extension.sha256>"}` | 自动重载。`reconnected` 表示已重连，`unchanged` 表示已是目标构建 |
| `verify_installation` | `{}` | 检查运行中的服务、扩展文件和连接。确认 `verified` 为真，再核对目标组件的 `active` 摘要与 `matchesStaged` |
| `restart_server` | `{"expectedInstanceId":"<instanceId>"}` | 仅在 `restartSupported` 为真时使用 `check_updates` 返回的实例 ID。重连后确认实例 ID 变化、服务摘要不变 |
| `reload_extension` | `{}` | 仅重载已验证的扩展，等待重连，保留网页 |

**回退后 `verified` 也可能为真。** 核验升级时须确认实际摘要等于请求的 SHA-256。只重启或重载时不会安装候选版本。

### 保留待终审任务

保留原投稿页。通过 `tools/list` 确认操作支持 `preserveReviewJobs`。每次调用前用 `list_publish_jobs` 重新核对任务，所有待处理任务须属于已连接的同一账号，均为有原标签页记录的 B 站 `review` 任务，状态为 `ready_to_publish`。

在 `restart_server`、`update_server` 或 `update_extension` 参数中附上完整且不重复的任务 ID。没有待终审任务时省略此参数。

```json
{"name":"update_server","arguments":{"sha256":"<staged.server.sha256>","preserveReviewJobs":["<任务 ID>"]}}
```

扩展忙碌、清单不符或有其他在途任务时，等处理完再检查。有待终审任务时无法单独调用 `reload_extension`。更新扩展前确认支持原页重连，更新后先[核对原稿](API.md#b-站原页检查与补填)。

### 旧服务不支持保留清单时

完成 `--stage` 后，核对数据库路径、备份、账号和全部待终审任务。**等旧服务和启动器退出后**，用新构建在前台直接升级并启动。

```powershell
$pin = "<staged.server.sha256>"
$reviewIds = @("<任务 ID>")
$launcher = "$install\servers\$pin\creatorflow-server.exe"
& $launcher --start-updated $install $pin "<账号 ID>" @reviewIds
```

核验成功后，保留该启动器。以后用 `& $launcher --managed $install` 启动当前版本。普通启动不会安装候选构建。

## 失败与恢复

- **服务升级失败**时，启动器尝试恢复原程序和数据库。检查 `lastServerUpdate`。异常中断后用原安装目录和数据库重新启动，保留旧构建及恢复文件，妥善保管可能含私密配置的快照。
- **扩展未重连**时，先用 `verify_installation` 检查当前状态。若仍离线，核对端口、配对、开发者模式和新增权限。更新超时会尝试恢复原文件。必要时仅在扩展管理页点「重新加载」，不要刷新投稿页。

开发者可运行[托管升级回归测试](development.md#托管升级回归测试)。
