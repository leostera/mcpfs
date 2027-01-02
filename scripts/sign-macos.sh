#!/usr/bin/env bash
# Codesign a locally-built mcpfs/mcpfsd binary with a stable macOS identity so
# the Keychain ACL for `dev.leostera.mcpfs` survives rebuilds without a human
# re-approving a SecurityAgent "Always Allow" prompt on every upgrade.
#
# Background: `cargo build --release` leaves the binary ad-hoc signed
# (`codesign -dv` shows `flags=0x20002(adhoc,linker-signed)`). An ad-hoc
# signature's designated requirement is the literal cdhash of that exact
# binary (`designated => cdhash H"..."`), which changes on every rebuild.
# macOS's default Keychain ACL for an item created without an explicit
# `kSecAttrAccessControl` (see `crates/mcpfs/src/foundation/keychain.rs`)
# trusts the creating process by its designated requirement, so an ad-hoc
# signed daemon looks like a brand-new, unrecognized app after every build
# and macOS blocks in `SecItemCopyMatching` until a human clicks "Always
# Allow". See docs/macos-codesigning.md for the full writeup and the
# one-time re-trust step this still requires after adopting this script.
#
# Usage:
#   scripts/sign-macos.sh <path-to-binary> [more-paths...]
#
# Identity selection (first match wins):
#   1. $MCPFS_CODESIGN_IDENTITY, if set (a `security find-identity` SHA-1 or
#      exact common name, e.g. "mcpfs local signing").
#   2. The first valid "Developer ID Application" identity in the login
#      keychain.
#   3. The first valid "Apple Development" identity in the login keychain.
#
# Environment:
#   MCPFS_CODESIGN_IDENTITY    Override identity selection (SHA-1 or name).
#   MCPFS_CODESIGN_IDENTIFIER  Code signature identifier (default:
#                              dev.leostera.mcpfs; must match the Keychain
#                              service name so ACLs keep matching).
#
# This script only signs; it never rotates, reads, or writes anything in the
# Keychain's `dev.leostera.mcpfs` item itself, and never needs network access
# or a password (assuming the identity's private key is already in the
# keychain and not itself access-controlled).

set -euo pipefail

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  echo "Usage: $0 <path-to-binary> [more-paths...]" >&2
  echo "Env: MCPFS_CODESIGN_IDENTITY=<identity name or SHA-1> to override identity selection." >&2
  echo "Env: MCPFS_CODESIGN_IDENTIFIER=<identifier> (default: dev.leostera.mcpfs)." >&2
  exit 0
fi
if [[ $# -eq 0 ]]; then
  echo "Usage: $0 <path-to-binary> [more-paths...]" >&2
  echo "Env: MCPFS_CODESIGN_IDENTITY=<identity name or SHA-1> to override identity selection." >&2
  echo "Env: MCPFS_CODESIGN_IDENTIFIER=<identifier> (default: dev.leostera.mcpfs)." >&2
  exit 2
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "sign-macos.sh: only meaningful on macOS; skipping on $(uname -s)." >&2
  exit 0
fi

MCPFS_CODESIGN_IDENTIFIER="${MCPFS_CODESIGN_IDENTIFIER:-dev.leostera.mcpfs}"

find_identity() {
  local pattern="$1"
  # awk consumes all input (no early exit, so no SIGPIPE under pipefail) and
  # prints the SHA-1 of the first non-revoked identity matching $pattern.
  security find-identity -v -p codesigning 2>/dev/null \
    | awk -v pat="$pattern" '
        /CSSMERR_TP_CERT_REVOKED/ { next }
        !found && index($0, pat) { print $2; found = 1 }
      '
}

identity=""
if [[ -n "${MCPFS_CODESIGN_IDENTITY:-}" ]]; then
  identity="$MCPFS_CODESIGN_IDENTITY"
  echo "sign-macos.sh: using MCPFS_CODESIGN_IDENTITY override: $identity" >&2
else
  # `|| true` keeps `set -e`/`pipefail` from aborting silently when
  # `security find-identity` is empty or `grep` finds no match.
  identity="$(find_identity 'Developer ID Application' || true)"
  if [[ -z "$identity" ]]; then
    identity="$(find_identity 'Apple Development' || true)"
  fi
fi

if [[ -z "$identity" ]]; then
  cat >&2 <<'EOF'
sign-macos.sh: no usable code-signing identity found.

Checked for (in order): $MCPFS_CODESIGN_IDENTITY, "Developer ID Application",
"Apple Development" in `security find-identity -v -p codesigning`.

To create a local self-signed identity good enough to stabilize the
mcpfs Keychain ACL (no Apple Developer Program membership required):

  1. Open Keychain Access.app -> Certificate Assistant -> Create a Certificate...
  2. Name: "mcpfs local signing", Identity Type: Self Signed Root,
     Certificate Type: Code Signing. Let it expire in the default period.
  3. Keep the new certificate's private key access set to "Allow all
     applications to access this item" (or otherwise confirm `codesign`
     and `security` can use it non-interactively).
  4. Verify the identity is visible:
       security find-identity -v -p codesigning
     (If it is missing, open the certificate in Keychain Access, expand
     Trust, and set "When using this certificate: Always Trust".)
  5. Re-run this script with MCPFS_CODESIGN_IDENTITY set to the certificate's
     common name or SHA-1. Self-signed identities are not auto-selected.

See docs/macos-codesigning.md for the full tradeoffs of Developer ID vs.
a local self-signed certificate.
EOF
  exit 1
fi

echo "sign-macos.sh: signing with identity $identity, identifier $MCPFS_CODESIGN_IDENTIFIER" >&2

status=0
for bin in "$@"; do
  if [[ ! -f "$bin" ]]; then
    echo "sign-macos.sh: $bin: not a regular file" >&2
    status=1
    continue
  fi
  echo "sign-macos.sh: signing $bin" >&2
  if ! codesign --force \
    --sign "$identity" \
    --identifier "$MCPFS_CODESIGN_IDENTIFIER" \
    --options runtime \
    --timestamp=none \
    "$bin"; then
    echo "sign-macos.sh: ERROR: codesign failed for $bin" >&2
    status=1
    continue
  fi
  if ! codesign --verify --strict --verbose=2 "$bin"; then
    echo "sign-macos.sh: ERROR: $bin failed strict signature verification" >&2
    status=1
    continue
  fi
  # `codesign -d -r -` prints "designated => ..." when the requirement is
  # embedded, and "# designated => ..." for an implicit requirement such as
  # the cdhash of an ad-hoc signature. Strip either prefix.
  req="$(codesign -d -r - "$bin" 2>&1 | sed -n -E 's/^#?[[:space:]]*designated => //p' | head -1)"
  echo "sign-macos.sh: $bin designated requirement: ${req:-<none>}" >&2
  case "$req" in
    "")
      echo "sign-macos.sh: ERROR: could not read a designated requirement for $bin." >&2
      echo "  Treating as unstable; check the signing identity and codesign output." >&2
      status=1
      ;;
    *cdhash*)
      echo "sign-macos.sh: WARNING: $bin's designated requirement is still cdhash-based (ad-hoc-equivalent)." >&2
      echo "  It will need a fresh Keychain 'Always Allow' after every rebuild. Check the signing identity." >&2
      status=1
      ;;
  esac
done

exit "$status"
