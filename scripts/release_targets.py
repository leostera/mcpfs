"""The release targets, shared by the scripts that build or publish them.

macOS and Linux release tarballs each carry the mcpfs binary and README (plus
LICENSE when present).
"""

MACOS_TARGETS = (
    "aarch64-apple-darwin",
    "x86_64-apple-darwin",
)

# Static musl builds, made on native x86_64 and arm64 runners, so neither
# needs musl headers or a cross toolchain.
LINUX_TARGETS = (
    "x86_64-unknown-linux-musl",
    "aarch64-unknown-linux-musl",
)

TARBALL_TARGETS = MACOS_TARGETS + LINUX_TARGETS

# npm's process.platform-process.arch, and the Rust release target built for it.
NPM_PLATFORMS = {
    "darwin-arm64": "aarch64-apple-darwin",
    "darwin-x64": "x86_64-apple-darwin",
    "linux-arm64": "aarch64-unknown-linux-musl",
    "linux-x64": "x86_64-unknown-linux-musl",
}
