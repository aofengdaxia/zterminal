; Per-user Windows x64 package. The payload directory is shared with the portable zip.
Target amd64-unicode
Unicode true
RequestExecutionLevel user
ManifestSupportedOS all
SetCompressor /SOLID lzma
SetCompressorDictSize 16
SetDatablockOptimize on
CRCCheck force
AllowSkipFiles off
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "WinVer.nsh"

!ifdef SIGN_THUMBPRINT
  !uninstfinalize 'signtool sign /sha1 ${SIGN_THUMBPRINT} /fd SHA256 /tr https://timestamp.digicert.com /td SHA256 "%1"' = 0
  !uninstfinalize 'signtool verify /pa /all "%1"' = 0
!endif

!define APPID "io.github.aofengdaxia.zterminal"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APPID}"
!define WV2_KEY "Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
!define HOME_DIR "$LOCALAPPDATA\Programs\zterminal"
!define TITLE "zterminal ${VERSION} (Build ${BUILD}, x64)"

Name "${TITLE}"
OutFile "${OUTPUT}"
InstallDir "${HOME_DIR}"
BrandingText "zterminal · Windows x64"
VIProductVersion "${VERSION}.${BUILD}"
VIAddVersionKey "ProductName" "zterminal"
VIAddVersionKey "CompanyName" "zterminal"
VIAddVersionKey "LegalCopyright" "Copyright (c) 2026 Shiyu Zhang"
VIAddVersionKey "FileDescription" "zterminal Windows x64 Setup"
VIAddVersionKey "FileVersion" "${VERSION}.${BUILD}"
VIAddVersionKey "ProductVersion" "${VERSION}.${BUILD}"
!define MUI_ICON "${APP_ICON}"
!define MUI_UNICON "${APP_ICON}"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "安装 zterminal"
!define MUI_WELCOMEPAGE_TEXT "Windows x64 · Build ${BUILD}$\r$\n$\r$\n内置 PowerShell 终端、SSH、文件传送、数据库、终端 AI 和 MCP。在「设置 → MCP 接入」登记 Codex、Claude Code 等客户端，无需另装 CLI。安装不会自动授权。$\r$\n$\r$\n程序将安装在当前用户目录，并添加到开始菜单。更新前请退出桌面、MCP、代理和后台进程。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\zterminal-desktop.exe"
!define MUI_FINISHPAGE_RUN_TEXT "打开 zterminal"
!define MUI_FINISHPAGE_SHOWREADME "$INSTDIR\README.txt"
!define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED
!define MUI_FINISHPAGE_SHOWREADME_TEXT "查看本版使用说明"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  SetShellVarContext current
  SetRegView 64
  StrCpy $INSTDIR "${HOME_DIR}"
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "系统需要 Windows 10 1809 或更高版本。" /SD IDOK
    SetErrorLevel 3
    Quit
  ${EndIf}
  ReadRegStr $0 HKLM "SOFTWARE\Microsoft\Windows NT\CurrentVersion" "CurrentBuildNumber"
  ${If} $0 != ""
  ${AndIf} $0 < 17763
    MessageBox MB_OK|MB_ICONSTOP "此应用需要 Windows 10 1809 或更高版本的系统终端支持。" /SD IDOK
    SetErrorLevel 3
    Quit
  ${EndIf}
  ReadRegStr $0 HKLM "SOFTWARE\WOW6432Node\${WV2_KEY}" "pv"
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    ReadRegStr $0 HKCU "SOFTWARE\${WV2_KEY}" "pv"
  ${EndIf}
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    MessageBox MB_YESNO|MB_ICONQUESTION "未检测到 Microsoft Edge WebView2 运行时。请安装常青版运行时后重新运行此安装程序。$\r$\n$\r$\n要打开微软官方下载页吗？" /SD IDNO IDNO +2
    ExecShell "open" "https://developer.microsoft.com/microsoft-edge/webview2/"
    SetErrorLevel 2
    Quit
  ${EndIf}
  ; Do not replace an unrelated portable copy in this location.
  IfFileExists "$INSTDIR\*.*" 0 ready
  ReadRegStr $0 HKCU "${UNINSTALL_KEY}" "InstallLocation"
  ${If} $0 != "$INSTDIR"
    MessageBox MB_OK|MB_ICONSTOP "安装目录 $INSTDIR 已存在且不属于此安装程序。请先核对该目录中的文件。" /SD IDOK
    SetErrorLevel 4
    Quit
  ${EndIf}
  ready:
FunctionEnd

Section "zterminal"
  SetOutPath "$INSTDIR"
  SetOverwrite on
  File "${PAYLOAD}\zterminal-desktop.exe"
  File "${PAYLOAD}\zterminal.exe"
  File "${PAYLOAD}\zterminal-bridge.exe"
  File "${PAYLOAD}\zterminal-mcp.exe"
  File "${PAYLOAD}\zterminald.exe"
  File "${PAYLOAD}\WebView2Loader.dll"
  File "${PAYLOAD}\LICENSE.txt"
  File "${PAYLOAD}\THIRD_PARTY_NOTICES.txt"
  File "${PAYLOAD}\WebView2-LICENSE.txt"
  File "${PAYLOAD}\WebView2-NOTICE.txt"
  File "${PAYLOAD}\README.txt"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  CreateDirectory "$SMPROGRAMS\zterminal"
  CreateShortcut "$SMPROGRAMS\zterminal\zterminal.lnk" "$INSTDIR\zterminal-desktop.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "zterminal"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}.${BUILD}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "zterminal"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" '"$INSTDIR\zterminal-desktop.exe",0'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "EstimatedSize" ${SIZE_KB}
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  SetRegView 64
  StrCpy $INSTDIR "${HOME_DIR}"
  ReadRegStr $0 HKCU "${UNINSTALL_KEY}" "InstallLocation"
  ${If} $0 != "$INSTDIR"
    SetErrorLevel 4
    Quit
  ${EndIf}
  ClearErrors
  Delete "$INSTDIR\zterminal-desktop.exe"
  Delete "$INSTDIR\zterminal.exe"
  Delete "$INSTDIR\zterminal-bridge.exe"
  Delete "$INSTDIR\zterminal-mcp.exe"
  Delete "$INSTDIR\zterminald.exe"
  Delete "$INSTDIR\WebView2Loader.dll"
  IfErrors 0 +4
    MessageBox MB_OK|MB_ICONSTOP "请先退出 zterminal，再重新卸载。" /SD IDOK
    SetErrorLevel 5
    Quit
  Delete "$INSTDIR\LICENSE.txt"
  Delete "$INSTDIR\THIRD_PARTY_NOTICES.txt"
  Delete "$INSTDIR\WebView2-LICENSE.txt"
  Delete "$INSTDIR\WebView2-NOTICE.txt"
  Delete "$INSTDIR\README.txt"
  Delete "$SMPROGRAMS\zterminal\zterminal.lnk"
  RMDir "$SMPROGRAMS\zterminal"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
