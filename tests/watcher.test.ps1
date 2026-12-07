$ErrorActionPreference = 'Stop'
$assemblyPath = Join-Path $PSScriptRoot '..\package\overlay\CodexCounterWatcher.exe'
$assembly = [Reflection.Assembly]::LoadFrom([IO.Path]::GetFullPath($assemblyPath))
$type = $assembly.GetType('WatcherProgram')
$static = [Reflection.BindingFlags]'Static,NonPublic'
$instance = [Reflection.BindingFlags]'Instance,NonPublic'
$summaryType = $type.GetNestedType('UiSummary', [Reflection.BindingFlags]::NonPublic)
$cases = @(
    @{ Name = 'generic-editor-is-not-draft'; Draft = $false; Toolbar = $false; Truncated = $false; WantDraft = $false },
    @{ Name = 'observed-draft-markers'; Draft = $true; Toolbar = $false; Truncated = $false; WantDraft = $true },
    @{ Name = 'chat-toolbar-vetoes-draft'; Draft = $true; Toolbar = $true; Truncated = $false; WantDraft = $false },
    @{ Name = 'incomplete-ui-is-not-draft'; Draft = $true; Toolbar = $false; Truncated = $true; WantDraft = $false }
)
$results = @()
foreach ($case in $cases) {
    $summary = [Activator]::CreateInstance($summaryType, $true)
    $summaryType.GetField('DocumentNames', $instance).GetValue($summary).Add('ChatGPT')
    $summaryType.GetField('HasShallowEdit', $instance).SetValue($summary, $true)
    $summaryType.GetField('HasDraftMarker', $instance).SetValue($summary, $case.Draft)
    $summaryType.GetField('HasChatToolbar', $instance).SetValue($summary, $case.Toolbar)
    $summaryType.GetField('Truncated', $instance).SetValue($summary, $case.Truncated)
    $snapshot = $type.GetMethod('NewSnapshot', $static).Invoke($null, @())
    $type.GetMethod('Resolve', $static).Invoke($null, @($snapshot, $summary))
    if (($snapshot['status'] -eq 'draft') -ne $case.WantDraft) { throw ('Failed: ' + $case.Name) }
    $results += [pscustomobject]@{ Name = $case.Name; Passed = $true; Status = $snapshot['status'] }
}
$fixture = Join-Path $env:TEMP ('codex-counter-index-' + [Guid]::NewGuid().ToString('N') + '.jsonl')
try {
    [IO.File]::WriteAllLines($fixture, @('{"id":"fixture-a","thread_name":"Old name"}', '{"id":"fixture-b","thread_name":"Old name"}', '{"id":"fixture-a","thread_name":"New name"}'), (New-Object Text.UTF8Encoding($false)))
    $indexArguments = New-Object object[] 1
    $indexArguments[0] = [string]$fixture
    $titles = $type.GetMethod('ReadLatestIndexedTitles', $static).Invoke($null, $indexArguments)
    if ($titles.Count -ne 2 -or $titles['fixture-a'] -ne 'New name' -or $titles['fixture-b'] -ne 'Old name') { throw 'Latest title resolution failed.' }
    $results += [pscustomobject]@{ Name = 'latest-record-per-id-overrides-old-title'; Passed = $true; Status = 'passed' }
} finally { if (Test-Path -LiteralPath $fixture) { Remove-Item -LiteralPath $fixture } }
$evidence = [pscustomobject]@{ Runtime = $PSVersionTable.PSVersion.ToString(); GuiStarted = $false; Checks = $results }
$json = $evidence | ConvertTo-Json -Depth 4
# Output is consumed by the caller; no machine-specific test artifact is committed.
$json
