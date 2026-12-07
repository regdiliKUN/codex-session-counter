[CmdletBinding()]
param(
    [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA 'CodexSessionCounterOverlay'),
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

$shortcutPaths = @()
if (-not $NoShortcuts) {
    $shell = New-Object -ComObject WScript.Shell
    foreach ($shortcutFolder in @([Environment]::GetFolderPath('Startup'), [Environment]::GetFolderPath('DesktopDirectory'))) {
        $shortcutPath = Join-Path $shortcutFolder 'Codex 会话计数浮窗.lnk'
        $shortcut = $shell.CreateShortcut($shortcutPath)
        $shortcut.TargetPath = Join-Path $resolvedRoot 'launch.vbs'
        $shortcut.WorkingDirectory = $resolvedRoot
        $shortcut.WindowStyle = 7
        $shortcut.Description = 'Codex local session counter overlay'
        $shortcut.IconLocation = Join-Path $resolvedRoot 'CodexCounterOverlay.exe'
        $shortcut.Save()
        $shortcutPaths += $shortcutPath
    }
}

if (-not $NoStart) {
    $wscriptPath = Join-Path $env:WINDIR 'System32\wscript.exe'
    Start-Process -FilePath $wscriptPath -ArgumentList @('//B', '//Nologo', ('"' + (Join-Path $resolvedRoot 'launch.vbs') + '"')) -WindowStyle Hidden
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
