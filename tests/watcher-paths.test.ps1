param([string]$NodePath = (Get-Command node).Source)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$fixture = [IO.Path]::GetFullPath((Join-Path $env:TEMP ('counter-watcher-paths-' + [Guid]::NewGuid().ToString('N'))))
$utf8 = New-Object Text.UTF8Encoding($false)
$previousHome = $env:CODEX_HOME
$flags = [Reflection.BindingFlags]'Static,NonPublic'
$instance = [Reflection.BindingFlags]'Instance,NonPublic'
function Invoke-WatcherMethod([string]$Method, [object[]]$Arguments) {
    $invokeArguments = New-Object object[] $Arguments.Count
    for ($i = 0; $i -lt $Arguments.Count; $i++) {
        if ($null -ne $Arguments[$i]) { $invokeArguments[$i] = $Arguments[$i].PSObject.BaseObject }
    }
    $type.GetMethod($Method, $flags).Invoke($null, $invokeArguments)
}
New-Item -Path $fixture -ItemType Directory | Out-Null
$savedFields = @{}
try {
    $assembly = [Reflection.Assembly]::LoadFrom((Join-Path $repo 'package\overlay\CodexCounterWatcher.exe'))
    $type = $assembly.GetType('WatcherProgram')
    $codexFixtureHome = Join-Path $fixture 'configured Codex home'
    $environmentHome = Join-Path $fixture 'environment home'
    $data = Join-Path $fixture 'separate counter data'
    foreach ($directory in @($codexFixtureHome, $environmentHome, (Join-Path $codexFixtureHome 'sessions'), (Join-Path $data 'sessions'))) {
        New-Item -Path $directory -ItemType Directory -Force | Out-Null
    }
    $runtimePath = Join-Path $fixture 'provider-runtime.json'
    $counter = Join-Path $repo 'package\marketplace\plugins\codex-session-counter\scripts\counter.mjs'
    [IO.File]::WriteAllText($runtimePath, (@{ nodePath=$NodePath; counterPath=$counter; codexHome=$codexFixtureHome; counterDataDir=$data } | ConvertTo-Json), $utf8)
    $runtime = Invoke-WatcherMethod 'LoadRuntimeConfiguration' @($runtimePath)
    $results = @()
    $resolvedHome = [string](Invoke-WatcherMethod 'ResolveCodexDirectory' @($runtime, $environmentHome))
    $resolvedData = [string](Invoke-WatcherMethod 'ResolveCounterDirectory' @($runtime, $resolvedHome))
    if ($resolvedHome -ne $codexFixtureHome -or $resolvedData -ne $data) { throw "Installed absolute directories did not take precedence: home=$resolvedHome data=$resolvedData" }
    $results += 'installed-directories-override-environment'

    $legacy = New-Object 'System.Collections.Generic.Dictionary[string,object]'
    $legacy['nodePath'] = $NodePath
    $legacy['counterPath'] = $counter
    if ((Invoke-WatcherMethod 'ResolveCodexDirectory' @($legacy, $environmentHome)) -ne $environmentHome -or
        (Invoke-WatcherMethod 'ResolveCounterDirectory' @($legacy, $codexFixtureHome)) -ne (Join-Path $codexFixtureHome 'session-counter-data')) { throw 'Legacy runtime fallback failed' }
    $results += 'legacy-runtime-uses-environment-and-default-data'

    $invalid = New-Object 'System.Collections.Generic.Dictionary[string,object]'
    foreach ($relative in @('relative-home', 'C:relative-home', '\relative-home', '')) {
        $invalid['codexHome'] = $relative
        $invalid['counterDataDir'] = $relative
        if ((Invoke-WatcherMethod 'ResolveCodexDirectory' @($invalid, $environmentHome)) -ne $environmentHome -or
            (Invoke-WatcherMethod 'ResolveCounterDirectory' @($invalid, $codexFixtureHome)) -ne (Join-Path $codexFixtureHome 'session-counter-data')) { throw 'Relative runtime path was accepted' }
    }
    $results += 'invalid-runtime-directories-fall-back'
    $defaultHome = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.codex'
    if ((Invoke-WatcherMethod 'ResolveCodexDirectory' @($legacy, 'relative-home')) -ne $defaultHome) { throw 'Invalid environment did not use user default' }
    $results += 'invalid-environment-uses-user-default'

    foreach ($field in @('CodexDirectory', 'CounterDataDirectory')) {
        $savedFields[$field] = $type.GetField($field, $flags).GetValue($null)
    }
    $type.GetField('CodexDirectory', $flags).SetValue($null, [string]$resolvedHome)
    $type.GetField('CounterDataDirectory', $flags).SetValue($null, [string]$resolvedData)
    [IO.File]::WriteAllText((Join-Path $codexFixtureHome 'session_index.jsonl'), '{"id":"fixture-path-session","thread_name":"Path fixture"}' + "`n", $utf8)
    [IO.File]::WriteAllText((Join-Path $data 'sessions\fixture-path-session-test.json'), '{"sessionId":"fixture-path-session","userPrompts":4,"modelAttempts":12}', $utf8)
    [IO.File]::WriteAllText((Join-Path $data 'settings.json'), '{"limit":321}', $utf8)
    $summaryType = $type.GetNestedType('UiSummary', [Reflection.BindingFlags]::NonPublic)
    $summary = [Activator]::CreateInstance($summaryType, $true)
    $summaryType.GetField('DocumentNames', $instance).GetValue($summary).Add('Path fixture')
    $snapshot = Invoke-WatcherMethod 'NewSnapshot' @()
    Invoke-WatcherMethod 'Resolve' @($snapshot, $summary) | Out-Null
    if ($snapshot['status'] -ne 'bound' -or $snapshot['sessionId'] -ne 'fixture-path-session' -or
        $snapshot['label'] -notmatch '4' -or $snapshot['detail'] -notmatch '12 / 321') { throw 'Watcher did not read configured index, state and settings' }
    $results += 'configured-index-state-and-limit-are-read'

    foreach ($case in @(
        @{ Extra='"failureStreak":6,"failureHttpStatus":413'; Status='retrying'; Text='413' },
        @{ Extra='"failureStreak":3,"failureHttpStatus":429'; Status='retrying'; Text='429' },
        @{ Extra='"sourceResumedAt":"2026-01-01T12:00:00Z"'; Status='resumed'; Text='' }
    )) {
        [IO.File]::WriteAllText((Join-Path $data 'sessions\fixture-path-session-test.json'),
            ('{"sessionId":"fixture-path-session","userPrompts":4,"modelAttempts":12,' + $case.Extra + '}'), $utf8)
        Invoke-WatcherMethod 'Resolve' @($snapshot, $summary) | Out-Null
        if ($snapshot['status'] -ne $case.Status -or $snapshot['label'] -notmatch $case.Text -or $snapshot['detail'] -notmatch '12 / 321') {
            throw 'Missing overlay diagnostics'
        }
    }
    $results += 'failure-and-resume-badges-preserve-counts'

    # Only synthetic routing metadata is read; no GUI or user transcript is used.
    [IO.File]::WriteAllText((Join-Path $codexFixtureHome 'config.toml'), "model_provider='custom'`n[model_providers.custom]`nbase_url='https://api.xingchiapi.com/v1'`n", $utf8)
    [IO.File]::WriteAllText((Join-Path $codexFixtureHome 'sessions\rollout-fixture-path-session.jsonl'), '{"type":"session_meta","payload":{"id":"fixture-path-session","model_provider":"custom"}}' + "`n", $utf8)
    $env:CODEX_HOME = $environmentHome
    if (-not (Invoke-WatcherMethod 'ProviderAllowed' @($runtimePath, 'fixture-path-session'))) { throw 'Provider subprocess did not receive installed Codex home' }
    $results += 'provider-subprocess-uses-installed-codex-home'
    [pscustomobject]@{ Runtime=$PSVersionTable.PSVersion.ToString(); GuiStarted=$false; Checks=$results; Passed=$true } | ConvertTo-Json -Depth 3
} finally {
    foreach ($field in $savedFields.Keys) { $type.GetField($field, $flags).SetValue($null, $savedFields[$field]) }
    $env:CODEX_HOME = $previousHome
    if ([IO.Path]::GetFullPath($fixture).StartsWith([IO.Path]::GetFullPath($env:TEMP) + '\', [StringComparison]::OrdinalIgnoreCase)) {
        Remove-Item -LiteralPath $fixture -Recurse -Force
    }
}
