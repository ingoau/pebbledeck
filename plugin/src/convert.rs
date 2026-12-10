//! Turning OpenDeck's key images (data URLs, normally 144x144 JPEG) into the
//! bytes the watch draws.

use base64::Engine;
use image::{RgbImage, imageops::FilterType};

/// Pixel formats the watch reports (must match IMG_FORMAT in pebbledeck.c).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    /// One GColor8 byte per pixel (0b11rrggbb).
    Color,
    /// 1 bit per pixel (1 = white), rows padded to a byte, leftmost pixel in
    /// the lowest bit.
    Mono,
}

impl Format {
    pub fn from_wire(value: i64) -> Option<Format> {
        match value {
            8 => Some(Format::Color),
            1 => Some(Format::Mono),
            _ => None,
        }
    }
}

/// What a watch can show: square images of `side` pixels.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Caps {
    pub side: u32,
    pub format: Format,
}

/// Largest image side a watch may ask for (emery tiles are about 62 pixels).
pub const MAX_SIDE: u32 = 96;

/// What to show on one key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Tile {
    /// A single colour (0xRRGGBB); also used for keys without an image.
    Flat(u32),
    /// Image bytes in the watch's format.
    Image(Vec<u8>),
}

/// Decode a `data:image/...;base64,...` URL.
pub fn decode_data_url(url: &str) -> Option<RgbImage> {
    let (head, data) = url.split_once(',')?;
    if !head.starts_with("data:image/") || !head.ends_with(";base64") {
        return None;
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(data.trim()).ok()?;
    // OpenDeck's images are 144x144; anything far bigger is refused rather
    // than decoded. A decoder panic on a broken file just skips the image.
    std::panic::catch_unwind(|| {
        let mut reader = image::ImageReader::new(std::io::Cursor::new(&bytes[..])).with_guessed_format().ok()?;
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(MAX_DECODE_SIDE);
        limits.max_image_height = Some(MAX_DECODE_SIDE);
        limits.max_alloc = Some(MAX_DECODE_BYTES);
        reader.limits(limits);
        Some(reader.decode().ok()?.to_rgb8())
    })
    .ok()
    .flatten()
}

/// Largest image width or height we decode.
const MAX_DECODE_SIDE: u32 = 1024;
/// Most memory the decoder may use for one image.
const MAX_DECODE_BYTES: u64 = 16 * 1024 * 1024;

/// Scale to a `side` x `side` square, keeping the aspect ratio (black bars).
fn fit_square(img: &RgbImage, side: u32) -> RgbImage {
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return RgbImage::new(side, side);
    }
    if w == side && h == side {
        return img.clone();
    }
    let (nw, nh) = if w >= h {
        (side, ((h as u64 * side as u64) / w as u64).max(1) as u32)
    } else {
        (((w as u64 * side as u64) / h as u64).max(1) as u32, side)
    };
    let scaled = image::imageops::resize(img, nw, nh, FilterType::Triangle);
    if nw == side && nh == side {
        return scaled;
    }
    let mut out = RgbImage::new(side, side);
    image::imageops::overlay(&mut out, &scaled, ((side - nw) / 2) as i64, ((side - nh) / 2) as i64);
    out
}

/// Nearest of the Pebble's 64 colours as a GColor8 byte.
fn gcolor8(r: u8, g: u8, b: u8) -> u8 {
    let q = |v: u8| ((v as u32 + 42) / 85).min(3) as u8;
    0xc0 | (q(r) << 4) | (q(g) << 2) | q(b)
}

/// 0xRRGGBB of a GColor8 byte.
fn gcolor8_rgb(c: u8) -> u32 {
    let e = |v: u8| (v as u32 & 3) * 85;
    (e(c >> 4) << 16) | (e(c >> 2) << 8) | e(c)
}

fn to_color(img: &RgbImage) -> Vec<u8> {
    img.pixels().map(|p| gcolor8(p[0], p[1], p[2])).collect()
}

/// Floyd-Steinberg dithered black and white.
fn to_mono(img: &RgbImage) -> Vec<u8> {
    let (w, h) = (img.width() as usize, img.height() as usize);
    let mut lum: Vec<f32> = img
        .pixels()
        .map(|p| 0.299 * p[0] as f32 + 0.587 * p[1] as f32 + 0.114 * p[2] as f32)
        .collect();
    let row_bytes = w.div_ceil(8);
    let mut out = vec![0u8; row_bytes * h];
    for y in 0..h {
        for x in 0..w {
            let q = y * w + x;
            let white = lum[q] >= 128.0;
            let err = lum[q] - if white { 255.0 } else { 0.0 };
            if white {
                out[y * row_bytes + x / 8] |= 1 << (x % 8);
            }
            if x + 1 < w {
                lum[q + 1] += err * 7.0 / 16.0;
            }
            if y + 1 < h {
                if x > 0 {
                    lum[q + w - 1] += err * 3.0 / 16.0;
                }
                lum[q + w] += err * 5.0 / 16.0;
                if x + 1 < w {
                    lum[q + w + 1] += err / 16.0;
                }
            }
        }
    }
    out
}

/// Convert a key image for a watch. An image that comes out as one colour is
/// sent as just that colour, which is much smaller.
pub fn to_tile(img: &RgbImage, caps: Caps) -> Tile {
    let side = caps.side.clamp(1, MAX_SIDE);
    let small = fit_square(img, side);
    let color = to_color(&small);
    let first = color[0];
    if color.iter().all(|&c| c == first) {
        return Tile::Flat(gcolor8_rgb(first));
    }
    match caps.format {
        Format::Color => Tile::Image(color),
        Format::Mono => Tile::Image(to_mono(&small)),
    }
}

/// Bytes one image takes for these caps (what the watch expects).
#[cfg(test)]
pub fn image_len(caps: Caps) -> usize {
    let side = caps.side as usize;
    match caps.format {
        Format::Color => side * side,
        Format::Mono => side.div_ceil(8) * side,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgb;

    fn data_url(img: &RgbImage, format: image::ImageFormat, mime: &str) -> String {
        let mut buf = std::io::Cursor::new(Vec::new());
        img.write_to(&mut buf, format).unwrap();
        format!(
            "data:{mime};base64,{}",
            base64::engine::general_purpose::STANDARD.encode(buf.into_inner())
        )
    }

    fn sample() -> RgbImage {
        // Red on the left half, white square in the middle.
        RgbImage::from_fn(144, 144, |x, y| {
            if (48..96).contains(&x) && (48..96).contains(&y) {
                Rgb([255, 255, 255])
            } else if x < 72 {
                Rgb([255, 0, 0])
            } else {
                Rgb([0, 0, 0])
            }
        })
    }

    #[test]
    fn decodes_jpeg_and_png_data_urls() {
        let img = sample();
        let jpeg = decode_data_url(&data_url(&img, image::ImageFormat::Jpeg, "image/jpeg")).unwrap();
        assert_eq!(jpeg.dimensions(), (144, 144));
        let png = decode_data_url(&data_url(&img, image::ImageFormat::Png, "image/png")).unwrap();
        assert_eq!(png.get_pixel(0, 0), &Rgb([255, 0, 0]));
        assert!(decode_data_url("data:image/svg+xml;base64,PHN2Zz4=").is_none());
        assert!(decode_data_url("http://example.com/x.png").is_none());
        assert!(decode_data_url("data:image/png;base64,!!!").is_none());
        let huge = RgbImage::new(MAX_DECODE_SIDE + 1, 4);
        assert!(decode_data_url(&data_url(&huge, image::ImageFormat::Png, "image/png")).is_none());
    }

    #[test]
    fn colour_images_use_the_64_colours() {
        let caps = Caps { side: 45, format: Format::Color };
        let Tile::Image(bytes) = to_tile(&sample(), caps) else { panic!("expected an image") };
        assert_eq!(bytes.len(), image_len(caps));
        assert_eq!(bytes[0], 0xf0); // red
        assert_eq!(bytes[44], 0xc0); // black
        assert_eq!(bytes[22 * 45 + 22], 0xff); // white
    }

    #[test]
    fn mono_images_are_packed_and_dithered() {
        let caps = Caps { side: 45, format: Format::Mono };
        let Tile::Image(bytes) = to_tile(&sample(), caps) else { panic!("expected an image") };
        assert_eq!(bytes.len(), 6 * 45);
        // Centre pixel is white, right edge black.
        assert_eq!(bytes[22 * 6 + 2] >> 6 & 1, 1);
        assert_eq!(bytes[6 - 1] >> 4 & 1, 0);
    }

    #[test]
    fn flat_images_become_a_colour() {
        let blue = RgbImage::from_pixel(144, 144, Rgb([0, 0, 250]));
        let caps = Caps { side: 45, format: Format::Color };
        assert_eq!(to_tile(&blue, caps), Tile::Flat(0x0000ff));
        let black = RgbImage::from_pixel(144, 144, Rgb([3, 2, 1]));
        assert_eq!(to_tile(&black, Caps { side: 30, format: Format::Mono }), Tile::Flat(0));
    }

    #[test]
    fn non_square_images_are_letterboxed() {
        let wide = RgbImage::from_pixel(200, 100, Rgb([255, 255, 255]));
        let out = fit_square(&wide, 40);
        assert_eq!(out.dimensions(), (40, 40));
        assert_eq!(out.get_pixel(20, 0), &Rgb([0, 0, 0]));
        assert_eq!(out.get_pixel(20, 20), &Rgb([255, 255, 255]));
    }

    #[test]
    fn gcolor_round_trip() {
        assert_eq!(gcolor8(255, 0, 0), 0xf0);
        assert_eq!(gcolor8(170, 85, 0), 0xe4);
        assert_eq!(gcolor8_rgb(0xe4), 0xaa5500);
        assert_eq!(gcolor8_rgb(0xff), 0xffffff);
    }
}
