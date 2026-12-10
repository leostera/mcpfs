import importlib.util
import io
import json
import pathlib
import platform as py_platform
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest

SCRIPTS_DIR = pathlib.Path(__file__).resolve().parent


def _load_script_module(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS_DIR / filename)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


_load_script_module("release_targets", "release_targets.py")
npm_package = _load_script_module("npm_package", "npm-package.py")


def release_archives(directory: pathlib.Path, version: str):
    for plat, target in npm_package.PLATFORMS.items():
        data = f"{plat} binary".encode()
        with tarfile.open(directory / f"mcpfs-v{version}-{target}.tar.gz", "w:gz") as archive:
            for name, content in (("./mcpfs", data), ("./README.md", b"readme")):
                info = tarfile.TarInfo(name)
                info.size = len(content)
                archive.addfile(info, io.BytesIO(content))


def current_npm_platform() -> str | None:
    sys_name = py_platform.system().lower()
    machine = py_platform.machine().lower()
    arch_map = {"arm64": "arm64", "aarch64": "arm64", "x86_64": "x64", "amd64": "x64"}
    arch = arch_map.get(machine)
    if sys_name in ("darwin", "linux") and arch:
        return f"{sys_name}-{arch}"
    return None


class NpmPackage(unittest.TestCase):
    def test_carries_every_platform_binary_from_the_release_archives(self):
        with tempfile.TemporaryDirectory() as directory:
            dist, out = pathlib.Path(directory, "dist"), pathlib.Path(directory, "out")
            dist.mkdir()
            release_archives(dist, "0.2.0")
            binaries = {
                p: npm_package.from_archive("0.2.0", p, dist) for p in npm_package.PLATFORMS
            }
            package = npm_package.assemble("0.2.0", binaries, out)
            for plat in npm_package.PLATFORMS:
                binary = package / "binaries" / plat / npm_package.executable(plat)
                self.assertEqual(binary.read_bytes(), f"{plat} binary".encode())
                self.assertTrue(binary.stat().st_mode & stat.S_IXUSR)
            manifest = json.loads((package / "package.json").read_text())
            self.assertEqual(manifest["name"], "mcpfs-cli")
            self.assertEqual(manifest["version"], "0.2.0")
            self.assertEqual(manifest["homepage"], "https://mcpfs.xyz")
            self.assertEqual(manifest["bin"], {"mcpfs": "bin/mcpfs.js"})
            self.assertEqual(manifest["scripts"], {"postinstall": "node install.js"})
            self.assertNotIn("dependencies", manifest)
            self.assertNotIn("optionalDependencies", manifest)
            for file in ("bin/mcpfs.js", "lib/platform.js", "lib/optimize.js", "install.js", "README.md"):
                self.assertTrue((package / file).is_file(), file)

    def test_platform_lists_agree_with_the_launcher(self):
        source = (npm_package.SOURCE / "lib" / "platform.js").read_text()
        for plat in npm_package.PLATFORMS:
            self.assertIn(f'"{plat}"', source)

    @unittest.skipUnless(shutil.which("node"), "needs Node")
    def test_install_prints_setup_guidance_even_when_optimizing_fails(self):
        with tempfile.TemporaryDirectory() as directory:
            package = npm_package.assemble("0.2.0", {}, pathlib.Path(directory))
            result = subprocess.run(
                ["node", "install.js"], cwd=package, capture_output=True, text=True
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("mcpfs login", result.stdout + result.stderr)

    @unittest.skipUnless(shutil.which("node"), "needs Node")
    def test_optimize_verifies_version_and_atomically_replaces_launcher(self):
        host_plat = current_npm_platform()
        if host_plat is None:
            self.skipTest("unsupported host platform")
        fake_binary = b"#!/bin/sh\necho 'mcpfs 0.2.0'\n"
        with tempfile.TemporaryDirectory() as directory:
            package = npm_package.assemble(
                "0.2.0", {host_plat: fake_binary}, pathlib.Path(directory)
            )
            install = subprocess.run(
                ["node", "install.js"], cwd=package, capture_output=True, text=True
            )
            self.assertEqual(install.returncode, 0, install.stderr)
            launcher = package / "bin" / "mcpfs.js"
            self.assertEqual(launcher.read_bytes(), fake_binary)
            # Subsequent run executes the replaced binary directly with zero Node overhead!
            direct = subprocess.run([str(launcher), "--version"], capture_output=True, text=True)
            self.assertEqual(direct.returncode, 0, direct.stderr)
            self.assertEqual(direct.stdout.strip(), "mcpfs 0.2.0")

    def test_a_missing_release_archive_is_an_error(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(FileNotFoundError):
                npm_package.from_archive("0.2.0", "linux-arm64", pathlib.Path(directory))

    def test_refuses_prereleases_and_reused_output(self):
        with tempfile.TemporaryDirectory() as directory:
            out = pathlib.Path(directory)
            with self.assertRaises(SystemExit):
                npm_package.assemble("0.2.0-rc.1", {}, out)
            npm_package.assemble("0.2.0", {}, out)
            with self.assertRaises(SystemExit):
                npm_package.assemble("0.2.0", {}, out)

    def test_unscoped_and_scoped_cli_packages_do_not_collide_in_shared_out_dir(self):
        with tempfile.TemporaryDirectory() as directory:
            out = pathlib.Path(directory)
            unscoped = npm_package.assemble("0.8.0", {}, out, package_name="mcpfs-cli")
            scoped = npm_package.assemble("0.8.0", {}, out, package_name="@mcpfs/cli")
            self.assertNotEqual(unscoped, scoped)
            self.assertEqual(json.loads((unscoped / "package.json").read_text())["name"], "mcpfs-cli")
            scoped_manifest = json.loads((scoped / "package.json").read_text())
            self.assertEqual(scoped_manifest["name"], "@mcpfs/cli")
            self.assertEqual(scoped_manifest["publishConfig"], {"access": "public"})

    def test_release_workflow_uses_trusted_publishing_without_auth_token_placeholder(self):
        workflow = (npm_package.ROOT / ".github" / "workflows" / "release.yml").read_text()
        npm_job = workflow.split("\n  npm:\n", 1)[1].split("\n  verify-npm-oidc:\n", 1)[0]
        self.assertIn("id-token: write", npm_job)
        self.assertIn("environment: release", npm_job)
        # actions/setup-node with registry-url writes _authToken=${NODE_AUTH_TOKEN},
        # which npm keeps literally when unset, masking OIDC failures as E404.
        self.assertNotIn("registry-url:", npm_job)
        self.assertIn("--loglevel=verbose", npm_job)
        self.assertIn("npm publish --provenance --access public", npm_job)

        oidc_job = workflow.split("\n  verify-npm-oidc:\n", 1)[1]
        self.assertIn("workflow_dispatch", oidc_job)
        self.assertIn("id-token: write", oidc_job)
        self.assertIn("oidc/token/exchange/package/", oidc_job)
        for pkg in ("mcpfs-cli", "@mcpfs/cli", "@mcpfs/worker"):
            self.assertIn(f'"{pkg}"', oidc_job)


if __name__ == "__main__":
    unittest.main()
