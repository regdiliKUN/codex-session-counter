# Smoke-test the native shortcut target without installing a login item.
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$root = Join-Path $env:TEMP ('counter-launch-' + [guid]::NewGuid().ToString('N'))
$originalHome = $env:CODEX_HOME
$names = @('CodexCounterOverlay', 'CodexCounterWatcher')
if (Get-Process -Name $names -ErrorAction SilentlyContinue) {
    throw 'Use an isolated desktop without an existing counter overlay or watcher.'
}
function Get-FixtureProcess {
    foreach ($name in $names) {
        $expected = Join-Path $root ($name + '.exe')
        foreach ($item in @(Get-Process -Name $name -ErrorAction SilentlyContinue)) {
            if ($item.Path -eq $expected) { $item }
        }
    }
}
try {
    New-Item -ItemType Directory -Path $root | Out-Null
    $env:CODEX_HOME = $root
    foreach ($name in $names) {
        Copy-Item -LiteralPath (Join-Path $repo ("package\overlay\$name.exe")) -Destination $root
    }
    $exe = Join-Path $root 'CodexCounterOverlay.exe'
    $display = Join-Path $root 'runtime\display.json'
    $first = Start-Process -FilePath $exe -ArgumentList '--with-watcher' -WorkingDirectory $root -WindowStyle Hidden -PassThru
    $limit = [DateTime]::UtcNow.AddSeconds(12)
    while ([DateTime]::UtcNow -lt $limit -and -not (Test-Path -LiteralPath $display)) {
        Start-Sleep -Milliseconds 100
    }
    if ($first.HasExited -or -not (Test-Path -LiteralPath $display) -or @(Get-FixtureProcess).Count -ne 2) {
        throw 'Native launch failed to start the watcher and overlay together.'
    }
    if ((Get-Content -LiteralPath $display -Raw -Encoding UTF8 | ConvertFrom-Json).visible) {
        throw 'A fixture without an active provider must remain hidden.'
    }
    $second = Start-Process -FilePath $exe -ArgumentList '--with-watcher' -WorkingDirectory $root -WindowStyle Hidden -PassThru
    if (-not $second.WaitForExit(5000)) { throw 'Duplicate overlay did not exit.' }
    $limit = [DateTime]::UtcNow.AddSeconds(5)
    while ([DateTime]::UtcNow -lt $limit -and @(Get-FixtureProcess).Count -gt 2) {
        Start-Sleep -Milliseconds 100
    }
    if ($first.HasExited -or @(Get-FixtureProcess).Count -ne 2) { throw 'Duplicate launch disturbed the original pair.' }
    Write-Output 'PASS native launch, hidden fallback and duplicate launch'
} finally {
    $env:CODEX_HOME = $originalHome
    foreach ($item in @(Get-FixtureProcess)) {
        if (-not $item.HasExited) { $item.Kill(); $item.WaitForExit(5000) | Out-Null }
    }
    $parent = [IO.Path]::GetFullPath($env:TEMP).TrimEnd('\')
    if ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($root)) -eq $parent -and
        [IO.Path]::GetFileName($root) -match '^counter-launch-[a-f0-9]{32}$' -and (Test-Path -LiteralPath $root)) {
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}
