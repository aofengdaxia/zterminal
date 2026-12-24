# Session-only markers. PSReadLine remains responsible for editing, paste
# and coloring. No history access and no text from the input goes into an OSC.
if (-not (Test-Path Function:PSConsoleHostReadLine)) {
    Import-Module PSReadLine -ErrorAction SilentlyContinue
}
if ((Test-Path Function:PSConsoleHostReadLine) -and (Test-Path Function:prompt)) {
    $global:__ztReadLine = (Get-Item Function:PSConsoleHostReadLine).ScriptBlock
    $global:__ztPrompt = (Get-Item Function:prompt).ScriptBlock
    $global:__ztMarker = [string][char]27 + ']633;@TAG@;'
    $global:__ztLastError = $null
    $global:__ztLastNative = $null
    $arch = if ([Environment]::Is64BitProcess) { 'amd64' } else { 'i686' }
    $version = $PSVersionTable.PSVersion
    [Console]::Write($global:__ztMarker + 'E;windows;0;' + $arch + ';powershell;' + $version.Major + '.' + $version.Minor + [char]7)
    function global:PSConsoleHostReadLine {
        $line = & $global:__ztReadLine
        if (-not [string]::IsNullOrWhiteSpace($line)) {
            if ($global:Error.Count) { $global:__ztLastError = $global:Error[0] }
            # Native commands assign a new boxed Int32, even if two in a row
            # return the same code. A cmdlet may leave the old value intact.
            # Reading through PSVariable also handles a not-yet-set variable.
            $global:__ztLastNative = $ExecutionContext.SessionState.PSVariable.GetValue('global:LASTEXITCODE')
            [Console]::Write($global:__ztMarker + 'C' + [char]7)
        }
        $line
    }
    function global:prompt {
        $success = $?
        $code = 0
        if (-not $success) {
            $code = 1
            $native = $ExecutionContext.SessionState.PSVariable.GetValue('global:LASTEXITCODE')
            $failure = $null
            if ($global:Error.Count -and ![object]::ReferenceEquals($global:Error[0], $global:__ztLastError)) {
                $failure = $global:Error[0].Exception
            }
            if ($failure -is [System.Management.Automation.CommandNotFoundException]) {
                $code = 127
            } elseif ($native -is [int] -and $native -ne 0 -and ![object]::ReferenceEquals($native, $global:__ztLastNative) -and
                      ($null -eq $failure -or $failure.GetType().Name -eq 'NativeCommandExitException')) {
                $code = $native
            }
        }
        $global:__ztLastError = $null
        $global:__ztLastNative = $null
        # Local filesystem locations only. Native code consumes this marker.
        $dir = ''
        if ($PWD.Provider.Name -eq 'FileSystem' -and $PWD.Path -match '^[A-Za-z]:\\' -and
            $PWD.Path -notmatch '[\p{Cc}\p{Cf}]' -and [Text.Encoding]::UTF8.GetByteCount($PWD.Path) -le 4096) {
            $dir = $PWD.Path
        }
        [Console]::Write([string][char]27 + ']634;@TAG@;' + $dir + [char]7)
        $place = if ($PWD.Path -eq $HOME) { 'home' } else { 'other' }
        [Console]::Write($global:__ztMarker + 'D;' + $code + ';user;' + $place + [char]7)
        & $global:__ztPrompt
    }
}
