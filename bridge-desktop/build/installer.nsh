; 栖鸟桥 · NSIS 安装/卸载自定义动作
; 安装时写 HKCU\Software\Classes\qiniao-bridge，让浏览器/桥页面的
; qiniao-bridge://pair?... 深链能直接拉起已安装的客户端。

!macro customInstall
  WriteRegStr HKCU "Software\Classes\qiniao-bridge" "" "URL:qiniao-bridge Protocol"
  WriteRegStr HKCU "Software\Classes\qiniao-bridge" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\qiniao-bridge\DefaultIcon" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}",0'
  WriteRegStr HKCU "Software\Classes\qiniao-bridge\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
!macroend

!macro customUnInstall
  ; 协议注册
  DeleteRegKey HKCU "Software\Classes\qiniao-bridge"

  ; 开机自启：值名与 Electron app.getName()/productName 一致（栖鸟桥）
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCT_NAME}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "栖鸟桥"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "qiniao-bridge"
!macroend