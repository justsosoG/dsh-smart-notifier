# dsh-smart-notifier · DeepSeek Harness 跨平台任务通知

Windows + macOS 双平台桌面通知插件，仿照 [S1m0n1314/dsh-TaskCompletedNotification-plugin](https://github.com/S1m0n1314/dsh-TaskCompletedNotification-plugin)（MIT）实现并扩展为跨平台。

当 DeepSeek Harness 在后台跑长任务时，不必一直盯着窗口：该回来的时候它会主动叫你。

| 场景 | 触发事件 | 默认通知正文 |
|---|---|---|
| 一轮任务跑完 | `turn/end`（`reason.kind === 'completed'`） | `任务完成` |
| 模型在等你选择 | `user-questions/request` | `任务操作待确认` |
| 模型在申请操作权限 | `approval/request` | `任务待授权` |

- **点通知拉起窗口**：点击横幅会把 DeepSeek Harness 窗口带到前台（Windows 会恢复最小化；macOS 在授权 branded 模式后支持）。
- **署名与图标**：Windows 通过 HKCU 注册 `AppUserModelId`；macOS 通过自带的 Swift 助手 App 显示「DeepSeek Harness」和图标。
- **授权通知合并**：同一轮同一步骤的多次权限申请合并成一条通知；进入下一步骤或新一轮后可重新提醒。
- **子会话不打扰**：subagent 产生的会话不通知，只通知你本人所在的会话。
- **全程只读旁听**：只监听事件，两个 `request` waterfall 一律调用 `next()`，不干预审批/提问结果。
- **自动权限自检 + 引导授权**：插件激活后自动检查系统通知权限，缺失时弹出原生对话框引导你一键授权或打开系统设置。
- **双平台零外部依赖**：Windows 用 PowerShell + WinRT，macOS 用内置 Swift 助手 + `osascript` 兜底，不需要 npm 额外依赖或管理员权限。

## 安装

在本插件目录执行（把路径换成实际目录）：

```text
plugin_manager action=install_bundle target="/Users/gupeng/Documents/ChatGPT/插件/dsh-smart-notifier"
```

也可在 DSH 的 **插件 → 添加插件** 中选择本地目录。安装后若插件行未生效，完全重启 DSH。

### 自动权限自检与引导授权

插件激活后（约 0.6 秒后）会自动检查所需权限，**缺什么就弹什么框**，不需要你翻设置：

| 平台 | 检查项 | 缺失时弹框按钮 |
|---|---|---|
| macOS | 系统通知授权状态 | 尚未授权 →「允许通知」（直接触发系统授权框）；已拒绝 →「打开通知设置」 |
| Windows | 系统通知总开关、当前应用通知开关、AUMID 署名注册、点击激活协议 | 「打开通知设置」（跳到 `ms-settings:notifications`） |

- 弹框是**原生模态框**，必须明确点击才生效：其他按钮已清空快捷键，不会因为你正在别的窗口敲回车而误触授权；按 `Esc` 等于「稍后」。
- 选「稍后」后 24 小时内不再打扰（`permissionPromptCooldownMs` 可调）。
- 如果弹框因抢焦点失败没能真正显示，插件**不会**记入冷却，下次启动会再问你一次。
- 手动复查：`npm run permissions`（只检查）或 `npm run permissions -- --prompt`（缺权限时弹框）。

### macOS 首次使用说明

默认 `macMode: auto`：

1. 首次通知时，插件会尝试自带助手 App 的原生通知权限；若在系统弹窗中点了「允许」，之后通知会以「DeepSeek Harness」+ 图标显示，并且点击横幅能拉起 Harness。
2. 如果权限未授予/被拒绝，插件会自动退回到 `osascript` 系统通知，**无需任何设置即可收到横幅**，但署名显示为「Script Editor」，点击横幅不能拉起 Harness。
3. 想改用 branded 模式，可在「系统设置 → 通知」中找到 `DeepSeek Harness` 并允许通知。

> 仓库内已附带预编译的通用（arm64 + x86_64）macOS 助手 App，无需 Xcode。若想自行编译，运行 `npm run build:mac`（需要 Xcode Command Line Tools）。

### Windows 首次使用说明

开箱即用：插件在当前用户（HKCU）下注册 `AppUserModelId` 和 `dsh-smart-notifier://` 协议，通知署名显示「DeepSeek Harness」+ Harness 图标，点击横幅拉起窗口。不需要管理员权限。

## 使用与配置

安装后正常使用 DSH 即可，无需手动触发。不想被打扰时：在操作系统通知设置里关闭对应应用，或在配置里把 `enabled` 设为 `false`。

编辑 profile 的 `cordis.patch.yml` 中 `dsh-smart-notifier` 那一行的 `config`，改完重启 DSH（或触发 profile 重新组合）。未填字段用默认值。

| 字段 | 默认 | 适用平台 | 含义 |
|---|---|---|---|
| `enabled` | `true` | 全部 | 总开关，`false` 时不注册任何监听 |
| `notifyOnTurnEnd` | `true` | 全部 | 任务完成通知 |
| `notifyOnQuestion` | `true` | 全部 | 模型提问通知 |
| `notifyOnApproval` | `true` | 全部 | 模型申请权限通知 |
| `suppressTurnEndAfterAsk` | `false` | 全部 | `true` 时一轮只弹一条（提问/授权后轮末不再弹完成） |
| `minTurnMs` | `0` | 全部 | 短于该毫秒数的轮次不弹完成通知（`0` = 不限制） |
| `quietWhenActiveMs` | `0` | 全部 | `15000` 表示「15 秒内动过键鼠就不弹完成通知」；`0` = 总弹 |
| `title` | `DeepSeek Harness` | 全部 | 通知标题 / 显示名 |
| `bodyTurnEnd` / `bodyQuestion` / `bodyApproval` | `任务完成` / `任务操作待确认` / `任务待授权` | 全部 | 三类通知正文，可自定义 |
| `focusOnClick` | `true` | 全部 | 点击横幅把 DSH 窗口拉到前台 |
| `sound` | `true` | 全部 | 播放系统通知提示音 |
| `platform` | `auto` | 全部 | 强制后端：`auto` / `win32` / `darwin` |
| `macMode` | `auto` | macOS | `auto`（branded 优先、osascript 兜底）/ `branded` / `osascript` |
| `registerAppId` | `true` | 全部 | 注册 Windows AUMID / macOS 助手 App 署名与图标 |
| `appId` | `DeepSeek.Harness.SmartNotifier` | Windows | 通知 AppUserModelID |
| `icon` | `''` | 全部 | 自定义图标路径，留空自动探测 |
| `timeoutMs` / `maxConcurrent` | `15000` / `3` | 全部 | 单条通知进程超时、最大并发（超出排队最多 64 条） |
| `permissionCheck` | `true` | 全部 | 激活后自动检查系统通知权限 |
| `permissionPrompt` | `true` | 全部 | 缺权限时弹出引导授权对话框（`false` 只记日志） |
| `permissionPromptCooldownMs` | `86400000` | 全部 | 选「稍后」后多久不再弹框（`0` = 每次启动都问） |
| `log` / `probe` | `true` / `false` | 全部 | 诊断日志、事件探针 |

示例（关闭点击激活 + 只在离开电脑一会儿时提醒完成）：

```yaml
- id: dsh-smart-notifier
  name: 'dsh-smart-notifier'
  config:
    focusOnClick: false
    quietWhenActiveMs: 15000
    bodyTurnEnd: '干完啦，回来看看'
```

## 权限与数据写入

插件**不需要管理员权限**，不联网，仅使用当前用户可写资源：

- `$DSH_HOME/dsh-smart-notifier/`（默认 `~/.dsh/dsh-smart-notifier/`）：诊断日志 `log.ndjson`、Windows 通知 XML 暂存 `spool/`、点击处理器副本 `lib/`、macOS 助手 App 副本 `macos/Notifier.app`。
- Windows HKCU：`HKCU\Software\Classes\AppUserModelId\DeepSeek.Harness.SmartNotifier`（署名与图标）、`HKCU\Software\Classes\dsh-smart-notifier`（点击拉起协议；多实例共用，卸载插件不会自动删除，可手动删除该键）。
- macOS：在用户目录下暂存并 ad-hoc 签名自己的助手 App，向 LaunchServices 注册；首次请求系统通知权限时会弹出系统授权确认。

关闭方式：`registerAppId: false` 关闭署名注册、`focusOnClick: false` 关闭点击激活、`enabled: false` 彻底停用。

## 工作原理

1. **监听**：Host 进程上以 `ctx.root` + `{ global: true }` 旁听 `session/event`、`user-questions/request`、`approval/request`、`session/disposed`。所有监听器异常都会被吞掉并记录日志，不影响 Harness。
2. **折叠**：`lib/state.js` 根据会话日志维护每轮开始时间、步骤键、提问/授权状态，实现去重、合并、短轮过滤与静默条件。
3. **派发**：`lib/notifier.js` 提供并发上限与排队，按平台交给 `windows.js` 或 `macos.js`。
   - Windows：写 UTF-8 toast XML 到 spool，起一个 `powershell.exe -File notify.ps1` 调用 WinRT `CreateToastNotifier(appId).Show()`；点击走 `dsh-smart-notifier://` → `focus-launcher.vbs` → `focus-window.ps1` 拉起窗口。
   - macOS：优先调用自带 Swift 助手 App 的 `UNUserNotificationCenter`（含点击 delegate 聚焦 Harness）；未授权时退回 `osascript display notification`，保证任何 Mac 都能收到通知。
4. **配置**：`lib/config.js` 对 profile 手改的 YAML 做类型与范围归一化，坏值回退默认值。

## 自测

```bash
npm run check                       # 语法检查
npm test                            # 29 项离线测试（不需要 Windows/Mac 通知权限）
npm run permissions                 # 检查当前系统权限；加 -- --prompt 弹引导框
node tools/send-test.mjs "正文"      # 走插件自己的链路在当前系统真弹一条
npm run build:mac                   # 在 macOS 上重新编译 universal 助手 App（需 Xcode CLT）
```

## 许可证

[MIT](./LICENSE) © 2026 gupeng。部分 Windows 通知机制参考了 S1m0n1314 的 MIT 项目，特此致谢。
