# Codex 会话计数浮窗

这是 **v0.1.2 预览版**的独立本地浮窗，设计为跟随 Codex 窗口右下角、仅在 Codex 前台时显示。已有聊天显示与切换计数已实测；已有聊天只使用已确认的身份，无法确认时提示“未确认”。

仅在星池接口和已确认的星池聊天中显示；官方、其他供应商、同名或身份不明的聊天隐藏。检测器调用安装时绑定的 Node 和计数脚本，共用供应商过滤逻辑；`provider-runtime.json` 记录程序、Codex 配置和计数数据的本机路径。切换供应商时重新判断，无需重启浮窗，不发送模型请求。

**普通和项目未发送草稿显示 0 的真实测试均失败，当前仍显示“未确认”。** 草稿识别依赖当前中文界面提供的可访问标识，不应把没有记录解释为零次。独立测试窗口已覆盖 DPI 布局、字体绘制和首次显示；WPS 前台隐藏及返回、窗口移动缩放跟随、不夺焦点和真实 Codex 多屏迁移仍缺少完整界面验收。

显示用户提交轮次和模型请求尝试数。请求尝试包括重试、工具后的继续推理及子智能体；这不是供应商余额，也不等同于100条用户消息。原插件实际记录仍保存在当前用户的 `.codex\session-counter-data`。

把完整安装包复制到新电脑后，优先使用外层的一键总入口。总入口负责 Codex、Node 和会话计数插件；hooks 的安全审核与信任必须由用户本人按 Codex 界面完成。此目录只负责浮窗安装，不代替插件计数采集。浮窗本身使用 Windows 自带 .NET Framework，不联网、不发送消息。

完整安装依赖 Windows 10/11、支持插件和 hooks 的 Codex、Node.js 20 或更新版本及 .NET Framework 4.x。优先下载项目 Releases 的 `codex-session-counter-windows.zip`。首次安装仅在设置文件不存在时写入 70/80/100 和 `autoContinue=true`，已有设置保留；自动接续只继续用户已授权的未完任务，不能替代 hooks 信任。

如果插件已安装并启用，可直接双击本目录的 `install.cmd`。无需管理员权限，默认安装到 `%LOCALAPPDATA%\CodexSessionCounterOverlay`，创建桌面入口和当前用户登录启动项，随后隐藏启动检测器和浮窗。重复安装会更新相同目录，仅停止可执行路径精确属于该安装目录的两个自身进程。

浮窗右键菜单可暂停/继续显示或退出。暂停后保留一个小提示便于继续；退出浮窗不会删除计数数据。重新打开桌面“Codex 会话计数浮窗”入口即可启动。

卸载时，在安装目录运行 `uninstall.ps1`。它仅停止该目录中的检测器和浮窗，删除目标明确指向本安装目录的桌面与登录启动快捷方式；保留安装文件和原插件计数数据。确认不再需要后，可手动删除安装目录。卸载浮窗不等于卸载会话计数插件。

开发验证可运行：

```powershell
.\install.ps1 -InstallRoot .\test-install -NoStart -NoShortcuts
.\uninstall.ps1 -InstallRoot .\test-install -NoShortcuts
```

以上隔离参数不会启动进程或创建正式快捷方式。若包中暂缺 `CodexCounterWatcher.exe`，`-NoStart` 只允许暂存并明确报告不完整；正常安装启动会拒绝不完整的安装包。新版快捷方式直接运行 `CodexCounterOverlay.exe --with-watcher`，同时启动同目录的 `CodexCounterWatcher.exe`。两者都需要安装，重复启动只保留一组进程。`launch.vbs` 作为旧版入口保留。

需要单独重建浮窗时运行 `build.ps1`，检测器运行 `build-watcher.ps1`。从完整源码仓库根目录生成发布包：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-release.ps1
```

输出为 `dist/codex-session-counter-windows.zip`。普通安装无需重新编译。本项目代码采用 AGPL-3.0 许可证，系统运行时由各自提供方许可。
