#!/usr/bin/env python3
"""Assemble the mcpfs-cli npm package, carrying every platform's native binary.

Release:  npm-package.py VERSION --dist DIR --out DIR   (all four archives)
Testing:  npm-package.py VERSION --binary darwin-arm64=PATH --out DIR
"""
import argparse
import json
import pathlib
import re
import shutil
import tarfile

from release_targets import NPM_PLATFORMS as PLATFORMS

ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCE = ROOT / "packages" / "mcpfs-cli"


def executable(_platform: str) -> str:
    return "mcpfs"


def from_archive(version: str, platform: str, dist: pathlib.Path) -> bytes:
    target = PLATFORMS[platform]
    name = executable(platform)
    with tarfile.open(dist / f"mcpfs-v{version}-{target}.tar.gz") as archive:
        member = archive.extractfile(f"./{name}")
        if member is None:
            try:
                member = archive.extractfile(name)
            except KeyError:
                member = None
        if member is None:
            raise SystemExit(f"{name} is not a regular file in the {target} archive")
        return member.read()


def manifest(version: str, package_name: str = "mcpfs-cli", include_license: bool = False) -> dict:
    files = ["bin", "lib", "binaries", "install.js", "README.md"]
    if include_license:
        files.append("LICENSE")
    doc = {
        "name": package_name,
        "version": version,
        "description": "Mount your MCP servers, skills, and workspaces as local files",
        "license": "MIT",
        "homepage": "https://mcpfs.xyz",
        "repository": {"type": "git", "url": "git+https://github.com/leostera/mcpfs.git"},
        "bugs": "https://github.com/leostera/mcpfs/issues",
        "keywords": ["mcp", "nfs", "cloudflare", "artifacts", "agents", "code-mode", "cli"],
        "bin": {"mcpfs": "bin/mcpfs.js"},
        "scripts": {"postinstall": "node install.js"},
        "engines": {"node": ">=18"},
        "os": ["darwin", "linux"],
        "cpu": ["arm64", "x64"],
        "files": files,
    }
    if package_name.startswith("@"):
        doc["publishConfig"] = {"access": "public"}
    return doc


def assemble(
    version: str,
    binaries: dict,
    out: pathlib.Path,
    package_name: str = "mcpfs-cli",
) -> pathlib.Path:
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise SystemExit("expected a stable semantic version")
    dir_slug = package_name.replace("@", "scoped-").replace("/", "-")
    package = out / dir_slug
    if package.exists():
        raise SystemExit(f"{package} already exists")
    shutil.copytree(SOURCE, package, ignore=shutil.ignore_patterns(".gitignore"))
    license_path = ROOT / "LICENSE"
    include_license = license_path.is_file()
    if include_license:
        shutil.copy(license_path, package / "LICENSE")
    for platform, data in binaries.items():
        path = package / "binaries" / platform / executable(platform)
        path.parent.mkdir(parents=True)
        path.write_bytes(data)
        path.chmod(0o755)
    (package / "package.json").write_text(
        json.dumps(
            manifest(version, package_name=package_name, include_license=include_license),
            indent=2,
        )
        + "\n"
    )
    return package


def main():
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("version")
    parser.add_argument("--name", default="mcpfs-cli", help="npm package name (default: mcpfs-cli)")
    parser.add_argument("--out", type=pathlib.Path, required=True)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--dist", type=pathlib.Path, help="release archives; all platforms required")
    source.add_argument(
        "--binary", action="append", metavar="PLATFORM=PATH", help="a local binary, for tests"
    )
    args = parser.parse_args()
    if args.dist:
        binaries = {
            platform: from_archive(args.version, platform, args.dist) for platform in PLATFORMS
        }
    else:
        binaries = {}
        for item in args.binary:
            platform, _, path = item.partition("=")
            if platform not in PLATFORMS or not path:
                raise SystemExit(
                    f"expected PLATFORM=PATH with PLATFORM one of {', '.join(PLATFORMS)}"
                )
            binaries[platform] = pathlib.Path(path).read_bytes()
    print(assemble(args.version, binaries, args.out, package_name=args.name))


if __name__ == "__main__":
    main()
