[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path $PSScriptRoot -Parent
$packageRoot = Join-Path $repoRoot 'package'
$releaseVersion = (Get-Content -LiteralPath (Join-Path $repoRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
$pluginVersion = (Get-Content -LiteralPath (Join-Path $packageRoot 'marketplace\plugins\codex-session-counter\.codex-plugin\plugin.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
if (-not $releaseVersion -or $releaseVersion -ne $pluginVersion) { throw 'Package and plugin versions must match before building a release.' }
& (Join-Path $packageRoot 'overlay\build.ps1')
& (Join-Path $packageRoot 'overlay\build-watcher.ps1')
$stagingRoot = Join-Path $repoRoot ('.build\release-' + [Guid]::NewGuid().ToString('N'))
$bundleRoot = Join-Path $stagingRoot 'codex-session-counter'
New-Item -ItemType Directory -Path $bundleRoot -Force | Out-Null
Get-ChildItem -LiteralPath $packageRoot -Force | Copy-Item -Destination $bundleRoot -Recurse -Force
foreach ($name in @('LICENSE', 'README.md', 'README.en.md', 'README.ja.md', 'CHANGELOG.md')) {
    Copy-Item -LiteralPath (Join-Path $repoRoot $name) -Destination $bundleRoot
}
foreach ($readme in @('README.md', 'README.en.md', 'README.ja.md')) {
    $bundleReadmePath = Join-Path $bundleRoot $readme
    $bundleReadme = [IO.File]::ReadAllText($bundleReadmePath).Replace('(package/', '(')
    [IO.File]::WriteAllText($bundleReadmePath, $bundleReadme, (New-Object Text.UTF8Encoding($false)))
}
Copy-Item -LiteralPath (Join-Path $repoRoot 'docs') -Destination (Join-Path $bundleRoot 'docs') -Recurse
$distRoot = Join-Path $repoRoot 'dist'
New-Item -ItemType Directory -Path $distRoot -Force | Out-Null
$archive = Join-Path $distRoot 'codex-session-counter-windows.zip'
Add-Type -AssemblyName System.IO.Compression.FileSystem
if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive }
[IO.Compression.ZipFile]::CreateFromDirectory($bundleRoot, $archive, [IO.Compression.CompressionLevel]::Optimal, $true)
$hash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
$utf8 = New-Object Text.UTF8Encoding($false)
[IO.File]::WriteAllText((Join-Path $distRoot 'SHA256SUMS.txt'), ($hash + '  codex-session-counter-windows.zip' + "`n"), $utf8)
$manifest = [ordered]@{
    version = $releaseVersion
    channel = 'preview'
    archive = 'codex-session-counter-windows.zip'
    archiveSha256 = $hash
    archiveBytes = (Get-Item -LiteralPath $archive).Length
    files = @(Get-ChildItem -LiteralPath $bundleRoot -File -Recurse -Force | ForEach-Object {
        [ordered]@{ path = $_.FullName.Substring($bundleRoot.Length + 1).Replace('\', '/'); bytes = $_.Length; sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant() }
    })
}
[IO.File]::WriteAllText((Join-Path $distRoot 'release-manifest.json'), (($manifest | ConvertTo-Json -Depth 6) + "`n"), $utf8)
[pscustomobject]$manifest | Select-Object version, channel, archive, archiveSha256, archiveBytes | ConvertTo-Json
