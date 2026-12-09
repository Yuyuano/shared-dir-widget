fn main() {
    // `cargo test` builds the core library without the optional Tauri dependency.
    // tauri-build requires the `cargo:dev` instruction emitted by the tauri
    // crate, so only run it when the desktop feature is actually enabled.
    if std::env::var_os("CARGO_FEATURE_DESKTOP").is_none() {
        println!("cargo:rerun-if-changed=tauri.conf.json");
        return;
    }
    tauri_build::build();
}
