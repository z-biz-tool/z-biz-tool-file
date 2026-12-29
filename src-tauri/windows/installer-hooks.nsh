; NSIS 安装钩子：补注册 fileAssociations。
; Tauri 的 NSIS 模板不烧 fileAssociations（只有 MSI/WiX 支持），生成的
; installer.nsi 里 FileAssociation.nsh 只是 include 而从未调用——装完
; 双击图片仍然归旧看图器。这里用同目录宏库补上：
; POSTINSTALL 注册（HKCU\Software\Classes，免管理员），PREUNINSTALL 还原
; APP_ASSOCIATE 写下的 _backup 备份键（360/其它软件的原关联）。
; 压缩包子菜单：每个支持的格式挂一个「z-biz-tool 压缩包」父项
; （MUIVerb + SubCommands），7-Zip 同款静态子菜单做法；
; 扩展名清单与 archive 模块的探测范围一致。
!macro ZBT_ARCH_MENUS
  !insertmacro ZBT_ARCH_MENU "zip"
  !insertmacro ZBT_ARCH_MENU "7z"
  !insertmacro ZBT_ARCH_MENU "rar"
  !insertmacro ZBT_ARCH_MENU "tar"
  !insertmacro ZBT_ARCH_MENU "tgz"
  !insertmacro ZBT_ARCH_MENU "gz"
  !insertmacro ZBT_ARCH_MENU "bz2"
  !insertmacro ZBT_ARCH_MENU "xz"
  !insertmacro ZBT_ARCH_MENU "zst"
  !insertmacro ZBT_ARCH_MENU "cab"
!macroend
!macro ZBT_ARCH_MENU EXT
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\zbt-arch" "MUIVerb" "z-biz-tool 压缩包"
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\zbt-arch" "SubCommands" "zbt-extract-here;zbt-extract-sub"
  WriteRegStr HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\zbt-arch" "Icon" '"$INSTDIR\z-biz-tool-file.exe",0'
!macroend
!macro ZBT_ARCH_UNMENUS
  !insertmacro ZBT_ARCH_UNMENU "zip"
  !insertmacro ZBT_ARCH_UNMENU "7z"
  !insertmacro ZBT_ARCH_UNMENU "rar"
  !insertmacro ZBT_ARCH_UNMENU "tar"
  !insertmacro ZBT_ARCH_UNMENU "tgz"
  !insertmacro ZBT_ARCH_UNMENU "gz"
  !insertmacro ZBT_ARCH_UNMENU "bz2"
  !insertmacro ZBT_ARCH_UNMENU "xz"
  !insertmacro ZBT_ARCH_UNMENU "zst"
  !insertmacro ZBT_ARCH_UNMENU "cab"
!macroend
!macro ZBT_ARCH_UNMENU EXT
  DeleteRegKey HKCU "Software\Classes\SystemFileAssociations\.${EXT}\shell\zbt-arch"
!macroend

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

  ; ── 压缩包操作（HKCU，免管理员）──
  ; 走 SystemFileAssociations：只按扩展名挂菜单，不动用户的文件关联。
  ; 两条解压动作是共享「动词类」，各扩展名的「z-biz-tool 压缩包」子菜单
  ; 用 SubCommands 引用它们；命令旗标由 shell_menu 模块路由到前端。
  WriteRegStr HKCU "Software\Classes\zbt-extract-here" "" "解压到当前文件夹"
  WriteRegStr HKCU "Software\Classes\zbt-extract-here\shell\open\command" "" '"$INSTDIR\z-biz-tool-file.exe" "--zbt-extract-here" "%1"'
  WriteRegStr HKCU "Software\Classes\zbt-extract-sub" "" "解压到同名文件夹"
  WriteRegStr HKCU "Software\Classes\zbt-extract-sub\shell\open\command" "" '"$INSTDIR\z-biz-tool-file.exe" "--zbt-extract-sub" "%1"'
  !insertmacro ZBT_ARCH_MENUS
  ; 文件夹压缩：打开压缩对话框（zip/7z/分卷/密码都在对话框里选）
  WriteRegStr HKCU "Software\Classes\Directory\shell\zbt-zip" "" "用 z-biz-tool 压缩"
  WriteRegStr HKCU "Software\Classes\Directory\shell\zbt-zip" "Icon" '"$INSTDIR\z-biz-tool-file.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\shell\zbt-zip\command" "" '"$INSTDIR\z-biz-tool-file.exe" "--zbt-zip" "%1"'

  ; ── 压缩包文件关联（HKCU，免管理员）──
  ; 双击压缩包落回 z-biz-tool：裸路径经 shell_menu 的 open-archive 打开
  ; 归档浏览器。只写 Classes 默认值，不动 UserChoice——若之前手动选过
  ; 7-Zip，卸载后 Windows 会弹一次「打开方式」，选 z-biz-tool 并勾选
  ; 「始终」即可接管。
  WriteRegStr HKCU "Software\Classes\zbt-archive" "" "z-biz-tool 压缩包"
  WriteRegStr HKCU "Software\Classes\zbt-archive\DefaultIcon" "" '"$INSTDIR\z-biz-tool-file.exe",0'
  WriteRegStr HKCU "Software\Classes\zbt-archive\shell\open\command" "" '"$INSTDIR\z-biz-tool-file.exe" "%1"'
  !insertmacro ZBT_ASSOC_EXT
!macroend

; 压缩包文件关联：扩展名清单与 archive 模块的探测范围一致
!macro ZBT_ASSOC_EXT
  !insertmacro ZBT_ASSOC_ONE "zip"
  !insertmacro ZBT_ASSOC_ONE "7z"
  !insertmacro ZBT_ASSOC_ONE "rar"
  !insertmacro ZBT_ASSOC_ONE "tar"
  !insertmacro ZBT_ASSOC_ONE "tgz"
  !insertmacro ZBT_ASSOC_ONE "gz"
  !insertmacro ZBT_ASSOC_ONE "bz2"
  !insertmacro ZBT_ASSOC_ONE "xz"
  !insertmacro ZBT_ASSOC_ONE "zst"
  !insertmacro ZBT_ASSOC_ONE "cab"
!macroend

!macro ZBT_ASSOC_ONE EXT
  WriteRegStr HKCU "Software\Classes\.${EXT}" "" "zbt-archive"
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
  DeleteRegKey HKCU "Software\Classes\Directory\shell\zbt-zip"
  DeleteRegKey HKCU "Software\Classes\zbt-extract-here"
  DeleteRegKey HKCU "Software\Classes\zbt-extract-sub"
  !insertmacro ZBT_ARCH_UNMENUS
  ; 文件关联默认值：只在当前仍指向 zbt-archive 时摘除，不覆盖别人的关联
  !insertmacro ZBT_UNASSOC_EXT
!macroend

!macro ZBT_UNASSOC_EXT
  !insertmacro ZBT_UNASSOC_ONE "zip"
  !insertmacro ZBT_UNASSOC_ONE "7z"
  !insertmacro ZBT_UNASSOC_ONE "rar"
  !insertmacro ZBT_UNASSOC_ONE "tar"
  !insertmacro ZBT_UNASSOC_ONE "tgz"
  !insertmacro ZBT_UNASSOC_ONE "gz"
  !insertmacro ZBT_UNASSOC_ONE "bz2"
  !insertmacro ZBT_UNASSOC_ONE "xz"
  !insertmacro ZBT_UNASSOC_ONE "zst"
  !insertmacro ZBT_UNASSOC_ONE "cab"
  DeleteRegKey HKCU "Software\Classes\zbt-archive"
!macroend

!macro ZBT_UNASSOC_ONE EXT
  ReadRegStr $0 HKCU "Software\Classes\.${EXT}" ""
  StrCmp $0 "zbt-archive" 0 +2
    DeleteRegValue HKCU "Software\Classes\.${EXT}" ""
!macroend
