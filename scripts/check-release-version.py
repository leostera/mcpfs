#!/usr/bin/env python3
"""Fail if a release tag does not match crates/mcpfs/Cargo.toml [package].version."""
import pathlib
import sys
import tomllib

ROOT = pathlib.Path(__file__).resolve().parent.parent
version = tomllib.loads((ROOT / "crates" / "mcpfs" / "Cargo.toml").read_text())["package"]["version"]
if len(sys.argv) != 2:
    raise SystemExit("usage: check-release-version.py VERSION")
if sys.argv[1] != version:
    raise SystemExit(f"tag version {sys.argv[1]} differs from crates/mcpfs/Cargo.toml {version}")
