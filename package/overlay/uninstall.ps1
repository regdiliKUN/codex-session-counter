[CmdletBinding()]
param(
    [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA 'CodexSessionCounterOverlay'),
    [switch]$NoShortcuts
)

$ErrorActionPreference = 'Stop'
$resolvedRoot = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
$volumeRoot = [IO.Path]::GetPathRoot($resolvedRoot).TrimEnd('\')
if ($resolvedRoot -eq $volumeRoot -or $resolvedRoot -eq [IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\')) {
    throw 'InstallRoot must identify the dedicated overlay installation directory.'
}
foreach ($processName in @('CodexCounterWatcher', 'CodexCounterOverlay')) {
    foreach ($ownedProcess in @(Get-Process -Name $processName -ErrorAction SilentlyContinue)) {
        try { $processPath = [IO.Path]::GetFullPath($ownedProcess.Path) } catch { continue }
        if ([string]::Equals($processPath, (Join-Path $resolvedRoot ($processName + '.exe')), [StringComparison]::OrdinalIgnoreCase)) {
            Stop-Process -Id $ownedProcess.Id -ErrorAction Stop
            $ownedProcess.WaitForExit(5000) | Out-Null
        }
    }
}
$removedShortcuts = @()
if (-not $NoShortcuts) {
    $shell = New-Object -ComObject WScript.Shell
    foreach ($shortcutFolder in @([Environment]::GetFolderPath('Startup'), [Environment]::GetFolderPath('DesktopDirectory'))) {
        $shortcutPath = Join-Path $shortcutFolder 'Codex 会话计数浮窗.lnk'
        if (-not (Test-Path -LiteralPath $shortcutPath)) { continue }
        $shortcut = $shell.CreateShortcut($shortcutPath)
        $expectedTarget = Join-Path $resolvedRoot 'launch.vbs'
        if ([string]::Equals([IO.Path]::GetFullPath($shortcut.TargetPath), $expectedTarget, [StringComparison]::OrdinalIgnoreCase)) {
            Remove-Item -LiteralPath $shortcutPath
            $removedShortcuts += $shortcutPath
        }
    }
}
[pscustomobject]@{
    InstallRoot = $resolvedRoot
    RemovedShortcuts = $removedShortcuts
    InstallationFilesRetained = $true
    CounterDataPreserved = $true
} | ConvertTo-Json -Depth 3
Write-Output ('Stopped only this installation. Files were retained at: ' + $resolvedRoot)
Write-Output 'The original plugin data under .codex\session-counter-data was not changed.'
