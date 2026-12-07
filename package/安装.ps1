[CmdletBinding()]
param(
    [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA 'CodexSessionCounter'),
    [string]$OverlayRoot = (Join-Path $env:LOCALAPPDATA 'CodexSessionCounterOverlay'),
    [string]$CounterDataDir = (Join-Path $env:USERPROFILE '.codex\session-counter-data'),
    [string]$CodexPath,
    [string]$NodePath,
    [switch]$CheckOnly,
    [switch]$NoStart,
    [switch]$NoShortcuts
)
$ErrorActionPreference = 'Stop'

function Resolve-TaskExecutable([string]$ExplicitPath, [string]$CommandName, [string[]]$Candidates) {
    if ($ExplicitPath) {
        if (-not (Test-Path -LiteralPath $ExplicitPath -PathType Leaf)) { throw "找不到指定程序：$ExplicitPath" }
        return [IO.Path]::GetFullPath($ExplicitPath)
    }
    $found = Get-Command $CommandName -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { return $found.Source }
    foreach ($candidate in $Candidates) {
        foreach ($match in @(Get-ChildItem -Path $candidate -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending)) {
            return $match.FullName
        }
    }
    return $null
}
function Write-TaskJson([string]$Path, $Value) {
    [IO.File]::WriteAllText($Path, (($Value | ConvertTo-Json -Depth 20) + "`r`n"), (New-Object Text.UTF8Encoding($false)))
}
function Invoke-TaskCli([string[]]$CliArgs) {
    $cliOutput = & $script:taskCli @CliArgs
    if ($LASTEXITCODE -ne 0) { throw ('Codex 命令失败：' + ($CliArgs -join ' ')) }
    return ($cliOutput -join "`n")
}
function Set-TaskRuntime([string]$PluginRoot, [string]$RuntimeNode) {
    $mcp = [ordered]@{ mcpServers = @{ session_counter = [ordered]@{
        command = $RuntimeNode
        args = @((Join-Path $PluginRoot 'scripts\server.mjs'))
        enabled = $true
        startup_timeout_sec = 10
        tool_timeout_sec = 15
        default_tools_approval_mode = 'approve'
    } } }
    Write-TaskJson (Join-Path $PluginRoot '.mcp.json') $mcp
    $hooksPath = Join-Path $PluginRoot 'hooks\hooks.json'
    $hooks = Get-Content -LiteralPath $hooksPath -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($eventProperty in $hooks.hooks.PSObject.Properties) {
        foreach ($entry in @($eventProperty.Value)) {
            foreach ($hook in @($entry.hooks)) {
                # Windows hooks execute commandWindows through cmd; use the located Node even if absent from the app's PATH.
                if ($hook.command -match '^node (.*)$') {
                    $hook.commandWindows = '"' + $RuntimeNode + '" ' + $Matches[1]
                }
            }
        }
    }
    Write-TaskJson $hooksPath $hooks
}

$script:taskCli = Resolve-TaskExecutable $CodexPath 'codex' @(
    (Join-Path $env:LOCALAPPDATA 'OpenAI\Codex\bin\*\codex.exe'),
    (Join-Path $env:APPDATA 'npm\node_modules\@openai\codex\vendor\*\codex\codex.exe')
)
$taskNode = Resolve-TaskExecutable $NodePath 'node' @(
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),
    (Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe')
)
if (-not $script:taskCli) {
    throw '未找到支持插件的 Codex。请先安装/更新官方 Codex Windows 应用并打开一次：https://chatgpt.com/codex 。若 CLI 不在 PATH，可用 -CodexPath 指定 codex.exe。'
}
if (-not $taskNode) {
    throw '未找到 Node.js。请先从 https://nodejs.org/ 安装 Node.js LTS（20 或更新版本），再重新双击一键安装.cmd。也可用 -NodePath 指定 node.exe。'
}
$taskVersionText = (& $taskNode --version) -join ''
if ($LASTEXITCODE -ne 0 -or $taskVersionText -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 20) {
    throw '需要 Node.js 20 或更新版本。请从 https://nodejs.org/ 安装 LTS 后重试。'
}
$taskFramework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\mscorlib.dll'
if (-not (Test-Path -LiteralPath $taskFramework)) {
    $taskFramework = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\mscorlib.dll'
}
if (-not (Test-Path -LiteralPath $taskFramework)) { throw '缺少 Windows .NET Framework 4.x。请在 Windows 功能中安装 .NET Framework 4.8 后重试。' }

$taskRoot = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
$taskPackage = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\')
if ($taskRoot -eq [IO.Path]::GetPathRoot($taskRoot).TrimEnd('\') -or $taskRoot -eq [IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\') -or $taskRoot -eq $taskPackage) {
    throw 'InstallRoot 必须是独立安装文件夹，不能是磁盘根目录、用户目录或当前安装包目录。'
}
foreach ($requiredFile in @('overlay\install.ps1', 'overlay\CodexCounterOverlay.exe', 'overlay\CodexCounterWatcher.exe', 'marketplace\plugins\codex-session-counter\scripts\counter.mjs', 'marketplace\plugins\codex-session-counter\scripts\server.mjs')) {
    if (-not (Test-Path -LiteralPath (Join-Path $taskPackage $requiredFile) -PathType Leaf)) { throw "安装包不完整：$requiredFile" }
}

$taskList = (Invoke-TaskCli @('plugin', 'list', '--json')) | ConvertFrom-Json
$taskExisting = @($taskList.installed | Where-Object { $_.name -eq 'codex-session-counter' })
if ($taskExisting.Count -gt 1) { throw '发现多个同名计数插件。请在 Codex 插件设置中只保留一个，再运行本安装程序，避免 hooks 重复计数。' }
$taskPlan = [ordered]@{
    Codex = $script:taskCli
    Node = $taskNode
    NodeVersion = $taskVersionText
    InstallRoot = $taskRoot
    OverlayRoot = [IO.Path]::GetFullPath($OverlayRoot)
    CounterDataDir = [IO.Path]::GetFullPath($CounterDataDir)
    ExistingPlugin = if ($taskExisting.Count -eq 1) { $taskExisting[0].pluginId } else { $null }
    PluginAction = if ($taskExisting.Count -eq 1) { 'reuse-existing-marketplace' } else { 'install-dedicated-local-marketplace' }
    HookTrust = '必须由用户在 Codex 钩子页面审核确认；安装器不会代为信任'
    CheckOnly = [bool]$CheckOnly
}
if ($CheckOnly) { $taskPlan | ConvertTo-Json -Depth 5; return }

New-Item -Path $taskRoot -ItemType Directory -Force | Out-Null
$taskMarket = Join-Path $taskRoot 'marketplace'
Copy-Item -LiteralPath (Join-Path $taskPackage 'marketplace') -Destination $taskRoot -Recurse -Force
foreach ($fileName in @('卸载.ps1', '卸载.cmd', '使用说明.md')) {
    Copy-Item -LiteralPath (Join-Path $taskPackage $fileName) -Destination (Join-Path $taskRoot $fileName) -Force
}
$taskFreshPlugin = $taskExisting.Count -eq 0
$taskOwnedPlugin = $taskFreshPlugin
$taskPriorReceiptPath = Join-Path $taskRoot 'install-receipt.json'
if (-not $taskFreshPlugin -and (Test-Path -LiteralPath $taskPriorReceiptPath)) {
    $taskPriorReceipt = Get-Content -LiteralPath $taskPriorReceiptPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($taskPriorReceipt.pluginId -eq $taskExisting[0].pluginId -and $taskPriorReceipt.ownsPlugin) { $taskOwnedPlugin = $true }
}
if ($taskFreshPlugin) {
    $null = Invoke-TaskCli @('plugin', 'marketplace', 'add', $taskMarket, '--json')
    $taskSelector = 'codex-session-counter@codex-session-counter-local'
} else {
    $taskSelector = $taskExisting[0].pluginId
    Write-Host "沿用已安装的计数插件：$taskSelector（不添加第二个计数器）"
}
$taskInstalled = (Invoke-TaskCli @('plugin', 'add', $taskSelector, '--json')) | ConvertFrom-Json
$taskInstalledRoot = $taskInstalled.installedPath
if (-not $taskInstalledRoot -or -not (Test-Path -LiteralPath (Join-Path $taskInstalledRoot 'scripts\server.mjs') -PathType Leaf)) { throw 'Codex 返回的插件安装目录无效。' }
Set-TaskRuntime $taskInstalledRoot $taskNode
if ($taskOwnedPlugin) { Set-TaskRuntime (Join-Path $taskMarket 'plugins\codex-session-counter') $taskNode }
$overlayArgs = @{ InstallRoot = $OverlayRoot }
if ($NoStart) { $overlayArgs.NoStart = $true }
if ($NoShortcuts) { $overlayArgs.NoShortcuts = $true }
& (Join-Path $taskPackage 'overlay\install.ps1') @overlayArgs
$taskSettingsInitialized = $false
$taskSettingsPath = Join-Path ([IO.Path]::GetFullPath($CounterDataDir)) 'settings.json'
if (-not (Test-Path -LiteralPath $taskSettingsPath)) {
    New-Item -Path (Split-Path $taskSettingsPath -Parent) -ItemType Directory -Force | Out-Null
    # CreateNew prevents a concurrent first run from having its preferences overwritten.
    try {
        $taskSettingsStream = [IO.File]::Open($taskSettingsPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try {
            $taskSettingsText = '{"limit":100,"warn":70,"handoff":80,"autoContinue":true}' + "`r`n"
            $taskSettingsBytes = (New-Object Text.UTF8Encoding($false)).GetBytes($taskSettingsText)
            $taskSettingsStream.Write($taskSettingsBytes, 0, $taskSettingsBytes.Length)
            $taskSettingsInitialized = $true
        } finally { $taskSettingsStream.Dispose() }
    } catch [IO.IOException] {
        if (-not (Test-Path -LiteralPath $taskSettingsPath)) { throw }
    }
}
$taskReceipt = [ordered]@{
    schemaVersion = 1
    installedAt = [DateTime]::UtcNow.ToString('o')
    pluginId = $taskSelector
    pluginInstalledPath = $taskInstalledRoot
    ownsPlugin = $taskOwnedPlugin
    overlayRoot = [IO.Path]::GetFullPath($OverlayRoot)
    shortcuts = -not [bool]$NoShortcuts
    runtimeNode = $taskNode
    counterDataDir = [IO.Path]::GetFullPath($CounterDataDir)
    initializedSettings = $taskSettingsInitialized
}
Write-TaskJson (Join-Path $taskRoot 'install-receipt.json') $taskReceipt
Write-Host ''
Write-Host '程序已安装。请回到 Codex：设置 → 钩子，审核并信任会话计数插件；随后重开 Codex 或新建聊天。' -ForegroundColor Green
Write-Host '首次审核必须由你本人完成。右下角独立浮窗只在 Codex 位于前台时显示，其他应用前台时隐藏。'
Write-Host "安装位置：$taskRoot"
Write-Host "浮窗位置：$OverlayRoot"
