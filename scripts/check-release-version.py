#!/usr/bin/env python3
"""Fail if a release tag is not MAJOR.MINOR.0 or differs from workspace manifests."""
import json
import pathlib
import re
import sys
import tomllib

ROOT = pathlib.Path(__file__).resolve().parent.parent
MANIFEST_VERSIONS = {
    "crates/mcpfs/Cargo.toml": tomllib.loads(
        (ROOT / "crates" / "mcpfs" / "Cargo.toml").read_text()
    )["package"]["version"],
    "crates/mcpfs-sync-core/Cargo.toml": tomllib.loads(
        (ROOT / "crates" / "mcpfs-sync-core" / "Cargo.toml").read_text()
    )["package"]["version"],
    "packages/mcpfs-server/package.json": json.loads(
        (ROOT / "packages" / "mcpfs-server" / "package.json").read_text()
    )["version"],
}

if len(sys.argv) != 2:
    raise SystemExit("usage: check-release-version.py VERSION")

tag_version = sys.argv[1]
if not re.fullmatch(r"[0-9]+\.[0-9]+\.0", tag_version):
    raise SystemExit(
        f"release version {tag_version} must use MAJOR.MINOR.0 cadence (no patch versions)"
    )

for rel_path, manifest_version in MANIFEST_VERSIONS.items():
    if tag_version != manifest_version:
        raise SystemExit(
            f"tag version {tag_version} differs from {rel_path} ({manifest_version})"
        )
