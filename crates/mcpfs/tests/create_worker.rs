use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};

use serde_json::Value;
use tempfile::TempDir;

use mcpfs::create_worker::{
    AuthMode, CreateWorkerInput, CreateWorkerSpec, CustomDomain, DEFAULT_WORKER_DIR, EmailAddress,
    WorkerName, render_scaffold_files, scaffold_worker_project,
};

#[test]
fn parses_worker_names_domains_and_emails_strictly() {
    assert_eq!(WorkerName::parse("mcpfs").unwrap().as_str(), "mcpfs");
    assert_eq!(
        WorkerName::parse("my-worker-42").unwrap().as_str(),
        "my-worker-42"
    );
    assert_eq!(WorkerName::parse("a").unwrap().as_str(), "a");

    for bad in [
        "",
        "   ",
        "MyWorker",
        "bad_name",
        "-leading",
        "trailing-",
        "has space",
        &"a".repeat(64),
    ] {
        assert!(
            WorkerName::parse(bad).is_err(),
            "expected WorkerName::parse({bad:?}) to fail"
        );
    }

    assert_eq!(
        WorkerName::from_dir_path(Path::new("mcpfs-worker")).as_str(),
        "mcpfs-worker"
    );
    assert_eq!(
        WorkerName::from_dir_path(Path::new("/tmp/My_Custom_Worker!")).as_str(),
        "my-custom-worker"
    );
    assert_eq!(WorkerName::from_dir_path(Path::new(".")).as_str(), "mcpfs");

    assert_eq!(
        CustomDomain::parse("MCPFS.Lostera.Me.Cloudflare.Dev.")
            .unwrap()
            .as_str(),
        "mcpfs.lostera.me.cloudflare.dev"
    );
    assert_eq!(
        CustomDomain::parse("mcpfs.example.com").unwrap().as_str(),
        "mcpfs.example.com"
    );

    for bad in [
        "",
        "localhost",
        "https://mcpfs.example.com",
        "*.mcpfs.example.com",
        "mcpfs.example.com/path",
        "mcpfs.example.com:443",
        "-bad.example.com",
        "bad..example.com",
        "example.1",
    ] {
        assert!(
            CustomDomain::parse(bad).is_err(),
            "expected CustomDomain::parse({bad:?}) to fail"
        );
    }

    assert_eq!(
        EmailAddress::parse("Login+Mcpfs@MCPFS.Example.COM")
            .unwrap()
            .as_str(),
        "login+mcpfs@mcpfs.example.com"
    );
    for bad in [
        "",
        "not-an-email",
        "a@b@c.com",
        ".lead@example.com",
        "trail.@example.com",
        "two..dots@example.com",
        "user@localhost",
        "user@example.com\nbcc:evil@example.com",
    ] {
        assert!(
            EmailAddress::parse(bad).is_err(),
            "expected EmailAddress::parse({bad:?}) to fail"
        );
    }
}

#[test]
fn renders_valid_scaffold_with_domain_and_email() {
    let spec = CreateWorkerSpec::from_raw(CreateWorkerInput {
        dir: Some("my-worker".into()),
        name: Some("acme-mcpfs".to_string()),
        auth_mode: Some(AuthMode::Public),
        domain: Some("mcpfs.lostera.me.cloudflare.dev".to_string()),
        from_email: Some("login@mcpfs.lostera.me.cloudflare.dev".to_string()),
        access_team: None,
        access_aud: None,
        non_interactive: true,
        force: false,
    })
    .unwrap();

    let files = render_scaffold_files(&spec).unwrap();
    let names: Vec<&str> = files.iter().map(|f| f.relative_path).collect();
    assert_eq!(
        names,
        vec![
            "package.json",
            "cloudflare.config.ts",
            "vite.config.ts",
            "src/index.ts",
            "tsconfig.json",
            ".gitignore",
            "README.md",
        ]
    );

    let file_map = |name: &str| -> &str {
        files
            .iter()
            .find(|f| f.relative_path == name)
            .map(|f| f.contents.as_str())
            .unwrap()
    };

    // package.json must be valid JSON with required deps and scripts
    let pkg: Value = serde_json::from_str(file_map("package.json")).unwrap();
    assert_eq!(pkg["name"], "acme-mcpfs");
    assert_eq!(pkg["private"], true);
    assert_eq!(pkg["type"], "module");
    assert_eq!(pkg["scripts"]["dev"], "cf dev");
    assert_eq!(pkg["scripts"]["deploy"], "cf deploy");
    assert_eq!(pkg["scripts"]["typecheck"], "tsc --noEmit");
    assert!(pkg["dependencies"]["@mcpfs/worker"].is_string());
    assert!(pkg["devDependencies"]["cf"].is_string());
    assert!(pkg["devDependencies"]["typescript"].is_string());

    // tsconfig.json must be valid JSON
    let tsconfig: Value = serde_json::from_str(file_map("tsconfig.json")).unwrap();
    assert_eq!(tsconfig["compilerOptions"]["strict"], true);
    assert_eq!(tsconfig["compilerOptions"]["noEmit"], true);
    assert_eq!(tsconfig["compilerOptions"]["moduleResolution"], "Bundler");
    assert_eq!(tsconfig["compilerOptions"]["allowImportingTsExtensions"], true);

    // cloudflare.config.ts must wire Worker name, DO bindings + SQLite storage, Artifacts, Email, assets, routes, and disabled workersDev
    let cf_cfg = file_map("cloudflare.config.ts");
    assert!(cf_cfg.contains(r#"import { bindings, defineConfig, exports, triggers } from "cf/config";"#));
    assert!(cf_cfg.contains(r#"name: "acme-mcpfs""#));
    assert!(cf_cfg.contains("workersDev: false"));
    assert!(cf_cfg.contains("previewUrls: false"));
    assert!(cf_cfg.contains(r#"domains: local ? [] : ["mcpfs.lostera.me.cloudflare.dev"]"#));
    assert!(cf_cfg.contains(
        r#"triggers: local ? [] : [triggers.fetch({ pattern: "*.mcpfs.lostera.me.cloudflare.dev/*" })]"#
    ));
    assert!(cf_cfg.contains(r#"ASSETS: bindings.assets()"#));
    assert!(cf_cfg.contains(r#"htmlHandling: "none""#));
    assert!(cf_cfg.contains(r#"notFoundHandling: "none""#));
    assert!(cf_cfg.contains(r#""/""#));
    assert!(cf_cfg.contains(r#""/favicon.svg""#));
    assert!(cf_cfg.contains(r#"ARTIFACTS: bindings.artifacts({ namespace: "acme-mcpfs", dev: { remote: false } })"#));
    assert!(cf_cfg.contains(r#"ACCOUNTS: bindings.durableObject({ worker: "acme-mcpfs", exportName: "Account" })"#));
    assert!(cf_cfg.contains(r#"IDENTITIES: bindings.durableObject({ worker: "acme-mcpfs", exportName: "Identity" })"#));
    assert!(cf_cfg.contains(r#"EMAIL: bindings.sendEmail()"#));
    assert!(cf_cfg.contains(r#"MCPFS_MASTER_KEY: bindings.secret()"#));
    assert!(cf_cfg.contains(r#"MCPFS_EMAIL_FROM: bindings.text("login@mcpfs.lostera.me.cloudflare.dev")"#));
    assert!(cf_cfg.contains(r#"Account: exports.durableObject({ storage: "sqlite" })"#));
    assert!(cf_cfg.contains(r#"Identity: exports.durableObject({ storage: "sqlite" })"#));

    // src/index.ts must be <= 10 lines and re-export Account, Identity, and default createMcpfsWorker()
    let index_ts = file_map("src/index.ts");
    assert!(index_ts.lines().count() <= 10);
    assert!(index_ts.contains(r#"import { Account, Identity, createMcpfsWorker } from "@mcpfs/worker";"#));
    assert!(index_ts.contains("export { Account, Identity };"));
    assert!(index_ts.contains("export default createMcpfsWorker();"));

    let gitignore = file_map(".gitignore");
    assert!(gitignore.contains("node_modules/"));
    assert!(gitignore.contains(".cloudflare/"));
    assert!(gitignore.contains(".dev.vars"));
    assert!(gitignore.contains(".env"));

    let vite_cfg = file_map("vite.config.ts");
    assert!(vite_cfg.contains(r#"import { mcpfsAssets } from "@mcpfs/worker/vite";"#));
    assert!(vite_cfg.contains("plugins: [mcpfsAssets(), cloudflare()]"));
    assert_valid_typescript_syntax(vite_cfg, "vite.config.ts");

    // README.md must have working cf deploy + secrets update commands
    let readme = file_map("README.md");
    assert!(readme.contains("pnpm install"));
    assert!(readme.contains("pnpm run deploy"));
    assert!(readme.contains("pnpm exec cf workers secrets update MCPFS_MASTER_KEY"));
    assert!(readme.contains("https://mcpfs.lostera.me.cloudflare.dev"));

    assert_valid_typescript_syntax(cf_cfg, "cloudflare.config.ts");
    assert_valid_typescript_syntax(index_ts, "src/index.ts");
}

#[test]
fn renders_valid_scaffold_without_optional_domain_or_email() {
    let spec = CreateWorkerSpec::from_raw(CreateWorkerInput {
        dir: None,
        name: None,
        auth_mode: None,
        domain: None,
        from_email: None,
        access_team: None,
        access_aud: None,
        non_interactive: true,
        force: false,
    })
    .unwrap();

    assert_eq!(spec.target_dir, Path::new(DEFAULT_WORKER_DIR));
    assert_eq!(spec.worker_name.as_str(), "mcpfs-worker");
    assert_eq!(spec.auth_mode, AuthMode::Access);

    let files = render_scaffold_files(&spec).unwrap();
    let cf_cfg = &files
        .iter()
        .find(|f| f.relative_path == "cloudflare.config.ts")
        .unwrap()
        .contents;

    assert!(cf_cfg.contains(r#"import { bindings, defineConfig, exports } from "cf/config";"#));
    assert!(!cf_cfg.contains("import { bindings, defineConfig, exports, triggers }"));
    assert!(cf_cfg.contains("workersDev: true"));
    assert!(cf_cfg.contains("previewUrls: false"));
    assert!(cf_cfg.contains(r#"htmlHandling: "none""#));
    assert!(!cf_cfg.contains("EMAIL: bindings.sendEmail()"));
    assert!(cf_cfg.contains("CF_ACCESS_TEAM_DOMAIN"));
    assert!(cf_cfg.contains("CF_ACCESS_AUD"));
    assert_valid_typescript_syntax(cf_cfg, "cloudflare.config.ts");

    // Explicit Access mode with custom domain + team + AUD
    let access_spec = CreateWorkerSpec::from_raw(CreateWorkerInput {
        dir: Some("team-mcpfs".into()),
        name: Some("mcpfs-lostera".to_string()),
        auth_mode: Some(AuthMode::Access),
        domain: Some("mcpfs.lostera.me.cloudflare.dev".to_string()),
        from_email: None,
        access_team: Some("cf-lostera-individual-account.cloudflareaccess.com".to_string()),
        access_aud: Some("be1de71d1209b5e546996d09ff02c9b01bd948e1606afa4640a856fa5e96fa2b".to_string()),
        non_interactive: true,
        force: false,
    })
    .unwrap();
    let access_files = render_scaffold_files(&access_spec).unwrap();
    let access_cfg = &access_files
        .iter()
        .find(|f| f.relative_path == "cloudflare.config.ts")
        .unwrap()
        .contents;
    assert!(access_cfg.contains(r#"domains: local ? [] : ["mcpfs.lostera.me.cloudflare.dev"]"#));
    assert!(access_cfg.contains(
        r#"CF_ACCESS_TEAM_DOMAIN: bindings.text("cf-lostera-individual-account.cloudflareaccess.com")"#
    ));
    assert!(access_cfg.contains(
        r#"CF_ACCESS_AUD: bindings.text("be1de71d1209b5e546996d09ff02c9b01bd948e1606afa4640a856fa5e96fa2b")"#
    ));
    assert!(!access_cfg.contains("EMAIL: bindings.sendEmail()"));
    assert_valid_typescript_syntax(access_cfg, "cloudflare.config.ts");

    let access_readme = &access_files
        .iter()
        .find(|f| f.relative_path == "README.md")
        .unwrap()
        .contents;
    assert!(access_readme.contains("mcpfs login https://mcpfs.lostera.me.cloudflare.dev --access"));

    // Conflicting flags (--auth access + --from-email) must be rejected
    assert!(CreateWorkerSpec::from_raw(CreateWorkerInput {
        auth_mode: Some(AuthMode::Access),
        from_email: Some("login@example.com".to_string()),
        ..CreateWorkerInput::default()
    })
    .is_err());
}

#[test]
fn refuses_non_empty_dir_without_force_and_allows_empty_or_forced() {
    let temp = TempDir::new().unwrap();

    // 1. Existing empty directory succeeds without --force
    let empty_dir = temp.path().join("empty-worker");
    fs::create_dir(&empty_dir).unwrap();
    let spec = CreateWorkerSpec::from_raw(CreateWorkerInput {
        dir: Some(empty_dir.clone()),
        ..CreateWorkerInput::default()
    })
    .unwrap();
    let res = scaffold_worker_project(&spec).unwrap();
    assert_eq!(res.files.len(), 7);
    assert!(empty_dir.join("package.json").is_file());
    assert!(empty_dir.join("src/index.ts").is_file());

    // 2. Non-empty directory fails cleanly without --force and leaves existing file untouched
    let occupied = temp.path().join("occupied-worker");
    fs::create_dir(&occupied).unwrap();
    let sentinel = occupied.join("existing.txt");
    fs::write(&sentinel, "do not clobber").unwrap();

    let blocked_spec = CreateWorkerSpec::from_raw(CreateWorkerInput {
        dir: Some(occupied.clone()),
        ..CreateWorkerInput::default()
    })
    .unwrap();
    let err = scaffold_worker_project(&blocked_spec).unwrap_err();
    let msg = format!("{err:#}");
    assert!(msg.contains("not empty"), "unexpected error: {msg}");
    assert!(msg.contains("--force"), "unexpected error: {msg}");
    assert!(!occupied.join("package.json").exists());
    assert_eq!(fs::read_to_string(&sentinel).unwrap(), "do not clobber");

    // 3. With --force, scaffolds into non-empty directory while keeping unrelated files
    let forced_spec = CreateWorkerSpec::from_raw(CreateWorkerInput {
        dir: Some(occupied.clone()),
        name: Some("forced-worker".to_string()),
        domain: Some("mcpfs.example.com".to_string()),
        force: true,
        ..CreateWorkerInput::default()
    })
    .unwrap();
    scaffold_worker_project(&forced_spec).unwrap();
    assert!(occupied.join("package.json").is_file());
    assert!(occupied.join("cloudflare.config.ts").is_file());
    assert_eq!(fs::read_to_string(&sentinel).unwrap(), "do not clobber");

    // 4. Existing regular file fails even with --force
    let regular_file = temp.path().join("not-a-dir");
    fs::write(&regular_file, "hello").unwrap();
    let file_spec = CreateWorkerSpec::from_raw(CreateWorkerInput {
        dir: Some(regular_file),
        force: true,
        ..CreateWorkerInput::default()
    })
    .unwrap();
    let err = scaffold_worker_project(&file_spec).unwrap_err();
    assert!(format!("{err:#}").contains("not a directory"));
}

#[test]
fn cli_create_worker_non_interactive_end_to_end() {
    let bin = env!("CARGO_BIN_EXE_mcpfs");
    let temp = TempDir::new().unwrap();

    // 1. Subcommand --help documents all flags
    let help = Command::new(bin)
        .args(["create-worker", "--help"])
        .output()
        .unwrap();
    assert!(help.status.success());
    let help_stdout = String::from_utf8_lossy(&help.stdout);
    for expected in [
        "--name",
        "--auth",
        "--domain",
        "--from-email",
        "--access-team",
        "--access-aud",
        "--non-interactive",
        "--force",
    ] {
        assert!(
            help_stdout.contains(expected),
            "create-worker --help missing {expected}:\n{help_stdout}"
        );
    }

    // 2. Default dir (`mcpfs-worker`) in non-interactive mode
    let default_run = Command::new(bin)
        .args(["create-worker", "--non-interactive"])
        .current_dir(temp.path())
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(
        default_run.status.success(),
        "default create-worker failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&default_run.stdout),
        String::from_utf8_lossy(&default_run.stderr)
    );
    let default_dir = temp.path().join(DEFAULT_WORKER_DIR);
    for rel in [
        "package.json",
        "cloudflare.config.ts",
        "src/index.ts",
        "tsconfig.json",
        ".gitignore",
        "README.md",
    ] {
        assert!(
            default_dir.join(rel).is_file(),
            "expected scaffolded file {rel}"
        );
    }
    let stdout = String::from_utf8_lossy(&default_run.stdout);
    assert!(stdout.contains("pnpm install"));
    assert!(stdout.contains("pnpm run deploy"));
    assert!(stdout.contains("pnpm exec cf workers secrets update MCPFS_MASTER_KEY"));

    // 3. Re-running on same non-empty dir without --force fails
    let second_run = Command::new(bin)
        .args(["create-worker", "--non-interactive"])
        .current_dir(temp.path())
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(!second_run.status.success());
    let stderr = String::from_utf8_lossy(&second_run.stderr);
    assert!(stderr.contains("not empty"));
    assert!(stderr.contains("--force"));

    // 4. Custom dir + flags + --force overwrite
    let custom_dir = temp.path().join("nested/self-hosted");
    let custom_run = Command::new(bin)
        .args([
            "create-worker",
            custom_dir.to_str().unwrap(),
            "--name",
            "team-mcpfs",
            "--domain",
            "mcpfs.example.com",
            "--from-email",
            "login@mcpfs.example.com",
            "--non-interactive",
        ])
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(
        custom_run.status.success(),
        "custom create-worker failed: {}",
        String::from_utf8_lossy(&custom_run.stderr)
    );
    let pkg: Value =
        serde_json::from_str(&fs::read_to_string(custom_dir.join("package.json")).unwrap())
            .unwrap();
    assert_eq!(pkg["name"], "team-mcpfs");
    let cf_cfg = fs::read_to_string(custom_dir.join("cloudflare.config.ts")).unwrap();
    assert!(cf_cfg.contains(r#"domains: local ? [] : ["mcpfs.example.com"]"#));
    assert!(cf_cfg.contains(r#"pattern: "*.mcpfs.example.com/*""#));
    assert!(cf_cfg.contains(r#"MCPFS_EMAIL_FROM: bindings.text("login@mcpfs.example.com")"#));

    // Overwrite with --force and updated domain
    let overwrite_run = Command::new(bin)
        .args([
            "create-worker",
            custom_dir.to_str().unwrap(),
            "--name",
            "team-mcpfs-v2",
            "--domain",
            "mcpfs2.example.com",
            "--non-interactive",
            "--force",
        ])
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(overwrite_run.status.success());
    let updated_cfg = fs::read_to_string(custom_dir.join("cloudflare.config.ts")).unwrap();
    assert!(updated_cfg.contains(r#"name: "team-mcpfs-v2""#));
    assert!(updated_cfg.contains(r#"domains: local ? [] : ["mcpfs2.example.com"]"#));

    // 5. Invalid domain fails before creating target directory
    let bad_dir = temp.path().join("should-not-exist");
    let bad_run = Command::new(bin)
        .args([
            "create-worker",
            bad_dir.to_str().unwrap(),
            "--domain",
            "https://mcpfs.example.com",
            "--non-interactive",
        ])
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(!bad_run.status.success());
    assert!(!bad_dir.exists());
}

/// Validates generated TypeScript syntax structurally and via Node's built-in
/// TypeScript parser (`module.stripTypeScriptTypes`) when Node 22.6+ is available.
fn assert_valid_typescript_syntax(source: &str, filename: &str) {
    // Structural check: balanced (), {}, [] outside strings/comments
    let mut stack: Vec<char> = Vec::new();
    let mut in_string: Option<char> = None;
    let mut escaped = false;
    for line in source.lines() {
        let mut chars = line.chars().peekable();
        while let Some(ch) = chars.next() {
            if let Some(quote) = in_string {
                if escaped {
                    escaped = false;
                } else if ch == '\\' {
                    escaped = true;
                } else if ch == quote {
                    in_string = None;
                }
                continue;
            }
            if ch == '/' && chars.peek() == Some(&'/') {
                break;
            }
            match ch {
                '"' | '\'' | '`' => in_string = Some(ch),
                '(' | '{' | '[' => stack.push(ch),
                ')' => assert_eq!(stack.pop(), Some('('), "unbalanced ')' in {filename}"),
                '}' => assert_eq!(stack.pop(), Some('{'), "unbalanced '}}' in {filename}"),
                ']' => assert_eq!(stack.pop(), Some('['), "unbalanced ']' in {filename}"),
                _ => {}
            }
        }
        assert!(
            in_string.is_none(),
            "unterminated string literal in {filename}"
        );
    }
    assert!(
        stack.is_empty(),
        "unclosed delimiters {stack:?} in {filename}"
    );

    // If `node` is installed with `module.stripTypeScriptTypes`, parse TS syntax for real!
    let script = r#"
import { stripTypeScriptTypes } from "node:module";
import { readFileSync } from "node:fs";
if (typeof stripTypeScriptTypes === "function") {
  const src = readFileSync(0, "utf8");
  stripTypeScriptTypes(src);
}
"#;
    if let Ok(mut child) = Command::new("node")
        .args(["--input-type=module", "-e", script])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        if let Some(mut stdin) = child.stdin.take() {
            use std::io::Write;
            let _ = stdin.write_all(source.as_bytes());
        }
        if let Ok(output) = child.wait_with_output() {
            assert!(
                output.status.success(),
                "Node TypeScript parser rejected {filename}:\n{}\nsource:\n{source}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
    }
}
