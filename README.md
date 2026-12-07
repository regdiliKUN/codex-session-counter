# Codex 会话计数与浮窗

**v0.1.0 预览版（`v0.1.0-preview.1`）**：通过本地 Codex hooks 记录每个聊天的用户提交回合与模型请求尝试，提供消息内紧凑计数条，以及独立的 Windows 右下角浮窗。支持提前提醒、保存任务交接，并按用户授权继续尚未完成的同一任务。

这是本机观察计数，包含重试和子智能体请求；**不是服务商余额或计费结果**，不能反推安装前的历史，也不会修改服务商限制。参考上限 100 不等于 100 条用户消息。

## 安装

优先从本仓库 **Releases** 下载 `codex-session-counter-windows.zip`，完整解压到路径较短的可写目录后双击 `一键安装.cmd`。无需管理员权限。安装器检查依赖、安装插件与浮窗，并创建桌面和登录启动快捷方式。

所需环境：

- Windows 10/11。
- 支持插件与 hooks 的官方 Codex 应用，并已打开过一次。
- Node.js 20 或更新版本。
- Windows .NET Framework 4.x；从源码构建还需其 C# 编译器及 Windows PowerShell 5.1。

安装器不会静默下载依赖。Codex 和 Node 不在常见位置时，可通过 `安装.ps1` 的 `-CodexPath` 与 `-NodePath` 参数指定。安装后必须由你在 Codex **设置 → 钩子**中审核并信任插件，再重开 Codex 或新建聊天。安装器和自动接续均不能代替这一步。

已存在计数插件时，安装器沿用唯一的同名插件，避免重复采集；多个同名插件会使安装停止并提示处理。详见 [安装与使用说明](package/使用说明.md)。

## 默认设置与自动接续

仅在设置文件不存在时，首次安装创建以下初始值；已有设置保留：

| 设置 | 初始值 |
| --- | --- |
| 提醒 | 70 次模型请求尝试 |
| 准备交接 | 80 次模型请求尝试 |
| 参考上限 | 100 次模型请求尝试 |
| `autoContinue` | `true` |

`autoContinue=true` 表示允许代理按既有用户授权续做尚未完成的同一任务。它本身不创建聊天，也不授予额外权限。任务完成即停，不创建空聊天或无限接力，不代替 hooks 信任，不因此向其他聊天或第三方发送消息。使用者应在安装前确认此默认值是否符合自己的工作方式。

安装后可在 PowerShell 关闭自动接续，保留现有提醒阈值：

```powershell
node "$env:LOCALAPPDATA\CodexSessionCounter\marketplace\plugins\codex-session-counter\scripts\counter.mjs" configure --auto-continue false --data-dir "$env:USERPROFILE\.codex\session-counter-data"
```

自定义安装位置时，使用实际安装目录中的 `counter.mjs` 和实际计数数据目录。详见 [使用说明](package/使用说明.md#默认设置和自动接续)。

## 当前验证范围

已有聊天的实际浮窗显示与按聊天切换计数已经验证。**未发送草稿显示 0 仍未实现可靠验收**：普通草稿和项目草稿在真实界面测试中均保持“未确认”，未达到预期。不要将“无记录”解释为零次。

浮窗按设计跟随 Codex、在其他应用前台时隐藏，并避免主动激活窗口；WPS 隐藏后返回、窗口移动缩放跟随、不夺焦点、多屏及不同 DPI 尚未完成真实界面验收。当前检测依赖中文界面的可访问元数据；同名聊天或身份无法确认时不借用后台最新聊天的计数。完整结果见 [验证范围与已知限制](docs/VALIDATION.md)。

## 从源码构建

在 Windows 仓库根目录运行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-release.ps1
```

输出为 `dist/codex-session-counter-windows.zip`。该安装包包含插件模板、浮窗源码、构建脚本和已编译程序，不携带本机计数、聊天索引、日志、正文或凭据。安装时动态绑定当前电脑的 Node 与插件路径。

## 数据与卸载

计数保存在当前用户的 `.codex/session-counter-data`。检测器读取前台 Codex 窗口的少量可访问元数据、本机聊天索引与计数文件；不枚举聊天正文。计数插件和浮窗无需联网服务，也不读取 API 密钥。

双击安装目录的 `卸载.cmd` 可停止浮窗、移除其快捷方式，并移除由本安装包新增的插件；沿用的既有插件及计数历史保留。安装文件可在卸载后按提示手动删除。

## 许可证

本项目代码采用 [MIT License](LICENSE)，版权所有 2026 codex-session-counter contributors。运行所需的 Codex、Node.js、Windows 与 .NET 由各自提供方许可；本仓库不分发这些运行时，也不对第三方权利作额外声明。
