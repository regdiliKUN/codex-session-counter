param([string]$NodePath = (Get-Command node).Source)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$fixture = Join-Path $env:TEMP ('counter-watcher-provider-' + [Guid]::NewGuid().ToString('N'))
$previousHome = $env:CODEX_HOME
$codexDirectoryField = $null
$previousCodexDirectory = $null
$utf8 = New-Object Text.UTF8Encoding($false)
New-Item -Path $fixture -ItemType Directory | Out-Null
try {
    $env:CODEX_HOME = $fixture
    $config = Join-Path $fixture 'config.toml'
    $star = "model_provider='custom'`n[model_providers.custom]`nbase_url='https://api.xingchiapi.com/v1'`n"
    $counter = Join-Path $repo 'package\marketplace\plugins\codex-session-counter\scripts\counter.mjs'
    $runtime = Join-Path $fixture 'provider-runtime.json'
    [IO.File]::WriteAllText($runtime, (@{ nodePath=$NodePath; counterPath=$counter } | ConvertTo-Json), $utf8)
    $sessions = Join-Path $fixture 'sessions'
    New-Item -Path $sessions -ItemType Directory | Out-Null
    $transcript = Join-Path $sessions 'rollout-fixture-session.jsonl'
    $assembly = [Reflection.Assembly]::LoadFrom((Join-Path $repo 'package\overlay\CodexCounterWatcher.exe'))
    $watcherType = $assembly.GetType('WatcherProgram')
    # Other watcher tests run in the same PowerShell process in CI. Their
    # assembly has already cached startup paths, so environment changes alone
    # cannot bind this test to its own synthetic Codex home.
    $codexDirectoryField = $watcherType.GetField('CodexDirectory', [Reflection.BindingFlags]'Static,NonPublic')
    $previousCodexDirectory = $codexDirectoryField.GetValue($null)
    $codexDirectoryField.SetValue($null, [string][IO.Path]::GetFullPath($fixture))
    $method = $watcherType.GetMethod('ApplyProviderScope', [Reflection.BindingFlags]'Static,NonPublic')
    $cases = @(
        @{ Name='star-draft-shows'; Config=$star; Session=$null; Provider=$null; Status='draft'; Want=$true },
        @{ Name='official-draft-hides'; Config="model_provider='openai'`n"; Session=$null; Provider=$null; Status='draft'; Want=$false },
        @{ Name='star-chat-shows'; Config=$star; Session='fixture-session'; Provider='custom'; Status='bound'; Want=$true },
        @{ Name='official-chat-in-star-mode-hides'; Config=$star; Session='fixture-session'; Provider='openai'; Status='bound'; Want=$false },
        @{ Name='star-chat-in-official-mode-hides'; Config="model_provider='openai'`n"; Session='fixture-session'; Provider='custom'; Status='bound'; Want=$false },
        @{ Name='star-mode-resumes-without-restarting-watcher'; Config=$star; Session='fixture-session'; Provider='custom'; Status='bound'; Want=$true },
        @{ Name='unknown-chat-hides'; Config=$star; Session=$null; Provider=$null; Status='unconfirmed'; Want=$false },
        @{ Name='missing-runtime-hides'; Config=$star; Session='fixture-session'; Provider='custom'; Status='bound'; Want=$false; Missing=$true }
    )
    $results = foreach ($case in $cases) {
        [IO.File]::WriteAllText($config, $case.Config, $utf8)
        if ($case.Provider) {
            [IO.File]::WriteAllText($transcript, ((@{ type='session_meta'; payload=@{ id='fixture-session'; model_provider=$case.Provider } } | ConvertTo-Json -Compress) + "`n"), $utf8)
        }
        $snapshot = New-Object 'System.Collections.Generic.Dictionary[string,object]'
        $snapshot['visible'] = $true
        $snapshot['status'] = $case.Status
        $snapshot['sessionId'] = $case.Session
        $runtimeFile = if ($case.Missing) { Join-Path $fixture 'missing.json' } else { $runtime }
        $invokeArguments = New-Object object[] 2
        $invokeArguments[0] = $snapshot.PSObject.BaseObject
        $invokeArguments[1] = $runtimeFile.PSObject.BaseObject
        $method.Invoke($null, $invokeArguments) | Out-Null
        if ($snapshot['visible'] -ne $case.Want) { throw ('Failed: ' + $case.Name) }
        [pscustomobject]@{ Name=$case.Name; Passed=$true }
    }
    $results | ConvertTo-Json
} finally {
    if ($null -ne $codexDirectoryField) { $codexDirectoryField.SetValue($null, $previousCodexDirectory) }
    $env:CODEX_HOME = $previousHome
    # The only deletion target is this freshly-created fixture in TEMP.
    if ([IO.Path]::GetFullPath($fixture).StartsWith([IO.Path]::GetFullPath($env:TEMP) + '\', [StringComparison]::OrdinalIgnoreCase)) {
        Remove-Item -LiteralPath $fixture -Recurse -Force
    }
}
