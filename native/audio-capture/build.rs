fn main() {
    napi_build::setup();
    // The audio process carries its own Info.plist, so macOS can name it when it asks for the
    // microphone and a hardened signature still finds the usage string.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let manifest = std::env::var("CARGO_MANIFEST_DIR").expect("cargo sets the manifest dir");
        let plist = format!("{manifest}/audio-process.plist");
        println!("cargo:rerun-if-changed={plist}");
        println!(
            "cargo:rustc-link-arg-bin=audio-process=-Wl,-sectcreate,__TEXT,__info_plist,{plist}"
        );
    }
}
