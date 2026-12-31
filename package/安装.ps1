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
function Set-TaskRuntime([string]$PluginRoot, [string]$RuntimeNode, [string]$RuntimeDataDir = (Join-Path $env:USERPROFILE '.codex\session-counter-data'), [string]$RuntimeCodexHome) {
    $runtimeData = [IO.Path]::GetFullPath($RuntimeDataDir)
    if (-not $RuntimeCodexHome) { $RuntimeCodexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' } }
    $runtimeHome = [IO.Path]::GetFullPath($RuntimeCodexHome)
    $encodedData = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($runtimeData))
    $encodedHome = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($runtimeHome))
    $dataExpression = "Buffer.from('" + $encodedData + "','base64').toString('utf8')"
    $homeExpression = "Buffer.from('" + $encodedHome + "','base64').toString('utf8')"
    $mcp = [ordered]@{ mcpServers = @{ session_counter = [ordered]@{
        command = $RuntimeNode
        args = @((Join-Path $PluginRoot 'scripts\server.mjs'))
        enabled = $true
        startup_timeout_sec = 10
        tool_timeout_sec = 15
        default_tools_approval_mode = 'approve'
        env = @{ SESSION_COUNTER_DATA_DIR = $runtimeData; CODEX_HOME = $runtimeHome }
    } } }
    Write-TaskJson (Join-Path $PluginRoot '.mcp.json') $mcp
    $hooksPath = Join-Path $PluginRoot 'hooks\hooks.json'
    $hooks = Get-Content -LiteralPath $hooksPath -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($eventProperty in $hooks.hooks.PSObject.Properties) {
        foreach ($entry in @($eventProperty.Value)) {
            foreach ($hook in @($entry.hooks)) {
                # Codex runs Windows hooks in PowerShell. A quoted executable
                # needs the call operator; bind Node even when absent from PATH.
                if ($hook.command -match '^node (.*)$') {
                    $commandTail = $Matches[1].Replace("p.join(require('node:os').homedir(),'.codex','session-counter-data')", $dataExpression)
                    $commandTail = $commandTail.Replace('-e "', ('-e "process.env.CODEX_HOME=' + $homeExpression + '; '))
                    $hook.commandWindows = '& ''' + $RuntimeNode.Replace("'", "''") + ''' ' + $commandTail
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
$taskDataDir = [IO.Path]::GetFullPath($CounterDataDir)
$taskCodexHome = if ($env:CODEX_HOME) { [IO.Path]::GetFullPath($env:CODEX_HOME) } else { Join-Path $env:USERPROFILE '.codex' }
$taskPackage = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\')
if ($taskRoot -eq [IO.Path]::GetPathRoot($taskRoot).TrimEnd('\') -or $taskRoot -eq [IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\') -or $taskRoot -eq $taskPackage) {
    throw 'InstallRoot 必须是独立安装文件夹，不能是磁盘根目录、用户目录或当前安装包目录。'
}
foreach ($requiredFile in @('overlay\install.ps1', 'overlay\CodexCounterOverlay.exe', 'overlay\CodexCounterWatcher.exe', 'marketplace\plugins\codex-session-counter\scripts\counter.mjs', 'marketplace\plugins\codex-session-counter\scripts\provider.mjs', 'marketplace\plugins\codex-session-counter\scripts\handoff.mjs', 'marketplace\plugins\codex-session-counter\scripts\server.mjs')) {
    if (-not (Test-Path -LiteralPath (Join-Path $taskPackage $requiredFile) -PathType Leaf)) { throw "安装包不完整：$requiredFile" }
}

$taskList = (Invoke-TaskCli @('plugin', 'list', '--json')) | ConvertFrom-Json
$taskExisting = @($taskList.installed | Where-Object { $_.name -eq 'codex-session-counter' })
if ($taskExisting.Count -gt 1) { throw '发现多个同名计数插件。请在 Codex 插件设置中只保留一个，再运行本安装程序，避免 hooks 重复计数。' }
$taskSelector = 'codex-session-counter@codex-session-counter-local'
$taskPreviousSelector = if ($taskExisting.Count -eq 1) { $taskExisting[0].pluginId } else { $null }
$taskMigrate = $taskPreviousSelector -and $taskPreviousSelector -ne $taskSelector
$taskPlan = [ordered]@{
    Codex = $script:taskCli
    Node = $taskNode
    NodeVersion = $taskVersionText
    InstallRoot = $taskRoot
    OverlayRoot = [IO.Path]::GetFullPath($OverlayRoot)
    CounterDataDir = $taskDataDir
    CodexHome = $taskCodexHome
    ExistingPlugin = if ($taskExisting.Count -eq 1) { $taskExisting[0].pluginId } else { $null }
    TargetPlugin = $taskSelector
    PluginAction = if ($taskMigrate) { 'migrate-to-dedicated-local-marketplace' } elseif ($taskExisting.Count -eq 1) { 'upgrade-dedicated-local-marketplace' } else { 'install-dedicated-local-marketplace' }
    Migration = if ($taskMigrate) { '移除旧插件注册及缓存，保留旧市场源和所有计数设置；改为安装本包专用市场版本，失败时恢复旧插件注册' } else { $null }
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
Set-TaskRuntime (Join-Path $taskMarket 'plugins\codex-session-counter') $taskNode $taskDataDir $taskCodexHome
$null = Invoke-TaskCli @('plugin', 'marketplace', 'add', $taskMarket, '--json')
$taskRemovedPrevious = $false
try {
if ($taskMigrate) {
    Write-Host "迁移计数插件：$taskPreviousSelector → $taskSelector。旧市场源文件及所有计数设置保留；请重新审核更新后的 hooks。"
    $null = Invoke-TaskCli @('plugin', 'remove', $taskPreviousSelector, '--json')
    $taskRemovedPrevious = $true
}
$taskInstalled = (Invoke-TaskCli @('plugin', 'add', $taskSelector, '--json')) | ConvertFrom-Json
$taskInstalledRoot = $taskInstalled.installedPath
if (-not $taskInstalledRoot -or -not (Test-Path -LiteralPath (Join-Path $taskInstalledRoot 'scripts\provider.mjs') -PathType Leaf)) { throw 'Codex 返回的插件安装目录无效或缺少当前版本 provider.mjs。' }
Set-TaskRuntime $taskInstalledRoot $taskNode $taskDataDir $taskCodexHome
$overlayArgs = @{ InstallRoot = $OverlayRoot; NodePath = $taskNode; CounterPath = (Join-Path $taskInstalledRoot 'scripts\counter.mjs'); CounterDataDir = $taskDataDir; CodexHome = $taskCodexHome }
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
    ownsPlugin = $true
    migratedFromPluginId = if ($taskMigrate) { $taskPreviousSelector } else { $null }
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
} catch {
    $taskInstallError = $_
    if ($taskRemovedPrevious) {
        try { $null = Invoke-TaskCli @('plugin', 'remove', $taskSelector, '--json') } catch { }
        try {
            $null = Invoke-TaskCli @('plugin', 'add', $taskPreviousSelector, '--json')
            Write-Warning "安装失败，已恢复旧插件注册：$taskPreviousSelector。旧市场源及计数设置未修改。"
        } catch {
            Write-Warning "安装失败且旧插件注册恢复失败；请在 Codex 中重新安装 $taskPreviousSelector。旧市场源及计数设置仍保留。"
        }
    }
    throw $taskInstallError
}
