#!/bin/sh
# Installs the mcpfs CLI (and mcpfsd daemon when included in the release archive) from a GitHub
# release, verifying its SHA-256 checksum.
#
#   install.sh [VERSION] [DIR]
#
# VERSION is a release tag (`v0.2.0`) or `latest` (the default); DIR is where binaries
# go (default `~/.local/bin`). `MCPFS_VERSION`, `MCPFS_INSTALL_DIR` and `MCPFS_REPO`
# say the same. With `gh` and a token (`GH_TOKEN`), the release is downloaded through
# GitHub's API, which a private repository needs; else from its public URL.
#
# `MCPFS_DOWNLOAD_URL` replaces `https://github.com/<repo>/releases`: the archives are
# looked for at `<url>/download/<tag>/` (or `<url>/latest/download/`), as GitHub has them.
#
# After installing, run:
#   mcpfs login https://mcpfs.yourdomain.com
#   mcpfs add linear https://mcp.linear.app/mcp

set -eu

repo="${MCPFS_REPO:-leostera/mcpfs}"
version="${1:-${MCPFS_VERSION:-latest}}"
dir="${2:-${MCPFS_INSTALL_DIR:-$HOME/.local/bin}}"

fail() {
  echo "install.sh: $*" >&2
  exit 1
}

os="$(uname -s)"
arch="$(uname -m)"
case "$os/$arch" in
  Darwin/arm64) target=darwin-arm64 ;;
  Darwin/x86_64) target=darwin-amd64 ;;
  Linux/x86_64) target=linux-amd64 ;;
  Linux/aarch64 | Linux/arm64) target=linux-arm64 ;;
  *) fail "mcpfs has no prebuilt archive for $os on $arch: install via 'npm i -g mcpfs-cli'" ;;
esac

archive="mcpfs-$target.tar.gz"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT INT TERM

if [ -z "${MCPFS_DOWNLOAD_URL:-}" ] && command -v gh >/dev/null 2>&1 && [ -n "${GH_TOKEN:-${GITHUB_TOKEN:-}}" ]; then
  tag=""
  [ "$version" = latest ] || tag="$version"
  # shellcheck disable=SC2086 # an empty tag is no argument
  gh release download $tag --repo "$repo" --dir "$work" \
    --pattern "$archive" --pattern "$archive.sha256" ||
    fail "no $archive in release ${tag:-latest} of $repo (or install with 'npm i -g mcpfs-cli')"
else
  base="${MCPFS_DOWNLOAD_URL:-https://github.com/$repo/releases}"
  if [ "$version" = latest ]; then
    url="$base/latest/download"
  else
    url="$base/download/$version"
  fi
  for file in "$archive" "$archive.sha256"; do
    curl --fail --silent --show-error --location --retry 3 \
      --output "$work/$file" "$url/$file" ||
      fail "couldn't download $url/$file (or install with 'npm i -g mcpfs-cli')"
  done
fi

expected="$(cut -d ' ' -f 1 "$work/$archive.sha256")"
if command -v sha256sum >/dev/null 2>&1; then
  actual="$(sha256sum "$work/$archive" | cut -d ' ' -f 1)"
else
  actual="$(shasum -a 256 "$work/$archive" | cut -d ' ' -f 1)"
fi
[ "$expected" = "$actual" ] || fail "$archive's SHA-256 is $actual, but its release says $expected"

tar -xzf "$work/$archive" -C "$work"
mkdir -p "$dir"
if [ -f "$work/mcpfs-$target/mcpfs" ]; then
  bin_dir="$work/mcpfs-$target"
else
  bin_dir="$work"
fi

install -m 0755 "$bin_dir/mcpfs" "$dir/mcpfs"
echo "Installed mcpfs to $dir/mcpfs"

if [ -f "$bin_dir/mcpfsd" ]; then
  install -m 0755 "$bin_dir/mcpfsd" "$dir/mcpfsd"
  echo "Installed mcpfsd to $dir/mcpfsd"
fi
