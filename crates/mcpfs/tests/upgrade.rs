use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::process::Command;

use http_body_util::Full;
use hyper::body::Bytes;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use mcpfs::upgrade::{
    BinaryUpgradeRequest, InstallMethod, NpmCliPackage, ReleaseTarget, SemVer, Sha256Manifest,
    atomic_replace_binary, compute_file_sha256, detect_install_method,
    download_and_install_release_binary, fetch_latest_release_version, verify_file_sha256,
};
use tempfile::tempdir;
use tokio::net::TcpListener;

#[test]
fn semver_parsing_and_ordering() {
    let v9 = SemVer::parse("v0.9.0").expect("parse v0.9.0");
    let v10 = SemVer::parse("0.10.0").expect("parse 0.10.0");
    let v10_short = SemVer::parse("v0.10").expect("parse v0.10");
    assert_eq!(v9.to_string(), "0.9.0");
    assert_eq!(v10.tag(), "v0.10.0");
    assert_eq!(v10, v10_short);
    assert!(v10 > v9);
    assert!(SemVer::parse("not-a-version").is_err());
    assert!(SemVer::parse("1.2.3.4").is_err());
}

#[test]
fn detects_install_methods_cleanly() {
    assert_eq!(
        detect_install_method(&PathBuf::from(
            "/usr/local/lib/node_modules/mcpfs-cli/bin/mcpfs-darwin-arm64"
        )),
        InstallMethod::NpmGlobal {
            package: NpmCliPackage::McpfsCli
        }
    );
    assert_eq!(
        detect_install_method(&PathBuf::from(
            "/opt/homebrew/lib/node_modules/@mcpfs/cli/bin/mcpfs-darwin-arm64"
        )),
        InstallMethod::NpmGlobal {
            package: NpmCliPackage::ScopedMcpfsCli
        }
    );
    assert_eq!(
        detect_install_method(&PathBuf::from("/Users/alice/.cargo/bin/mcpfs")),
        InstallMethod::Cargo
    );
    let standalone = PathBuf::from("/Users/alice/.local/bin/mcpfs");
    assert_eq!(
        detect_install_method(&standalone),
        InstallMethod::StandaloneBinary {
            exe_path: standalone
        }
    );
}

#[test]
fn parses_sha256sums_and_verifies_checksum() {
    let dir = tempdir().expect("tempdir");
    let sample = dir.path().join("sample.tar.gz");
    fs::write(&sample, b"hello-mcpfs-release").expect("write sample");
    let digest = compute_file_sha256(&sample).expect("compute sha256");

    let manifest = Sha256Manifest::new(format!(
        "# release checksums\n{digest}  ./mcpfs-v0.10.0-aarch64-apple-darwin.tar.gz\n0000000000000000000000000000000000000000000000000000000000000000  other.tar.gz\n"
    ));
    assert_eq!(
        manifest
            .lookup("mcpfs-v0.10.0-aarch64-apple-darwin.tar.gz")
            .as_deref(),
        Some(digest.as_str())
    );
    assert!(manifest.lookup("missing.tar.gz").is_none());

    verify_file_sha256(&sample, &digest).expect("matching digest passes");
    let wrong = "f".repeat(64);
    assert!(verify_file_sha256(&sample, &wrong).is_err());
}

#[test]
fn atomic_replace_binary_preserves_exec_mode() {
    let dir = tempdir().expect("tempdir");
    let dest = dir.path().join("mcpfs");
    let next = dir.path().join("mcpfs.next");
    fs::write(&dest, b"old-binary").expect("write old");
    fs::write(&next, b"new-binary-v0.10.0").expect("write next");

    atomic_replace_binary(&next, &dest).expect("replace binary");

    assert_eq!(fs::read(&dest).expect("read dest"), b"new-binary-v0.10.0");
    let mode = fs::metadata(&dest).expect("meta").permissions().mode() & 0o777;
    assert_eq!(mode, 0o755);
}

#[tokio::test]
async fn end_to_end_download_verify_and_install_release_binary() {
    let dir = tempdir().expect("tempdir");
    let pkg_dir = dir.path().join("pkg");
    fs::create_dir_all(&pkg_dir).expect("mkdir pkg");
    fs::write(pkg_dir.join("mcpfs"), b"#!/bin/sh\necho mcpfs 0.10.0\n").expect("write fake bin");

    let target = ReleaseTarget::MacOsArm64;
    let version = SemVer {
        major: 0,
        minor: 10,
        patch: 0,
    };
    let archive_name = target.archive_name(version);
    let archive_path = dir.path().join(&archive_name);
    let status = Command::new("tar")
        .args(["-czf"])
        .arg(&archive_path)
        .arg("-C")
        .arg(&pkg_dir)
        .arg(".")
        .status()
        .expect("tar pack");
    assert!(status.success());

    let archive_bytes = fs::read(&archive_path).expect("read archive");
    let archive_sha = compute_file_sha256(&archive_path).expect("sha256");
    let sums_body = format!("{archive_sha}  {archive_name}\n");

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("local addr");
    let expected_archive_path = format!("/v0.10.0/{archive_name}");
    let archive_payload = Bytes::from(archive_bytes);
    let sums_payload = Bytes::from(sums_body);

    let server = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let io = TokioIo::new(stream);
            let archive_path_clone = expected_archive_path.clone();
            let archive_bytes_clone = archive_payload.clone();
            let sums_bytes_clone = sums_payload.clone();
            tokio::spawn(async move {
                let svc = service_fn(move |req: Request<hyper::body::Incoming>| {
                    let p = req.uri().path().to_string();
                    let expected = archive_path_clone.clone();
                    let arch = archive_bytes_clone.clone();
                    let sums = sums_bytes_clone.clone();
                    async move {
                        let resp = if p == "/repos/leostera/mcpfs/releases/latest" {
                            Response::builder()
                                .status(StatusCode::OK)
                                .header("Content-Type", "application/json")
                                .body(Full::new(Bytes::from_static(br#"{"tag_name":"v0.10.0"}"#)))
                                .expect("resp")
                        } else if p == "/v0.10.0/SHA256SUMS" {
                            Response::builder()
                                .status(StatusCode::OK)
                                .body(Full::new(sums))
                                .expect("resp")
                        } else if p == expected {
                            Response::builder()
                                .status(StatusCode::OK)
                                .body(Full::new(arch))
                                .expect("resp")
                        } else {
                            Response::builder()
                                .status(StatusCode::NOT_FOUND)
                                .body(Full::new(Bytes::from_static(b"not found")))
                                .expect("resp")
                        };
                        Ok::<_, hyper::Error>(resp)
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(io, svc)
                    .await;
            });
        }
    });

    let base_url = format!("http://{addr}");
    let client = reqwest::Client::new();

    let latest = fetch_latest_release_version(&client, &base_url)
        .await
        .expect("fetch latest");
    assert_eq!(latest, version);

    let dest_exe = dir.path().join("bin").join("mcpfs");
    fs::create_dir_all(dest_exe.parent().expect("parent")).expect("mkdir bin");
    fs::write(&dest_exe, b"old-v0.9.0").expect("write old bin");

    let req = BinaryUpgradeRequest {
        client: &client,
        download_base: &base_url,
        version,
        target,
        dest_exe: &dest_exe,
    };
    download_and_install_release_binary(&req)
        .await
        .expect("download & install");

    let installed = fs::read_to_string(&dest_exe).expect("read installed");
    assert!(installed.contains("mcpfs 0.10.0"));
    let mode = fs::metadata(&dest_exe).expect("meta").permissions().mode() & 0o777;
    assert_eq!(mode, 0o755);

    server.abort();
}
