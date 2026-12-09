use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use mcpfs::uninstall::{
    BinaryUninstallHint, UninstallOptions, UninstallTargets, detect_binary_uninstall_hint,
    remove_local_artifacts,
};
use tempfile::TempDir;

#[test]
fn removes_config_plist_skills_and_empty_mountpoint_without_touching_sibling_skills() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();

    let config_root = home.join(".config/mcpfs");
    fs::create_dir_all(config_root.join("cache/servers.git")).unwrap();
    fs::create_dir_all(config_root.join("worktrees/demo")).unwrap();
    fs::create_dir_all(config_root.join("logs")).unwrap();
    fs::write(config_root.join("config.json"), "{}").unwrap();
    fs::write(config_root.join("logs/mcpfsd.log"), "ok\n").unwrap();

    let plist = home.join("Library/LaunchAgents/dev.leostera.mcpfsd.plist");
    fs::create_dir_all(plist.parent().unwrap()).unwrap();
    fs::write(&plist, "<plist/>").unwrap();

    // Installed mcpfs skills + an unrelated sibling skill that must remain untouched.
    let agents_skill = home.join(".agents/skills/mcpfs/SKILL.md");
    let claude_skill = home.join(".claude/skills/mcpfs/SKILL.md");
    let unrelated_skill = home.join(".claude/skills/other-tool/SKILL.md");
    for file in [&agents_skill, &claude_skill, &unrelated_skill] {
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, "# skill").unwrap();
    }

    let mount_point = home.join("Volumes/mcpfs");
    fs::create_dir_all(&mount_point).unwrap();

    let targets = UninstallTargets::from_paths(
        home,
        config_root.clone(),
        Some(plist.clone()),
        Some(mount_point.clone()),
    );
    let report = remove_local_artifacts(&targets, &UninstallOptions { keep_skills: false })
        .expect("remove_local_artifacts");

    assert!(report.removed_launch_agent);
    assert!(report.removed_config_dir);
    assert!(report.removed_mount_point);
    assert_eq!(report.mount_point_needs_manual_removal, None);
    assert_eq!(report.removed_skill_dirs.len(), 2);
    assert!(!plist.exists());
    assert!(!config_root.exists());
    assert!(!agents_skill.parent().unwrap().exists());
    assert!(!claude_skill.parent().unwrap().exists());
    assert!(unrelated_skill.exists(), "sibling skills must stay intact");
    assert!(!mount_point.exists());
}

#[test]
fn keep_skills_preserves_skill_directories() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();

    let config_root = home.join(".config/mcpfs");
    fs::create_dir_all(&config_root).unwrap();
    fs::write(config_root.join("config.json"), "{}").unwrap();

    let agents_skill = home.join(".agents/skills/mcpfs/SKILL.md");
    fs::create_dir_all(agents_skill.parent().unwrap()).unwrap();
    fs::write(&agents_skill, "# skill").unwrap();

    let targets = UninstallTargets::from_paths(home, config_root.clone(), None, None);
    let report = remove_local_artifacts(&targets, &UninstallOptions { keep_skills: true })
        .expect("remove_local_artifacts");

    assert!(report.removed_config_dir);
    assert!(report.removed_skill_dirs.is_empty());
    assert!(!config_root.exists());
    assert!(agents_skill.exists());
}

#[test]
fn never_recursively_deletes_non_empty_mountpoint() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();

    let mount_point = home.join("mount");
    fs::create_dir_all(&mount_point).unwrap();
    let user_file = mount_point.join("important.txt");
    fs::write(&user_file, "do not delete").unwrap();

    let targets = UninstallTargets::from_paths(
        home,
        home.join(".config/mcpfs"),
        None,
        Some(mount_point.clone()),
    );
    let report = remove_local_artifacts(&targets, &UninstallOptions::default())
        .expect("non-empty mountpoint should not error");

    assert!(!report.removed_mount_point);
    assert_eq!(report.mount_point_needs_manual_removal, Some(mount_point));
    assert!(
        user_file.exists(),
        "files inside mountpoint must never be recursively deleted"
    );
}

#[test]
fn idempotent_when_nothing_exists() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();

    let targets = UninstallTargets::from_paths(
        home,
        home.join(".config/mcpfs"),
        Some(home.join("Library/LaunchAgents/dev.leostera.mcpfsd.plist")),
        Some(home.join("Volumes/mcpfs")),
    );
    let report = remove_local_artifacts(&targets, &UninstallOptions::default())
        .expect("idempotent cleanup");

    assert!(!report.removed_anything());
    assert_eq!(report.mount_point_needs_manual_removal, None);
}

#[test]
fn detects_binary_install_sources_for_uninstall_hints() {
    assert_eq!(
        detect_binary_uninstall_hint(Path::new(
            "/opt/homebrew/lib/node_modules/mcpfs-cli/bin/mcpfs"
        )),
        BinaryUninstallHint::NpmGlobal
    );
    assert_eq!(
        detect_binary_uninstall_hint(Path::new("/Users/leo/.cargo/bin/mcpfs")),
        BinaryUninstallHint::Cargo
    );
    assert_eq!(
        detect_binary_uninstall_hint(Path::new("/opt/homebrew/Cellar/mcpfs/0.5.0/bin/mcpfs")),
        BinaryUninstallHint::Homebrew
    );
    let manual = detect_binary_uninstall_hint(Path::new("/Users/leo/.local/bin/mcpfs"));
    assert_eq!(
        manual,
        BinaryUninstallHint::ManualBinary(PathBuf::from("/Users/leo/.local/bin/mcpfs"))
    );
    assert_eq!(manual.command(), "rm -f /Users/leo/.local/bin/mcpfs");

    let spaced = detect_binary_uninstall_hint(Path::new("/Users/my user/bin/mcpfs"));
    assert_eq!(spaced.command(), "rm -f '/Users/my user/bin/mcpfs'");
}

#[test]
fn cli_uninstall_refuses_non_interactive_without_yes() {
    let bin = env!("CARGO_BIN_EXE_mcpfs");
    let out = Command::new(bin)
        .args(["uninstall"])
        .output()
        .expect("run mcpfs uninstall");
    assert!(
        !out.status.success(),
        "non-interactive uninstall without --yes must fail"
    );
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("--yes"),
        "expected --yes guidance in stderr, got: {stderr}"
    );
}
