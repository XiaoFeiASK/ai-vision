//! Git metadata shared by the Codex and Claude hook build scripts.

use std::path::Path;
use std::process::Command;

fn rev_parse(args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .arg("rev-parse")
        .args(args)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8(output.stdout).ok()
}

pub fn git_commit() -> Option<String> {
    let commit = rev_parse(&["--short", "HEAD"])?;
    // The crates are nested, and worktrees can keep HEAD and refs in different
    // directories. A nonexistent Cargo input forces a rebuild on every test.
    if let Some(paths) = rev_parse(&[
        "--git-path",
        "HEAD",
        "--git-path",
        "refs/heads",
        "--git-path",
        "packed-refs",
    ]) {
        for path in paths.lines().filter(|path| Path::new(path).exists()) {
            println!("cargo:rerun-if-changed={path}");
        }
    }
    Some(commit.trim().to_string())
}
