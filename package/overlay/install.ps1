[CmdletBinding()]
param(
    [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA 'CodexSessionCounterOverlay'),
    [string]$NodePath,
    [string]$CounterPath = (Join-Path $env:LOCALAPPDATA 'CodexSessionCounter\marketplace\plugins\codex-session-counter\scripts\counter.mjs'),
    [string]$CounterDataDir = (Join-Path $env:USERPROFILE '.codex\session-counter-data'),
    [string]$CodexHome,
    [switch]$NoStart,
    [switch]$NoShortcuts
)

$ErrorActionPreference = 'Stop'
$resolvedRoot = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
$sourceRoot = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\')
$volumeRoot = [IO.Path]::GetPathRoot($resolvedRoot).TrimEnd('\')
if ($resolvedRoot -eq $volumeRoot -or $resolvedRoot -eq [IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\') -or $resolvedRoot -eq $sourceRoot) {
    throw 'InstallRoot must be a dedicated directory, not a drive root, user profile, or this source directory.'
}

foreach ($processName in @('CodexCounterWatcher', 'CodexCounterOverlay')) {
    foreach ($ownedProcess in @(Get-Process -Name $processName -ErrorAction SilentlyContinue)) {
        try { $processPath = [IO.Path]::GetFullPath($ownedProcess.Path) } catch { continue }
        $expectedPath = Join-Path $resolvedRoot ($processName + '.exe')
        if ([string]::Equals($processPath, $expectedPath, [StringComparison]::OrdinalIgnoreCase)) {
            Stop-Process -Id $ownedProcess.Id -ErrorAction Stop
            $ownedProcess.WaitForExit(5000) | Out-Null
        }
    }
}

$missingExecutables = @('CodexCounterWatcher.exe', 'CodexCounterOverlay.exe') | Where-Object { -not (Test-Path -LiteralPath (Join-Path $sourceRoot $_)) }
if ($missingExecutables.Count -gt 0 -and -not $NoStart) {
    throw ('Required files are missing from this package: ' + ($missingExecutables -join ', '))
}

New-Item -Path $resolvedRoot -ItemType Directory -Force | Out-Null
$packageNames = @('Overlay.cs', 'Watcher.cs', 'CodexCounterOverlay.exe', 'CodexCounterWatcher.exe', 'install.ps1', 'install.cmd', 'uninstall.ps1', 'launch.vbs', 'README.md')
$packageFiles = @(Get-ChildItem -LiteralPath $sourceRoot -File | Where-Object {
    $packageNames -contains $_.Name -or $_.Name -like 'build*.ps1'
})
foreach ($packageFile in $packageFiles) {
    Copy-Item -LiteralPath $packageFile.FullName -Destination (Join-Path $resolvedRoot $packageFile.Name) -Force
}

if (-not $NodePath) {
    $nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($nodeCommand) { $NodePath = $nodeCommand.Source }
}
if ($NodePath -and -not (Test-Path -LiteralPath $NodePath -PathType Leaf)) {
    throw "Node.js executable was not found: $NodePath"
}
if ($NodePath -and (Test-Path -LiteralPath $CounterPath -PathType Leaf)) {
    if (-not $CodexHome) { $CodexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' } }
    $providerRuntime = @{ nodePath = [IO.Path]::GetFullPath($NodePath); counterPath = [IO.Path]::GetFullPath($CounterPath); counterDataDir = [IO.Path]::GetFullPath($CounterDataDir); codexHome = [IO.Path]::GetFullPath($CodexHome) }
    [IO.File]::WriteAllText((Join-Path $resolvedRoot 'provider-runtime.json'), (($providerRuntime | ConvertTo-Json) + "`r`n"), (New-Object Text.UTF8Encoding($false)))
} elseif (-not $NoStart) {
    throw 'Provider detection requires Node.js and the installed counter script. Use -NodePath and -CounterPath to specify them.'
}

$shortcutPaths = @()
if (-not $NoShortcuts) {
    $shell = New-Object -ComObject WScript.Shell
    foreach ($shortcutFolder in @([Environment]::GetFolderPath('Startup'), [Environment]::GetFolderPath('DesktopDirectory'))) {
        $shortcutPath = Join-Path $shortcutFolder 'Codex 会话计数浮窗.lnk'
        $shortcut = $shell.CreateShortcut($shortcutPath)
        $shortcut.TargetPath = Join-Path $resolvedRoot 'CodexCounterOverlay.exe'
        $shortcut.Arguments = '--with-watcher'
        $shortcut.WorkingDirectory = $resolvedRoot
        $shortcut.WindowStyle = 7
        $shortcut.Description = 'Codex local session counter overlay'
        $shortcut.IconLocation = Join-Path $resolvedRoot 'CodexCounterOverlay.exe'
        $shortcut.Save()
        $shortcutPaths += $shortcutPath
    }
}

if (-not $NoStart) {
    Start-Process -FilePath (Join-Path $resolvedRoot 'CodexCounterOverlay.exe') -ArgumentList '--with-watcher' -WorkingDirectory $resolvedRoot -WindowStyle Hidden
}
if ($missingExecutables.Count -gt 0) {
    Write-Warning ('NoStart staging only; missing executable files: ' + ($missingExecutables -join ', '))
}
[pscustomobject]@{
    InstallRoot = $resolvedRoot
    CopiedFiles = @($packageFiles.Name)
    Shortcuts = $shortcutPaths
    Started = -not $NoStart
    PackageComplete = $missingExecutables.Count -eq 0
} | ConvertTo-Json -Depth 3
