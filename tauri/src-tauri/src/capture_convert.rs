//! Conversion of captured PipeWire video frames into the tightly packed,
//! top-down RGBA layout consumed by `ImageData`/`putImageData` in the injected
//! page script.

/// Source pixel layout of a captured frame.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PixelFormat {
    Bgra,
    Bgrx,
    Rgba,
    Rgbx,
}

/// Largest accepted frame width or height, in pixels.
const MAX_DIMENSION: u32 = 8192;
const BYTES_PER_PIXEL: usize = 4;

/// Convert one video frame to tightly packed RGBA (width*height*4 bytes).
///
/// `stride` is the source row stride in bytes and may be negative or larger
/// than width*4. A negative stride means the rows are stored bottom-up: the
/// first row in memory is the bottom row of the image.
pub fn to_rgba(
    src: &[u8],
    width: u32,
    height: u32,
    stride: i32,
    format: PixelFormat,
) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 {
        return Err("frame dimensions must be non-zero".to_string());
    }
    if width > MAX_DIMENSION || height > MAX_DIMENSION {
        return Err(format!(
            "frame dimensions {}x{} exceed the {} pixel limit",
            width, height, MAX_DIMENSION
        ));
    }
    if stride == 0 {
        return Err("row stride must be non-zero".to_string());
    }

    // width <= MAX_DIMENSION, so this cannot overflow even on 32-bit targets.
    let row_bytes = width as usize * BYTES_PER_PIXEL;
    // unsigned_abs keeps i32::MIN from panicking on negation.
    let abs_stride = stride.unsigned_abs() as u64;
    if abs_stride < row_bytes as u64 {
        return Err(format!(
            "row stride {} is smaller than one row of {} bytes",
            abs_stride, row_bytes
        ));
    }

    // The buffer must hold the last row's offset plus one full row. The
    // formula is the same for both stride signs; only the row order differs.
    let required = (height as u64 - 1) * abs_stride + row_bytes as u64;
    if (src.len() as u64) < required {
        return Err(format!(
            "source buffer is too short: {} bytes required, {} available",
            required,
            src.len()
        ));
    }

    let out_len = (width as usize)
        .checked_mul(height as usize)
        .and_then(|pixels| pixels.checked_mul(BYTES_PER_PIXEL))
        .ok_or_else(|| "frame size overflows usize".to_string())?;
    let mut out = Vec::with_capacity(out_len);

    let abs_stride = abs_stride as usize;
    let height = height as usize;
    let bottom_up = stride < 0;

    for y in 0..height {
        // With a negative stride the first row in memory is the bottom row.
        let row = if bottom_up { height - 1 - y } else { y };
        let start = row
            .checked_mul(abs_stride)
            .ok_or_else(|| "row offset overflows usize".to_string())?;
        let end = start
            .checked_add(row_bytes)
            .ok_or_else(|| "row offset overflows usize".to_string())?;
        let src_row = src
            .get(start..end)
            .ok_or_else(|| "source buffer is too short".to_string())?;

        for px in src_row.chunks_exact(BYTES_PER_PIXEL) {
            // chunks_exact guarantees four bytes; the pattern keeps this
            // panic-free without indexing.
            if let [c0, c1, c2, c3] = px {
                let (r, g, b, a) = match format {
                    PixelFormat::Bgra => (*c2, *c1, *c0, *c3),
                    PixelFormat::Bgrx => (*c2, *c1, *c0, u8::MAX),
                    PixelFormat::Rgba => (*c0, *c1, *c2, *c3),
                    PixelFormat::Rgbx => (*c0, *c1, *c2, u8::MAX),
                };
                out.extend_from_slice(&[r, g, b, a]);
            }
        }
    }

    debug_assert_eq!(out.len(), out_len);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Four pixels in memory order, row-major, no padding.
    const TWO_BY_TWO: [u8; 16] = [
        1, 2, 3, 4, 5, 6, 7, 8, //
        9, 10, 11, 12, 13, 14, 15, 16,
    ];

    #[test]
    fn converts_2x2_bgra() {
        let got = to_rgba(&TWO_BY_TWO, 2, 2, 8, PixelFormat::Bgra).unwrap();
        let want = vec![
            3, 2, 1, 4, 7, 6, 5, 8, //
            11, 10, 9, 12, 15, 14, 13, 16,
        ];
        assert_eq!(got, want);
    }

    #[test]
    fn converts_2x2_bgrx() {
        let got = to_rgba(&TWO_BY_TWO, 2, 2, 8, PixelFormat::Bgrx).unwrap();
        let want = vec![
            3, 2, 1, 255, 7, 6, 5, 255, //
            11, 10, 9, 255, 15, 14, 13, 255,
        ];
        assert_eq!(got, want);
    }

    #[test]
    fn converts_2x2_rgba() {
        let got = to_rgba(&TWO_BY_TWO, 2, 2, 8, PixelFormat::Rgba).unwrap();
        assert_eq!(got, TWO_BY_TWO.to_vec());
    }

    #[test]
    fn converts_2x2_rgbx() {
        let got = to_rgba(&TWO_BY_TWO, 2, 2, 8, PixelFormat::Rgbx).unwrap();
        let want = vec![
            1, 2, 3, 255, 5, 6, 7, 255, //
            9, 10, 11, 255, 13, 14, 15, 255,
        ];
        assert_eq!(got, want);
    }

    #[test]
    fn ignores_row_padding() {
        let src = [
            1, 2, 3, 4, 5, 6, 7, 8, 99, 99, 99, 99, // row 0 + padding
            9, 10, 11, 12, 13, 14, 15, 16, 88, 88, 88, 88, // row 1 + padding
        ];
        let got = to_rgba(&src, 2, 2, 12, PixelFormat::Bgra).unwrap();
        let want = vec![
            3, 2, 1, 4, 7, 6, 5, 8, //
            11, 10, 9, 12, 15, 14, 13, 16,
        ];
        assert_eq!(got, want);
    }

    #[test]
    fn negative_stride_flips_row_order() {
        // Memory holds the bottom row first, then the top row.
        let src = [
            1, 2, 3, 4, 5, 6, 7, 8, // bottom row (y = 1)
            9, 10, 11, 12, 13, 14, 15, 16, // top row (y = 0)
        ];
        let got = to_rgba(&src, 2, 2, -8, PixelFormat::Rgba).unwrap();
        let want = vec![
            9, 10, 11, 12, 13, 14, 15, 16, //
            1, 2, 3, 4, 5, 6, 7, 8,
        ];
        assert_eq!(got, want);
    }

    #[test]
    fn rejects_short_buffer_positive_stride() {
        assert!(to_rgba(&TWO_BY_TWO[..15], 2, 2, 8, PixelFormat::Rgba).is_err());
    }

    #[test]
    fn rejects_short_buffer_negative_stride() {
        assert!(to_rgba(&TWO_BY_TWO[..15], 2, 2, -8, PixelFormat::Rgba).is_err());
    }

    #[test]
    fn rejects_zero_dimensions() {
        assert!(to_rgba(&TWO_BY_TWO, 0, 2, 8, PixelFormat::Rgba).is_err());
        assert!(to_rgba(&TWO_BY_TWO, 2, 0, 8, PixelFormat::Rgba).is_err());
        assert!(to_rgba(&[], 0, 0, 8, PixelFormat::Rgba).is_err());
    }

    #[test]
    fn rejects_zero_stride() {
        assert!(to_rgba(&TWO_BY_TWO, 2, 2, 0, PixelFormat::Rgba).is_err());
    }

    #[test]
    fn rejects_stride_smaller_than_row() {
        assert!(to_rgba(&TWO_BY_TWO, 2, 2, 7, PixelFormat::Rgba).is_err());
        assert!(to_rgba(&TWO_BY_TWO, 2, 2, -7, PixelFormat::Rgba).is_err());
        assert!(to_rgba(&TWO_BY_TWO, 2, 2, 4, PixelFormat::Rgba).is_err());
        assert!(to_rgba(&TWO_BY_TWO, 2, 2, -4, PixelFormat::Rgba).is_err());
    }

    #[test]
    fn rejects_oversized_dimensions() {
        let src = vec![0u8; 8193 * 4];
        assert!(to_rgba(&src, 8193, 1, 8193 * 4, PixelFormat::Rgba).is_err());
        assert!(to_rgba(&[], 1, 8193, 8, PixelFormat::Rgba).is_err());
        assert!(to_rgba(&[], u32::MAX, 1, 8, PixelFormat::Rgba).is_err());
    }

    #[test]
    fn preserves_or_forces_alpha() {
        let src = [1u8, 2, 3, 4];
        assert_eq!(
            to_rgba(&src, 1, 1, 4, PixelFormat::Bgra).unwrap(),
            vec![3, 2, 1, 4]
        );
        assert_eq!(
            to_rgba(&src, 1, 1, 4, PixelFormat::Rgba).unwrap(),
            vec![1, 2, 3, 4]
        );
        assert_eq!(
            to_rgba(&src, 1, 1, 4, PixelFormat::Bgrx).unwrap(),
            vec![3, 2, 1, 255]
        );
        assert_eq!(
            to_rgba(&src, 1, 1, 4, PixelFormat::Rgbx).unwrap(),
            vec![1, 2, 3, 255]
        );
    }

    #[test]
    fn extreme_strides_do_not_panic() {
        let src = [1u8, 2, 3, 4];
        // With a single row the stride magnitude is irrelevant.
        assert_eq!(
            to_rgba(&src, 1, 1, i32::MIN, PixelFormat::Rgba).unwrap(),
            src.to_vec()
        );
        assert_eq!(
            to_rgba(&src, 1, 1, i32::MAX, PixelFormat::Rgba).unwrap(),
            src.to_vec()
        );
        // More rows need more bytes than available: an error, not a panic.
        assert!(to_rgba(&src, 1, 2, i32::MIN, PixelFormat::Rgba).is_err());
        assert!(to_rgba(&src, 1, 2, i32::MAX, PixelFormat::Rgba).is_err());
    }

    #[test]
    fn accepts_maximum_width() {
        let src: Vec<u8> = (0..MAX_DIMENSION as usize * BYTES_PER_PIXEL)
            .map(|i| (i % 251) as u8)
            .collect();
        let got = to_rgba(&src, MAX_DIMENSION, 1, src.len() as i32, PixelFormat::Rgba).unwrap();
        assert_eq!(got.len(), src.len());
        assert_eq!(got, src);
    }
}
