# macOS code signing and the Keychain prompt

On macOS, `mcpfs` stores its device token in the login Keychain as a generic
password item with service `dev.leostera.mcpfs`
(`crates/mcpfs/src/foundation/config.rs`, `crates/mcpfs/src/foundation/keychain.rs`).
Locally built binaries are ad-hoc signed by the linker, so every rebuild looks
like a brand-new application to the Keychain and macOS shows a SecurityAgent
"`mcpfs` wants to use your confidential information stored in `dev.leostera.mcpfs`"
prompt on every upgrade. This document explains why, the signing options, and
how to make the prompt go away for good.

## Root cause: ad-hoc cdhash requirement vs. the Keychain ACL

- `cargo build --release` leaves the binary ad-hoc signed:
  `codesign -dv target/release/mcpfs` reports
  `flags=0x20002(adhoc,linker-signed)`, `Signature=adhoc`, `TeamIdentifier=not set`.
- An ad-hoc signature has no certificate to anchor trust in, so its **designated
  requirement** is the literal hash of that exact binary:

  ```text
  $ codesign -d -r - target/release/mcpfs
  # designated => cdhash H"dad50706ac521a673856950ab8a4ce597915e5c2"
  ```

  Any rebuild changes the cdhash, so the designated requirement changes.
- `KeychainTokenStore` creates the item through
  `security_framework::passwords::set_generic_password`, which passes no
  explicit `kSecAttrAccessControl`/`SecAccess`. macOS then attaches a **default
  Keychain ACL** that trusts the creating application by its designated
  requirement.
- On the next build the daemon's designated requirement no longer matches the
  one recorded in the item's ACL. `SecItemCopyMatching` blocks while
  SecurityAgent asks the user to allow the "new" app. Clicking **Always Allow**
  adds the *current* ad-hoc cdhash to the ACL, which the next rebuild
  invalidates again.

The fix is to sign every build with the same stable code-signing identity and a
fixed signature identifier, so the designated requirement is certificate-based
(e.g. `identifier "dev.leostera.mcpfs" and anchor apple generic and ... and
certificate leaf[subject.OU] = RGH6S9S55G`) and stays identical across
rebuilds. The Keychain ACL then keeps matching the daemon without prompting.

## Signing options

Pick one identity and use it consistently on a machine. Changing identity
later changes the designated requirement and costs one more "Always Allow"
click.

### 1. Developer ID Application (recommended when available)

Requires Apple Developer Program membership with a Developer ID Application
certificate in the login Keychain. Check with:

```sh
security find-identity -v -p codesigning
```

At the time of writing, mac_studio has a valid
`Developer ID Application: Leandro Ostera Villalva (RGH6S9S55G)`. This is the
first identity `scripts/sign-macos.sh` selects automatically. The certificate
is long-lived and its requirement is anchored to the Apple root and team ID.

### 2. Apple Development

Also provided by an Apple Developer account, but these certificates expire
after about a year (and revoked ones still show up in `security find-identity`
marked `CSSMERR_TP_CERT_REVOKED`; the script skips those). It works for local
signing and is the second automatic choice, but you must renew and re-sign
before expiry. Prefer Developer ID when both exist.

### 3. Local self-signed code-signing certificate (no Apple account needed)

Good enough to stabilize the Keychain ACL on a personal machine. Create it once
in Keychain Access:

1. Open **Keychain Access.app** → menu **Keychain Access** →
   **Certificate Assistant** → **Create a Certificate...**
2. Name: `mcpfs local signing` (any name; remember it).
   Identity Type: **Self Signed Root**.
   Certificate Type: **Code Signing**.
   Leave "Let me override defaults" unchecked unless you want a custom expiry.
   Click **Create**, then **Done**.
3. In **login** → **My Certificates**, double-click the new certificate,
   expand **Trust**, and set **When using this certificate: Always Trust**.
   (Close the sheet; macOS asks for your password.)
4. Double-click the certificate's private key (or expand the certificate →
   private key) → **Get Info** → **Access Control** → choose **Allow all
   applications to access this item** so `codesign` can use the key without an
   interactive prompt. You may instead leave it at "Confirm before allowing
   access" and approve the first `codesign` run.
5. Verify it is visible to `codesign`:

   ```sh
   security find-identity -v -p codesigning
   ```

   You should see `"mcpfs local signing"`. If not, re-check step 3 (trust
   setting) and that the certificate type is Code Signing.
6. Sign explicitly, since self-signed identities are not auto-selected:

   ```sh
   MCPFS_CODESIGN_IDENTITY="mcpfs local signing" scripts/sign-macos.sh target/release/mcpfs
   ```

   To make it the default, export `MCPFS_CODESIGN_IDENTITY` in your shell
   profile. (You can also drag the certificate into the login keychain if it
   landed in System.)

Tradeoffs: the identity is only trusted on this Mac, the requirement contains
your certificate's subject rather than an Apple team ID, and if the
certificate expires or is deleted every rebuild will prompt again until you
recreate it and re-trust once.

### 4. Ad-hoc (status quo, not recommended)

No identity, no setup, but the designated requirement is a cdhash and the
Keychain prompt returns on every rebuild. `scripts/sign-macos.sh` deliberately
fails (exit 1) if the resulting requirement is still cdhash-based, so a
mistake in identity selection does not silently reintroduce the bug.

## What `scripts/sign-macos.sh` does

```sh
scripts/sign-macos.sh <path-to-binary> [more-paths...]
```

- **Identity selection**, first match wins:
  1. `$MCPFS_CODESIGN_IDENTITY` (SHA-1 or exact common name, e.g.
     `"mcpfs local signing"`).
  2. First valid `Developer ID Application` identity.
  3. First valid `Apple Development` identity.
  Entries flagged `CSSMERR_TP_CERT_REVOKED` are ignored. If no identity is
  found, the script exits 1 and prints the self-signed certificate steps above.
- **Signing**: `codesign --force --sign <identity> --identifier
  dev.leostera.mcpfs --options runtime --timestamp=none`.
  - `--identifier dev.leostera.mcpfs` fixes the signature identifier to the
    Keychain service name instead of deriving it from the file name or path.
    Override with `$MCPFS_CODESIGN_IDENTIFIER` only if you also change
    `KEYCHAIN_SERVICE`.
  - `--options runtime` enables the hardened runtime (see Limitations).
  - `--timestamp=none` avoids a network round-trip to Apple's timestamp server;
    local use does not need a secure timestamp. (For distribution outside the
    machine, re-sign with `--timestamp` and notarize.)
- **Verification**: `codesign --verify --strict --verbose=2`; then it prints
  the designated requirement. If the requirement is empty or contains
  `cdhash`, it prints a warning and exits 1.
- The script only signs the files you pass. It never touches `/opt/homebrew/bin`,
  never reads or modifies the `dev.leostera.mcpfs` Keychain item, and needs no
  password or network access.

## How to sign after each build

```sh
cargo build --release
scripts/sign-macos.sh target/release/mcpfs
# then install the signed binary wherever your PATH expects it, e.g.:
cp target/release/mcpfs /opt/homebrew/bin/mcpfs
```

Sign the binary *after* the final build step and copy it afterwards: copying
preserves the signature, but re-running `cargo build`/`cargo install` on top
overwrites it with a fresh ad-hoc binary. If you use the npm package's
`install.js`/`optimize.js` (it copies the bundled native binary), sign the
installed binary in place after installation, or sign `target/release/mcpfs`
before packaging if you control the build.

Check the result:

```sh
codesign -dv target/release/mcpfs 2>&1 | grep -E 'Identifier|TeamIdentifier|flags'
codesign -d -r - target/release/mcpfs
```

Expected: `Identifier=dev.leostera.mcpfs`, `flags=0x10000(runtime)` (no
`adhoc`), a `TeamIdentifier` (for Apple identities), and a designated
requirement starting with `identifier "dev.leostera.mcpfs" and ...` instead of
`cdhash H"..."`. Re-running the script on two different builds must print the
same designated requirement (only the CDHash differs).

## One-time re-trust step

The existing Keychain item was created by an ad-hoc binary, so its ACL only
trusts that old cdhash. After switching to a stable identity, the **first**
launch of the signed daemon still prompts once:

1. Install the signed binary.
2. Run `mcpfs` normally (e.g. `mcpfs status` or `mcpfs daemon start`) so it
   reads the token.
3. When SecurityAgent asks, click **Always Allow** (not just "Allow"). The
   item's ACL now records the certificate-based designated requirement, which
   every future build signed with the same identity satisfies — no further
   prompts on rebuild.

Alternative if the prompt is awkward or the ACL is already cluttered with old
cdhash entries: delete the item and sign in again, so it is recreated by the
signed binary:

```sh
# Inspect first (does not print the secret):
security find-generic-password -s dev.leostera.mcpfs
# Delete (may prompt for Keychain access):
security delete-generic-password -s dev.leostera.mcpfs
# Then recreate it with the signed binary:
mcpfs login <url>    # or: mcpfs setup
```

Recreating is a credential change: the old device token is discarded and a new
one is issued on login. Prefer "Always Allow" unless you are already
re-authenticating. Do not delete the item as part of automated setup.

## Limitations and caveats

- **Hardened runtime (`--options runtime`)**: for a bare CLI linking only
  system frameworks, this works without entitlements — the signed binary runs
  `mcpfs --version`/`--help` fine and Keychain access to a generic password
  item is not gated by an entitlement (unlike `keychain-access-groups`, which
  requires a provisioning profile and is unavailable to Developer ID). The
  practical effect is that `DYLD_*` environment variables and unsigned injected
  dylibs are refused, which does not affect normal use. If you ever hit a
  keychain or library-loading failure attributable to the hardened runtime,
  remove `--options runtime` from `scripts/sign-macos.sh`; the designated
  requirement and Keychain ACL behavior are unchanged either way.
- **Identity changes reset trust**: switching from Developer ID to Apple
  Development, or recreating the self-signed certificate, changes the
  designated requirement; expect one more "Always Allow".
- **Certificate expiry/revocation**: Apple Development certificates expire
  (~1 year) and can be revoked (mac_studio currently has one revoked Apple
  Development cert alongside two valid ones and a valid Developer ID). An
  expired/revoked signing cert produces a different or invalid requirement;
  re-sign with a valid identity and re-trust once.
- **`spctl` assessment**: a bare executable is not an app bundle, so
  `spctl -a` reports "rejected (the code is valid but does not seem to be an
  app)". That is expected and does not affect execution or Keychain access.
- **Not notarized**: local use does not require notarization. If you
  distribute the binary to other machines, use Developer ID with a secure
  timestamp and notarization instead of `--timestamp=none`.
- **The daemon's environment**: Keychain access happens in whichever process
  loads the token. Sign and install the same binary for both the CLI and the
  daemon so both share one designated requirement.
