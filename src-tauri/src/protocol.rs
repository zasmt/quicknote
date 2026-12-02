//! `noteimg` 自定义协议:把磁盘上的图片提供给页面(设计文档 7.4、8.3)。
//!
//! 页面地址形如 `http://noteimg.localhost/<文件名>`。只读、只接受 GET / HEAD,
//! 文件名必须先过白名单,杜绝路径穿越。
//!
//! 判断逻辑集中在不依赖 Tauri 的 [`reply`] 里,方便直接单测。

use crate::images;
use crate::logger;
use crate::state::AppState;
use std::path::Path;
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::{Manager, Runtime, UriSchemeContext, UriSchemeResponder};

/// 协议请求的处理结果(与具体的 HTTP 类型无关)
#[derive(Debug, PartialEq)]
pub struct Reply {
    pub status: StatusCode,
    pub body: Vec<u8>,
    /// 仅 200 时有意义
    pub mime: &'static str,
}

impl Reply {
    fn status(status: StatusCode) -> Self {
        Reply { status, body: Vec::new(), mime: "text/plain; charset=utf-8" }
    }
}

/// 决定一个请求该返回什么。
/// - 方法不是 GET / HEAD → 405;
/// - 文件名不在白名单(含任何路径穿越写法、百分号转义、子目录)→ 400;
/// - 文件不存在 → 404;
/// - 否则 200(HEAD 不带正文)。
pub fn reply(img_dir: &Path, method: &Method, path: &str) -> Reply {
    if method != Method::GET && method != Method::HEAD {
        return Reply::status(StatusCode::METHOD_NOT_ALLOWED);
    }
    let name = path.trim_start_matches('/');
    if !images::is_valid_name(name) {
        return Reply::status(StatusCode::BAD_REQUEST);
    }
    match images::read(img_dir, name) {
        Some(bytes) => Reply {
            status: StatusCode::OK,
            body: if method == Method::HEAD { Vec::new() } else { bytes },
            mime: images::mime_for(name),
        },
        None => Reply::status(StatusCode::NOT_FOUND),
    }
}

pub fn handle<R: Runtime>(ctx: UriSchemeContext<'_, R>, request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let app = ctx.app_handle().clone();
    // 读文件放到独立线程,不占用界面线程(图片最大 20 MB)
    std::thread::spawn(move || {
        let state = app.state::<AppState>();
        let r = reply(&state.img_dir, request.method(), request.uri().path());
        if r.status == StatusCode::BAD_REQUEST {
            logger::warn("noteimg 拒绝了一个不合法的文件名");
        }
        responder.respond(into_response(r));
    });
}

fn into_response(r: Reply) -> Response<Vec<u8>> {
    let mut b = Response::builder()
        .status(r.status)
        .header(header::CONTENT_TYPE, r.mime)
        .header("X-Content-Type-Options", "nosniff");
    if r.status == StatusCode::OK {
        // 文件名是内容哈希,内容永远不会变,可以放心长期缓存
        b = b.header(header::CACHE_CONTROL, "public, max-age=31536000, immutable");
    }
    b.body(r.body).expect("response")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    const PNG: [u8; 12] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4];

    fn setup(tag: &str) -> (PathBuf, String) {
        let dir = std::env::temp_dir().join(format!("quicknote-proto-{tag}-{}-{}", std::process::id(), logger::now_ms()));
        let img = dir.join("img");
        let _ = fs::remove_dir_all(&dir);
        let name = images::save(&img, &PNG).unwrap();
        // 在图片目录的上一级放一个"机密"文件,穿越成功就能读到它
        fs::write(dir.join("notes.db"), b"SECRET").unwrap();
        fs::write(img.join("secret.txt"), b"SECRET").unwrap();
        (dir, name)
    }

    #[test]
    fn serves_existing_image_with_right_headers_data() {
        let (dir, name) = setup("ok");
        let r = reply(&dir.join("img"), &Method::GET, &format!("/{name}"));
        assert_eq!(r.status, StatusCode::OK);
        assert_eq!(r.body, PNG);
        assert_eq!(r.mime, "image/png");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn head_has_no_body() {
        let (dir, name) = setup("head");
        let r = reply(&dir.join("img"), &Method::HEAD, &format!("/{name}"));
        assert_eq!(r.status, StatusCode::OK);
        assert!(r.body.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_get_and_head_are_allowed() {
        let (dir, name) = setup("method");
        for m in [Method::POST, Method::PUT, Method::DELETE, Method::PATCH, Method::OPTIONS] {
            let r = reply(&dir.join("img"), &m, &format!("/{name}"));
            assert_eq!(r.status, StatusCode::METHOD_NOT_ALLOWED, "{m}");
            assert!(r.body.is_empty());
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_image_is_404() {
        let (dir, _) = setup("missing");
        let r = reply(&dir.join("img"), &Method::GET, &format!("/{}.png", "0".repeat(32)));
        assert_eq!(r.status, StatusCode::NOT_FOUND);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn path_traversal_and_non_whitelisted_names_are_rejected_without_leaking() {
        let (dir, name) = setup("traversal");
        let img = dir.join("img");
        let attempts = [
            "/../notes.db".to_owned(),
            "/..\\notes.db".to_owned(),
            "/%2e%2e/notes.db".to_owned(),
            "/%2e%2e%2fnotes.db".to_owned(),
            "/..%5Cnotes.db".to_owned(),
            "/notes.db".to_owned(),
            "/secret.txt".to_owned(),
            format!("/sub/{name}"),
            format!("/{name}/"),
            format!("/{name}.exe"),
            format!("/{name}%00.png"),
            format!("/{}", name.to_uppercase()),
            "/".to_owned(),
            "".to_owned(),
        ];
        for path in &attempts {
            let r = reply(&img, &Method::GET, path);
            assert_eq!(r.status, StatusCode::BAD_REQUEST, "{path:?} 应被拒绝");
            assert!(r.body.is_empty(), "{path:?} 不应返回任何内容");
        }
        let _ = fs::remove_dir_all(&dir);
    }
}
