param([string]$AssemblyPath = (Join-Path $PSScriptRoot '..\package\overlay\CodexCounterOverlay.exe'))
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
$assembly = [Reflection.Assembly]::LoadFrom([IO.Path]::GetFullPath($AssemblyPath))
$type = $assembly.GetType('CounterOverlay')
$flags = [Reflection.BindingFlags]'Instance,NonPublic'
$constructorArguments = New-Object object[] 1
$constructorArguments[0] = [string](Join-Path $env:TEMP ('absent-counter-' + [Guid]::NewGuid().ToString('N') + '.json'))
$form = $type.GetConstructors($flags)[0].Invoke($constructorArguments)
$bitmap = New-Object Drawing.Bitmap 800, 400
$results = @()
try {
    $type.GetField('refreshTimer', $flags).GetValue($form).Stop()
    $heading = $type.GetField('heading', $flags).GetValue($form)
    $detail = $type.GetField('detail', $flags).GetValue($form)
    foreach ($targetDpi in @(96, 120, 144, 192, 120, 96)) {
        $type.GetMethod('SetDpi', $flags).Invoke($form, @([int]$targetDpi)) | Out-Null
        foreach ($renderDpi in @(96, 120, 192)) {
            # A high-DPI primary display may provide the drawing context while
            # the overlay is positioned on a lower-DPI secondary display.
            $bitmap.SetResolution($renderDpi, $renderDpi)
            $graphics = [Drawing.Graphics]::FromImage($bitmap)
            try {
                $headingHeight = $heading.Font.GetHeight($graphics)
                $detailHeight = $detail.Font.GetHeight($graphics)
                if ($headingHeight -gt $heading.Height -or $detailHeight -gt $detail.Height) {
                    throw "Text clipped: target=$targetDpi render=$renderDpi heading=$headingHeight/$($heading.Height) detail=$detailHeight/$($detail.Height)"
                }
                foreach ($label in @($heading, $detail)) {
                    if ($label.Left -lt 0 -or $label.Top -lt 0 -or $label.Right -gt $form.ClientSize.Width -or $label.Bottom -gt $form.ClientSize.Height) { throw 'Label outside overlay client area' }
                }
                if ($heading.Bottom -gt $detail.Top) { throw 'Counter lines overlap' }
                $results += [pscustomobject]@{ TargetDpi=$targetDpi; RenderDpi=$renderDpi; HeadingHeight=[Math]::Round($headingHeight,2); DetailHeight=[Math]::Round($detailHeight,2); Passed=$true }
            } finally { $graphics.Dispose() }
        }
    }
    [pscustomobject]@{ GuiShown=$false; Checks=$results } | ConvertTo-Json -Depth 4
} finally { $bitmap.Dispose(); $form.Dispose() }
