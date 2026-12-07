param([string]$AssemblyPath = (Join-Path $PSScriptRoot '..\package\overlay\CodexCounterOverlay.exe'), [switch]$StartupFixture, [string]$RenderPath)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
public static class CounterTestCrash {
    public static void Install() {
        System.Windows.Forms.Application.SetUnhandledExceptionMode(System.Windows.Forms.UnhandledExceptionMode.CatchException);
        System.Windows.Forms.Application.ThreadException += OnException;
    }
    public static void OnException(object sender, System.Threading.ThreadExceptionEventArgs e) {
        System.Console.Error.WriteLine(e.Exception.ToString());
        System.Environment.Exit(1);
    }
}
'@
[CounterTestCrash]::Install()
$assembly = [Reflection.Assembly]::LoadFrom([IO.Path]::GetFullPath($AssemblyPath))
$program = $assembly.GetType('OverlayProgram')
$program.GetMethod('SetProcessDpiAwarenessContext', [Reflection.BindingFlags]'Static,NonPublic').Invoke($null, @([IntPtr]::new(-4))) | Out-Null
$type = $assembly.GetType('CounterOverlay')
$flags = [Reflection.BindingFlags]'Instance,NonPublic'
$arguments = New-Object object[] 1
$arguments[0] = [string](Join-Path $env:TEMP ('absent-counter-' + [Guid]::NewGuid().ToString('N') + '.json'))
if ($StartupFixture) {
    $screen = @([Windows.Forms.Screen]::AllScreens | Where-Object {-not $_.Primary})[0]
    if ($null -eq $screen) {$screen=[Windows.Forms.Screen]::PrimaryScreen}
    $fixtureHeading = -join @([char]0x5BF9,[char]0x8BDD,' 4 ',[char]0x6B21)
    $fixtureDetail = -join @([char]0x6A21,[char]0x578B,' 36 / 100')
    @{visible=$true;x=($screen.WorkingArea.Left+20);y=($screen.WorkingArea.Top+20);dpi=120;label=$fixtureHeading;detail=$fixtureDetail} | ConvertTo-Json | Set-Content -LiteralPath $arguments[0] -Encoding UTF8
}
$form = $type.GetConstructors($flags)[0].Invoke($arguments)
try {
    $type.GetField('refreshTimer', $flags).GetValue($form).Stop()
    $heading = $type.GetField('heading', $flags).GetValue($form)
    $detail = $type.GetField('detail', $flags).GetValue($form)
    if ($StartupFixture) {
        [Windows.Forms.Application]::DoEvents()
        foreach ($label in @($heading,$detail)) {
            if ($label.Right -gt $form.ClientSize.Width -or $label.Bottom -gt $form.ClientSize.Height) {throw "Startup clipped: client=$($form.ClientSize) label=$($label.Bounds)"}
        }
        $startupBitmap = New-Object Drawing.Bitmap $form.ClientSize.Width,$form.ClientSize.Height
        try {
            $form.DrawToBitmap($startupBitmap, (New-Object Drawing.Rectangle 0,0,$startupBitmap.Width,$startupBitmap.Height))
            foreach ($label in @($heading,$detail)) {
                $textPixels=0
                for($y=$label.Top;$y -lt $label.Bottom;$y++) {
                    for($x=$label.Left;$x -lt $label.Right;$x++) {
                        $pixel=$startupBitmap.GetPixel($x,$y)
                        if($pixel.R -gt 140 -and $pixel.G -gt 140 -and $pixel.B -gt 140){$textPixels++}
                    }
                }
                if($textPixels -lt 10){throw 'A counter line is missing from the full startup render'}
            }
            if($RenderPath){$startupBitmap.Save([IO.Path]::GetFullPath($RenderPath),[Drawing.Imaging.ImageFormat]::Png)}
        } finally { $startupBitmap.Dispose(); $form.Hide() }
    }
    $heading.Text = 'Counter 123'
    $detail.Text = 'Model 456 / 1000'
    $null = $form.Handle
    $heading.CreateControl()
    $detail.CreateControl()
    for ($iteration=0; $iteration -lt 30; $iteration++) {
        foreach ($dpi in @(96,120,144,192,120)) {
            $type.GetMethod('SetDpi', $flags).Invoke($form, @([int]$dpi)) | Out-Null
            foreach ($screen in [Windows.Forms.Screen]::AllScreens) {
                $form.Location = New-Object Drawing.Point ($screen.WorkingArea.Left+20),($screen.WorkingArea.Top+20)
                [Windows.Forms.Application]::DoEvents()
                foreach ($label in @($heading,$detail)) {
                    if ($label.Right -gt $form.ClientSize.Width -or $label.Bottom -gt $form.ClientSize.Height) {
                        throw "Live layout clipped after DPI transition: client=$($form.ClientSize) label=$($label.Bounds)"
                    }
                    $bitmap = New-Object Drawing.Bitmap $label.Width,$label.Height
                    try { $label.DrawToBitmap($bitmap, (New-Object Drawing.Rectangle 0,0,$bitmap.Width,$bitmap.Height)) }
                    finally { $bitmap.Dispose() }
                }
            }
        }
    }
    [pscustomobject]@{ GuiShown=[bool]$StartupFixture; StartupVerified=[bool]$StartupFixture; DpiTransitions=150; Monitors=[Windows.Forms.Screen]::AllScreens.Count; Passed=$true } | ConvertTo-Json
} finally { $form.Dispose(); if ($StartupFixture -and (Test-Path -LiteralPath $arguments[0])) {Remove-Item -LiteralPath $arguments[0]} }
