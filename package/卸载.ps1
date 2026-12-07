[CmdletBinding()]
param([string]$InstallRoot)
$ErrorActionPreference = 'Stop'
if (-not $InstallRoot) { $InstallRoot = $PSScriptRoot }
$taskRoot = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
$taskReceiptPath = Join-Path $taskRoot 'install-receipt.json'
if (-not (Test-Path -LiteralPath $taskReceiptPath)) {
    $taskRoot = Join-Path $env:LOCALAPPDATA 'CodexSessionCounter'
    $taskReceiptPath = Join-Path $taskRoot 'install-receipt.json'
}
if (-not (Test-Path -LiteralPath $taskReceiptPath)) { throw '找不到本安装包的安装回执；不会猜测并卸载其他插件。' }
$taskReceipt = Get-Content -LiteralPath $taskReceiptPath -Raw -Encoding UTF8 | ConvertFrom-Json
$taskOverlayUninstall = Join-Path $taskReceipt.overlayRoot 'uninstall.ps1'
if (Test-Path -LiteralPath $taskOverlayUninstall) { & $taskOverlayUninstall -InstallRoot $taskReceipt.overlayRoot }
if ($taskReceipt.ownsPlugin) {
    $taskCli = Get-Command codex -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $taskCli) {
        $taskCli = Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA 'OpenAI\Codex\bin\*\codex.exe') -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
        $taskCliPath = $taskCli.FullName
    } else { $taskCliPath = $taskCli.Source }
    if (-not $taskCliPath) { throw '浮窗已停止，但未找到 Codex CLI。请在 Codex 插件设置中移除 codex-session-counter@codex-session-counter-local。' }
    & $taskCliPath plugin remove $taskReceipt.pluginId
    if ($LASTEXITCODE -ne 0) { throw '浮窗已停止，插件移除失败。请在 Codex 插件设置中移除本安装包的会话计数插件。' }
    Write-Host '本安装包添加的计数插件已移除。'
} else { Write-Host '沿用的既有计数插件已保留；如需停用，可在 Codex 插件设置中手动停用。' }
Write-Host '浮窗已停止，自启动与桌面快捷方式已移除。安装源文件和本机计数历史均已保留。'
Write-Host "可按需删除程序文件夹：$taskRoot 和 $($taskReceipt.overlayRoot)"
