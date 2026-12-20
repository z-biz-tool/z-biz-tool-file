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
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro APP_UNASSOCIATE "jpg" "z-biz-tool-file.jpg"
  !insertmacro APP_UNASSOCIATE "jpeg" "z-biz-tool-file.jpeg"
  !insertmacro APP_UNASSOCIATE "png" "z-biz-tool-file.png"
  !insertmacro APP_UNASSOCIATE "gif" "z-biz-tool-file.gif"
  !insertmacro APP_UNASSOCIATE "webp" "z-biz-tool-file.webp"
  !insertmacro APP_UNASSOCIATE "bmp" "z-biz-tool-file.bmp"
  !insertmacro APP_UNASSOCIATE "emmx" "z-biz-tool-file.emmx"
!macroend
