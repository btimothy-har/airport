fn main() {
    println!("cargo:rerun-if-env-changed=AIRPORT_SERVER_COMMIT");
    let commit = std::env::var("AIRPORT_SERVER_COMMIT")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "unknown".to_string());
    println!("cargo:rustc-env=AIRPORT_SERVER_COMMIT={commit}");
}
