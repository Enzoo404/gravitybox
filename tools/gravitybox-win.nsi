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
!include "x64.nsh"

Var GB_AUTO_LAUNCH
Var GB_WAIT_UNLOCK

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
LangString DESC_SecCore ${LANG_ENGLISH} "GravityBox desktop app, bundled Node 22 runtime, backend engine, dictionaries, and Win32 helper (required)."
LangString DESC_SecCore ${LANG_SIMPCHINESE} "GravityBox 主程序、内置 Node 22 运行时、核心后端、词典资产与 Win32 原生助手（必选）。"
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

  ; 1) Inspect target attributes via Win32 GetFileAttributesW and atomically capture GetLastError (?e)
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i .r0 ?e'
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

!macro WriteInstallManifest
  ClearErrors
  FileOpen $0 "$INSTDIR\.gb-install-manifest.txt" w
  ${IfNot} ${Errors}
    FileWrite $0 "product=GravityBox$\r$\n"
    FileWrite $0 "version=${APP_VERSION}$\r$\n"
    FileWrite $0 "arch=${APP_ARCH}$\r$\n"
    FileClose $0
  ${EndIf}
!macroend

Function .onInit
  StrCpy $GB_AUTO_LAUNCH "0"
  StrCpy $GB_WAIT_UNLOCK "0"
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

  ; 静默应用内升级参数：仅在 /S 静默模式下生效；/LAUNCH 仅允许执行固定字面量 "$INSTDIR\${APP_EXE}" --post-update。
  ${If} ${Silent}
    ${GetParameters} $R0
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
  ${EndIf}
FunctionEnd

VIProductVersion "${APP_VI_VERSION}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "ProductName" "${APP_NAME}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "FileDescription" "${APP_NAME} for Windows Setup"
VIAddVersionKey /LANG=${LANG_ENGLISH} "FileVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "CompanyName" "${APP_PUBLISHER}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "LegalCopyright" "MIT License"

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

!macro EnsureAppNotLocked
  ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
    ClearErrors
    FileOpen $0 "$INSTDIR\${APP_EXE}" a
    ${If} ${Errors}
      !insertmacro WriteSilentUpdateResult "locked"
      !insertmacro RelaunchAppIfAutoLaunch
      MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
      Abort
    ${EndIf}
    FileClose $0
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\resources\runtime\node.exe"
    ClearErrors
    FileOpen $0 "$INSTDIR\resources\runtime\node.exe" a
    ${If} ${Errors}
      !insertmacro WriteSilentUpdateResult "locked"
      !insertmacro RelaunchAppIfAutoLaunch
      MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
      Abort
    ${EndIf}
    FileClose $0
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\resources\gravitybox-win-helper.exe"
    ClearErrors
    FileOpen $0 "$INSTDIR\resources\gravitybox-win-helper.exe" a
    ${If} ${Errors}
      !insertmacro WriteSilentUpdateResult "locked"
      !insertmacro RelaunchAppIfAutoLaunch
      MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
      Abort
    ${EndIf}
    FileClose $0
  ${EndIf}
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

  ; P0-01: Refuse non-empty non-GravityBox target directories (also guards silent /S /D=... installs)
  !insertmacro EnsureSafeInstallDir

  ; Silent in-app upgrade: wait up to 15s for the exiting GravityBox/Node processes to release file locks
  !insertmacro WaitForAppUnlockIfSilent

  ; Block overwrite while GravityBox or its bundled Node backend is still running
  !insertmacro EnsureAppNotLocked

  ; 9-03 / 10-01: Stage new payload into a same-volume temporary directory first and validate
  ; sentinel files before touching the existing installation. Never destroy a leftover
  ; .gb-upgrade-backup up front in case a previous interrupted upgrade left it as the only
  ; intact copy of the old version.
  RMDir /r "$INSTDIR\.gb-upgrade-stage"

  ClearErrors
  CreateDirectory "$INSTDIR\.gb-upgrade-stage"
  SetOutPath "$INSTDIR\.gb-upgrade-stage"
  File /r "${STAGE_DIR}\*"
  SetOutPath "$INSTDIR"
  ${If} ${Errors}
    RMDir /r "$INSTDIR\.gb-upgrade-stage"
    Abort
  ${EndIf}

  ${IfNot} ${FileExists} "$INSTDIR\.gb-upgrade-stage\${APP_EXE}"
  ${OrIfNot} ${FileExists} "$INSTDIR\.gb-upgrade-stage\resources\core\dist\main.js"
  ${OrIfNot} ${FileExists} "$INSTDIR\.gb-upgrade-stage\resources\runtime\node.exe"
  ${OrIfNot} ${FileExists} "$INSTDIR\.gb-upgrade-stage\resources\gravitybox-win-helper.exe"
    RMDir /r "$INSTDIR\.gb-upgrade-stage"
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
        RMDir /r "$INSTDIR\.gb-upgrade-stage"
        MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
        Abort
      ${EndIf}
    ${EndIf}

    CreateDirectory "$INSTDIR\.gb-upgrade-backup"
    ClearErrors
    Rename "$INSTDIR\resources" "$INSTDIR\.gb-upgrade-backup\resources"
    ${If} ${Errors}
      RMDir /r "$INSTDIR\.gb-upgrade-stage"
      RMDir /r "$INSTDIR\.gb-upgrade-backup"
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
      RMDir /r "$INSTDIR\.gb-upgrade-stage"
      ${If} $R4 == "0"
      ${AndIf} ${FileExists} "$INSTDIR\${APP_EXE}"
      ${AndIf} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
        RMDir /r "$INSTDIR\.gb-upgrade-backup"
        !insertmacro WriteSilentUpdateResult "rolled_back"
        !insertmacro RelaunchAppIfAutoLaunch
        MessageBox MB_OK|MB_ICONSTOP "$(ERR_UpgradeRolledBack)" /SD IDOK
        Abort "$(ERR_UpgradeRolledBack)"
      ${Else}
        !insertmacro WriteBackupRecoveryMarker
        !insertmacro WriteSilentUpdateResult "rollback_failed"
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
            RMDir /r "$INSTDIR\.gb-upgrade-stage"
            MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
            Abort
          ${EndIf}
          StrCpy $R1 "1"
        ${ElseIf} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
        ${OrIf} ${FileExists} "$INSTDIR\resources\gravitybox-win-helper.exe"
          ; P0-01: Only remove leftover $INSTDIR\resources when verified as a GravityBox subtree itself.
          RMDir /r "$INSTDIR\resources"
          ${If} ${FileExists} "$INSTDIR\resources\*.*"
            RMDir /r "$INSTDIR\.gb-upgrade-stage"
            MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
            Abort
          ${EndIf}
        ${Else}
          RMDir /r "$INSTDIR\.gb-upgrade-stage"
          MessageBox MB_OK|MB_ICONSTOP "$(ERR_InvalidInstallDir)" /SD IDOK
          Abort
        ${EndIf}
      ${EndIf}
      ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
        ${If} $R2 == "0"
          ClearErrors
          Rename "$INSTDIR\${APP_EXE}" "$INSTDIR\.gb-upgrade-backup\${APP_EXE}"
          ${If} ${Errors}
            RMDir /r "$INSTDIR\.gb-upgrade-stage"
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
            RMDir /r "$INSTDIR\.gb-upgrade-stage"
            MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
            Abort
          ${EndIf}
        ${Else}
          RMDir /r "$INSTDIR\.gb-upgrade-stage"
          MessageBox MB_OK|MB_ICONSTOP "$(ERR_InvalidInstallDir)" /SD IDOK
          Abort
        ${EndIf}
      ${EndIf}
      ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
        Delete "$INSTDIR\${APP_EXE}"
        ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
          RMDir /r "$INSTDIR\.gb-upgrade-stage"
          MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
          Abort
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ClearErrors
  Rename "$INSTDIR\.gb-upgrade-stage\resources" "$INSTDIR\resources"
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
      RMDir /r "$INSTDIR\.gb-upgrade-stage"
      ${If} $R4 == "0"
      ${AndIf} ${FileExists} "$INSTDIR\${APP_EXE}"
      ${AndIf} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
        RMDir /r "$INSTDIR\.gb-upgrade-backup"
        !insertmacro WriteSilentUpdateResult "rolled_back"
        !insertmacro RelaunchAppIfAutoLaunch
        MessageBox MB_OK|MB_ICONSTOP "$(ERR_UpgradeRolledBack)" /SD IDOK
        Abort "$(ERR_UpgradeRolledBack)"
      ${Else}
        !insertmacro WriteBackupRecoveryMarker
        !insertmacro WriteSilentUpdateResult "rollback_failed"
        MessageBox MB_OK|MB_ICONSTOP "$(ERR_UpgradeRollbackFailed)" /SD IDOK
        Abort "$(ERR_UpgradeRollbackFailed)"
      ${EndIf}
    ${Else}
      RMDir /r "$INSTDIR\.gb-upgrade-stage"
      MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}

  ClearErrors
  Rename "$INSTDIR\.gb-upgrade-stage\${APP_EXE}" "$INSTDIR\${APP_EXE}"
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
      RMDir /r "$INSTDIR\.gb-upgrade-stage"
      ${If} $R4 == "0"
      ${AndIf} ${FileExists} "$INSTDIR\${APP_EXE}"
      ${AndIf} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
        RMDir /r "$INSTDIR\.gb-upgrade-backup"
        !insertmacro WriteSilentUpdateResult "rolled_back"
        !insertmacro RelaunchAppIfAutoLaunch
        MessageBox MB_OK|MB_ICONSTOP "$(ERR_UpgradeRolledBack)" /SD IDOK
        Abort "$(ERR_UpgradeRolledBack)"
      ${Else}
        !insertmacro WriteBackupRecoveryMarker
        !insertmacro WriteSilentUpdateResult "rollback_failed"
        MessageBox MB_OK|MB_ICONSTOP "$(ERR_UpgradeRollbackFailed)" /SD IDOK
        Abort "$(ERR_UpgradeRollbackFailed)"
      ${EndIf}
    ${Else}
      RMDir /r "$INSTDIR\.gb-upgrade-stage"
      MessageBox MB_OK|MB_ICONSTOP "$(ERR_AppRunning)" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}

  ; Move top-level license files from stage (overwrite existing) before cleaning up temp dirs.
  ${If} ${FileExists} "$INSTDIR\.gb-upgrade-stage\LICENSE"
    Delete "$INSTDIR\LICENSE"
    Rename "$INSTDIR\.gb-upgrade-stage\LICENSE" "$INSTDIR\LICENSE"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\.gb-upgrade-stage\THIRD_PARTY_NOTICES.md"
    Delete "$INSTDIR\THIRD_PARTY_NOTICES.md"
    Rename "$INSTDIR\.gb-upgrade-stage\THIRD_PARTY_NOTICES.md" "$INSTDIR\THIRD_PARTY_NOTICES.md"
  ${EndIf}
  RMDir /r "$INSTDIR\.gb-upgrade-stage"
  RMDir /r "$INSTDIR\.gb-upgrade-backup"

  !insertmacro WriteInstallManifest
  WriteUninstaller "$INSTDIR\Uninstall.exe"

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

  !insertmacro WriteSilentUpdateResult "ok"
  !insertmacro RelaunchAppIfAutoLaunch
SectionEnd

Section "$(SEC_StartMenuTitle)" SecStartMenu
  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortcut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  CreateShortcut "$SMPROGRAMS\${APP_NAME}\Uninstall ${APP_NAME}.lnk" "$INSTDIR\Uninstall.exe" "" "$INSTDIR\Uninstall.exe" 0
SectionEnd

Section /o "$(SEC_DesktopTitle)" SecDesktop
  CreateShortcut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SecCore} $(DESC_SecCore)
  !insertmacro MUI_DESCRIPTION_TEXT ${SecStartMenu} $(DESC_SecStartMenu)
  !insertmacro MUI_DESCRIPTION_TEXT ${SecDesktop} $(DESC_SecDesktop)
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Section "Uninstall"
  ; Verify running lock before removing shortcuts, registry entries, or binary files
  !insertmacro EnsureAppNotLocked

  ; Remove shortcuts
  Delete "$DESKTOP\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\Uninstall ${APP_NAME}.lnk"
  RMDir "$SMPROGRAMS\${APP_NAME}"

  ; Remove autostart and uninstall registry entries (user data in %APPDATA%\GravityBox is preserved)
  DeleteRegValue HKCU "${REG_RUN_KEY}" "${APP_NAME}"
  DeleteRegKey HKCU "${REG_UNINSTALL_KEY}"
  DeleteRegKey HKCU "${REG_APP_KEY}"

  ; Remove installed files only when sentinel files confirm an authentic GravityBox install dir
  ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
  ${AndIf} ${FileExists} "$INSTDIR\resources\core\dist\main.js"
    RMDir /r "$INSTDIR\resources"
  ${EndIf}
  Delete "$INSTDIR\${APP_EXE}"
  Delete "$INSTDIR\LICENSE"
  Delete "$INSTDIR\THIRD_PARTY_NOTICES.md"
  Delete "$INSTDIR\.gb-install-manifest.txt"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
