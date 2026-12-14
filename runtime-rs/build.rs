use std::io::Result;

fn main() -> Result<()> {
    // No system protoc is assumed. protoc-bin-vendored ships Google's own
    // prebuilt binary, so a clean checkout builds with nothing but a Rust
    // toolchain — no apt/brew/sudo prerequisite in the docs.
    if std::env::var_os("PROTOC").is_none() {
        if let Ok(protoc) = protoc_bin_vendored::protoc_bin_path() {
            std::env::set_var("PROTOC", protoc);
        }
    }

    println!("cargo:rerun-if-changed=proto/execution.proto");
    tonic_prost_build::configure()
        .build_client(false)
        .compile_protos(&["proto/execution.proto"], &["proto"])?;
    Ok(())
}
