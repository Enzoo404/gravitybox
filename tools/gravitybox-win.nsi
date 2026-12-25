; GravityBox for Windows — Self-Contained User-Level NSIS Installer
; Packs the verified staging directory (GravityBox.exe + resources/runtime/node.exe +
; resources/core + resources/gravitybox-win-helper.exe + i18n/icons/licenses).

Unicode True
SetCompressor /SOLID lzma

!ifndef APP_VERSION
  !error "APP_VERSION must be defined (e.g. /DAPP_VERSION=1.2.0)"
!endif
!ifndef APP_VI_VERSION
  !error "APP_VI_VERSION must be defined (e.g. /DAPP_VI_VERSION=1.2.0.0)"
!endif
!ifndef APP_ARCH
  !define APP_ARCH "x64"
!endif
!ifndef STAGE_DIR
  !error "STAGE_DIR must be defined"
!endif
!ifndef OUT_FILE
  !error "OUT_FILE must be defined"
!endif
!ifndef APP_ICON
  !error "APP_ICON must be defined"
!endif
!ifndef LICENSE_FILE
  !error "LICENSE_FILE must be defined"
!endif

!define APP_NAME "GravityBox"
!define APP_PUBLISHER "GravityBox Contributors"
!define APP_URL "https://github.com/Enzoo404/gravitybox"
!define APP_EXE "GravityBox.exe"
!define REG_APP_KEY "Software\GravityBox"
!define REG_UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\GravityBox"
!define REG_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"

Name "${APP_NAME} ${APP_VERSION}"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\${APP_NAME}"
InstallDirRegKey HKCU "${REG_APP_KEY}" "InstallDir"
RequestExecutionLevel user
ShowInstDetails show
ShowUninstDetails show
BrandingText "${APP_NAME} ${APP_VERSION} (${APP_ARCH})"

!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"
!include "WordFunc.nsh"
!include "x64.nsh"

!define REG_SMOKE_APP_KEY "Software\GravityBox-Smoke"

Var GB_AUTO_LAUNCH
Var GB_WAIT_UNLOCK
Var GB_MUTEX_HANDLE
Var GB_STAGE_DIR
Var GB_SMOKE_ISOLATED
Var GB_ALLOW_DOWNGRADE
Var GB_UNINSTALL_OWNED_REG

!define MUI_ABORTWARNING
!define MUI_ICON "${APP_ICON}"
!define MUI_UNICON "${APP_ICON}"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "$(DESC_LaunchApp)"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "${LICENSE_FILE}"
!insertmacro MUI_PAGE_COMPONENTS
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE VerifyInstallDirOnLeave
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

LangString SEC_CoreTitle ${LANG_ENGLISH} "GravityBox (Core)"
LangString SEC_CoreTitle ${LANG_SIMPCHINESE} "GravityBox 主程序（必选）"
LangString SEC_StartMenuTitle ${LANG_ENGLISH} "Start Menu Shortcuts"
LangString SEC_StartMenuTitle ${LANG_SIMPCHINESE} "开始菜单快捷方式"
LangString SEC_DesktopTitle ${LANG_ENGLISH} "Desktop Shortcut"
LangString SEC_DesktopTitle ${LANG_SIMPCHINESE} "桌面快捷方式"
LangString DESC_SecCore ${LANG_ENGLISH} "GravityBox desktop app, bundled Node 22 runtime, backend engine, and Win32 helper (required)."
LangString DESC_SecCore ${LANG_SIMPCHINESE} "GravityBox 主程序、内置 Node 22 运行时、核心后端与 Win32 原生助手（必选）。"
LangString DESC_SecStartMenu ${LANG_ENGLISH} "Create Start Menu shortcuts for GravityBox and its uninstaller."
LangString DESC_SecStartMenu ${LANG_SIMPCHINESE} "在开始菜单创建 GravityBox 与卸载程序快捷方式。"
LangString DESC_SecDesktop ${LANG_ENGLISH} "Create a Desktop shortcut for GravityBox."
LangString DESC_SecDesktop ${LANG_SIMPCHINESE} "在桌面创建 GravityBox 快捷方式。"
LangString DESC_LaunchApp ${LANG_ENGLISH} "Launch GravityBox now"
LangString DESC_LaunchApp ${LANG_SIMPCHINESE} "立即启动 GravityBox"
LangString ERR_AppRunning ${LANG_ENGLISH} "GravityBox is currently running. Please quit GravityBox from the system tray and try again."
LangString ERR_AppRunning ${LANG_SIMPCHINESE} "检测到 GravityBox 正在运行，请先从系统托盘退出 GravityBox 后再试。"
LangString ERR_RequireX64 ${LANG_ENGLISH} "GravityBox requires 64-bit Windows."
LangString ERR_RequireX64 ${LANG_SIMPCHINESE} "GravityBox 仅支持 64 位 Windows 系统。"
LangString ERR_UpgradeRolledBack ${LANG_ENGLISH} "Upgrade failed while replacing installation files. The previous version has been restored. Please close any running GravityBox or security scan locks and try again."
LangString ERR_UpgradeRolledBack ${LANG_SIMPCHINESE} "替换安装文件失败，已自动回滚并恢复旧版本。请关闭 GravityBox 或安全软件占用后重试。"
LangString ERR_UpgradeRollbackFailed ${LANG_ENGLISH} "Upgrade failed and automatic rollback could not complete. Your previous version has been preserved in .gb-upgrade-backup (see recovery-required.txt). Please close any file locks and re-run the installer."
LangString ERR_UpgradeRollbackFailed ${LANG_SIMPCHINESE} "升级失败且自动回滚未完全完成。旧版本副本已保留在 .gb-upgrade-backup 目录（详见 recovery-required.txt），请解除文件占用后重新运行安装程序。"
LangString ERR_InvalidInstallDir ${LANG_ENGLISH} "The selected folder already contains non-GravityBox files. To protect your existing data, please choose an empty dedicated folder (such as ...\GravityBox) or an existing GravityBox installation directory."
LangString ERR_InvalidInstallDir ${LANG_SIMPCHINESE} "所选目录已包含非 GravityBox 文件。为避免误删原有数据，请选择一个空的专用目录（例如 ...\GravityBox）或已有的 GravityBox 安装目录。"
LangString ERR_InstallerBusy ${LANG_ENGLISH} "Another GravityBox installer or uninstaller is already operating on this directory. Please wait for it to finish and try again."
LangString ERR_InstallerBusy ${LANG_SIMPCHINESE} "检测到另一个 GravityBox 安装或卸载程序正在操作当前目录，请等待其完成后重试。"
LangString ERR_DowngradeBlocked ${LANG_ENGLISH} "A newer version of GravityBox is already installed in this folder. Uninstall it first or pass /ALLOW_DOWNGRADE explicitly if you intend to roll back."
LangString ERR_DowngradeBlocked ${LANG_SIMPCHINESE} "目标目录已安装更新版本的 GravityBox。如需回滚旧版本，请先卸载新版或显式传入 /ALLOW_DOWNGRADE。"
LangString ERR_InvalidUninstallDir ${LANG_ENGLISH} "The target folder does not appear to be a valid GravityBox installation. Uninstallation aborted without deleting files or registry entries."
LangString ERR_InvalidUninstallDir ${LANG_SIMPCHINESE} "目标目录不是有效的 GravityBox 安装目录，已中止卸载且未删除任何文件或注册表登记。"

; P0-01: Verify that $INSTDIR is either absent/empty (fresh install) or an authentic
; GravityBox installation / interrupted-upgrade recovery directory before allowing install.
; Rejects drive roots, reparse points (symlinks/junctions), non-directories, unreadable dirs,
; and non-empty directories lacking authentic GravityBox binary/core sentinels.
; Returns "1" on stack if safe, "0" otherwise.
Function IsSafeGravityBoxInstallDir
  Push $0
  Push $1
  Push $2
  StrCpy $2 "0"

  ; 0) Reject empty path, drive root (e.g. "C:\", "C:"), UNC/device paths ("\\..."), and relative paths.
  ; Require an absolute local drive path like "X:\..." with length > 3.
  StrLen $0 "$INSTDIR"
  ${If} $0 <= 3
    Goto done_check
  ${EndIf}
  StrCpy $0 "$INSTDIR" 1 0
  ${If} $0 == "\"
  ${OrIf} $0 == "/"
  ${OrIf} $0 == ":"
    Goto done_check
  ${EndIf}
  StrCpy $0 "$INSTDIR" 2 1
  ${If} $0 != ":\"
    Goto done_check
  ${EndIf}

  ; 1) Inspect target attributes via Win32 GetFileAttributesW using register passing (safe for quotes)
  StrCpy $0 "$INSTDIR"
  System::Call 'kernel32::GetFileAttributesW(w r0) i .r0 ?e'
  Pop $1
  ${If} $0 == -1
    ; Only ERROR_FILE_NOT_FOUND (2) or ERROR_PATH_NOT_FOUND (3) proves directory does not exist
    ${If} $1 == 2
    ${OrIf} $1 == 3
      StrCpy $2 "1"
    ${EndIf}
    Goto done_check
  ${EndIf}

  ; Reject reparse points (FILE_ATTRIBUTE_REPARSE_POINT = 0x400) and non-directories (0x10)
  IntOp $1 $0 & 0x400
  ${If} $1 != 0
    Goto done_check
  ${EndIf}
  IntOp $1 $0 & 0x10
  ${If} $1 == 0
    Goto done_check
  ${EndIf}

  ; Reject reparse points on known managed subdirectories before Rename/RMDir
  StrCpy $0 "$INSTDIR\resources"
  System::Call 'kernel32::GetFileAttributesW(w r0) i .r0'
  ${If} $0 != -1
    IntOp $1 $0 & 0x400
    ${If} $1 != 0
      Goto done_check
    ${EndIf}
  ${EndIf}
  StrCpy $0 "$INSTDIR\.gb-upgrade-backup"
  System::Call 'kernel32::GetFileAttributesW(w r0) i .r0'
  ${If} $0 != -1
    IntOp $1 $0 & 0x400
    ${If} $1 != 0
      Goto done_check
    ${EndIf}
  ${EndIf}

  ; 2) Existing authentic GravityBox install or interrupted-upgrade payload backup -> safe
  ; Never trust a lone text marker (.gb-install-manifest.txt or recovery-required.txt) alone.
  ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
  ${AndIf} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
    StrCpy $2 "1"
    Goto done_check
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\.gb-upgrade-backup\${APP_EXE}"
  ${OrIf} ${FileExists} "$INSTDIR\.gb-upgrade-backup\resources\core\dist\main.js"
    StrCpy $2 "1"
    Goto done_check
  ${EndIf}

  ; 3) Existing directory with no GravityBox payload sentinel -> allow ONLY if enumeration succeeds AND empty
  ClearErrors
  FindFirst $0 $1 "$INSTDIR\*.*"
  ${If} ${Errors}
    ; Fail-closed if directory cannot be enumerated (e.g. access denied)
    StrCpy $2 "0"
    Goto done_check
  ${EndIf}
  StrCpy $2 "1"
  loop_entries:
    ${If} $1 != ""
    ${AndIf} $1 != "."
    ${AndIf} $1 != ".."
      StrCpy $2 "0"
      Goto close_find
    ${EndIf}
    ClearErrors
    FindNext $0 $1
    ${IfNot} ${Errors}
      Goto loop_entries
    ${EndIf}
  close_find:
  FindClose $0

  done_check:
  ; Stack top-to-bottom: [saved $2, saved $1, saved $0]
  Exch $2
  Exch
  Pop $1
  Exch
  Pop $0
FunctionEnd

Function VerifyInstallDirOnLeave
  Call IsSafeGravityBoxInstallDir
  Pop $0
  ${If} $0 != "1"
    MessageBox MB_OK|MB_ICONSTOP "$(ERR_InvalidInstallDir)" /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

!macro EnsureSafeInstallDir
  Call IsSafeGravityBoxInstallDir
  Pop $0
  ${If} $0 != "1"
    MessageBox MB_OK|MB_ICONSTOP "$(ERR_InvalidInstallDir)" /SD IDOK
    Abort
  ${EndIf}
!macroend

!macro WriteSilentUpdateResult STATUS
  ${If} $GB_AUTO_LAUNCH == "1"
    CreateDirectory "$APPDATA\${APP_NAME}"
    ClearErrors
    FileOpen $0 "$APPDATA\${APP_NAME}\update-last-result.json" w
    ${IfNot} ${Errors}
      FileWrite $0 '{"status":"${STATUS}","targetVersion":"${APP_VERSION}"}$\r$\n'
      FileClose $0
    ${EndIf}
  ${EndIf}
!macroend

!macro GB_DEFINE_LOCK_HELPERS UN
Function ${UN}BuildNormalizedInstDir
  Exch $0
  Push $1
  ; Canonicalize Windows path and strip any trailing backslash (register-passed to avoid FFI quote injection)
  System::Call 'kernel32::GetFullPathNameW(w r0, i 1024, t .r0, p 0)'
  ${Do}
    StrLen $1 "$0"
    ${If} $1 <= 3
      ${ExitDo}
    ${EndIf}
    StrCpy $1 "$0" 1 -1
    ${If} $1 == "\"
    ${OrIf} $1 == "/"
      StrCpy $0 "$0" -1
    ${Else}
      ${ExitDo}
    ${EndIf}
  ${Loop}
  System::Call 'user32::CharUpperW(t r0r0)'
  Pop $1
  Exch $0
FunctionEnd

Function ${UN}BuildDirMutexName
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5

  Push "$0"
  Call ${UN}BuildNormalizedInstDir
  Pop $0

  StrCpy $2 ""
  StrLen $3 "$0"
  StrCpy $4 "0"
  ${DoWhile} $4 < $3
    StrCpy $5 "$0" 1 $4
    ${If} $5 == "\"
    ${OrIf} $5 == "/"
    ${OrIf} $5 == ":"
    ${OrIf} $5 == " "
      StrCpy $5 "_"
    ${EndIf}
    StrCpy $2 "$2$5"
    IntOp $4 $4 + 1
  ${Loop}
  StrLen $3 "$2"
  ${If} $3 > 180
    StrCpy $2 "$2" 180 -180
  ${EndIf}
  StrCpy $0 "Local\GravityBox-InstallLock-$3-$2"

  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function ${UN}AcquireInstallDirLock
  ${If} $GB_MUTEX_HANDLE != ""
  ${AndIf} $GB_MUTEX_HANDLE != "0"
    Return
  ${EndIf}
  Push $0
  Push $1
  Push $2
  Push "$INSTDIR"
  Call ${UN}BuildDirMutexName
  Pop $2
  System::Call 'kernel32::CreateMutexW(p 0, i 1, w r2) p .r0 ?e'
  Pop $1
  ${If} $0 == 0
    StrCpy $GB_MUTEX_HANDLE "0"
    Pop $2
    Pop $1
    Pop $0
    MessageBox MB_OK|MB_ICONSTOP "$(ERR_InstallerBusy)" /SD IDOK
    Abort
  ${EndIf}
  ${If} $1 == 183 ; ERROR_ALREADY_EXISTS
    System::Call 'kernel32::CloseHandle(p r0)'
    StrCpy $GB_MUTEX_HANDLE "0"
    Pop $2
    Pop $1
    Pop $0
    !if "${UN}" == ""
      !insertmacro WriteSilentUpdateResult "locked"
    !endif
    MessageBox MB_OK|MB_ICONSTOP "$(ERR_InstallerBusy)" /SD IDOK
    Abort
  ${EndIf}
  StrCpy $GB_MUTEX_HANDLE "$0"
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function ${UN}ReleaseInstallDirLock
  ${If} $GB_MUTEX_HANDLE != ""
  ${AndIf} $GB_MUTEX_HANDLE != "0"
    System::Call 'kernel32::ReleaseMutex(p $GB_MUTEX_HANDLE)'
    System::Call 'kernel32::CloseHandle(p $GB_MUTEX_HANDLE)'
    StrCpy $GB_MUTEX_HANDLE "0"
  ${EndIf}
FunctionEnd
!macroend

!insertmacro GB_DEFINE_LOCK_HELPERS ""
!insertmacro GB_DEFINE_LOCK_HELPERS "un."

!macro WriteInstallManifest
  ClearErrors
  FileOpen $0 "$INSTDIR\.gb-install-manifest.txt" w
  ${IfNot} ${Errors}
    FileWrite $0 "product=GravityBox$\r$\n"
    FileWrite $0 "version=${APP_VERSION}$\r$\n"
    FileWrite $0 "arch=${APP_ARCH}$\r$\n"
    FileWrite $0 "installDir=$INSTDIR$\r$\n"
    FileClose $0
  ${EndIf}
!macroend

Function ReadInstalledVersionFromDirOrReg
  Exch $0 ; out version
  Push $1
  Push $2
  Push $3
  StrCpy $0 ""

  ${If} ${FileExists} "$INSTDIR\.gb-install-manifest.txt"
    ClearErrors
    FileOpen $1 "$INSTDIR\.gb-install-manifest.txt" r
    ${IfNot} ${Errors}
      ${Do}
        ClearErrors
        FileRead $1 $2
        ${If} ${Errors}
          ${ExitDo}
        ${EndIf}
        StrCpy $3 "$2" 8 0
        ${If} $3 == "version="
          StrCpy $0 "$2" "" 8
          ; Trim trailing CR/LF
          ${Do}
            StrLen $3 "$0"
            ${If} $3 <= 0
              ${ExitDo}
            ${EndIf}
            StrCpy $3 "$0" 1 -1
            ${If} $3 == "$\r"
            ${OrIf} $3 == "$\n"
            ${OrIf} $3 == " "
              StrCpy $0 "$0" -1
            ${Else}
              ${ExitDo}
            ${EndIf}
          ${Loop}
          ${ExitDo}
        ${EndIf}
      ${Loop}
      FileClose $1
    ${EndIf}
  ${EndIf}

  ${If} $0 == ""
  ${AndIf} $GB_SMOKE_ISOLATED != "1"
    ClearErrors
    ReadRegStr $1 HKCU "${REG_APP_KEY}" "InstallDir"
    ${IfNot} ${Errors}
    ${AndIf} $1 != ""
      Push "$1"
      Call BuildNormalizedInstDir
      Pop $1
      Push "$INSTDIR"
      Call BuildNormalizedInstDir
      Pop $2
      ${If} $1 == $2
        ReadRegStr $0 HKCU "${REG_APP_KEY}" "Version"
      ${EndIf}
    ${EndIf}
  ${EndIf}

  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function EnsureNotDowngrade
  ${If} $GB_ALLOW_DOWNGRADE == "1"
    Return
  ${EndIf}
  ${IfNot} ${FileExists} "$INSTDIR\${APP_EXE}"
    Return
  ${EndIf}
  Push $0
  Push $1
  Push ""
  Call ReadInstalledVersionFromDirOrReg
  Pop $0
  ${If} $0 != ""
    ${VersionCompare} "$0" "${APP_VERSION}" $1
    ${If} $1 == 1
      Pop $1
      Pop $0
      !insertmacro WriteSilentUpdateResult "downgrade_blocked"
      Call ReleaseInstallDirLock
      MessageBox MB_OK|MB_ICONSTOP "$(ERR_DowngradeBlocked)" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
FunctionEnd

Function .onInit
  StrCpy $GB_AUTO_LAUNCH "0"
  StrCpy $GB_WAIT_UNLOCK "0"
  StrCpy $GB_MUTEX_HANDLE "0"
  StrCpy $GB_STAGE_DIR ""
  StrCpy $GB_SMOKE_ISOLATED "0"
  StrCpy $GB_ALLOW_DOWNGRADE "0"
  StrCpy $GB_UNINSTALL_OWNED_REG "0"
  ${IfNot} ${RunningX64}
!ifdef IsNativeARM64
    ${IfNot} ${IsNativeARM64}
      MessageBox MB_OK|MB_ICONSTOP "$(ERR_RequireX64)" /SD IDOK
      Abort
    ${EndIf}
!else
    MessageBox MB_OK|MB_ICONSTOP "$(ERR_RequireX64)" /SD IDOK
    Abort
!endif
  ${EndIf}

  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/ALLOW_DOWNGRADE" $R1
  ${IfNot} ${Errors}
    StrCpy $GB_ALLOW_DOWNGRADE "1"
  ${EndIf}

  ; 静默应用内升级与自动化冒烟参数：仅在 /S 静默模式下生效；/LAUNCH 仅允许执行固定字面量 "$INSTDIR\${APP_EXE}" --post-update。
  ${If} ${Silent}
    ClearErrors
    ${GetOptions} $R0 "/LAUNCH" $R1
    ${IfNot} ${Errors}
      StrCpy $GB_AUTO_LAUNCH "1"
    ${EndIf}
    ClearErrors
    ${GetOptions} $R0 "/WAITPID=" $R1
    ${IfNot} ${Errors}
      ${If} $R1 != ""
        StrCpy $GB_WAIT_UNLOCK "1"
      ${EndIf}
    ${EndIf}
    ClearErrors
    ${GetOptions} $R0 "/SMOKE_ISOLATED" $R1
    ${IfNot} ${Errors}
      StrCpy $GB_SMOKE_ISOLATED "1"
    ${EndIf}
  ${EndIf}
FunctionEnd

Function .onInstSuccess
  Call ReleaseInstallDirLock
FunctionEnd

Function .onInstFailed
  Call ReleaseInstallDirLock
FunctionEnd

Function un.onInit
  StrCpy $GB_MUTEX_HANDLE "0"
  StrCpy $GB_SMOKE_ISOLATED "0"
  StrCpy $GB_UNINSTALL_OWNED_REG "0"
  ${If} ${Silent}
    ; Detect /SMOKE_ISOLATED from $CMDLINE case-insensitively without extra macro prerequisites
    Push $0
    Push $1
    Push $2
    StrCpy $0 "$CMDLINE"
    StrLen $1 "$0"
    StrCpy $2 "0"
    ${DoWhile} $2 < $1
      StrCpy $R0 "$0" 15 $2
      ${If} $R0 == "/SMOKE_ISOLATED"
        StrCpy $GB_SMOKE_ISOLATED "1"
        ${ExitDo}
      ${EndIf}
      IntOp $2 $2 + 1
    ${Loop}
    Pop $2
    Pop $1
    Pop $0
  ${EndIf}
FunctionEnd

Function un.onUninstSuccess
  Call un.ReleaseInstallDirLock
FunctionEnd

Function un.onUninstFailed
  Call un.ReleaseInstallDirLock
FunctionEnd

VIProductVersion "${APP_VI_VERSION}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "ProductName" "${APP_NAME}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "FileDescription" "${APP_NAME} for Windows Setup"
VIAddVersionKey /LANG=${LANG_ENGLISH} "FileVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "CompanyName" "${APP_PUBLISHER}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "LegalCopyright" "MIT License"

!macro RelaunchAppIfAutoLaunch
  ${If} $GB_AUTO_LAUNCH == "1"
  ${AndIf} ${FileExists} "$INSTDIR\${APP_EXE}"
  ${AndIf} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
    Exec '"$INSTDIR\${APP_EXE}" --post-update'
  ${EndIf}
!macroend

!macro WaitForAppUnlockIfSilent
  ${If} $GB_WAIT_UNLOCK == "1"
    StrCpy $R5 "0"
    ${DoWhile} $R5 < 60
      StrCpy $R6 "0"
      ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
        ClearErrors
        FileOpen $0 "$INSTDIR\${APP_EXE}" a
        ${If} ${Errors}
          StrCpy $R6 "1"
        ${Else}
          FileClose $0
        ${EndIf}
      ${EndIf}
      ${If} $R6 == "0"
      ${AndIf} ${FileExists} "$INSTDIR\resources\runtime\node.exe"
        ClearErrors
        FileOpen $0 "$INSTDIR\resources\runtime\node.exe" a
        ${If} ${Errors}
          StrCpy $R6 "1"
        ${Else}
          FileClose $0
        ${EndIf}
      ${EndIf}
      ${If} $R6 == "0"
      ${AndIf} ${FileExists} "$INSTDIR\resources\gravitybox-win-helper.exe"
        ClearErrors
        FileOpen $0 "$INSTDIR\resources\gravitybox-win-helper.exe" a
        ${If} ${Errors}
          StrCpy $R6 "1"
        ${Else}
          FileClose $0
        ${EndIf}
      ${EndIf}
      ${If} $R6 == "0"
        ${ExitDo}
      ${EndIf}
      Sleep 250
      IntOp $R5 $R5 + 1
    ${Loop}
  ${EndIf}
!macroend

!macro EnsureAppNotLockedFor UN
  ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
    ClearErrors
    FileOpen $0 "$INSTDIR\${APP_EXE}" a
    ${If} ${Errors}
      !if "${UN}" == ""
        !insertmacro WriteSilentUpdateResult "locked"
        !insertmacro RelaunchAppIfAutoLaunch
      !endif
      Call ${UN}ReleaseInstallDirLock
      MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
      Abort
    ${EndIf}
    FileClose $0
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\resources\runtime\node.exe"
    ClearErrors
    FileOpen $0 "$INSTDIR\resources\runtime\node.exe" a
    ${If} ${Errors}
      !if "${UN}" == ""
        !insertmacro WriteSilentUpdateResult "locked"
        !insertmacro RelaunchAppIfAutoLaunch
      !endif
      Call ${UN}ReleaseInstallDirLock
      MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
      Abort
    ${EndIf}
    FileClose $0
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\resources\gravitybox-win-helper.exe"
    ClearErrors
    FileOpen $0 "$INSTDIR\resources\gravitybox-win-helper.exe" a
    ${If} ${Errors}
      !if "${UN}" == ""
        !insertmacro WriteSilentUpdateResult "locked"
        !insertmacro RelaunchAppIfAutoLaunch
      !endif
      Call ${UN}ReleaseInstallDirLock
      MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
      Abort
    ${EndIf}
    FileClose $0
  ${EndIf}
!macroend

!macro EnsureAppNotLocked
  !insertmacro EnsureAppNotLockedFor ""
!macroend

!macro WriteBackupRecoveryMarker
  ${If} ${FileExists} "$INSTDIR\.gb-upgrade-backup\*.*"
    ClearErrors
    FileOpen $0 "$INSTDIR\.gb-upgrade-backup\recovery-required.txt" w
    ${IfNot} ${Errors}
      FileWrite $0 "GravityBox upgrade rollback did not complete cleanly.$\r$\n"
      FileWrite $0 "Your previous installation files have been preserved in this directory (.gb-upgrade-backup).$\r$\n"
      FileWrite $0 "Close GravityBox and any antivirus or file locks, then re-run the installer or restore files manually.$\r$\n"
      FileClose $0
    ${EndIf}
  ${EndIf}
!macroend

Section "$(SEC_CoreTitle)" SecCore
  SectionIn RO

  ; P0-01: Pre-check target directory safety BEFORE acquiring directory mutex lock
  Call IsSafeGravityBoxInstallDir
  Pop $0
  ${If} $0 != "1"
    MessageBox MB_OK|MB_ICONSTOP "$(ERR_InvalidInstallDir)" /SD IDOK
    Abort
  ${EndIf}

  ; B05-05: Serialize concurrent installers/uninstallers targeting the same normalized install directory
  Call AcquireInstallDirLock

  ; Re-verify target directory safety under mutex lock against TOCTOU
  Call IsSafeGravityBoxInstallDir
  Pop $0
  ${If} $0 != "1"
    Call ReleaseInstallDirLock
    MessageBox MB_OK|MB_ICONSTOP "$(ERR_InvalidInstallDir)" /SD IDOK
    Abort
  ${EndIf}

  ; B05-12: Prevent unintended version downgrade unless /ALLOW_DOWNGRADE is explicitly specified
  Call EnsureNotDowngrade

  ; Silent in-app upgrade: wait up to 15s for the exiting GravityBox/Node processes to release file locks
  !insertmacro WaitForAppUnlockIfSilent

  ; Block overwrite while GravityBox or its bundled Node backend is still running
  !insertmacro EnsureAppNotLocked

  ; B05-05: Use a per-PID staging directory so no concurrent installer shares or clears another process's stage
  System::Call 'kernel32::GetCurrentProcessId() i .r0'
  StrCpy $GB_STAGE_DIR "$INSTDIR\.gb-upgrade-stage-$0"
  RMDir /r "$GB_STAGE_DIR"

  ClearErrors
  CreateDirectory "$GB_STAGE_DIR"
  SetOutPath "$GB_STAGE_DIR"
  File /r "${STAGE_DIR}\*"
  SetOutPath "$INSTDIR"
  ${If} ${Errors}
    RMDir /r "$GB_STAGE_DIR"
    !insertmacro WriteSilentUpdateResult "rolled_back"
    !insertmacro RelaunchAppIfAutoLaunch
    Call ReleaseInstallDirLock
    Abort
  ${EndIf}

  ${IfNot} ${FileExists} "$GB_STAGE_DIR\${APP_EXE}"
  ${OrIfNot} ${FileExists} "$GB_STAGE_DIR\resources\core\dist\main.js"
  ${OrIfNot} ${FileExists} "$GB_STAGE_DIR\resources\runtime\node.exe"
  ${OrIfNot} ${FileExists} "$GB_STAGE_DIR\resources\gravitybox-win-helper.exe"
    RMDir /r "$GB_STAGE_DIR"
    !insertmacro WriteSilentUpdateResult "rolled_back"
    !insertmacro RelaunchAppIfAutoLaunch
    Call ReleaseInstallDirLock
    Abort
  ${EndIf}

  ; $R1 = backup has resources, $R2 = backup has APP_EXE, $R3 = OldBackupPreserved (10-01)
  StrCpy $R1 "0"
  StrCpy $R2 "0"
  StrCpy $R3 "0"

  ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
  ${AndIf} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
  ${AndIfNot} ${FileExists} "$INSTDIR\.gb-upgrade-backup\recovery-required.txt"
    ; Existing installation is intact and no failed rollback marker is pending; any leftover backup is safe to replace.
    ${If} ${FileExists} "$INSTDIR\.gb-upgrade-backup\*.*"
      RMDir /r "$INSTDIR\.gb-upgrade-backup"
      ${If} ${FileExists} "$INSTDIR\.gb-upgrade-backup\*.*"
        RMDir /r "$GB_STAGE_DIR"
        !insertmacro WriteSilentUpdateResult "locked"
        !insertmacro RelaunchAppIfAutoLaunch
        Call ReleaseInstallDirLock
        MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
        Abort
      ${EndIf}
    ${EndIf}

    CreateDirectory "$INSTDIR\.gb-upgrade-backup"
    ClearErrors
    Rename "$INSTDIR\resources" "$INSTDIR\.gb-upgrade-backup\resources"
    ${If} ${Errors}
      RMDir /r "$GB_STAGE_DIR"
      RMDir /r "$INSTDIR\.gb-upgrade-backup"
      !insertmacro WriteSilentUpdateResult "locked"
      !insertmacro RelaunchAppIfAutoLaunch
      Call ReleaseInstallDirLock
      MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
      Abort
    ${EndIf}
    StrCpy $R1 "1"

    ClearErrors
    Rename "$INSTDIR\${APP_EXE}" "$INSTDIR\.gb-upgrade-backup\${APP_EXE}"
    ${If} ${Errors}
      ; Rollback branch 1: restore resources and verify zero errors before removing backup.
      StrCpy $R4 "0"
      ${If} ${FileExists} "$INSTDIR\resources\*.*"
        ${If} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
        ${OrIf} ${FileExists} "$INSTDIR\resources\gravitybox-win-helper.exe"
          RMDir /r "$INSTDIR\resources"
        ${Else}
          StrCpy $R4 "1"
        ${EndIf}
      ${EndIf}
      ${If} ${FileExists} "$INSTDIR\resources\*.*"
        StrCpy $R4 "1"
      ${Else}
        ClearErrors
        Rename "$INSTDIR\.gb-upgrade-backup\resources" "$INSTDIR\resources"
        ${If} ${Errors}
          StrCpy $R4 "1"
        ${EndIf}
      ${EndIf}
      RMDir /r "$GB_STAGE_DIR"
      ${If} $R4 == "0"
      ${AndIf} ${FileExists} "$INSTDIR\${APP_EXE}"
      ${AndIf} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
        RMDir /r "$INSTDIR\.gb-upgrade-backup"
        !insertmacro WriteSilentUpdateResult "rolled_back"
        !insertmacro RelaunchAppIfAutoLaunch
        Call ReleaseInstallDirLock
        MessageBox MB_OK|MB_ICONSTOP "$(ERR_UpgradeRolledBack)" /SD IDOK
        Abort "$(ERR_UpgradeRolledBack)"
      ${Else}
        !insertmacro WriteBackupRecoveryMarker
        !insertmacro WriteSilentUpdateResult "rollback_failed"
        Call ReleaseInstallDirLock
        MessageBox MB_OK|MB_ICONSTOP "$(ERR_UpgradeRollbackFailed)" /SD IDOK
        Abort "$(ERR_UpgradeRollbackFailed)"
      ${EndIf}
    ${EndIf}
    StrCpy $R2 "1"
  ${Else}
    ${If} ${FileExists} "$INSTDIR\.gb-upgrade-backup\${APP_EXE}"
    ${OrIf} ${FileExists} "$INSTDIR\.gb-upgrade-backup\resources\*.*"
      ; 10-01: Current target is incomplete while a previous .gb-upgrade-backup exists.
      ; Preserve the old backup untouched until the new payload is fully committed.
      ; P0-1: If an earlier upgrade aborted between moving `resources` and `${APP_EXE}`,
      ; rescue any missing component from `$INSTDIR` into `.gb-upgrade-backup` instead of deleting it.
      StrCpy $R3 "1"
      ${If} ${FileExists} "$INSTDIR\.gb-upgrade-backup\resources\core\dist\main.js"
        StrCpy $R1 "1"
      ${EndIf}
      ${If} ${FileExists} "$INSTDIR\.gb-upgrade-backup\${APP_EXE}"
        StrCpy $R2 "1"
      ${EndIf}
      ${If} ${FileExists} "$INSTDIR\resources\*.*"
        ${If} $R1 == "0"
        ${AndIf} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
          ${If} ${FileExists} "$INSTDIR\.gb-upgrade-backup\resources\*.*"
            RMDir /r "$INSTDIR\.gb-upgrade-backup\resources"
          ${EndIf}
          ClearErrors
          Rename "$INSTDIR\resources" "$INSTDIR\.gb-upgrade-backup\resources"
          ${If} ${Errors}
            RMDir /r "$GB_STAGE_DIR"
            Call ReleaseInstallDirLock
            MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
            Abort
          ${EndIf}
          StrCpy $R1 "1"
        ${ElseIf} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
        ${OrIf} ${FileExists} "$INSTDIR\resources\gravitybox-win-helper.exe"
          ; P0-01: Only remove leftover $INSTDIR\resources when verified as a GravityBox subtree itself.
          RMDir /r "$INSTDIR\resources"
          ${If} ${FileExists} "$INSTDIR\resources\*.*"
            RMDir /r "$GB_STAGE_DIR"
            Call ReleaseInstallDirLock
            MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
            Abort
          ${EndIf}
        ${Else}
          RMDir /r "$GB_STAGE_DIR"
          Call ReleaseInstallDirLock
          MessageBox MB_OK|MB_ICONSTOP "$(ERR_InvalidInstallDir)" /SD IDOK
          Abort
        ${EndIf}
      ${EndIf}
      ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
        ${If} $R2 == "0"
          ClearErrors
          Rename "$INSTDIR\${APP_EXE}" "$INSTDIR\.gb-upgrade-backup\${APP_EXE}"
          ${If} ${Errors}
            RMDir /r "$GB_STAGE_DIR"
            Call ReleaseInstallDirLock
            MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
            Abort
          ${EndIf}
          StrCpy $R2 "1"
        ${Else}
          Delete "$INSTDIR\${APP_EXE}"
        ${EndIf}
      ${EndIf}
    ${Else}
      ; Current directory is incomplete (or has recovery-required.txt) with no usable old backup payload:
      ; P0-01 defense-in-depth: require GravityBox payload sentinels directly inside $INSTDIR\resources
      ; before ever removing it (never authorize deletion solely from a top-level manifest/marker file).
      ${If} ${FileExists} "$INSTDIR\resources\*.*"
        ${If} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
        ${OrIf} ${FileExists} "$INSTDIR\resources\gravitybox-win-helper.exe"
          RMDir /r "$INSTDIR\resources"
          ${If} ${FileExists} "$INSTDIR\resources\*.*"
            RMDir /r "$GB_STAGE_DIR"
            Call ReleaseInstallDirLock
            MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
            Abort
          ${EndIf}
        ${Else}
          RMDir /r "$GB_STAGE_DIR"
          Call ReleaseInstallDirLock
          MessageBox MB_OK|MB_ICONSTOP "$(ERR_InvalidInstallDir)" /SD IDOK
          Abort
        ${EndIf}
      ${EndIf}
      ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
        Delete "$INSTDIR\${APP_EXE}"
        ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
          RMDir /r "$GB_STAGE_DIR"
          Call ReleaseInstallDirLock
          MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
          Abort
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ClearErrors
  Rename "$GB_STAGE_DIR\resources" "$INSTDIR\resources"
  ${If} ${Errors}
    ; Rollback branch 2: restore backup files with strict error checking; preserve backup on any failure.
    ${If} $R1 == "1"
    ${OrIf} $R2 == "1"
    ${OrIf} $R3 == "1"
      ; Rollback branch 2: restore resources first; only restore APP_EXE after resources succeed (avoid mixed state).
      StrCpy $R4 "0"
      ${If} $R1 == "1"
        ${If} ${FileExists} "$INSTDIR\resources\*.*"
          ${If} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
          ${OrIf} ${FileExists} "$INSTDIR\resources\gravitybox-win-helper.exe"
            RMDir /r "$INSTDIR\resources"
          ${Else}
            StrCpy $R4 "1"
          ${EndIf}
        ${EndIf}
        ${If} ${FileExists} "$INSTDIR\resources\*.*"
          StrCpy $R4 "1"
        ${Else}
          ClearErrors
          Rename "$INSTDIR\.gb-upgrade-backup\resources" "$INSTDIR\resources"
          ${If} ${Errors}
            StrCpy $R4 "1"
          ${EndIf}
        ${EndIf}
      ${EndIf}
      ${If} $R4 == "0"
      ${AndIf} $R2 == "1"
        ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
          Delete "$INSTDIR\${APP_EXE}"
        ${EndIf}
        ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
          StrCpy $R4 "1"
        ${Else}
          ClearErrors
          Rename "$INSTDIR\.gb-upgrade-backup\${APP_EXE}" "$INSTDIR\${APP_EXE}"
          ${If} ${Errors}
            StrCpy $R4 "1"
          ${EndIf}
        ${EndIf}
      ${EndIf}
      RMDir /r "$GB_STAGE_DIR"
      ${If} $R4 == "0"
      ${AndIf} ${FileExists} "$INSTDIR\${APP_EXE}"
      ${AndIf} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
        RMDir /r "$INSTDIR\.gb-upgrade-backup"
        !insertmacro WriteSilentUpdateResult "rolled_back"
        !insertmacro RelaunchAppIfAutoLaunch
        Call ReleaseInstallDirLock
        MessageBox MB_OK|MB_ICONSTOP "$(ERR_UpgradeRolledBack)" /SD IDOK
        Abort "$(ERR_UpgradeRolledBack)"
      ${Else}
        !insertmacro WriteBackupRecoveryMarker
        !insertmacro WriteSilentUpdateResult "rollback_failed"
        Call ReleaseInstallDirLock
        MessageBox MB_OK|MB_ICONSTOP "$(ERR_UpgradeRollbackFailed)" /SD IDOK
        Abort "$(ERR_UpgradeRollbackFailed)"
      ${EndIf}
    ${Else}
      RMDir /r "$GB_STAGE_DIR"
      Call ReleaseInstallDirLock
      MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}

  ClearErrors
  Rename "$GB_STAGE_DIR\${APP_EXE}" "$INSTDIR\${APP_EXE}"
  ${If} ${Errors}
    ; Rollback branch 3: clean newly staged resources and verify directory is gone before rolling back.
    RMDir /r "$INSTDIR\resources"
    ${If} $R1 == "1"
    ${OrIf} $R2 == "1"
    ${OrIf} $R3 == "1"
      ; Rollback branch 3: restore resources first; keep APP_EXE in backup if resources cannot be cleaned/restored.
      StrCpy $R4 "0"
      ${If} ${FileExists} "$INSTDIR\resources\*.*"
        StrCpy $R4 "1"
      ${EndIf}
      ${If} $R4 == "0"
      ${AndIf} $R1 == "1"
        ClearErrors
        Rename "$INSTDIR\.gb-upgrade-backup\resources" "$INSTDIR\resources"
        ${If} ${Errors}
          StrCpy $R4 "1"
        ${EndIf}
      ${EndIf}
      ${If} $R4 == "0"
      ${AndIf} $R2 == "1"
        ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
          Delete "$INSTDIR\${APP_EXE}"
        ${EndIf}
        ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
          StrCpy $R4 "1"
        ${Else}
          ClearErrors
          Rename "$INSTDIR\.gb-upgrade-backup\${APP_EXE}" "$INSTDIR\${APP_EXE}"
          ${If} ${Errors}
            StrCpy $R4 "1"
          ${EndIf}
        ${EndIf}
      ${EndIf}
      RMDir /r "$GB_STAGE_DIR"
      ${If} $R4 == "0"
      ${AndIf} ${FileExists} "$INSTDIR\${APP_EXE}"
      ${AndIf} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
        RMDir /r "$INSTDIR\.gb-upgrade-backup"
        !insertmacro WriteSilentUpdateResult "rolled_back"
        !insertmacro RelaunchAppIfAutoLaunch
        Call ReleaseInstallDirLock
        MessageBox MB_OK|MB_ICONSTOP "$(ERR_UpgradeRolledBack)" /SD IDOK
        Abort "$(ERR_UpgradeRolledBack)"
      ${Else}
        !insertmacro WriteBackupRecoveryMarker
        !insertmacro WriteSilentUpdateResult "rollback_failed"
        Call ReleaseInstallDirLock
        MessageBox MB_OK|MB_ICONSTOP "$(ERR_UpgradeRollbackFailed)" /SD IDOK
        Abort "$(ERR_UpgradeRollbackFailed)"
      ${EndIf}
    ${Else}
      RMDir /r "$GB_STAGE_DIR"
      Call ReleaseInstallDirLock
      MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}

  ; Move top-level license files from stage (overwrite existing) before cleaning up staging dir.
  ${If} ${FileExists} "$GB_STAGE_DIR\LICENSE"
    Delete "$INSTDIR\LICENSE"
    Rename "$GB_STAGE_DIR\LICENSE" "$INSTDIR\LICENSE"
  ${EndIf}
  ${If} ${FileExists} "$GB_STAGE_DIR\THIRD_PARTY_NOTICES.md"
    Delete "$INSTDIR\THIRD_PARTY_NOTICES.md"
    Rename "$GB_STAGE_DIR\THIRD_PARTY_NOTICES.md" "$INSTDIR\THIRD_PARTY_NOTICES.md"
  ${EndIf}
  RMDir /r "$GB_STAGE_DIR"

  !insertmacro WriteInstallManifest
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ${If} $GB_SMOKE_ISOLATED == "1"
    ; B05-10: Keep smoke installs strictly isolated from the live user's HKCU installation/autostart/shortcuts
    WriteRegStr HKCU "${REG_SMOKE_APP_KEY}" "InstallDir" "$INSTDIR"
    WriteRegStr HKCU "${REG_SMOKE_APP_KEY}" "Version" "${APP_VERSION}"
  ${Else}
    WriteRegStr HKCU "${REG_APP_KEY}" "InstallDir" "$INSTDIR"
    WriteRegStr HKCU "${REG_APP_KEY}" "Version" "${APP_VERSION}"

    WriteRegStr HKCU "${REG_UNINSTALL_KEY}" "DisplayName" "${APP_NAME}"
    WriteRegStr HKCU "${REG_UNINSTALL_KEY}" "DisplayVersion" "${APP_VERSION}"
    WriteRegStr HKCU "${REG_UNINSTALL_KEY}" "Publisher" "${APP_PUBLISHER}"
    WriteRegStr HKCU "${REG_UNINSTALL_KEY}" "URLInfoAbout" "${APP_URL}"
    WriteRegStr HKCU "${REG_UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE},0"
    WriteRegStr HKCU "${REG_UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${REG_UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
    WriteRegStr HKCU "${REG_UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
    WriteRegDWORD HKCU "${REG_UNINSTALL_KEY}" "NoModify" 1
    WriteRegDWORD HKCU "${REG_UNINSTALL_KEY}" "NoRepair" 1

    ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
    IntFmt $0 "0x%08X" $0
    WriteRegDWORD HKCU "${REG_UNINSTALL_KEY}" "EstimatedSize" "$0"
  ${EndIf}

  ${If} $GB_AUTO_LAUNCH == "1"
    ; B05-06: Defer removing .gb-upgrade-backup until the new version's backend IPC handshake succeeds.
    ${If} ${FileExists} "$INSTDIR\.gb-upgrade-backup\*.*"
      ClearErrors
      FileOpen $0 "$INSTDIR\.gb-upgrade-backup\pending-commit.json" w
      ${IfNot} ${Errors}
        FileWrite $0 '{"status":"pending_handshake","targetVersion":"${APP_VERSION}"}$\r$\n'
        FileClose $0
      ${EndIf}
    ${EndIf}
    !insertmacro WriteSilentUpdateResult "staged_relaunch"
    Call ReleaseInstallDirLock
    ClearErrors
    ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
    ${AndIf} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
      Exec '"$INSTDIR\${APP_EXE}" --post-update'
    ${Else}
      SetErrors
    ${EndIf}
    ${If} ${Errors}
      ; Launch of new version failed immediately: roll back .gb-upgrade-backup right away
      Call AcquireInstallDirLock
      StrCpy $R4 "0"
      ${If} ${FileExists} "$INSTDIR\.gb-upgrade-backup\resources\core\dist\main.js"
        RMDir /r "$INSTDIR\resources"
        ${If} ${FileExists} "$INSTDIR\resources\*.*"
          StrCpy $R4 "1"
        ${Else}
          ClearErrors
          Rename "$INSTDIR\.gb-upgrade-backup\resources" "$INSTDIR\resources"
          ${If} ${Errors}
            StrCpy $R4 "1"
          ${EndIf}
        ${EndIf}
      ${Else}
        StrCpy $R4 "1"
      ${EndIf}
      ${If} $R4 == "0"
      ${AndIf} ${FileExists} "$INSTDIR\.gb-upgrade-backup\${APP_EXE}"
        Delete "$INSTDIR\${APP_EXE}"
        ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
          StrCpy $R4 "1"
        ${Else}
          ClearErrors
          Rename "$INSTDIR\.gb-upgrade-backup\${APP_EXE}" "$INSTDIR\${APP_EXE}"
          ${If} ${Errors}
            StrCpy $R4 "1"
          ${EndIf}
        ${EndIf}
      ${EndIf}
      ${If} $R4 == "0"
      ${AndIf} ${FileExists} "$INSTDIR\${APP_EXE}"
      ${AndIf} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
        RMDir /r "$INSTDIR\.gb-upgrade-backup"
        !insertmacro WriteSilentUpdateResult "rolled_back"
        !insertmacro RelaunchAppIfAutoLaunch
        Call ReleaseInstallDirLock
        MessageBox MB_OK|MB_ICONSTOP "$(ERR_UpgradeRolledBack)" /SD IDOK
        Abort "$(ERR_UpgradeRolledBack)"
      ${Else}
        !insertmacro WriteBackupRecoveryMarker
        !insertmacro WriteSilentUpdateResult "rollback_failed"
        Call ReleaseInstallDirLock
        MessageBox MB_OK|MB_ICONSTOP "$(ERR_UpgradeRollbackFailed)" /SD IDOK
        Abort "$(ERR_UpgradeRollbackFailed)"
      ${EndIf}
    ${EndIf}
  ${Else}
    RMDir /r "$INSTDIR\.gb-upgrade-backup"
    !insertmacro WriteSilentUpdateResult "ok"
    Call ReleaseInstallDirLock
  ${EndIf}
SectionEnd

Section "$(SEC_StartMenuTitle)" SecStartMenu
  ${If} $GB_SMOKE_ISOLATED != "1"
    CreateDirectory "$SMPROGRAMS\${APP_NAME}"
    CreateShortcut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
    CreateShortcut "$SMPROGRAMS\${APP_NAME}\Uninstall ${APP_NAME}.lnk" "$INSTDIR\Uninstall.exe" "" "$INSTDIR\Uninstall.exe" 0
  ${EndIf}
SectionEnd

Section /o "$(SEC_DesktopTitle)" SecDesktop
  ${If} $GB_SMOKE_ISOLATED != "1"
    CreateShortcut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  ${EndIf}
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SecCore} $(DESC_SecCore)
  !insertmacro MUI_DESCRIPTION_TEXT ${SecStartMenu} $(DESC_SecStartMenu)
  !insertmacro MUI_DESCRIPTION_TEXT ${SecDesktop} $(DESC_SecDesktop)
!insertmacro MUI_FUNCTION_DESCRIPTION_END

; B05-01: Verify uninstall target path, payload ownership, and HKCU instance binding BEFORE any delete.
Function un.VerifyUninstallTarget
  StrCpy $GB_UNINSTALL_OWNED_REG "0"

  ; 0) Path safety checks (reject empty, root, UNC, relative)
  StrLen $0 "$INSTDIR"
  ${If} $0 <= 3
    Goto invalid_uninstall
  ${EndIf}
  StrCpy $0 "$INSTDIR" 1 0
  ${If} $0 == "\"
  ${OrIf} $0 == "/"
  ${OrIf} $0 == ":"
    Goto invalid_uninstall
  ${EndIf}
  StrCpy $0 "$INSTDIR" 2 1
  ${If} $0 != ":\"
    Goto invalid_uninstall
  ${EndIf}

  ; 1) Must be an existing non-reparse directory (register passing safe for quotes)
  StrCpy $0 "$INSTDIR"
  System::Call 'kernel32::GetFileAttributesW(w r0) i .r0 ?e'
  Pop $1
  ${If} $0 == -1
    Goto invalid_uninstall
  ${EndIf}
  IntOp $1 $0 & 0x400
  ${If} $1 != 0
    Goto invalid_uninstall
  ${EndIf}
  IntOp $1 $0 & 0x10
  ${If} $1 == 0
    Goto invalid_uninstall
  ${EndIf}

  ; Reject reparse points on known managed subdirectories before RMDir /r
  StrCpy $0 "$INSTDIR\resources"
  System::Call 'kernel32::GetFileAttributesW(w r0) i .r0'
  ${If} $0 != -1
    IntOp $1 $0 & 0x400
    ${If} $1 != 0
      Goto invalid_uninstall
    ${EndIf}
  ${EndIf}
  StrCpy $0 "$INSTDIR\.gb-upgrade-backup"
  System::Call 'kernel32::GetFileAttributesW(w r0) i .r0'
  ${If} $0 != -1
    IntOp $1 $0 & 0x400
    ${If} $1 != 0
      Goto invalid_uninstall
    ${EndIf}
  ${EndIf}

  ; 2) Must hold authentic GravityBox payload sentinels
  StrCpy $2 "0"
  ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
  ${AndIf} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
    StrCpy $2 "1"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\.gb-upgrade-backup\${APP_EXE}"
  ${AndIf} ${FileExists} "$INSTDIR\.gb-upgrade-backup\resources\core\dist\main.js"
    StrCpy $2 "1"
  ${EndIf}
  ${If} $2 != "1"
    Goto invalid_uninstall
  ${EndIf}

  ; 3) Verify registry InstallDir binding so moved/stale uninstallers never strip another live install's HKCU entries
  Push "$INSTDIR"
  Call un.BuildNormalizedInstDir
  Pop $3

  ${If} $GB_SMOKE_ISOLATED == "1"
    ClearErrors
    ReadRegStr $4 HKCU "${REG_SMOKE_APP_KEY}" "InstallDir"
    ${IfNot} ${Errors}
    ${AndIf} $4 != ""
      Push "$4"
      Call un.BuildNormalizedInstDir
      Pop $5
      ${If} $5 == $3
        StrCpy $GB_UNINSTALL_OWNED_REG "1"
      ${ElseIfNot} ${FileExists} "$4\${APP_EXE}"
        ${If} ${FileExists} "$INSTDIR\.gb-install-manifest.txt"
          StrCpy $GB_UNINSTALL_OWNED_REG "1"
        ${EndIf}
      ${EndIf}
    ${ElseIf} ${FileExists} "$INSTDIR\.gb-install-manifest.txt"
      StrCpy $GB_UNINSTALL_OWNED_REG "1"
    ${EndIf}
    Return
  ${EndIf}

  ClearErrors
  ReadRegStr $4 HKCU "${REG_APP_KEY}" "InstallDir"
  ${IfNot} ${Errors}
  ${AndIf} $4 != ""
    Push "$4"
    Call un.BuildNormalizedInstDir
    Pop $5
    ${If} $5 == $3
      StrCpy $GB_UNINSTALL_OWNED_REG "1"
      Return
    ${EndIf}
    ; Another live GravityBox installation owns HKCU registration: allow removing this directory ONLY with manifest, without touching HKCU
    ${If} ${FileExists} "$4\${APP_EXE}"
      ${IfNot} ${FileExists} "$INSTDIR\.gb-install-manifest.txt"
        Goto invalid_uninstall
      ${EndIf}
      StrCpy $GB_UNINSTALL_OWNED_REG "0"
      Return
    ${EndIf}
  ${EndIf}

  ; HKCU entry missing or stale: require manifest alongside payload sentinel before owning cleanup
  ${IfNot} ${FileExists} "$INSTDIR\.gb-install-manifest.txt"
    Goto invalid_uninstall
  ${EndIf}
  StrCpy $GB_UNINSTALL_OWNED_REG "1"
  Return

  invalid_uninstall:
  Call un.ReleaseInstallDirLock
  MessageBox MB_OK|MB_ICONSTOP "$(ERR_InvalidUninstallDir)" /SD IDOK
  Abort
FunctionEnd

Section "Uninstall"
  ; B05-01: Verify directory safety, payload identity, and HKCU ownership BEFORE acquiring lock or modifying anything
  Call un.VerifyUninstallTarget

  ; B05-05: Acquire directory lock before re-verifying target, inspecting file locks, or deleting payload
  Call un.AcquireInstallDirLock

  ; 08: Re-verify target ownership and payload sentinels AFTER holding directory lock to close pre-lock TOCTOU window
  Call un.VerifyUninstallTarget

  ; Verify running lock before removing binary files, shortcuts, or registry entries
  !insertmacro EnsureAppNotLockedFor "un."

  ; Remove verified manifest payload files FIRST; keep uninstall registration intact if core cleanup fails
  ${If} ${FileExists} "$INSTDIR\resources\*.*"
    ${If} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
    ${OrIf} ${FileExists} "$INSTDIR\resources\gravitybox-win-helper.exe"
      RMDir /r "$INSTDIR\resources"
    ${EndIf}
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\.gb-upgrade-backup\*.*"
    ${If} ${FileExists} "$INSTDIR\.gb-upgrade-backup\${APP_EXE}"
    ${OrIf} ${FileExists} "$INSTDIR\.gb-upgrade-backup\resources\core\dist\main.js"
      RMDir /r "$INSTDIR\.gb-upgrade-backup"
    ${EndIf}
  ${EndIf}
  Delete "$INSTDIR\${APP_EXE}"
  Delete "$INSTDIR\LICENSE"
  Delete "$INSTDIR\THIRD_PARTY_NOTICES.md"
  Delete "$INSTDIR\.gb-install-manifest.txt"

  ; Abort and retain uninstall registry entries if any core binary/tree remained locked
  ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
  ${OrIf} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
    Call un.ReleaseInstallDirLock
    MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
    Abort
  ${EndIf}

  ; Only clear shortcuts & registry entries after core payload removal succeeds and ownership is verified
  ${If} $GB_UNINSTALL_OWNED_REG == "1"
    ${If} $GB_SMOKE_ISOLATED == "1"
      DeleteRegKey HKCU "${REG_SMOKE_APP_KEY}"
    ${Else}
      Delete "$DESKTOP\${APP_NAME}.lnk"
      Delete "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk"
      Delete "$SMPROGRAMS\${APP_NAME}\Uninstall ${APP_NAME}.lnk"
      RMDir "$SMPROGRAMS\${APP_NAME}"

      DeleteRegValue HKCU "${REG_RUN_KEY}" "${APP_NAME}"
      DeleteRegKey HKCU "${REG_UNINSTALL_KEY}"
      DeleteRegKey HKCU "${REG_APP_KEY}"
    ${EndIf}
  ${EndIf}

  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  Call un.ReleaseInstallDirLock
SectionEnd
