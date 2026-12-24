# Run in a fresh powershell.exe or pwsh process with -NoProfile.
# Capture markers without changing a user's prompt or invoking line editing.
$ErrorActionPreference = 'Stop'
$source = Join-Path $PSScriptRoot '../crates/shell/src/prompt.ps1'
$tag = 'a2' * 16
$original = [Console]::Out
$buffer = [IO.StringWriter]::new()
function global:PSConsoleHostReadLine { 'test-line' }
function global:prompt { }

function Start-TestLine {
    [void]$buffer.GetStringBuilder().Clear()
    $null = PSConsoleHostReadLine
}

function Assert-Status([int]$code, [string]$directory = $expectedDirectory) {
    $prefix = [string][char]27 + ']633;' + $tag + ';'
    $location = [string][char]27 + ']634;' + $tag + ';' + $directory + [char]7
    $place = if ($PWD.Path -eq $HOME) { 'home' } else { 'other' }
    $actual = $buffer.ToString()
    $expected = $prefix + 'C' + [char]7 + $location + $prefix + 'D;' + $code + ';user;' + $place + [char]7
    if ($actual -cne $expected) {
        throw "Unexpected PowerShell command boundary (expected exit code $code)"
    }
}

try {
    [Console]::SetOut($buffer)
    . ([scriptblock]::Create([IO.File]::ReadAllText($source).Replace('@TAG@', $tag)))
    $windows = [Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT
    $expectedDirectory = if ($windows -and $PWD.Path -match '^[A-Za-z]:\\') { $PWD.Path } else { '' }
    # A non-filesystem provider must invalidate the previous directory.
    Push-Location Env:\
    try {
        Start-TestLine
        Get-Location | Out-Null
        prompt
        Assert-Status 0 ''
    } finally {
        Pop-Location
    }
    $nativeCodes = @(42, 42, 1)
    if ($windows) { $nativeCodes += @(3010, -1073741819) }
    foreach ($code in $nativeCodes) {
        Start-TestLine
        if ($windows) {
            & $env:ComSpec /d /c exit /b $code
            prompt
        } else {
            /bin/sh -c "exit $code"
            prompt
        }
        Assert-Status $code
        Start-TestLine
        Write-Error 'ignored cmdlet error' -ErrorAction Ignore
        prompt
        Assert-Status 1
        if ($LASTEXITCODE -ne $code) { throw 'The prompt modified LASTEXITCODE' }
    }
    Start-TestLine
    Get-Item -LiteralPath (Join-Path $PSScriptRoot 'missing-test-item') -ErrorAction SilentlyContinue
    prompt
    Assert-Status 1
    Start-TestLine
    try { MissingZTCommandForPromptTest } catch { prompt }
    Assert-Status 127
    Start-TestLine
    Get-Location | Out-Null
    prompt
    Assert-Status 0
    # Finish with a successful native command. Actions propagates LASTEXITCODE
    # from this session, including any deliberate failure used by the test.
    Start-TestLine
    if ($windows) {
        & $env:ComSpec /d /c exit /b 0
        prompt
    } else {
        /bin/sh -c 'exit 0'
        prompt
    }
    Assert-Status 0
    if ($LASTEXITCODE -ne 0) { throw 'The native success status did not reach the caller' }
} finally {
    [Console]::SetOut($original)
    # The PowerShell host can still hold a reference until process exit.
}
Write-Output 'PowerShell prompt status markers passed'
