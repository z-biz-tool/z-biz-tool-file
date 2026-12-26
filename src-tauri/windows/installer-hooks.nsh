; NSIS 安装钩子：补注册 fileAssociations。
; Tauri 的 NSIS 模板不烧 fileAssociations（只有 MSI/WiX 支持），生成的
; installer.nsi 里 FileAssociation.nsh 只是 include 而从未调用——装完
; 双击图片仍然归旧看图器。这里用同目录宏库补上：
; POSTINSTALL 注册（HKCU\Software\Classes，免管理员），PREUNINSTALL 还原
; APP_ASSOCIATE 写下的 _backup 备份键（360/其它软件的原关联）。
!macro NSIS_HOOK_POSTINSTALL
  !insertmacro APP_ASSOCIATE "jpg" "z-biz-tool-file.jpg" "Image (open in z-biz-tool viewer)" '"$INSTDIR\z-biz-tool-file.exe",0' "Open with z-biz-tool" '"$INSTDIR\z-biz-tool-file.exe" "%1"'
  !insertmacro APP_ASSOCIATE "jpeg" "z-biz-tool-file.jpeg" "Image (open in z-biz-tool viewer)" '"$INSTDIR\z-biz-tool-file.exe",0' "Open with z-biz-tool" '"$INSTDIR\z-biz-tool-file.exe" "%1"'
  !insertmacro APP_ASSOCIATE "png" "z-biz-tool-file.png" "Image (open in z-biz-tool viewer)" '"$INSTDIR\z-biz-tool-file.exe",0' "Open with z-biz-tool" '"$INSTDIR\z-biz-tool-file.exe" "%1"'
  !insertmacro APP_ASSOCIATE "gif" "z-biz-tool-file.gif" "Image (open in z-biz-tool viewer)" '"$INSTDIR\z-biz-tool-file.exe",0' "Open with z-biz-tool" '"$INSTDIR\z-biz-tool-file.exe" "%1"'
  !insertmacro APP_ASSOCIATE "webp" "z-biz-tool-file.webp" "Image (open in z-biz-tool viewer)" '"$INSTDIR\z-biz-tool-file.exe",0' "Open with z-biz-tool" '"$INSTDIR\z-biz-tool-file.exe" "%1"'
  !insertmacro APP_ASSOCIATE "bmp" "z-biz-tool-file.bmp" "Image (open in z-biz-tool viewer)" '"$INSTDIR\z-biz-tool-file.exe",0' "Open with z-biz-tool" '"$INSTDIR\z-biz-tool-file.exe" "%1"'
  !insertmacro APP_ASSOCIATE "emmx" "z-biz-tool-file.emmx" "EMMX Mind Map Document" '"$INSTDIR\z-biz-tool-file.exe",0' "Open with z-biz-tool" '"$INSTDIR\z-biz-tool-file.exe" "%1"'

  ; ── 外壳右键菜单（HKCU，免管理员）──
  ; 任意文件「用 z-biz-tool 打开」：裸路径走命令行 argv → 看图器（图片）
  ; 或主窗口按类型分派；文件夹两条走旗标参数（--zbt-browse 主窗口定位 /
  ; --zbt-media 媒体库收卡进入），由 shell_menu 模块路由。
  WriteRegStr HKCU "Software\Classes\*\shell\z-biz-tool-open" "" "用 z-biz-tool 打开"
  WriteRegStr HKCU "Software\Classes\*\shell\z-biz-tool-open" "Icon" '"$INSTDIR\z-biz-tool-file.exe",0'
  WriteRegStr HKCU "Software\Classes\*\shell\z-biz-tool-open\command" "" '"$INSTDIR\z-biz-tool-file.exe" "%1"'
  WriteRegStr HKCU "Software\Classes\Directory\shell\z-biz-tool-browse" "" "用 z-biz-tool 浏览"
  WriteRegStr HKCU "Software\Classes\Directory\shell\z-biz-tool-browse" "Icon" '"$INSTDIR\z-biz-tool-file.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\shell\z-biz-tool-browse\command" "" '"$INSTDIR\z-biz-tool-file.exe" "--zbt-browse" "%1"'
  WriteRegStr HKCU "Software\Classes\Directory\shell\z-biz-tool-media" "" "加入媒体库"
  WriteRegStr HKCU "Software\Classes\Directory\shell\z-biz-tool-media" "Icon" '"$INSTDIR\z-biz-tool-file.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\shell\z-biz-tool-media\command" "" '"$INSTDIR\z-biz-tool-file.exe" "--zbt-media" "%1"'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro APP_UNASSOCIATE "jpg" "z-biz-tool-file.jpg"
  !insertmacro APP_UNASSOCIATE "jpeg" "z-biz-tool-file.jpeg"
  !insertmacro APP_UNASSOCIATE "png" "z-biz-tool-file.png"
  !insertmacro APP_UNASSOCIATE "gif" "z-biz-tool-file.gif"
  !insertmacro APP_UNASSOCIATE "webp" "z-biz-tool-file.webp"
  !insertmacro APP_UNASSOCIATE "bmp" "z-biz-tool-file.bmp"
  !insertmacro APP_UNASSOCIATE "emmx" "z-biz-tool-file.emmx"
  ; 右键菜单条目一并摘掉（键名里的 * 是字面量，不是通配）
  DeleteRegKey HKCU "Software\Classes\*\shell\z-biz-tool-open"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\z-biz-tool-browse"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\z-biz-tool-media"
!macroend
