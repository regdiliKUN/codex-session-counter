[CmdletBinding()]
param(
    [string]$OutputPath
)

$ErrorActionPreference = 'Stop'
if (-not $OutputPath) { $OutputPath = Join-Path $PSScriptRoot 'CodexCounterWatcher.exe' }
$frameworkDirectory = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$compilerPath = Join-Path $frameworkDirectory 'csc.exe'
if (-not (Test-Path -LiteralPath $compilerPath)) {
    $frameworkDirectory = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319'
    $compilerPath = Join-Path $frameworkDirectory 'csc.exe'
}
if (-not (Test-Path -LiteralPath $compilerPath)) { throw 'System .NET Framework C# compiler was not found.' }
$wpfDirectory = Join-Path $frameworkDirectory 'WPF'
$sourcePath = Join-Path $PSScriptRoot 'Watcher.cs'
$resolvedOutputPath = [System.IO.Path]::GetFullPath($OutputPath)
$outputDirectory = [System.IO.Path]::GetDirectoryName($resolvedOutputPath)
if (-not (Test-Path -LiteralPath $outputDirectory)) { New-Item -Path $outputDirectory -ItemType Directory -Force | Out-Null }

& $compilerPath /nologo /target:winexe /platform:anycpu /optimize+ /langversion:5 `
    /reference:System.dll /reference:System.Core.dll /reference:System.Drawing.dll `
    /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll `
    "/reference:$(Join-Path $wpfDirectory 'UIAutomationClient.dll')" `
    "/reference:$(Join-Path $wpfDirectory 'UIAutomationTypes.dll')" `
    "/reference:$(Join-Path $wpfDirectory 'WindowsBase.dll')" `
    "/out:$resolvedOutputPath" $sourcePath
if ($LASTEXITCODE -ne 0) { throw "Watcher C# compilation failed with exit code $LASTEXITCODE." }
Get-Item -LiteralPath $resolvedOutputPath | Select-Object FullName, Length, LastWriteTime
