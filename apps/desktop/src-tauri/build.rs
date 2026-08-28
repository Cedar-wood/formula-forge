fn main() {
    let output = std::path::PathBuf::from(
        std::env::var_os("OUT_DIR").expect("Cargo did not provide OUT_DIR"),
    );
    let icon = output.join("formula-forge-placeholder.ico");
    std::fs::write(&icon, placeholder_icon()).expect("failed to write generated Windows icon");
    let attributes = tauri_build::Attributes::new().windows_attributes(
        tauri_build::WindowsAttributes::new().window_icon_path(icon),
    );
    tauri_build::try_build(attributes).expect("failed to prepare Tauri build metadata");
}

// Keeps `cargo check` self-contained without committing an opaque binary.
// Release packaging must replace this generated mark with reviewed brand assets.
fn placeholder_icon() -> Vec<u8> {
    const WIDTH: usize = 16;
    const HEIGHT: usize = 16;
    let bitmap_bytes = WIDTH * HEIGHT * 4;
    let mask_bytes = 4 * HEIGHT;
    let resource_bytes = 40 + bitmap_bytes + mask_bytes;
    let mut icon = Vec::with_capacity(22 + resource_bytes);

    push_u16(&mut icon, 0);
    push_u16(&mut icon, 1);
    push_u16(&mut icon, 1);
    icon.extend_from_slice(&[WIDTH as u8, HEIGHT as u8, 0, 0]);
    push_u16(&mut icon, 1);
    push_u16(&mut icon, 32);
    push_u32(&mut icon, resource_bytes as u32);
    push_u32(&mut icon, 22);

    push_u32(&mut icon, 40);
    push_u32(&mut icon, WIDTH as u32);
    push_u32(&mut icon, (HEIGHT * 2) as u32);
    push_u16(&mut icon, 1);
    push_u16(&mut icon, 32);
    push_u32(&mut icon, 0);
    push_u32(&mut icon, bitmap_bytes as u32);
    icon.extend_from_slice(&[0; 16]);
    for y in 0..HEIGHT {
        for x in 0..WIDTH {
            let accent = ((x + y) * 2) as u8;
            icon.extend_from_slice(&[62 + accent, 104 + accent, 31 + accent, 255]);
        }
    }
    icon.resize(icon.len() + mask_bytes, 0);
    icon
}

fn push_u16(target: &mut Vec<u8>, value: u16) {
    target.extend_from_slice(&value.to_le_bytes());
}

fn push_u32(target: &mut Vec<u8>, value: u32) {
    target.extend_from_slice(&value.to_le_bytes());
}
