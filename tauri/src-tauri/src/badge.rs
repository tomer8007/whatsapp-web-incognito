//! Unread-count badge painted onto the tray icon.
//!
//! Port of the glyph half of `app/electron/tray.js`: a 7x9 pixel font for digits and
//! '+', painted bottom-right over the base icon, capped at "9+". Tauri has no OS badge
//! API, so the tray icon is the one badge we can implement portably; the audit records
//! the platform-specific dock/taskbar equivalents as a separate decision.
//!
//! Unlike Electron, no PNG round-trip is needed: Tauri's `Image` is raw RGBA.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use tauri::image::Image;

/// 7x9 bold pixel font. Each row is a bit string, '1' = lit.
fn glyph(c: char) -> Option<[&'static str; 9]> {
    Some(match c {
        '0' => ["0111110","1100011","1100011","1100011","1100011","1100011","1100011","1100011","0111110"],
        '1' => ["0011100","0111100","0001100","0001100","0001100","0001100","0001100","0001100","0111110"],
        '2' => ["0111110","1100011","0000011","0000110","0001100","0011000","0110000","1100000","1111111"],
        '3' => ["0111110","1100011","0000011","0000011","0011110","0000011","0000011","1100011","0111110"],
        '4' => ["0000110","0001110","0011110","0110110","1100110","1111111","0000110","0000110","0000110"],
        '5' => ["1111111","1100000","1100000","1111110","0000011","0000011","0000011","1100011","0111110"],
        '6' => ["0011110","0110000","1100000","1100000","1111110","1100011","1100011","1100011","0111110"],
        '7' => ["1111111","0000011","0000110","0001100","0011000","0011000","0110000","0110000","0110000"],
        '8' => ["0111110","1100011","1100011","1100011","0111110","1100011","1100011","1100011","0111110"],
        '9' => ["0111110","1100011","1100011","1100011","0111111","0000011","0000011","0000110","0011100"],
        '+' => ["0000000","0001100","0001100","0001100","1111111","1111111","0001100","0001100","0000000"],
        _ => return None,
    })
}

pub fn label_for(count: u64) -> String {
    if count > 9 { "9+".to_string() } else { count.to_string() }
}

/// WhatsApp encodes unread messages as a "(N)" title prefix. Same regex semantics as
/// the Electron shell (`^\((\d+)\)`), including 0 for anything unparseable.
pub fn parse_title_count(title: &str) -> u64 {
    let t = title.trim_start();
    if !t.starts_with('(') {
        return 0;
    }
    let Some(end) = t.find(')') else { return 0 };
    t[1..end].parse::<u64>().unwrap_or(0)
}

fn set_pixel(rgba: &mut [u8], size: u32, x: i32, y: i32, r: u8, g: u8, b: u8, a: u8) {
    if x < 0 || y < 0 || x >= size as i32 || y >= size as i32 {
        return;
    }
    let idx = ((y as u32 * size + x as u32) * 4) as usize;
    rgba[idx] = r;
    rgba[idx + 1] = g;
    rgba[idx + 2] = b;
    rgba[idx + 3] = a;
}

/// Paint the badge in place. `count == 0` is a no-op, matching Electron's guard.
///
/// The glyph scale follows the icon size so a 128px icon does not get a 9px speck:
/// the Electron icon is 24px and is the proportion this reproduces.
pub fn paint(rgba: &mut [u8], size: u32, count: u64) {
    if count == 0 || size == 0 || rgba.len() < (size * size * 4) as usize {
        return;
    }
    let label = label_for(count);
    let scale = ((size as f64 / 24.0).round() as i32).max(1);
    let gap = scale;
    let glyph_h = 9 * scale;
    let glyph_w: i32 = label
        .chars()
        .map(|c| glyph(c).map(|g| g[0].len() as i32).unwrap_or(0) * scale)
        .sum::<i32>()
        + gap * (label.chars().count() as i32 - 1);
    let start_x = size as i32 - glyph_w - scale;
    let start_y = size as i32 - glyph_h - scale;

    let mut blocks: Vec<(i32, i32)> = Vec::new();
    let mut offset_x = 0;
    for c in label.chars() {
        let Some(g) = glyph(c) else { continue };
        let gw = g[0].len() as i32;
        for (gy, row) in g.iter().enumerate() {
            for gx in 0..gw {
                if row.as_bytes()[gx as usize] == b'1' {
                    blocks.push((start_x + offset_x + gx * scale, start_y + gy as i32 * scale));
                }
            }
        }
        offset_x += (gw + 1) * scale;
    }

    // Yellow outline first, then black fill, so the fill always wins.
    let radius = 3 * scale;
    for &(bx, by) in &blocks {
        for dy in -radius..=radius {
            for dx in -radius..=radius {
                if dx == 0 && dy == 0 {
                    continue;
                }
                for py in 0..scale {
                    for px in 0..scale {
                        set_pixel(rgba, size, bx + dx + px, by + dy + py, 255, 220, 0, 230);
                    }
                }
            }
        }
    }
    for &(bx, by) in &blocks {
        for py in 0..scale {
            for px in 0..scale {
                set_pixel(rgba, size, bx + px, by + py, 0, 0, 0, 255);
            }
        }
    }
}

/// Decoded base icon, cached: title changes are frequent and PNG decode is not.
fn base_icon() -> Option<(Vec<u8>, u32)> {
    static BASE: OnceLock<Option<(Vec<u8>, u32)>> = OnceLock::new();
    BASE.get_or_init(|| {
        let image = Image::from_bytes(crate::artifacts::ICON).ok()?;
        let width = image.width();
        if image.height() != width {
            return None;
        }
        Some((image.rgba().to_vec(), width))
    })
    .clone()
}

pub fn icon_for(count: u64) -> Option<Image<'static>> {
    let (base, size) = base_icon()?;
    let mut rgba = base;
    paint(&mut rgba, size, count);
    Some(Image::new_owned(rgba, size, size))
}

/// Apply a document-title change to the tray icon and tooltip.
pub fn update_from_title(app: &tauri::AppHandle, title: &str) {
    static LAST: AtomicU64 = AtomicU64::new(u64::MAX);
    let count = parse_title_count(title);
    if LAST.swap(count, Ordering::Relaxed) == count {
        return;
    }
    let Some(tray) = app.tray_by_id(crate::tray::TRAY_ID) else { return };
    if let Some(icon) = icon_for(count) {
        let _ = tray.set_icon(Some(icon));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glyphs_are_seven_by_nine_bitmaps() {
        for c in "0123456789+".chars() {
            let g = glyph(c).unwrap();
            assert_eq!(g.len(), 9, "{c}");
            for row in g {
                assert_eq!(row.len(), 7, "{c}");
                assert!(row.bytes().all(|b| b == b'0' || b == b'1'), "{c}");
            }
        }
        assert!(glyph('x').is_none());
    }

    #[test]
    fn labels_cap_at_nine_plus() {
        assert_eq!(label_for(0), "0");
        assert_eq!(label_for(1), "1");
        assert_eq!(label_for(9), "9");
        assert_eq!(label_for(10), "9+");
        assert_eq!(label_for(99), "9+");
    }

    #[test]
    fn title_parsing_matches_the_electron_prefix_rule() {
        assert_eq!(parse_title_count("(3) WhatsApp"), 3);
        assert_eq!(parse_title_count("(12) WhatsApp"), 12);
        assert_eq!(parse_title_count("WhatsApp"), 0);
        assert_eq!(parse_title_count("(x) WhatsApp"), 0);
        assert_eq!(parse_title_count(""), 0);
        assert_eq!(parse_title_count("(7)"), 7);
    }

    #[test]
    fn painting_is_deterministic_and_zero_is_a_noop() {
        let mut a = vec![0u8; 24 * 24 * 4];
        paint(&mut a, 24, 3);
        let mut b = vec![0u8; 24 * 24 * 4];
        paint(&mut b, 24, 3);
        assert_eq!(a, b);
        assert!(a.chunks(4).any(|p| p[3] > 0), "badge painted nothing");

        let untouched = vec![7u8; 24 * 24 * 4];
        let mut c = untouched.clone();
        paint(&mut c, 24, 0);
        assert_eq!(c, untouched);
    }

    #[test]
    fn larger_icons_scale_the_glyph() {
        let mut small = vec![0u8; 24 * 24 * 4];
        let mut large = vec![0u8; 96 * 96 * 4];
        paint(&mut small, 24, 1);
        paint(&mut large, 96, 1);
        let lit = |v: &[u8]| v.chunks(4).filter(|p| p[3] > 0).count();
        assert!(lit(&large) > lit(&small) * 4);
    }
}
