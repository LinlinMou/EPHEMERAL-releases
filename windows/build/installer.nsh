; 栖鸟 Windows NSIS 自定义脚本
;
; 目标：
;   1. 安装完成页提供“在桌面创建快捷方式”复选框（默认勾选，可取消）；
;   2. 开始菜单增加“卸载栖鸟”入口，方便找到 uninstaller；
;   3. 卸载时清理上述快捷方式，不留下孤儿 .lnk。
;
; electron-builder 通过 build.nsis.include 引入本文件。

!include LogicLib.nsh

!macro customFinishPage
  !ifndef HIDE_RUN_AFTER_FINISH
    Function StartApp
      ${if} ${isUpdated}
        StrCpy $1 "--updated"
      ${else}
        StrCpy $1 ""
      ${endif}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd

    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
  !endif

  ; 复用 MUI 的“附加操作”复选框作为桌面快捷方式开关。
  ; build.nsis.createDesktopShortcut 已设为 false，默认安装不会创建，
  ; 只有这里勾选后才写入 $DESKTOP。
  !define MUI_FINISHPAGE_SHOWREADME
  !define MUI_FINISHPAGE_SHOWREADME_TEXT "在桌面创建栖鸟快捷方式"
  !define MUI_FINISHPAGE_SHOWREADME_FUNCTION "CreateDesktopShortcutOnFinish"
  !insertmacro MUI_PAGE_FINISH
!macroend

!ifndef BUILD_UNINSTALLER
Function CreateDesktopShortcutOnFinish
  ${If} ${FileExists} "$INSTDIR\${PRODUCT_FILENAME}.exe"
    CreateShortCut "$DESKTOP\${SHORTCUT_NAME}.lnk" "$INSTDIR\${PRODUCT_FILENAME}.exe" "" "$INSTDIR\${PRODUCT_FILENAME}.exe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
  ${EndIf}
FunctionEnd
!endif

!macro customInstall
  ; 覆盖安装/升级时先移除旧桌面快捷方式；是否重建由完成页复选框决定。
  ${If} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
    Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
  ${EndIf}

  ; 开始菜单里的卸载入口（指向安装目录内的官方 uninstaller）。
  CreateShortCut "$SMPROGRAMS\卸载栖鸟.lnk" "$INSTDIR\${UNINSTALL_FILENAME}" "" "$INSTDIR\${UNINSTALL_FILENAME}" 0 "" "" "卸载栖鸟"
  ClearErrors
  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend

!macro customUnInstall
  ; 删除安装完成页可能创建的桌面快捷方式。
  ${If} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
    Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
  ${EndIf}

  ; 删除开始菜单里的卸载入口。
  ${If} ${FileExists} "$SMPROGRAMS\卸载栖鸟.lnk"
    Delete "$SMPROGRAMS\卸载栖鸟.lnk"
  ${EndIf}

  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend