//! 图片文件层(设计文档 7.4):哈希命名、去重、类型/大小校验、文件名白名单。
//!
//! 正文里只存文件名;页面通过 `noteimg` 协议读取,协议处理里必须先过 `is_valid_name`,
//! 杜绝路径穿越。

use crate::error::{Error, Result};
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::fs;
use std::path::Path;

/// 单张图片上限:20 MB
pub const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;

const EXTS: [&str; 5] = ["png", "jpg", "gif", "webp", "bmp"];

/// 文件名 = SHA-256 前 32 位十六进制 + 扩展名
const HASH_HEX_LEN: usize = 32;

/// 文件名白名单:`^[0-9a-f]{32}\.(png|jpg|gif|webp|bmp)$`
pub fn is_valid_name(name: &str) -> bool {
    let Some((stem, ext)) = name.split_once('.') else {
        return false;
    };
    stem.len() == HASH_HEX_LEN
        && stem.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && EXTS.contains(&ext)
}

/// 按文件头识别真实格式。扩展名只是提示,以内容为准。
pub fn sniff_ext(data: &[u8]) -> Option<&'static str> {
    if data.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some("png")
    } else if data.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("jpg")
    } else if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        Some("gif")
    } else if data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        Some("webp")
    } else if data.starts_with(b"BM") {
        Some("bmp")
    } else {
        None
    }
}

pub fn mime_for(name: &str) -> &'static str {
    match name.rsplit('.').next() {
        Some("png") => "image/png",
        Some("jpg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        _ => "application/octet-stream",
    }
}

fn hash_name(data: &[u8], ext: &str) -> String {
    let digest = Sha256::digest(data);
    let mut name = String::with_capacity(HASH_HEX_LEN + 1 + ext.len());
    for byte in &digest[..HASH_HEX_LEN / 2] {
        let _ = write!(name, "{byte:02x}");
    }
    name.push('.');
    name.push_str(ext);
    name
}

/// 保存图片,返回文件名。相同内容自动去重;先写临时文件再重命名,避免写一半。
pub fn save(dir: &Path, data: &[u8]) -> Result<String> {
    if data.is_empty() {
        return Err("图片内容为空".into());
    }
    if data.len() > MAX_IMAGE_BYTES {
        return Err(format!("图片超过 {} MB 上限", MAX_IMAGE_BYTES / 1024 / 1024).into());
    }
    let ext = sniff_ext(data).ok_or_else(|| Error::from("无法识别的图片格式(支持 png / jpg / gif / webp / bmp)"))?;
    let name = hash_name(data, ext);

    fs::create_dir_all(dir)?;
    let target = dir.join(&name);
    if target.exists() {
        return Ok(name);
    }
    let tmp = dir.join(format!("{name}.tmp"));
    fs::write(&tmp, data)?;
    fs::rename(&tmp, &target)?;
    Ok(name)
}

/// 读取图片。文件名不合法或文件不存在都返回 None。
pub fn read(dir: &Path, name: &str) -> Option<Vec<u8>> {
    if !is_valid_name(name) {
        return None;
    }
    fs::read(dir.join(name)).ok()
}

/// 删除一批图片文件(忽略不合法的名字和已不存在的文件),返回实际删除的数量。
pub fn remove_all(dir: &Path, names: &[String]) -> usize {
    names
        .iter()
        .filter(|n| is_valid_name(n))
        .filter(|n| fs::remove_file(dir.join(n)).is_ok())
        .count()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    const PNG_HEADER: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

    fn png(extra: &[u8]) -> Vec<u8> {
        let mut v = PNG_HEADER.to_vec();
        v.extend_from_slice(extra);
        v
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "quicknote-test-{tag}-{}-{}",
            std::process::id(),
            crate::logger::now_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn name_whitelist_accepts_only_hash_plus_known_ext() {
        let good = "0123456789abcdef0123456789abcdef";
        for ext in EXTS {
            assert!(is_valid_name(&format!("{good}.{ext}")), "{ext}");
        }
        assert!(!is_valid_name(&format!("{good}.exe")));
        assert!(!is_valid_name(&format!("{good}.PNG")), "扩展名必须小写");
        assert!(!is_valid_name(&format!("{}.png", good.to_uppercase())), "哈希必须小写");
        assert!(!is_valid_name("0123456789abcdef0123456789abcde.png"), "31 位");
        assert!(!is_valid_name("0123456789abcdef0123456789abcdef0.png"), "33 位");
        assert!(!is_valid_name(&format!("{good}.png.exe")));
        assert!(!is_valid_name(""));
        assert!(!is_valid_name("noext"));
    }

    #[test]
    fn name_whitelist_rejects_path_traversal() {
        let good = "0123456789abcdef0123456789abcdef.png";
        assert!(!is_valid_name(&format!("../{good}")));
        assert!(!is_valid_name(&format!("..\\{good}")));
        assert!(!is_valid_name(&format!("sub/{good}")));
        assert!(!is_valid_name(&format!("{good}/")));
        assert!(!is_valid_name("..\\..\\Windows\\System32\\config\\SAM"));
        assert!(!is_valid_name("%2e%2e%2fsecret.png"));
        assert!(!is_valid_name(&format!("{good}\0")));
    }

    #[test]
    fn sniff_recognizes_supported_formats() {
        assert_eq!(sniff_ext(&png(b"xx")), Some("png"));
        assert_eq!(sniff_ext(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("jpg"));
        assert_eq!(sniff_ext(b"GIF89a...."), Some("gif"));
        assert_eq!(sniff_ext(b"GIF87a...."), Some("gif"));
        assert_eq!(sniff_ext(b"RIFF\x00\x00\x00\x00WEBPVP8 "), Some("webp"));
        assert_eq!(sniff_ext(b"BM\x00\x00"), Some("bmp"));
    }

    #[test]
    fn sniff_rejects_other_content() {
        assert_eq!(sniff_ext(b""), None);
        assert_eq!(sniff_ext(b"hello world"), None);
        assert_eq!(sniff_ext(b"MZ\x90\x00"), None, "exe");
        assert_eq!(sniff_ext(b"RIFF\x00\x00\x00\x00WAVEfmt "), None, "wav 不是 webp");
        assert_eq!(sniff_ext(b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>"), None, "svg 不支持");
    }

    #[test]
    fn save_names_by_content_hash_and_dedups() {
        let dir = temp_dir("dedup");
        let a = save(&dir, &png(b"AAAA")).unwrap();
        let a2 = save(&dir, &png(b"AAAA")).unwrap();
        let b = save(&dir, &png(b"BBBB")).unwrap();
        assert_eq!(a, a2, "相同内容同名");
        assert_ne!(a, b);
        assert!(is_valid_name(&a));
        assert!(a.ends_with(".png"));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2, "只落盘两个文件,无 .tmp 残留");
        assert_eq!(read(&dir, &a).unwrap(), png(b"AAAA"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_rejects_empty_unknown_and_oversize() {
        let dir = temp_dir("reject");
        assert!(save(&dir, b"").is_err());
        assert!(save(&dir, b"not an image").is_err());
        let mut big = PNG_HEADER.to_vec();
        big.resize(MAX_IMAGE_BYTES + 1, 0);
        assert!(save(&dir, &big).is_err());
        let mut exactly = PNG_HEADER.to_vec();
        exactly.resize(MAX_IMAGE_BYTES, 0);
        assert!(save(&dir, &exactly).is_ok(), "刚好 20 MB 允许");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_refuses_invalid_names_even_if_file_exists() {
        let dir = temp_dir("read");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("secret.txt"), b"x").unwrap();
        assert!(read(&dir, "secret.txt").is_none());
        assert!(read(&dir, "../secret.txt").is_none());
        assert!(read(&dir, "0123456789abcdef0123456789abcdef.png").is_none(), "合法名但不存在");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn remove_all_only_touches_valid_names() {
        let dir = temp_dir("remove");
        let a = save(&dir, &png(b"AAAA")).unwrap();
        fs::write(dir.join("keep.txt"), b"x").unwrap();
        let removed = remove_all(&dir, &[a.clone(), "keep.txt".into(), "../x.png".into()]);
        assert_eq!(removed, 1);
        assert!(!dir.join(&a).exists());
        assert!(dir.join("keep.txt").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn mime_types() {
        assert_eq!(mime_for("a.png"), "image/png");
        assert_eq!(mime_for("a.jpg"), "image/jpeg");
        assert_eq!(mime_for("a.webp"), "image/webp");
        assert_eq!(mime_for("a.bin"), "application/octet-stream");
    }
}
