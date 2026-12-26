//! 一次性探针：打印 screenshots crate 看到的显示器参数（临时诊断用）。
#[cfg(test)]
mod probes {
    #[test]
    fn print_screen_info() {
        let screens = screenshots::Screen::all().expect("enum screens");
        for s in &screens {
            let d = &s.display_info;
            println!(
                "id={} x={} y={} w={} h={} scale={} primary={:?}",
                d.id, d.x, d.y, d.width, d.height, d.scale_factor, d.is_primary
            );
            let img = s.capture().expect("capture");
            println!("  captured: {}x{}", img.width(), img.height());
        }
    }
}
