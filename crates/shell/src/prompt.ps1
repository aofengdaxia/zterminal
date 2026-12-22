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
    $arch = if ([Environment]::Is64BitProcess) { 'amd64' } else { 'i686' }
    $version = $PSVersionTable.PSVersion
    [Console]::Write($global:__ztMarker + 'E;windows;0;' + $arch + ';powershell;' + $version.Major + '.' + $version.Minor + [char]7)
    function global:PSConsoleHostReadLine {
        $line = & $global:__ztReadLine
        if (-not [string]::IsNullOrWhiteSpace($line)) {
            $global:__ztLastError = $global:Error[0]
            [Console]::Write($global:__ztMarker + 'C' + [char]7)
        }
        $line
    }
    function global:prompt {
        $success = $?
        $code = 0
        if (-not $success) {
            $code = 1
            if ($global:Error.Count -gt 0 -and $global:Error[0] -ne $global:__ztLastError -and $global:Error[0].Exception -is [System.Management.Automation.CommandNotFoundException]) {
                $code = 127
            }
        }
        $global:__ztLastError = $null
        $place = if ($PWD.Path -eq $HOME) { 'home' } else { 'other' }
        [Console]::Write($global:__ztMarker + 'D;' + $code + ';user;' + $place + [char]7)
        & $global:__ztPrompt
    }
}
