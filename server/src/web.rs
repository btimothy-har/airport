use crate::contract::api_error;
use axum::{
    http::{StatusCode, Uri},
    response::{IntoResponse, Response},
};

#[cfg(feature = "embed-web")]
#[derive(rust_embed::Embed)]
#[folder = "../web/dist"]
#[allow_missing = true]
struct Assets;

#[cfg(feature = "embed-web")]
fn response_for(path: &str, data: std::borrow::Cow<'static, [u8]>, immutable: bool) -> Response {
    use axum::http::{HeaderValue, header};
    let ct = if path == "index.html" {
        HeaderValue::from_static("text/html; charset=utf-8")
    } else {
        let mime = mime_guess::from_path(path).first_or_octet_stream();
        HeaderValue::from_str(mime.essence_str())
            .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"))
    };
    let cache = HeaderValue::from_static(if immutable {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    });
    (
        [(header::CONTENT_TYPE, ct), (header::CACHE_CONTROL, cache)],
        data,
    )
        .into_response()
}

pub async fn serve_web(method: axum::http::Method, uri: Uri) -> Response {
    let raw = uri.path();
    if raw == "/api" || raw.starts_with("/api/") {
        return api_error(StatusCode::NOT_FOUND, "not_found", "not found");
    }
    if method != axum::http::Method::GET && method != axum::http::Method::HEAD {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }

    #[cfg(feature = "embed-web")]
    {
        let path = raw.trim_start_matches('/');
        if !path.is_empty()
            && let Some(file) = Assets::get(path)
        {
            return response_for(path, file.data, path.starts_with("assets/"));
        }
        if path.starts_with("assets/") {
            return StatusCode::NOT_FOUND.into_response();
        }
        if let Some(index) = Assets::get("index.html") {
            return response_for("index.html", index.data, false);
        }
    }

    StatusCode::NOT_FOUND.into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        routes::{AppState, build_router},
        store::Store,
    };
    use axum::{
        body::Body,
        http::{Request, header},
    };
    use http_body_util::BodyExt;
    use std::sync::Arc;
    use tokio::sync::{broadcast, watch};
    use tower::ServiceExt;
    fn test_router() -> axum::Router {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "airport-web-test-{}-{}.db",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_file(&path);
        let store = Arc::new(
            Store::open(&path, crate::store::StoreConfig::default()).expect("open temp store"),
        );
        let _ = std::fs::remove_file(&path);
        let (events_tx, _) = broadcast::channel(16);
        let (shutdown_tx, _) = watch::channel(false);
        build_router(AppState {
            store,
            events_tx,
            shutdown_tx,
        })
    }

    #[tokio::test]
    async fn unknown_api_path_returns_404_json_never_html() {
        let res = test_router()
            .oneshot(
                Request::get("/api/v1/does-not-exist")
                    .header("host", "127.0.0.1:7420")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        let ct = res
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(ct.starts_with("application/json"), "ct={ct}");
        let bytes = res.into_body().collect().await.unwrap().to_bytes();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"], "not_found");
    }

    #[cfg(feature = "embed-web")]
    #[tokio::test]
    async fn root_spa_fallback_and_assets_serve_from_embedded_bundle() {
        for path in ["/", "/workspace/1"] {
            let res = test_router()
                .oneshot(
                    Request::get(path)
                        .header("host", "127.0.0.1:7420")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK, "path={path}");
            assert_eq!(
                res.headers().get(header::CONTENT_TYPE).unwrap(),
                "text/html; charset=utf-8"
            );
            assert_eq!(
                res.headers().get(header::CACHE_CONTROL).unwrap(),
                "no-cache"
            );
            let html =
                String::from_utf8(res.into_body().collect().await.unwrap().to_bytes().to_vec())
                    .unwrap();
            assert!(html.contains("<div id=\"app\"></div>"));
        }

        let asset = Assets::iter()
            .find(|p| p.starts_with("assets/") && p.ends_with(".js"))
            .expect("embedded js asset");
        let res = test_router()
            .oneshot(
                Request::get(format!("/{asset}"))
                    .header("host", "127.0.0.1:7420")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/javascript"
        );
        assert_eq!(
            res.headers().get(header::CACHE_CONTROL).unwrap(),
            "public, max-age=31536000, immutable"
        );

        let missing_asset = test_router()
            .oneshot(
                Request::get("/assets/missing.js")
                    .header("host", "127.0.0.1:7420")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(missing_asset.status(), StatusCode::NOT_FOUND);

        let bad_method = test_router()
            .oneshot(
                Request::post("/workspace/1")
                    .header("host", "127.0.0.1:7420")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_method.status(), StatusCode::METHOD_NOT_ALLOWED);
    }

    #[cfg(not(feature = "embed-web"))]
    #[tokio::test]
    async fn root_returns_404_when_embed_feature_disabled() {
        let res = test_router()
            .oneshot(
                Request::get("/")
                    .header("host", "127.0.0.1:7420")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
    }
}
