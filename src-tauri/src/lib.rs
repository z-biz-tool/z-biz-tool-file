/// 让**单元测试**那个 exe 也带上 Windows manifest 资源，细节见 `build.rs`。
///
/// 一句话：manifest 声明了 Common-Controls 6.0.0.0，只有它才能让进程加载 WinSxS 里的
/// comctl32 **v6**；muda / rfd 静态导入的 `TaskDialogIndirect` 只有 v6 才导出。
/// 没有 manifest 就落到 System32 的 v5，`cargo test --lib` 一个用例都跑不起来，
/// 直接 0xc0000139（STATUS_ENTRYPOINT_NOT_FOUND）退出。
#[cfg(all(test, windows))]
#[link(name = "resource")]
extern "C" {}

mod agent_tools;
mod ai;
mod archive;
mod aria2;
mod atomic_write;
mod commands;
mod conflict;
mod convert;
// 数据库能力（MySQL / PostgreSQL / SQLite / SQL Server + SQL 编辑器 + 报表 +
// Agent + AI）：从 z-biz-tool-db 仓整体搬入，作为 file 的第四个板块。
// 2026-11-06 起 db 独立 app 废弃，能力只维护这一份。
// 整棵树挂在 crate::db_app::* 下，避免和本仓已有的 commands / ai / ... 撞名。
//
// 注意 #[path]：db 仓原先是独立 crate，模块根是 lib.rs。搬进来后目录名
// 变成了 db_app（与 Rust 2018 的「目录名 = 模块名」规则对不上），
// 所以要显式指到 db_app/lib.rs。
#[path = "db_app/lib.rs"]
pub mod db_app;
// 文档类命令的薄封装层（守卫 + 线程调度）。
// 解析/操作实现已下沉到 cap-doc（z-biz-tool-capability），
// 原先的 pdf_ops / pdf_utils / pdf_compress / pdf_font / pdf_image /
// pdf_watermark / ebook 七个模块随之移出本仓。
mod doc_cmd;
mod pdf_convert;
mod image_exif;
mod image_utils;
mod indexer;
mod library;
mod llm_config;
mod ocr;
// 外部 ffmpeg/ffprobe 的统一定位（录屏 / 无损剪辑 / PDF OCR 共用）
mod ffmpeg_util;
// 录屏（抓帧 → ffmpeg 编码 MP4）
mod screen_record;
// 滚动截屏（滚轮翻页 + 重叠带拼接长图）
mod scrollshot;
// 独立取色器 + 屏幕标尺（ShareX 式；复用 screenshot.html 的 picker/ruler 模式）
mod picker;
// 区域重复截图任务（ShareX 式：框选区域 → 按间隔反复截图存盘）
mod repeat_shot;
// 无损视频剪辑（LosslessCut 式 -c copy 片段切割）
mod video_cut;
// 在线翻译 + 系统 TTS（pot-app 式：翻译面板与选区翻译）
mod translate;
// 全盘文件名秒搜（SQLite FTS5 + trigram，对标 Everything）
mod fts_index;
// RSS / Atom 自动订阅下载（qBittorrent RSS 自动下载面；下载交给 aria2 RPC）
mod rss;
mod api_http;
mod music_online;
// 远程控制板块的后端原语：显示器枚举/截屏帧编码、输入注入、剪贴板（见 remote.rs 头注）
mod remote;
mod office;
mod operation;
mod path_guard;
mod screenshot_app;
mod search;
mod sftp;
mod tags;
// 终端能力（SSH / SFTP / 端口转发 / 会话日志 / 对话式 AI）：从 z-biz-tool-terminal
// 仓整体搬入，作为 file 的第二个板块。整棵树挂在 crate::terminal::* 下，
// 避免和本仓已有的 commands / ai / ... 撞名。见 src/terminal/mod.rs。
mod terminal;
mod trash;
// 看图器的桌面集成：设为桌面壁纸 / 打印图片（Windows 官方通道，见模块头注释）。
mod viewer_cmds;
// 图片关联打开：双击 .jpg/.png… 进全屏看图器（通道与 mind_app::openfile 同款）。
mod clipboard_history;
mod lan_transfer;
mod shell_menu;
mod snapshots;
mod viewer_openfile;
// 系统监控 / 清理 / 大文件 / 进程管理：从 z-biz-tool-sys 仓整体搬入，
// 作为 file 的第五个板块（活动栏「系统」图标）。
// 2026-11-06 起 sys 独立 app 废弃，能力只维护这一份。
// 整棵树挂在 crate::sys_app::* 下，避免和本仓已有的 commands / monitor / ... 撞名。
//
// 和 db_app 一样要显式 #[path]：搬进来后目录名变成了 sys_app，
// 与 Rust 2018 的「目录名 = 模块名」规则对不上，必须指到 sys_app/lib.rs。
// 它没有 run()（Tauri Builder 归本仓管），对外只暴露 attach() + startup()。
#[path = "sys_app/lib.rs"]
pub mod sys_app;
// AI 任务看板（项目管理 / Agent 员工 / 任务分配执行验收）：从 z-biz-tool-worker
// 仓整体搬入，作为 file 的一个板块。整棵树挂在 crate::worker_app::* 下，
// 避免和本仓已有的 commands / db / ... 撞名。它同样没有 run()，只暴露
// attach() + startup() + shutdown()。
#[path = "worker_app/lib.rs"]
pub mod worker_app;
// 思维导图板块（导图编辑/渲染/文件关联打开）：2026-11-08 从 z-biz-tool-mind
// 仓整体搬入，作为 file 的一个板块，整树挂 crate::mind_app::*。同样没有 run()，
// 只暴露 attach()（manage 状态 + 运行前初始化）。
#[path = "mind_app/lib.rs"]
pub mod mind_app;
// 词库板块（2026-11-08 新建）：kb（知识库）作为通用板块由 cap-glossary crate 承载，
// 本板块实现词条增删改查/检索/问答。同构于 mind_app —— 命令在主 invoke_handler
// 注册，attach 只 manage 状态。
#[path = "glossary_app/lib.rs"]
pub mod glossary_app;
// 知识库板块（2026-11-18 新建）：本地知识中枢 —— 资料/目录树、本地与语雀导入、
// MinerU/cap-doc 解析、BM25 检索与带引用问答。交互形态移植自 future-brain
// 知识中台。同构于 glossary_app：命令在主 invoke_handler 注册，attach 只 manage 状态。
#[path = "kb_app/lib.rs"]
pub mod kb_app;
// AI 内容工厂板块（2026-11-19 从 z-biz-tool-aigen 整树搬入）：
// 图片 / 视频 / PPT / 长文 / 批量生成。命令在主 invoke_handler 注册，
// attach 只 manage 一份 AppState（服务商配置 + 历史 + 任务队列 + 模板）。
#[path = "aigen_app/lib.rs"]
pub mod aigen_app;
mod updater;
mod video_thumb;
mod watcher;

use tauri::Manager;
use watcher::WatcherState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// 启动 ACL 自检（`ZBIZ_ACL_SELFTEST=1` 时生效）。
///
/// 为什么需要：ACL 拒绝是**静默**的 —— Tauri 直接把 `Command X not allowed by ACL`
/// 作为 IPC 错误回给 webview，Rust 侧不打日志；打包后的 .app 又没有 devtools，
/// 于是唯一的线索就是前端那一屏「启动失败」。
///
/// 2026-11-09 的故障就是这么来的：`tauri_plugin_notification::init()` 会往
/// webview 注入启动脚本，页面一加载就调 `plugin:notification|is_permission_granted`，
/// 而 capabilities 里没给 `notification:default`。这里用 Tauri 自己的
/// `RuntimeAuthority` 把同一条命令判一次，输出：
///
///   ZBIZ_ACL_SELFTEST=1 ./z-biz-tool-file 2>&1 | grep acl-selftest
///   [acl-selftest] plugin:notification|is_permission_granted allowed=true
///
/// 默认不开启，正常启动零输出零开销。
fn acl_selftest(ctx: &mut tauri::Context<tauri::Wry>) {
    if std::env::var_os("ZBIZ_ACL_SELFTEST").is_none() {
        return;
    }
    let allowed = ctx
        .runtime_authority_mut()
        .resolve_access(
            "plugin:notification|is_permission_granted",
            "main",
            "main",
            &tauri::ipc::Origin::Local,
        )
        .is_some();
    eprintln!(
        "[acl-selftest] plugin:notification|is_permission_granted allowed={}",
        allowed
    );
    // 反向对照：没授权、也没注册的 shell 命令必须判 false。
    // 少了这一条，上面那个 true 可能只是「任何命令都放行」的假阳性。
    let control = ctx
        .runtime_authority_mut()
        .resolve_access(
            "plugin:shell|execute",
            "main",
            "main",
            &tauri::ipc::Origin::Local,
        )
        .is_some();
    eprintln!(
        "[acl-selftest] control plugin:shell|execute allowed={}",
        control
    );
}

pub fn run() {
    // MCP stdio 模式（2026-11-16）：外部 agent（Pi / claude-code / codex）用
    // `--mcp` 拉起本程序，把它当成工具箱用 —— 走 MCP 协议说 JSON-RPC，
    // 不开 GUI、不起子进程。工具表与内置 AI 面板**共用同一份**
    // （agent_tools::build_registry），不会出现两边长歪。
    //
    // 注意 Windows：release 构建是 windows_subsystem="windows"，没有控制台，
    // stdio 接不上 —— 那边的分发形态要另想办法（走命名管道或单开一个 console 子进程）。
    if std::env::args().any(|a| a == "--mcp") {
        let server = cap_agent::McpServer::with_info(
            agent_tools::build_registry(),
            "z-biz-tool-file",
            env!("CARGO_PKG_VERSION"),
        );
        if let Err(e) = tauri::async_runtime::block_on(server.serve_stdio()) {
            eprintln!("[mcp] stdio 服务退出：{e}");
        }
        return;
    }

    // 深链队列：manage 给命令用、seed 给冷启动用，两处必须是同一份。
    let zbiz_pending = cap_hub::receiver::SharedPending::default();
    // 先攒到 builder 里，最后再交给 sys_app::attach 接上系统板块的状态。
    let builder = tauri::Builder::default()
        // 单实例（2026-10-26 分发底座）：第二次启动聚焦已有窗口，不再开新进程。        // 必须作为第一个注册的插件（tauri-plugin-single-instance 官方要求）。
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
            // 裸图片路径先截给看图器队列（关联打开走这条）；剩下的深链交 cap-hub。
            // 放在 cap-hub 之前：cap-hub 的 from_args 只认 zbiz://，图片路径它根本不收，
            // 顺序其实无所谓，但"专道先走"读起来不容易误解成两条道都在抢同一批参数。
            viewer_openfile::push(
                app,
                argv.iter()
                    .filter(|a| !a.starts_with("zbiz://"))
                    .cloned(),
            );
            // 外壳右键旗标参数（应用已在运行时，第二次启动从这里转进来）
            shell_menu::push(app, argv.iter().cloned());
            cap_hub::receiver::handle_second_instance(app, &argv);
        }))
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        // 思维导图板块 SSO：cap-sso 的 opener 用它打开 OAuth 授权页
        // （shell::open 在 Tauri v2.3 起已 deprecated，官方替代是 opener）。
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // 更新装完「立即重启」用（终端板块的 UpdaterGate 会调，file 自己不用）
        .plugin(tauri_plugin_process::init())
        // 系统板块的告警要发系统通知（从 Rust 侧投递）。
        // 但插件会往 webview 注入启动脚本，页面一加载就调
        // plugin:notification|is_permission_granted —— capabilities 必须同时给
        // notification:default，否则启动即 ACL 拒绝、整屏「启动失败」。
        .plugin(tauri_plugin_notification::init())
        .plugin(
            // 全局截图快捷键（Ctrl+Shift+X，Snipaste 同款）。Rust 侧注册不走 ACL；
            // handler 按按键名分流，以后加更多全局键不用动插件构造。
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    use tauri_plugin_global_shortcut::ShortcutState;
                    // global-hotkey 的 Display 输出 "shift+control+x"（修饰键固定顺序
                    // shift→control→alt→super、且用全称 control），拿 to_string 比对
                    // "ctrl+shift+x" 永远不等、handler 永不触发；改用 parse 后的结构相等。
                    let want_x: Option<tauri_plugin_global_shortcut::Shortcut> =
                        "ctrl+shift+x".parse().ok();
                    let want_v: Option<tauri_plugin_global_shortcut::Shortcut> =
                        "ctrl+shift+v".parse().ok();
                    // 滚动截屏（Ctrl+Shift+S）：对标 snow-shot 的长截图
                    let want_s: Option<tauri_plugin_global_shortcut::Shortcut> =
                        "ctrl+shift+s".parse().ok();
                    // 全局启动器（Alt+Space）：对标 Flow.Launcher 的呼出键
                    let want_space: Option<tauri_plugin_global_shortcut::Shortcut> =
                        "alt+space".parse().ok();
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    if want_x.as_ref() == Some(shortcut) {
                        if let Err(e) = screenshot_app::capture_and_show(app) {
                            eprintln!("[screenshot] 启动失败: {}", e);
                        }
                    } else if want_s.as_ref() == Some(shortcut) {
                        if let Err(e) = scrollshot::capture_and_show(app) {
                            eprintln!("[scrollshot] 启动失败: {}", e);
                        }
                    } else if want_space.as_ref() == Some(shortcut) {
                        // 全局启动器：聚焦主窗并通知前端开启动器
                        if let Some(main) = app.get_webview_window("main") {
                            let _ = main.unminimize();
                            let _ = main.show();
                            let _ = main.set_focus();
                        }
                        let _ = tauri::Emitter::emit(app, "launcher-toggle", ());
                    } else if want_v.as_ref() == Some(shortcut) {
                        // 剪贴板历史：聚焦主窗并通知前端开面板
                        if let Some(main) = app.get_webview_window("main") {
                            let _ = main.unminimize();
                            let _ = main.show();
                            let _ = main.set_focus();
                        }
                        let _ = tauri::Emitter::emit(app, "clipboard-history-toggle", ());
                    }
                })
                .build(),
        )
        .manage(api_http::HttpState::default())
        .manage(clipboard_history::HistoryState::default())
        .manage(shell_menu::Pending::default())
        .manage(viewer_openfile::Pending::default())
        .manage(WatcherState::default())
        .manage(aria2::Aria2State::default())
        .manage(rss::RssState::default())
        .manage(archive::job::Jobs::default())
        .manage(operation::Operations::default())
        .manage(zbiz_pending.clone());

    // 系统板块的状态（采集服务 / 告警 / 通知）由 sys_app::attach 挂上去 ——
    // 它的 new() 与 publish() 必须紧挨着执行，不适合在这里散成三行 manage。
    // 链到这里断一次，是因为 attach 是个自由函数，没法接进上面的 builder 链。
    let builder = sys_app::attach(builder);

    // AI 任务看板板块的状态（agent-proxy 句柄 / 会话表）由 worker_app::attach 挂上去。
    // 与 sys_app 同理断开再接，因为 attach 是自由函数。
    let builder = worker_app::attach(builder);

    // 思维导图板块的状态（文件关联打开的待开队列）由 mind_app::attach 挂上去。
    let builder = mind_app::attach(builder);

    // 词库板块的状态（词条集合）由 glossary_app::attach 挂上去。
    let builder = glossary_app::attach(builder);

    // 知识库板块的状态（库/目录/物料索引）由 kb_app::attach 挂上去。
    let builder = kb_app::attach(builder);

    // AI 内容工厂板块的状态（服务商配置 / 历史 / 生成任务 / 模板）由 aigen_app::attach 挂上去。
    let builder = aigen_app::attach(builder);

    // 上下文只在这里展开一次：`generate_context!` 会嵌入 plist 等静态符号，
    // 同一个 crate 里展开两次会撞 `_EMBED_INFO_PLIST`。
    // 顺带跑一次可由环境变量开启的 ACL 自检（见 acl_selftest 注释）。
    let mut context: tauri::Context<tauri::Wry> = tauri::generate_context!();
    acl_selftest(&mut context);

    builder
        .invoke_handler(tauri::generate_handler![
            agent_tools::agent_run,
            commands::list_directory,
            commands::list_directory_paged,
            commands::read_file_content,
            commands::read_text_chunk,
            commands::search_files,
            commands::get_file_info,
            commands::rename_file,
            commands::delete_file,
            commands::move_file,
            commands::copy_file,
            conflict::occupied_names,
            conflict::existing_paths,
            commands::create_file,
            commands::create_directory,
            commands::batch_rename,
            operation::batch_operation,
            operation::cancel_operation,
            operation::operation_state,
            commands::cleanup_epub_temp,
            commands::list_directory_with_hidden,
            commands::get_file_permissions,
            commands::open_with_default_app,
            commands::open_video_mpv,
            commands::get_directory_size,
            commands::calculate_file_hash,
            commands::secure_delete_file,
            commands::find_duplicate_files,
            commands::set_file_permissions,
            commands::compare_directories,
            commands::sync_directories,
            commands::execute_command,
            commands::quick_look_preview,
            commands::get_file_tags,
            commands::set_file_tags,
            archive::cmds::archive_probe,
            archive::cmds::archive_info,
            archive::cmds::archive_conflicts,
            archive::cmds::archive_formats,
            archive::cmds::archive_extensions,
            archive::cmds::archive_open_extensions,
            archive::cmds::archive_extract_dir_name,
            archive::cmds::archive_extract,
            archive::cmds::archive_create,
            archive::cmds::archive_add,
            archive::cmds::archive_test,
            archive::cmds::archive_open_entry,
            archive::cmds::archive_cancel,
            archive::cmds::archive_job_state,
            search::full_disk_search,
            search::search_file_content,
            doc_cmd::parse_epub,
            doc_cmd::parse_mobi,
            doc_cmd::parse_ebook,
            doc_cmd::extract_comic,
            doc_cmd::get_epub_cover,
            doc_cmd::extract_pdf_text,
            doc_cmd::get_pdf_metadata,
            doc_cmd::get_pdf_pages,
            doc_cmd::merge_pdfs,
            doc_cmd::split_pdf,
            doc_cmd::extract_pdf_images,
            doc_cmd::watermark_pdf,
            doc_cmd::compress_pdf,
            doc_cmd::images_to_pdf,
            doc_cmd::list_pdf_annotations,
            doc_cmd::delete_pdf_annotations,
            doc_cmd::add_pdf_note,
            doc_cmd::add_pdf_free_text,
            doc_cmd::cover_pdf_region,
            doc_cmd::list_pdf_form_fields,
            doc_cmd::fill_pdf_form_fields,
            pdf_convert::pdf_to_word,
            pdf_convert::pdf_to_excel,
            viewer_cmds::set_desktop_wallpaper,
            viewer_cmds::print_image,
            clipboard_history::clipboard_history_list,
            clipboard_history::clipboard_history_write,
            clipboard_history::clipboard_history_remove,
            clipboard_history::clipboard_history_clear,
            clipboard_history::clipboard_history_image,
            snapshots::snapshot_create,
            snapshots::snapshot_list,
            snapshots::snapshot_restore,
            snapshots::snapshot_delete,
            lan_transfer::lan_transfer_status,
            lan_transfer::lan_transfer_rename,
            lan_transfer::lan_transfer_send,
            shell_menu::shell_take_pending,
            viewer_openfile::viewer_take_pending,
            screenshot_app::screenshot_start,
            screenshot_app::screenshot_info,
            screenshot_app::screenshot_finish,
            screenshot_app::screenshot_crop,
            screenshot_app::screenshot_save,
            screenshot_app::screenshot_commit,
            api_http::api_request_send,
            api_http::api_response_save,
            music_online::music_online_search,
            music_online::music_online_url,
            music_online::music_online_lyric,
            music_online::music_online_boards,
            music_online::music_online_board_songs,
            remote::remote_display_list,
            remote::remote_capture_frame,
            remote::remote_input,
            remote::remote_clipboard_get,
            remote::remote_clipboard_set,
            remote::remote_fs_roots,
            remote::remote_fs_list,
            remote::remote_fs_stat,
            remote::remote_fs_read_chunk,
            remote::remote_fs_write_chunk,
            remote::remote_fs_mkdir,
            remote::remote_autostart_get,
            remote::remote_autostart_set,
            screenshot_app::screenshot_pin,
            screenshot_app::screenshot_pin_take,
            screenshot_app::screenshot_upload,
            screenshot_app::screenshot_config_get,
            screenshot_app::screenshot_config_save,
            commands::diff_files,
            commands::quick_diff_dirs,
            commands::apply_diff_side,
            ocr::list_ocr_languages,
            ocr::ocr_image,
            ocr::ocr_pdf,
            ocr::check_tesseract,
            ocr::ocr_engine_status,
            ocr::ocr_undress_watermark,
            ocr::ocr_screenshot,
            ocr::screenshot_ocr,
            // 二维码识别（Umi-OCR 的 QR 解码）
            ocr::ocr_qr_codes,
            ocr::open_qr_url,
            // 录屏（snow-shot 式）+ 滚动截屏
            screen_record::record_start,
            screen_record::record_stop,
            screen_record::record_status,
            scrollshot::scrollshot_start,
            scrollshot::scrollshot_info,
            scrollshot::scrollshot_finish,
            scrollshot::scrollshot_run,
            scrollshot::scrollshot_cancel,
            // 取色器 / 屏幕标尺（ShareX 式）
            picker::picker_start,
            picker::ruler_start,
            picker::pixel_tools_info,
            picker::pixel_tools_finish,
            // 区域重复截图任务（ShareX 式）
            repeat_shot::repeat_shot_pick_region,
            repeat_shot::repeat_shot_pick_info,
            repeat_shot::repeat_shot_pick_cancel,
            repeat_shot::repeat_shot_region_commit,
            repeat_shot::repeat_shot_start,
            repeat_shot::repeat_shot_stop,
            repeat_shot::repeat_shot_status,
            // 无损视频剪辑（LosslessCut 式）
            video_cut::video_cut_meta,
            video_cut::video_cut_keyframes,
            video_cut::video_cut_run,
            video_cut::video_cut_cancel,
            video_cut::video_cut_available,
            video_cut::video_transcode_presets,
            video_cut::video_transcode_run,
            // 翻译 + TTS（pot-app 式）
            translate::translate_text,
            translate::list_translate_engines,
            translate::list_translate_languages,
            translate::translate_engine_status,
            translate::speak_text,
            translate::stop_speaking,
            // 全盘文件名秒搜（FTS5）
            fts_index::fts_index_status,
            fts_index::fts_index_start,
            fts_index::fts_index_stop,
            fts_index::fts_index_rebuild,
            fts_index::fts_search,
            aria2::aria2_ping,
            aria2::aria2_add_uri,
            aria2::aria2_get_tasks,
            aria2::aria2_pause,
            aria2::aria2_remove,
            aria2::aria2_global_stat,
            aria2::start_aria2_daemon,
            aria2::aria2_add_torrent,
            // RSS 自动订阅下载（qBittorrent 式）
            rss::rss_list,
            rss::rss_add,
            rss::rss_remove,
            rss::rss_update,
            rss::rss_refresh,
            rss::rss_refresh_all,
            rss::rss_download_item,
            library::library_stats,
            library::library_add_scan_dir,
            library::library_remove_scan_dir,
            library::library_save_cover,
            library::library_scan_media,
            library::library_scan_books,
            library::library_query_media,
            library::library_query_books,
            library::library_toggle_favorite,
            library::library_set_rating,
            library::library_add_tag,
            library::library_update_read_progress,
            library::library_clear,
            // 图书馆 app（2026-11-04）：图书集 + 归纳聚合 + 书架查询。
            // 旧的一组 library_* 保持原样不动 —— 媒体库弹窗还在用，
            // 新 app 走的是 library_query（结构化过滤）与 library_facets（侧栏计数）。
            library::library_list_collections,
            library::library_create_collection,
            library::library_update_collection,
            library::library_delete_collection,
            library::library_add_paths_to_collection,
            library::library_remove_from_collection,
            library::library_remove_entry,
            library::library_toggle_entry_favorite,
            library::library_set_read_status,
            library::library_set_read_progress,
            library::library_update_entry_meta,
            library::library_facets,
            library::library_query,
            library::library_enrich_metadata,
            updater::updater_current_version,
            updater::updater_check,
            updater::updater_download,
            updater::updater_download_latest,
            updater::updater_open_install_guide,
            updater::updater_silent_check,
            commands::reveal_in_finder,
            commands::open_terminal_at,
            image_utils::get_image_info,
            image_utils::save_image_data,
            llm_config::get_ai_config,
            llm_config::get_ai_config_status,
            llm_config::save_ai_config,
            llm_config::test_ai_config,
            llm_config::list_llm_presets,
            llm_config::list_llm_models,
            trash::move_to_trash,
            trash::list_trash,
            trash::restore_from_trash,
            trash::permanent_delete,
            trash::empty_trash,
            trash::get_trash_size,
            trash::get_trash_path,
            trash::cleanup_expired_trash,
            commands::delete_to_trash,
            commands::analyze_storage,
            commands::run_shell_command,
            commands::list_allowed_programs,
            ai::ai_summarize_file,
            ai::ai_chat,
            office::convert_office_to_pdf,
            office::cleanup_office_cache,
            office::get_office_status,
            sftp::ssh_test_connection,
            sftp::ssh_list_dir,
            sftp::ssh_read_file,
            tags::get_all_tags,
            tags::set_file_tag,
            tags::delete_file_tag,
            indexer::indexer_init,
            indexer::indexer_build,
            indexer::indexer_search_files,
            indexer::indexer_search_content,
            indexer::indexer_get_stats,
            indexer::indexer_sync_dir,
            image_exif::read_exif,
            video_thumb::get_video_thumbnail,
            image_utils::export_image,
            image_utils::resize_image,
            image_utils::rotate_image,
            image_utils::flip_image,
            image_utils::crop_image,
            image_utils::apply_filter,
            image_utils::get_image_thumbnail,
            convert::text_to_epub,
            convert::text_to_mobi,
            convert::text_to_pdf,
            watcher::start_watching,
            watcher::stop_watching,
            watcher::get_watching_path,
            zbiz_take_pending,
            // ───────────────────────── 终端（从 z-biz-tool-terminal 仓搬入）──
            // 命令名保持原样，只有 7 个与 file 撞名的加了 `term_` 前缀：
            //   read_file_content / get_ai_config / save_ai_config / ai_chat /
            //   list_llm_presets / list_llm_models / test_ai_config
            // 两边同名不同义（file 的 read_file_content 返回结构体、terminal 的返回
            // 纯文本；file 的 AI 面向文档理解、terminal 的是完整对话+工具调用链路），
            // 所以是隔离而不是合并。家族深链的 zbiz_take_pending 直接复用上面 file 那份，
            // terminal 那份没搬。
            terminal::commands::ssh_connect,
            terminal::commands::ssh_connect_via_jump,
            terminal::commands::ssh_disconnect,
            terminal::commands::ssh_execute,
            terminal::commands::audit_event,
            terminal::audit::audit_records,
            terminal::audit::audit_export,
            terminal::commands::ssh_start_pty,
            terminal::commands::ssh_pty_write,
            terminal::commands::ssh_pty_resize,
            terminal::commands::ssh_start_forward,
            terminal::commands::ssh_stop_forward,
            terminal::commands::ssh_list_forwards,
            terminal::commands::sftp_list,
            terminal::commands::sftp_upload,
            terminal::commands::sftp_download,
            terminal::commands::sftp_cancel_transfer,
            terminal::commands::sftp_mkdir,
            terminal::commands::sftp_remove,
            terminal::commands::sftp_rename,
            terminal::commands::ssh_generate_keypair,
            terminal::commands::ssh_resolve_host_key,
            terminal::hostkeys::known_hosts_list,
            terminal::hostkeys::known_hosts_remove,
            terminal::commands::tcp_probe,
            terminal::commands::ssh_diagnose_ping,
            terminal::commands::ssh_diagnose_port,
            terminal::commands::ssh_diagnose_traceroute,
            terminal::commands::ssh_get_server_info,
            terminal::commands::read_ssh_config,
            terminal::commands::get_temp_dir,
            terminal::commands::open_file_with_default_app,
            terminal::commands::get_file_modified_time,
            terminal::commands::term_read_file_content,
            terminal::commands::read_file_as_base64,
            terminal::commands::save_key_file,
            terminal::config::get_config,
            terminal::config::save_servers,
            terminal::config::save_settings,
            terminal::config::save_snippets,
            terminal::config::save_custom_groups,
            terminal::config::save_tabs,
            terminal::config::list_config_backups,
            terminal::config::restore_config_from_backup,
            terminal::config::export_config,
            terminal::config::import_config,
            terminal::config::term_get_ai_config,
            terminal::config::term_save_ai_config,
            terminal::ai::term_ai_chat,
            terminal::ai::ai_chat_stream,
            terminal::ai::ai_stream_abort,
            terminal::ai::ai_chat_with_tools,
            terminal::ai::term_list_llm_presets,
            terminal::ai::term_list_llm_models,
            terminal::ai::term_test_ai_config,
            terminal::config::get_session_logs,
            terminal::config::read_session_log,
            terminal::config::delete_session_log,
            // ───────────────────────── 数据库（从 z-biz-tool-db 仓搬入）──
            // 2026-11-06：db 独立 app 废弃，能力并入本仓成为第四个板块。
            //
            // 命令名**全部保持 db 仓原样**，前端不用改一行：
            // db 的命令（test_connection / execute_query / get_tables …）
            // 与 file、terminal 的一批命令都不重名（已逐个比对过），
            // 也不撞语义（file 的都是文件操作，terminal 的都带 ssh_/sftp_/term_ 前缀）。
            //
            // 唯一的重叠是 AI 配置那五个（get_ai_config / save_ai_config /
            // test_ai_config / list_llm_presets / list_llm_models）——
            // db 仓原先自带一份 llm_shared.rs 副本，合并时统一到本仓的
            // llm_config，所以**不在下面这份清单里**，仍由上面的 file 那份提供。
            //
            // 这里写成展开的清单而不是自定义宏：`generate_handler!` 展开后
            // 需要的是具体的函数路径，自定义宏在它内部不再展开。
            db_app::test_connection,
            db_app::execute_query,
            db_app::explain_query,
            db_app::get_tables,
            db_app::metadata_list_v2,
            db_app::get_table_structure,
            db_app::execute_batch,
            db_app::format_sql,
            db_app::query_status_v2,
            db_app::query_cancel_v2,
            db_app::query_start,
            db_app::query_next,
            db_app::run_secret_migration,
            db_app::check_connection_revision,
            db_app::close_pool,
            db_app::keyset_query,
            db_app::export_connections,
            db_app::import_connections,
            db_app::save_connections,
            db_app::load_connections,
            db_app::save_query_history,
            db_app::load_query_history,
            db_app::clear_query_history,
            db_app::save_query,
            db_app::load_saved_queries,
            db_app::delete_saved_query,
            db_app::ai_sql::ai_sql_generate,
            db_app::ai_explain_results,
            db_app::ai_optimize_sql,
            db_app::ai_explain_sql,
            db_app::ai_diagnose_error,
            db_app::csv_import_plan,
            db_app::csv_import_execute,
            db_app::report::source::report_dataset_validate,
            db_app::report::source::report_dataset_sql,
            db_app::report::source::report_dataset_execute,
            db_app::report::source::report_describe_columns,
            db_app::report::source::report_view_validate,
            db_app::report::source::report_view_render,
            db_app::report::ai::ai_report_draft,
            db_app::report::ai::ai_report_pick_tables,
            db_app::report::ai::ai_report_explain,
            db_app::save_report,
            db_app::load_reports,
            db_app::delete_report,
            // ── 系统板块（2026-11-06 从 z-biz-tool-sys 搬入）──
            // 唯一没搬的是 `zbiz_take_pending`：它是家族统一深链命令，
            // 本仓上面已经注册过一份，同名重复注册会让 Tauri 在启动时 panic。
            sys_app::commands::get_static_info,
            sys_app::commands::get_metrics_snapshot,
            sys_app::commands::get_history,
            sys_app::commands::get_alert_history,
            sys_app::commands::set_monitor_config,
            sys_app::commands::get_alert_config,
            sys_app::commands::set_alert_config,
            sys_app::commands::start_process_stream,
            sys_app::commands::stop_process_stream,
            sys_app::commands::set_process_query,
            sys_app::commands::get_processes,
            sys_app::commands::get_process_rollup,
            sys_app::commands::get_listening_sockets,
            sys_app::commands::get_process_detail,
            sys_app::commands::validate_kill,
            sys_app::commands::kill_process,
            sys_app::commands::flush_dns_cache,
            sys_app::commands::scan_junk_files,
            sys_app::commands::cancel_junk_scan,
            sys_app::commands::cleanup_junk_files,
            sys_app::commands::find_large_files_cmd,
            sys_app::commands::get_startup_items_cmd,
            sys_app::commands::disable_startup_item,
            sys_app::commands::remove_startup_item,
            sys_app::commands::restore_startup_item,
            sys_app::commands::export_prefs_file,
            sys_app::commands::import_prefs_file,
            sys_app::commands::agent_query,
            sys_app::commands::get_thermal,
            sys_app::commands::export_history_csv,
            sys_app::commands::set_sys_active,
            sys_app::commands::get_sys_active,
            sys_app::commands::notify_status,
            sys_app::commands::send_test_notification,
            // ── AI 任务看板（2026-11-07 从 z-biz-tool-worker 搬入）──
            // 36 个命令全部搬。唯一没搬的 `zbiz_take_pending`：它是家族统一深链
            // 命令，本仓已经注册过一份同名同义的，重复注册会让 Tauri 启动 panic。
            worker_app::commands::list_projects,
            worker_app::commands::create_project,
            worker_app::commands::rename_project,
            worker_app::commands::delete_project,
            worker_app::commands::get_project_stats,
            worker_app::commands::list_agents,
            worker_app::commands::create_agent,
            worker_app::commands::delete_agent,
            worker_app::commands::clone_agent,
            worker_app::commands::discover_local_agents,
            worker_app::commands::import_local_agent,
            worker_app::commands::list_tasks,
            worker_app::commands::create_task,
            worker_app::commands::delete_task,
            worker_app::commands::assign_task,
            worker_app::commands::retry_task,
            worker_app::commands::review_task,
            worker_app::commands::update_task_status,
            worker_app::commands::update_task,
            worker_app::commands::batch_update_tasks,
            worker_app::commands::get_agent_status,
            worker_app::commands::send_task_message,
            worker_app::commands::get_task_messages,
            worker_app::commands::get_worker_config,
            worker_app::commands::save_config,
            worker_app::commands::list_tags,
            worker_app::commands::create_tag,
            worker_app::commands::delete_tag,
            worker_app::commands::get_task_dependencies,
            worker_app::commands::set_task_dependencies,
            worker_app::commands::list_documents,
            worker_app::commands::create_document,
            worker_app::commands::update_document,
            worker_app::commands::delete_document,
            worker_app::agent_session::get_agent_session,
            worker_app::agent_session::set_agent_cli_type,
            worker_app::agent_session::list_agent_sessions,
            // 工作区文件夹：工作事项的写作空间（get_task_workspace 返回路径+清单，
            // open_task_workspace 用系统文件管理器打开）
            worker_app::commands::get_task_workspace,
            worker_app::commands::open_task_workspace,
            // ===== 思维导图板块（mind_app，2026-11-08 从 z-biz-tool-mind 仓搬入）=====
            mind_app::commands::app_info,
            mind_app::commands::config_get,
            mind_app::commands::config_set,
            mind_app::commands::config_reset_page,
            mind_app::commands::recent_list,
            mind_app::commands::recent_touch,
            mind_app::commands::recent_remove,
            mind_app::commands::recent_clear,
            mind_app::commands::recent_set_capacity,
            mind_app::commands::recent_set_pinned,
            mind_app::commands::file_read_bytes,
            mind_app::commands::file_write_bytes,
            mind_app::commands::file_exists,
            mind_app::commands::file_size,
            mind_app::commands::file_remove,
            mind_app::commands::autosave_write,
            mind_app::commands::autosave_list,
            mind_app::commands::autosave_clear,
            mind_app::commands::autosave_drop,
            mind_app::commands::backup_now,
            mind_app::commands::backup_list,
            mind_app::commands::backup_restore,
            mind_app::commands::backup_delete,
            mind_app::commands::backup_purge,
            mind_app::commands::trash_list,
            mind_app::commands::trash_restore,
            mind_app::commands::trash_purge,
            mind_app::commands::trash_purge_older_than,
            mind_app::commands::history_list,
            mind_app::commands::secret_store,
            mind_app::commands::secret_drop,
            mind_app::commands::secret_exists,
            mind_app::commands::reveal_in_folder,
            mind_app::openfile::open_take_pending,
            mind_app::log::log_write,
            mind_app::log::log_set_level,
            mind_app::log::log_info,
            mind_app::log::log_open_dir,
            mind_app::crash::crash_report,
            mind_app::crash::crash_info,
            mind_app::crash::crash_open_dir,
            mind_app::net::proxy_status,
            // ── 免费档配额 / 会员许可（2026-11-08 补齐 mind 整块能力）──
            mind_app::commands::quota_mark_saved,
            mind_app::commands::quota_saved_list,
            mind_app::commands::license_status,
            mind_app::commands::license_redeem,
            // ── SSO（ctc 统一登录）：IO 胶水在 cap-sso，协议在 z-biz-tool-shared/sso ──
            mind_app::sso::sso_start_callback,
            mind_app::sso::sso_wait_callback,
            mind_app::sso::sso_cancel_callback,
            mind_app::sso::sso_open_browser,
            mind_app::sso::sso_set_tokens,
            mind_app::sso::sso_get_tokens,
            mind_app::sso::sso_clear_tokens,
            mind_app::sso::sso_secure_store_available,
            // ── AI 生成（走 cap-llm；密钥由后端自取，不回传前端界面）──
            mind_app::ai::ai_generate_outline,
            mind_app::ai::ai_generate_diagram,
            mind_app::ai::ai_generate_image,
            mind_app::ai::ai_edit_image,
            mind_app::ai::ai_vision,
            // ===== 词库板块（glossary_app，2026-11-08 新建，kb 通用能力）=====
            glossary_app::commands::glossary_list,
            glossary_app::commands::glossary_search,
            glossary_app::commands::glossary_stats,
            glossary_app::commands::glossary_upsert,
            glossary_app::commands::glossary_remove,
            glossary_app::commands::glossary_ask,
            // ===== 知识库板块（kb_app，2026-11-18 新建，本地知识中枢）=====
            kb_app::commands::kb_base_list,
            kb_app::commands::kb_base_create,
            kb_app::commands::kb_base_rename,
            kb_app::commands::kb_base_delete,
            kb_app::commands::kb_category_tree,
            kb_app::commands::kb_category_create,
            kb_app::commands::kb_category_rename,
            kb_app::commands::kb_category_delete,
            kb_app::commands::kb_category_bind_local,
            kb_app::commands::kb_category_unbind_local,
            kb_app::commands::kb_sync_local_dir,
            kb_app::commands::kb_material_list,
            kb_app::commands::kb_material_detail,
            kb_app::commands::kb_material_move,
            kb_app::commands::kb_material_delete,
            kb_app::commands::kb_import_local,
            kb_app::commands::kb_register_text,
            kb_app::commands::kb_parse,
            kb_app::commands::kb_draft_save,
            kb_app::commands::kb_search,
            kb_app::commands::kb_ask,
            kb_app::commands::kb_config_get,
            kb_app::commands::kb_config_set,
            kb_app::commands::kb_yuque_test,
            kb_app::commands::kb_yuque_repos,
            kb_app::commands::kb_yuque_toc,
            kb_app::commands::kb_yuque_import,
            kb_app::commands::kb_open_original,
            kb_app::commands::kb_reveal_original,
            // ===== 本体板块（认知 → 本体，2026-11-18 新建）=====
            kb_app::ontology::onto_overview,
            kb_app::ontology::onto_type_save,
            kb_app::ontology::onto_type_delete,
            kb_app::ontology::onto_edge_save,
            kb_app::ontology::onto_edge_delete,
            kb_app::ontology::onto_property_set,
            kb_app::ontology::onto_property_delete,
            kb_app::ontology::onto_instance_save,
            kb_app::ontology::onto_instance_delete,
            kb_app::ontology::onto_instance_list,
            kb_app::ontology::onto_link_save,
            kb_app::ontology::onto_link_delete,
            kb_app::ontology::onto_links_of,
            kb_app::ontology::onto_neighbors,
            kb_app::ontology::onto_search,
            kb_app::ontology::onto_layout_save,
            // ── AI 内容工厂（aigen_app，2026-11-19 从 z-biz-tool-aigen 搬入）──
            // 命令名保持 aigen 原样（前端 invoke 契约不变）。深链命令 zbiz_take_pending
            // 属于 file 主壳、已在上方注册，板块侧不再重复注册（重复会启动 panic）。
            aigen_app::commands::submit_generation,
            aigen_app::commands::get_generation,
            aigen_app::commands::list_generations,
            aigen_app::commands::cancel_generation,
            aigen_app::commands::list_history,
            aigen_app::commands::delete_history,
            aigen_app::commands::clear_history,
            aigen_app::commands::set_history_favorite,
            aigen_app::commands::save_api_config,
            aigen_app::commands::load_api_config,
            aigen_app::commands::delete_provider,
            aigen_app::commands::set_active_provider,
            aigen_app::commands::test_provider,
            aigen_app::commands::list_templates,
            aigen_app::commands::save_template,
            aigen_app::commands::delete_template,
            aigen_app::commands::set_template_favorite,
            aigen_app::commands::render_template,
            aigen_app::commands::assist_generation,
            aigen_app::commands::save_export,
            aigen_app::commands::prepare_reference_image,
            aigen_app::commands::data_dir_path,
        ])
        .setup(move |app| {
            // 冷启动时带进来的 zbiz:// 先入队，前端挂上监听后再取走。
            cap_hub::receiver::seed_cold_start(app.handle(), &zbiz_pending);
            // 钥匙串存量迁移（2026-11-05）：macOS 上 LLM 密钥的落点从
            // OS 钥匙串换成了自建加密文件（cap-llm-config 的 macOS 后端）。
            // 原因：钥匙串条目 ACL 绑「创建者的代码签名」，而本应用是 adhoc
            // 签名（designated requirement = cdhash），**每次重新打包 cdhash 就变**
            // ⇒ 每次启动都弹「wants to use your confidential information」。
            //
            // 这一步把旧钥匙串里的密钥搬进加密文件，然后删掉旧条目 ——
            // 否则用户会遇到「配置还在、模型还在、但 AI 说没配密钥」。
            // 幂等；失败不阻断启动（迁移失败只是密钥没搬，不影响其它功能）。
            //
            // ⚠️ 必须放在其它读密钥的迁移之前。
            let keychain_report = cap_llm_config::migrate_keychain_secret();
            if keychain_report.migrated {
                eprintln!("{}", keychain_report);
            }
            // 迁移一次历史 AI 配置到家族统一落点（幂等；失败不阻断启动）。
            // 本仓旧落点是明文 llm.json，迁移器会把明文密钥搬进统一落点并抹掉旧文件里的密钥字段。
            match llm_config::migrate_legacy() {
                Ok(Some(from)) => eprintln!("已把 {} 的 AI 配置迁移到家族统一位置", from),
                Ok(None) => {}
                Err(e) => eprintln!("AI 配置迁移未完成, 本次按现状继续运行: {}", e),
            }
            // 终端板块的两项启动加固（原 terminal 仓 setup 里做的）：
            //   1) 收紧服务器配置目录权限 + 把历史明文凭证升级为密文。失败不阻断，
            //      明文仍能照常读 —— 否则用户会在"打不开且不知道为什么"里卡住。
            //   2) 家族统一 AI 配置迁移。幂等：落点已有配置时什么都不做。
            if let Err(e) = terminal::config::harden_storage() {
                eprintln!("终端存储加固未完成, 本次按现状继续运行: {}", e);
            }
            match terminal::llm_shared::migrate_legacy() {
                Ok(Some(from)) => eprintln!("已把 {} 的终端 AI 配置迁移到家族统一位置", from),
                Ok(None) => {}
                Err(e) => eprintln!("终端 AI 配置迁移未完成, 本次按现状继续运行: {}", e),
            }
            // 数据库板块（2026-11-06 从 db 仓搬入）：拉起连接池回收看门狗。
            // 原来这套逻辑在 db 仓自己的 run() 里；并入后 file 是唯一的 app，
            // 启动钩子归这里统一管。看门狗每 60 秒扫一次，回收空闲超 5 分钟的池。
            db_app::spawn_pool_lifecycle();
            // 系统板块（2026-11-06 从 sys 仓搬入）：历史存储 + 采集循环。
            // 必须放在 setup 里而不是 attach 里 —— 它要解析 app_local_data_dir，
            // Builder 阶段还没有 AppHandle。
            sys_app::startup(app.handle());
            // AI 任务看板：拉起 agent-proxy 守护进程（连接本地 CLI 用）。
            // 失败不阻断启动 —— 只是代理暂时不可用，界面功能照常。
            worker_app::startup(app.handle());
            // 思维导图板块：Windows / Linux 双击 .emmx 时路径就在命令行里，
            // 趁前端开始渲染之前收进待开队列（macOS 走下面的 RunEvent::Opened）。
            mind_app::openfile::seed_from_args(app.handle());
            // 看图器：双击图片（删掉旧看图器后的默认打开器）同一条 argv 路。
            viewer_openfile::seed_from_args(app.handle());
            // 外壳右键菜单参数（--zbt-browse / --zbt-media，NSIS 注册表条目带进来的）
            shell_menu::seed_from_args(app.handle());
            // 剪贴板历史轮询线程
            clipboard_history::spawn_watcher();
            // 回收站自动清理策略：启动后延迟 10s 清一次超期条目（默认 30 天），此后每天一次
            trash::spawn_auto_cleanup(app.handle().clone());
            // RSS 自动订阅：启动后延迟 30s 刷新 auto_download 订阅，此后每 30 分钟一次
            {
                let aria = app.state::<aria2::Aria2State>();
                rss::spawn_auto_refresh(
                    app.handle().clone(),
                    aria.rpc_url.clone(),
                    aria.rpc_secret.clone(),
                );
            }
            // 局域网互传：UDP 广播发现 + TCP 接收，全程后台线程
            lan_transfer::spawn_service(app.handle().clone());
            // 全局截图快捷键（Rust 侧注册，不走 ACL）
            #[cfg(desktop)]
            {
                use tauri_plugin_global_shortcut::GlobalShortcutExt;
                app.global_shortcut()
                    .register("ctrl+shift+x")
                    .map_err(|e| format!("注册全局截图快捷键失败: {}", e))?;
                // Ctrl+Shift+S 被其他程序占用不阻断启动（只告警）：滚动截屏还有按钮入口
                if let Err(e) = app.global_shortcut().register("ctrl+shift+s") {
                    eprintln!("[scrollshot] 注册 Ctrl+Shift+S 失败（不影响其他功能）: {}", e);
                }
                app.global_shortcut()
                    .register("ctrl+shift+v")
                    .map_err(|e| format!("注册剪贴板历史快捷键失败: {}", e))?;
                // Alt+Space 全局启动器（Flow.Launcher 式）：被别的程序占用不阻断启动
                if let Err(e) = app.global_shortcut().register("alt+space") {
                    eprintln!("[launcher] 注册 Alt+Space 失败（不影响其他功能）: {}", e);
                }
            }
            // AI 内容工厂板块（2026-11-19 搬入）：启动即从加密存储载入服务商配置，
            // 渲染进程不主动调用也能生成。配置损坏只告警、不阻止应用启动。
            if let Err(e) = app.state::<aigen_app::ai_client::AppState>().load_config() {
                eprintln!("[aigen] 载入 API 配置失败（{}）：使用默认配置", e.code);
            }
            Ok(())
        })
        .build(context)
        .expect("error while building tauri application")
        .run(|app, event| {
            // macOS 上第二次双击 .emmx 不发新进程，只投一条 RunEvent::Opened；
            // 把 URL 转成本地路径后交给思维导图板块的待开队列。
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            if let tauri::RunEvent::Opened { urls } = &event {
                mind_app::openfile::push(
                    app,
                    urls.iter()
                        .filter_map(|u| u.to_file_path().ok())
                        .map(|p| p.to_string_lossy().to_string()),
                );
                // macOS 的 Opened 不分家：图片路径交给看图器队列，文档路径归 mind，
                // 两边各自按扩展名挑，互不干扰。
                viewer_openfile::push(
                    app,
                    urls.iter()
                        .filter_map(|u| u.to_file_path().ok())
                        .map(|p| p.to_string_lossy().to_string()),
                );
            }
            // 应用退出 ⇒ 主动关掉所有数据库连接池，让数据库端看到干净的断开。
            // 不关的话 TCP 连接要等服务端超时才回收（默认可以到几分钟）。
            //
            // 2026-11-06：这段原本住在 db 仓的 run() 里。db 独立 app 废弃后
            // 由 file 的退出回调统一负责。
            if let tauri::RunEvent::Exit = event {
                db_app::shutdown_pool_registry();
                // AI 任务看板：agent-proxy 和它拉起的 CLI 不能跟着"关窗即隐藏"继续烧
                // token（独立运行时靠 exit(0) 触发；这里由文件统一在 Exit 时清理）。
                worker_app::shutdown(app);
            }
        });
}

/// 取走队列里的深链（家族统一命令名）。
#[tauri::command]
fn zbiz_take_pending(
    pending: tauri::State<'_, cap_hub::receiver::SharedPending>,
) -> Vec<cap_hub::Handoff> {
    cap_hub::receiver::take_pending_from(pending.inner())
}

/// 集成测试桥接：把内部模块的关键 API 暴露为 #[doc(hidden)] pub，
/// 让 tests/ 目录的集成测试可以直接调用真实生产代码路径。
#[doc(hidden)]
pub mod test_bridge {
    use std::path::{Path, PathBuf};

    // 集成测试要给这些类型**起名**（写函数签名、按 path 建索引），而 `archive` 模块是私有的：
    // pub struct 藏在私有模块里，外面拿得到值却写不出路径，只能靠类型推导绕着走。
    pub use crate::archive::format::{Format, FormatOption};
    pub use crate::archive::Route;
    pub use crate::archive::{ArchiveInfo, CreateOptions, Entry, ProbeResult, Stats};

    /// 当前能写的所有格式。测试**遍历这个**而不是自己列一张表：
    /// 自己列的话，后端加一种格式而测试忘了跟，那种格式就永远没被往返验过 ——
    /// 而这恰恰是最需要验的时刻。
    pub fn call_archive_writable_formats() -> Vec<FormatOption> {
        crate::archive::format::writable_formats()
    }

    /// 这个可写格式是不是"单流"（gz/xz/bz2/zst/lz4/br/lzma）——即只能装**一个文件**。
    ///
    /// `FormatOption` 是给前端渲染下拉框的，里面没有这个信息（前端不需要：它只把用户选的
    /// 路径原样交回后端，多源时 `single::create` 自己退回 tar 家族）。测试要按格式分派语料，
    /// 又不想再列一张字符串表——那样就是第二份真相，早晚和路由表长歪。
    /// 于是直接问 `Route::of`，它是后端分派唯一认的那份。
    pub fn is_single_stream_format(opt: &FormatOption) -> bool {
        Format::from_id(&opt.id)
            .map(|f| Route::of(f) == Some(Route::Single))
            .unwrap_or(false)
    }

    /// 测试专用临时目录：随作用域结束递归删除。
    ///
    /// 之前各测试的 `tempdir()/case()` 只建不删（注释里写的是"让 OS 回收"），
    /// 实测一次 `cargo test` 就在临时目录留下 1000+ 个目录、约 211 MB，每次 CI
    /// 与本地跑都再翻一倍。Drop 连测试 panic 的路径也能清掉。
    ///
    /// 通过 `Deref<Target = Path>` 保持和原来返回 `PathBuf` 时的写法完全一致。
    pub struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        pub fn new(tag: &str) -> Self {
            // 本机时钟粒度实测只有 1 µs（连续取 199 次时间戳，185 次完全相同），
            // 靠纳秒戳保证唯一是自欺欺人：两个并行测试会拿到同一个目录，
            // 先结束那个的 Drop 会把另一个还在用的目录整个删掉，
            // 表现成"偶发 ENOENT"的假故障。这里改成原子创建撞名就重试。
            static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let pid = std::process::id();
            for _ in 0..1000 {
                let nonce: u128 = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos();
                let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let path = std::env::temp_dir()
                    .join(format!("z-biz-tool-file-{}-{}-{}-{}", tag, pid, nonce, seq));
                // create_dir（不是 create_dir_all）在目录已存在时报错，等于原子占位
                match std::fs::create_dir(&path) {
                    Ok(()) => return Self { path },
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                        std::thread::yield_now();
                    }
                    // TMPDIR 指向已被系统回收的目录时先把它补出来
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                        let _ = std::fs::create_dir_all(&*std::env::temp_dir());
                    }
                    Err(e) => panic!("创建临时目录失败: {}", e),
                }
            }
            panic!("创建临时目录失败：连续 1000 次都撞名");
        }
    }

    impl std::ops::Deref for TempDir {
        type Target = Path;
        fn deref(&self) -> &Path {
            &self.path
        }
    }

    /// 让 `fs::read_dir(&dir)` 这类泛型 `P: AsRef<Path>` 的调用点原样可用
    impl AsRef<Path> for TempDir {
        fn as_ref(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    pub fn validate_path_concurrent(raw: &str) -> Result<std::path::PathBuf, String> {
        match crate::path_guard::validate(raw) {
            Ok(p) => Ok(p),
            Err(e) => Err(format!("{:?}", e)),
        }
    }

    pub fn atomic_write_concurrent(p: &Path, bytes: &[u8]) -> Result<(), String> {
        crate::atomic_write::atomic_write(p, bytes)
    }

    /// 直接调真实 Tauri 命令函数做端到端集成验证
    pub fn call_delete_file(path: &str) -> Result<(), String> {
        crate::commands::delete_file_blocking(path)
    }
    pub fn call_move_file(src: &str, dest: &str) -> Result<String, String> {
        crate::commands::move_file_blocking(src, dest, None)
    }
    pub fn call_copy_file(src: &str, dest: &str) -> Result<String, String> {
        crate::commands::copy_file_blocking(src, dest, None)
    }
    /// 指定重名策略的版本；不指定时命令默认走 Rename（绝不静默覆盖）
    pub fn call_copy_file_with(
        src: &str,
        dest: &str,
        policy: crate::commands::ConflictPolicy,
    ) -> Result<String, String> {
        crate::commands::copy_file_blocking(src, dest, Some(policy))
    }
    pub fn call_move_file_with(
        src: &str,
        dest: &str,
        policy: crate::commands::ConflictPolicy,
    ) -> Result<String, String> {
        crate::commands::move_file_blocking(src, dest, Some(policy))
    }
    pub fn call_rename_file(old: &str, new: &str) -> Result<String, String> {
        crate::commands::rename_file_blocking(old, new)
    }
    pub fn call_create_file(path: &str, content: Option<String>) -> Result<(), String> {
        crate::commands::create_file_blocking(path, content)
    }
    // ---- 统一归档引擎（archive/）----
    //
    // 集成测试里没有 WebView 也没有 AppHandle，所以用 `Reporter::detached`：它只更新
    // 内存里的快照、不发事件，但驱动的是**和命令完全同一条生产代码路径**
    // （preflight → 分发到后端 → 统计）。这样"能不能解开真实世界的包"这件事
    // 不依赖前端就能验。

    fn archive_reporter(
        kind: crate::archive::job::Kind,
        a: &str,
        d: &str,
    ) -> crate::archive::job::Reporter {
        crate::archive::job::Reporter::detached(
            crate::archive::job::new_job_id(kind),
            kind,
            a.to_string(),
            d.to_string(),
        )
    }

    pub fn call_archive_probe(path: &str) -> crate::archive::ProbeResult {
        crate::archive::probe(Path::new(path))
    }

    pub fn call_archive_info(path: &str) -> Result<crate::archive::ArchiveInfo, String> {
        crate::archive::info(Path::new(path), None).map_err(|e| e.to_string())
    }

    /// 与 `archive::cmds::archive_extract` 同一套前置：先过 `path_guard`，再 preflight，再解压。
    ///
    /// 那两个 guard 调用**必须**留在这儿。它们不在引擎里（引擎只管"怎么解"），
    /// 少了这一步，"解压到 `/etc`"这类目标就没人拦，而集成测试会照样绿——
    /// 因为被测的那条路径压根没经过拦截逻辑。
    pub fn call_archive_extract(src: &str, dest: &str) -> Result<crate::archive::Stats, String> {
        call_archive_extract_with(src, dest, &crate::archive::ExtractOptions::default())
    }

    /// 只解指定条目。`keep_broken` 打开：真实大包里坏一条不该让整轮验证前功尽弃，
    /// 错误进 `Stats::errors`，由调用方决定算不算失败。
    pub fn call_archive_extract_entries(
        src: &str,
        dest: &str,
        entries: &[String],
    ) -> Result<crate::archive::Stats, String> {
        call_archive_extract_with(
            src,
            dest,
            &crate::archive::ExtractOptions {
                entries: Some(entries.to_vec()),
                keep_broken: true,
                include_children: true,
                ..Default::default()
            },
        )
    }

    fn call_archive_extract_with(
        src: &str,
        dest: &str,
        opts: &crate::archive::ExtractOptions,
    ) -> Result<crate::archive::Stats, String> {
        let src = crate::path_guard::readable(src).map_err(|e| e.to_string())?;
        // dest 通常还不存在，所以是 writable（按最近的已存在祖先校验）而不是 validate
        let dest = crate::path_guard::writable(dest).map_err(|e| e.to_string())?;
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let mut rep = archive_reporter(
            crate::archive::job::Kind::Extract,
            &src.display().to_string(),
            &dest.display().to_string(),
        );
        let det =
            crate::archive::preflight(&src, opts.password.as_deref()).map_err(|e| e.to_string())?;
        crate::archive::extract(&src, &det, &dest, opts, &mut rep, &cancel)
    }

    pub fn call_archive_create(
        sources: &[String],
        dest: &str,
        format: &str,
    ) -> Result<crate::archive::Stats, String> {
        call_archive_create_with(
            sources,
            dest,
            &crate::archive::CreateOptions {
                format: format.to_string(),
                ..Default::default()
            },
        )
    }

    /// 带完整选项的版本：密码、加密文件名、分卷、等级、算法都要能从这里进去，
    /// 否则"能不能压出一个 7-Zip 认得的加密分卷包"这种问题就没有可测的入口。
    ///
    /// 和 `call_archive_extract_with` 不同，这里**不**过 `path_guard`：
    /// 命令层（`archive::cmds::archive_create`）做的是 readable/writable + "目标已存在就拒绝"，
    /// 而这两件事各有专门的测试；这里要测的是引擎写出来的东西对不对。
    pub fn call_archive_create_with(
        sources: &[String],
        dest: &str,
        opts: &crate::archive::CreateOptions,
    ) -> Result<crate::archive::Stats, String> {
        let srcs: Vec<PathBuf> = sources.iter().map(PathBuf::from).collect();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let mut rep = archive_reporter(crate::archive::job::Kind::Create, dest, dest);
        crate::archive::create(&srcs, Path::new(dest), opts, &mut rep, &cancel)
    }

    pub fn call_archive_test(path: &str) -> Result<crate::archive::Stats, String> {
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let mut rep = archive_reporter(crate::archive::job::Kind::Test, path, "");
        let det = crate::archive::preflight(Path::new(path), None).map_err(|e| e.to_string())?;
        crate::archive::test(Path::new(path), &det, None, &mut rep, &cancel)
    }
    pub fn call_read_file_content(path: &str) -> Result<crate::commands::ReadFileResult, String> {
        crate::commands::read_file_content_blocking(path)
    }

    // ---- 批量操作（operation/）：进度事件 + 取消 ----
    //
    // 集成测试里同样没有 WebView 也没有 AppHandle，所以走 `run_operation(None, ...)`：
    // 它只更新内存里的快照、不发事件，但驱动的是**和命令完全同一条生产代码路径**
    // （账本 → 令牌 → 批量循环 → 逐项干活 → 终态）。
    pub use crate::commands::RenameOptions;
    pub use crate::operation::{Kind as OperationKind, Operations, Progress as OperationProgress};

    /// 跑一次批量操作，返回 operation_id。走的是命令同一条路径。
    pub fn call_batch_operation(
        ops: &Operations,
        kind: &str,
        paths: Vec<String>,
        rename: Option<RenameOptions>,
    ) -> Result<String, String> {
        let k = crate::operation::Kind::parse(kind)
            .ok_or_else(|| format!("不支持的批量操作类型: {}", kind))?;
        if paths.is_empty() {
            return Err("没有要处理的文件".to_string());
        }
        let id = crate::operation::new_operation_id(k);
        // 先登记再干活，和命令里的顺序一致（前端拿到 id 立刻点取消也不至于撞空）
        ops.token(&id);
        crate::operation::run_operation(None, ops, id.clone(), k, paths, rename);
        Ok(id)
    }

    /// 请求取消（与 `cancel_operation` 命令同一条路径）。
    pub fn call_cancel_operation(ops: &Operations, operation_id: &str) -> bool {
        ops.cancel(operation_id)
    }

    /// 拿任务快照（与 `operation_state` 命令同一条路径）。
    pub fn call_operation_state(ops: &Operations, operation_id: &str) -> Option<OperationProgress> {
        ops.snapshot(operation_id)
    }

    /// 分页列目录（与 `list_directory_paged` 命令同一条路径）。
    pub fn call_list_directory_paged(
        path: &str,
        page: usize,
        page_size: usize,
        show_hidden: bool,
    ) -> Result<crate::commands::PagedDirectory, String> {
        crate::commands::list_directory_paged_blocking(path, page, page_size, show_hidden)
    }
    pub fn call_search_files(
        path: &str,
        query: &str,
    ) -> Result<Vec<crate::commands::SearchResultItem>, String> {
        crate::commands::search_files_blocking(path, query)
    }
    pub fn call_secure_delete_file(path: &str, passes: Option<u32>) -> Result<(), String> {
        crate::commands::secure_delete_file_blocking(path, passes)
    }
    pub fn call_set_file_permissions(path: &str, mode: u32) -> Result<(), String> {
        crate::commands::set_file_permissions(path, mode)
    }
    pub fn call_calculate_file_hash(path: &str, algorithm: &str) -> Result<String, String> {
        crate::commands::calculate_file_hash_blocking(path, algorithm)
    }
    pub fn call_get_directory_size(path: &str) -> Result<u64, String> {
        crate::commands::get_directory_size_blocking(path)
    }
    pub fn call_watermark_pdf(
        input: &str,
        output: &str,
        text: &str,
        opacity: f64,
    ) -> Result<u32, String> {
        crate::doc_cmd::watermark_pdf_checked(
            input.to_string(),
            output.to_string(),
            text.to_string(),
            opacity,
        )
    }
    pub fn call_compress_pdf(
        input: &str,
        output: &str,
        quality: u8,
        max_dimension: u32,
    ) -> Result<cap_doc::CompressReport, String> {
        crate::doc_cmd::compress_pdf_checked(
            input.to_string(),
            output.to_string(),
            Some(quality),
            Some(max_dimension),
        )
    }

    pub fn call_pdf_to_word(
        input: &str,
        output: &str,
    ) -> Result<crate::pdf_convert::PdfConvertReport, String> {
        crate::pdf_convert::pdf_to_word_checked(input.to_string(), output.to_string())
    }

    pub fn call_pdf_to_excel(
        input: &str,
        output: &str,
    ) -> Result<crate::pdf_convert::PdfConvertReport, String> {
        crate::pdf_convert::pdf_to_excel_checked(input.to_string(), output.to_string())
    }

    /// 图片裁剪命令的命令层桥。
    ///
    /// 走**真实命令函数**（含 path_guard），不是直接调 cap-img ——
    /// 要钉的是「前端传的坐标到 cap-img 之间那条路」，
    /// 而这条路上恰好有一处外部输入直达的崩溃（坐标 u32 溢出）。
    pub fn call_crop_image(
        path: &str,
        dest_path: &str,
        x: u32,
        y: u32,
        w: u32,
        h: u32,
    ) -> Result<(), String> {
        crate::image_utils::crop_image(path, dest_path, x, y, w, h)
    }

    /// 图片信息命令的命令层桥（只回成功与否，不暴露结构体）。
    ///
    /// `get_image_info` 走 `cap_img::info` ⇒ 里面有 EXIF 解析，
    /// 而 EXIF 的偏移量是**图片文件里的字节** ⇒ 畸形图片能让它崩。
    pub fn call_get_image_info(path: &str) -> Result<(), String> {
        crate::image_utils::get_image_info_blocking(path).map(|_| ())
    }
}

#[cfg(test)]
mod handler_registration_tests {
    /// **写进文件 ≠ 注册进 handler。**
    ///
    /// Tauri 是在运行时查这张表的：命令函数存在但没写进 `generate_handler!`，
    /// 编译期一点提示都没有，前端 invoke 时才报 "command xxx not found"。
    /// 台账里 T2-05/T2-06/T3-04 记的就是"注册表里有符号 ≠ 注册了"这个坑，
    /// 所以这里直接把源码翻开查一遍。
    #[test]
    fn new_commands_are_registered_in_the_invoke_handler() {
        let src = include_str!("lib.rs");
        let anchor = "invoke_handler(tauri::generate_handler![";
        let start = src
            .find(anchor)
            .expect("找不到 invoke_handler(tauri::generate_handler![ 这一段");
        let end = src[start..]
            .find(']')
            .expect("generate_handler! 的块没有闭合")
            + start;
        let block = &src[start..end];

        for cmd in [
            "operation::batch_operation",
            "operation::cancel_operation",
            "operation::operation_state",
            "commands::list_directory_paged",
        ] {
            assert!(
                block.contains(cmd),
                "命令 {} 没有注册进 invoke_handler",
                cmd
            );
        }
    }

    /// managed state 也得挂上：命令签名里的 `State<'_, Operations>` 拿不到状态，
    /// 运行时才会炸。
    #[test]
    fn operation_registry_is_managed_state() {
        let src = include_str!("lib.rs");
        assert!(
            src.contains(".manage(operation::Operations::default())"),
            "Operations 没有挂成 managed state"
        );
    }
}
