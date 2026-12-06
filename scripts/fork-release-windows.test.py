import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("fork-release-windows.sh")
CATALOG = Path("apps/web/src/i18n/translations/en.json")


class ForkReleaseSyncTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="t3-windows-sync-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.repo = self.root / "checkout"
        self.repo.mkdir()
        self.remote = self.root / "remote.git"
        self.git("init", "-q", "-b", "local")
        self.git("init", "-q", "--bare", str(self.remote))
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.com")
        self.git("config", "commit.gpgsign", "false")
        self.git("remote", "add", "delivery", str(self.remote))
        (self.repo / "package.json").write_text('{"engines":{"node":"fixture"}}\n')
        (self.repo / CATALOG).parent.mkdir(parents=True)
        tools = self.root / "bin"
        tools.mkdir()
        for name, body in [("node", "echo fixture"), ("vp", "exit 0")]:
            stub = tools / name
            stub.write_text("#!/bin/sh\n" + body + "\n")
            stub.chmod(0o755)
        self.env = dict(os.environ, FORK_RELEASE_ROOT=str(self.repo), NODE_BIN=str(tools),
                        TMPDIR=str(self.root))

    def git(self, *args, check=True):
        return subprocess.run(["git", *args], cwd=self.repo, check=check,
                              capture_output=True, text=True)

    def catalog_commit(self, entries):
        (self.repo / CATALOG).write_text(json.dumps(entries, indent=2) + "\n")
        self.git("add", ".")
        self.git("commit", "-qm", "translation edit")

    def diverge(self, base, ours, theirs):
        self.catalog_commit(base)
        self.git("switch", "-qc", "incoming")
        self.catalog_commit(theirs)
        self.git("push", "-q", "delivery", "HEAD:refs/heads/review-channel")
        self.git("switch", "-q", "local")
        self.git("branch", "--set-upstream-to", "delivery/review-channel")
        self.catalog_commit(ours)
        return self.git("rev-parse", "HEAD").stdout

    def release(self, *args):
        return subprocess.run(["bash", str(SCRIPT), *args], env=self.env,
                              capture_output=True, text=True, timeout=30)

    def assert_conflict(self, base, ours, theirs):
        original = self.diverge(base, ours, theirs)
        result = self.release("--sync")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("conflicting entries", result.stdout)
        self.assertEqual(self.git("rev-parse", "HEAD").stdout, original)
        self.assertEqual(self.git("diff", "--name-only", "--diff-filter=U").stdout.strip(),
                         str(CATALOG))
        self.assertEqual(self.git("rev-parse", "--verify", "MERGE_HEAD").returncode, 0)

    def test_both_sides_add_same_key_with_different_values(self):
        self.assert_conflict({"anchor": "value"}, {"anchor": "value", "duplicate": "local"},
                             {"anchor": "value", "duplicate": "incoming"})

    def test_local_deletes_key_changed_by_remote(self):
        self.assert_conflict({"anchor": "value", "key": "base"}, {"anchor": "value"},
                             {"anchor": "value", "key": "incoming"})

    def test_resolves_independent_translation_changes_from_explicit_remote(self):
        self.diverge({"x": "a", "y": "b"}, {"x": "local", "y": "b"},
                     {"shared": "incoming", "x": "a", "y": "remote"})
        self.git("branch", "--unset-upstream")
        result = self.release("--sync", "--remote", "delivery", "--branch", "review-channel")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(json.loads((self.repo / CATALOG).read_text()),
                         {"x": "local", "y": "remote", "shared": "incoming"})
        self.assertEqual(self.git("status", "--porcelain").stdout, "")

    def test_commit_failure_aborts_only_the_started_merge(self):
        original = self.diverge({"x": "a", "y": "b"}, {"x": "local", "y": "b"},
                                {"x": "a", "y": "remote"})
        hook = self.repo / ".git/hooks/pre-commit"
        hook.write_text("#!/bin/sh\nexit 1\n")
        hook.chmod(0o755)
        result = self.release("--sync")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("FAILED:", result.stderr)
        self.assertEqual(self.git("rev-parse", "HEAD").stdout, original)
        self.assertNotEqual(self.git("rev-parse", "--verify", "MERGE_HEAD", check=False).returncode, 0)
        self.assertEqual(self.git("status", "--porcelain").stdout, "")

    def test_prepare_only_removes_its_own_worktree(self):
        self.catalog_commit({"key": "base"})
        unrelated = self.root / "unrelated"
        self.git("worktree", "add", "-q", "--detach", str(unrelated))
        shutil.rmtree(unrelated)
        result = self.release("--prepare-only", "--ref", "HEAD")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        registrations = self.git("worktree", "list", "--porcelain").stdout
        self.assertIn("unrelated", registrations)
        self.assertNotIn("t3-fork-release.", registrations)

    def test_rejects_sync_with_build_options(self):
        for flag in [("--ref", "HEAD"), ("--prepare-only",), ("--no-pull",), ("--skip-checks",),
                     ("--ignore-dirty",), ("--marker", "text"), ("--version", "1.0.0")]:
            with self.subTest(flag=flag):
                result = self.release("--sync", *flag)
                self.assertEqual(result.returncode, 2, result.stdout + result.stderr)
                self.assertIn("cannot be combined", result.stderr)

    def _setup_build_fixture(self, *, fail_desktop=False):
        self.catalog_commit({"key": "base"})
        desktop_pkg = self.repo / "apps/desktop/package.json"
        desktop_pkg.parent.mkdir(parents=True, exist_ok=True)
        desktop_pkg.write_text('{"version":"0.1.14"}\n')
        self.git("add", "apps/desktop/package.json")
        self.git("commit", "-qm", "add desktop manifest")

        win_monitor = self.repo / "native/resource-monitor/target/x86_64-pc-windows-msvc/release/t3-resource-monitor.exe"
        win_monitor.parent.mkdir(parents=True, exist_ok=True)
        win_monitor.write_bytes(b"win-monitor")

        tools = self.root / "bin"
        (tools / "vp").write_text(
            "#!/bin/sh\n"
            "for arg in \"$@\"; do\n"
            "  if [ \"$arg\" = \"build\" ]; then\n"
            "    mkdir -p apps/server/dist/client\n"
            "    echo '<html></html>' > apps/server/dist/client/index.html\n"
            "  fi\n"
            "done\n"
            "exit 0\n"
        )
        (tools / "vp").chmod(0o755)

        (tools / "cargo").write_text(
            "#!/bin/sh\n"
            "mkdir -p native/resource-monitor/target/x86_64-unknown-linux-gnu/release\n"
            "printf 'linux-monitor' > native/resource-monitor/target/x86_64-unknown-linux-gnu/release/t3-resource-monitor\n"
        )
        (tools / "cargo").chmod(0o755)

        fake_home = self.root / "home"
        seven_zip = fake_home / ".cache/electron-builder/7zip/7zz"
        seven_zip.parent.mkdir(parents=True, exist_ok=True)
        seven_zip.write_text(
            "#!/usr/bin/env python3\n"
            "import os, shutil, sys\n"
            "cmd = sys.argv[1]\n"
            "out_dir = next(arg[2:] for arg in sys.argv[2:] if arg.startswith('-o'))\n"
            "os.makedirs(out_dir, exist_ok=True)\n"
            "if cmd == 'e':\n"
            "    installer = sys.argv[4]\n"
            "    with open(os.path.join(out_dir, 'app-64.7z'), 'w', encoding='utf-8') as fh:\n"
            "        fh.write(os.path.dirname(installer))\n"
            "elif cmd == 'x':\n"
            "    archive = sys.argv[4]\n"
            "    stage_dir = open(archive, 'r', encoding='utf-8').read().strip()\n"
            "    res = os.path.join(out_dir, 'resources')\n"
            "    os.makedirs(res, exist_ok=True)\n"
            "    with open(os.path.join(res, 'app-update.yml'), 'w', encoding='utf-8') as fh:\n"
            "        fh.write('owner: RayenAlex\\nrepo: t3code\\n')\n"
            "    runtime_dir = os.path.join(stage_dir, 'runtime')\n"
            "    runtime = next(f for f in os.listdir(runtime_dir) if f.endswith('.tar.gz'))\n"
            "    shutil.copyfile(os.path.join(runtime_dir, runtime), os.path.join(res, 'wsl-runtime.tar.gz'))\n"
            "    with open(os.path.join(res, 'server.asar'), 'w', encoding='utf-8') as fh:\n"
            "        fh.write('asar')\n"
        )
        seven_zip.chmod(0o755)

        (tools / "node").write_text(
            "#!/usr/bin/env python3\n"
            "import base64, hashlib, json, os, sys, tarfile\n"
            "args = sys.argv[1:]\n"
            "if args[:1] == ['-p']:\n"
            "    expr = args[1]\n"
            "    if 'process.versions.node' in expr:\n"
            "        print('fixture')\n"
            "    elif 'engines.node' in expr:\n"
            "        print(json.load(open(args[2]))['engines']['node'])\n"
            "    elif 'apps/desktop/package.json' in expr:\n"
            "        print(json.load(open('apps/desktop/package.json'))['version'])\n"
            "    sys.exit(0)\n"
            "if args[:1] == ['-e']:\n"
            "    out_dir = args[4]\n"
            "    dist = os.path.join(out_dir, 'apps/server/dist')\n"
            "    assets = os.path.join(dist, 'client/assets')\n"
            "    os.makedirs(assets, exist_ok=True)\n"
            "    ver = os.environ['APP_VERSION']\n"
            "    open(os.path.join(dist, 'main.mjs'), 'w').write(ver)\n"
            "    open(os.path.join(assets, 'app.js'), 'w').write(ver)\n"
            "    sys.exit(0)\n"
            "script = args[0]\n"
            "if script.endswith('cli.ts'):\n"
            "    os.makedirs('apps/server/dist-exe', exist_ok=True)\n"
            "    open('apps/server/dist-exe/t3', 'w').write(os.environ['APP_VERSION'])\n"
            "elif script.endswith('build-cli-archive.ts'):\n"
            "    ver = args[args.index('--version') + 1]\n"
            "    out_dir = args[args.index('--output-dir') + 1]\n"
            "    os.makedirs(out_dir, exist_ok=True)\n"
            "    tar_path = os.path.join(out_dir, f't3-{ver}-linux-x64.tar.gz')\n"
            "    with tarfile.open(tar_path, 'w:gz') as tf:\n"
            "        tf.add('apps/server/dist-exe/t3', arcname='t3')\n"
            "elif script.endswith('build-desktop-artifact.ts'):\n"
            f"    if {fail_desktop!r}:\n"
            "        sys.exit(1)\n"
            "    ver = args[args.index('--build-version') + 1]\n"
            "    out_dir = args[args.index('--output-dir') + 1]\n"
            "    os.makedirs(out_dir, exist_ok=True)\n"
            "    exe = os.path.join(out_dir, f'T3-Code-{ver}-x64.exe')\n"
            "    data = f'installer-{ver}'.encode()\n"
            "    open(exe, 'wb').write(data)\n"
            "    open(exe + '.blockmap', 'wb').write(b'blockmap')\n"
            "    sha512 = base64.b64encode(hashlib.sha512(data).digest()).decode()\n"
            "    open(os.path.join(out_dir, 'nightly.yml'), 'w').write(f'sha512: {sha512}\\nsize: {len(data)}\\n')\n"
            "    asar = 'node_modules/.pnpm/@electron+asar@1.0.0/node_modules/@electron/asar/lib/asar.js'\n"
            "    os.makedirs(os.path.dirname(asar), exist_ok=True)\n"
            "    open(asar, 'w').write('')\n"
            "    print('Validated Windows payload')\n"
        )
        (tools / "node").chmod(0o755)
        self.env["HOME"] = str(fake_home)
        self.env["PATH"] = f"{tools}:{self.env.get('PATH', '')}"

    def test_build_keeps_only_latest_windows_release_and_increments_version(self):
        self._setup_build_fixture()
        release_dir = self.repo / "release"
        (release_dir / "windows-x64-wsl-old.AAAAAAAA").mkdir(parents=True)
        (release_dir / "windows-x64-wsl-old.AAAAAAAA/old.exe").write_text("old")
        (release_dir / ".windows-x64-staging.STALE123").mkdir(parents=True)
        (release_dir / "T3-Code-0.1.11-x64.exe").write_text("loose")
        (release_dir / "T3-Code-0.1.11-x64.exe.blockmap").write_text("loose")
        (release_dir / "builder-debug.yml").write_text("loose")
        (release_dir / "unrelated-linux.AppImage").write_text("keep")

        first = self.release("--ref", "HEAD", "--skip-checks")
        self.assertEqual(first.returncode, 0, first.stdout + first.stderr)
        entries = sorted(p.name for p in release_dir.iterdir())
        self.assertEqual(entries, ["unrelated-linux.AppImage", "windows-x64-latest"])
        first_manifest = json.loads((release_dir / "windows-x64-latest/build-manifest.json").read_text())
        self.assertTrue(first_manifest["version"].endswith(".5465"), first_manifest["version"])

        second = self.release("--ref", "HEAD", "--skip-checks")
        self.assertEqual(second.returncode, 0, second.stdout + second.stderr)
        entries = sorted(p.name for p in release_dir.iterdir())
        self.assertEqual(entries, ["unrelated-linux.AppImage", "windows-x64-latest"])
        second_manifest = json.loads((release_dir / "windows-x64-latest/build-manifest.json").read_text())
        self.assertTrue(second_manifest["version"].endswith(".5466"), second_manifest["version"])

    def test_failed_build_preserves_latest_release_and_removes_staging_dir(self):
        self._setup_build_fixture(fail_desktop=True)
        latest = self.repo / "release/windows-x64-latest"
        latest.mkdir(parents=True)
        (latest / "sentinel.txt").write_text("previous-good")

        failed = self.release("--ref", "HEAD", "--skip-checks")
        self.assertEqual(failed.returncode, 1, failed.stdout + failed.stderr)
        entries = sorted(p.name for p in (self.repo / "release").iterdir())
        self.assertEqual(entries, ["windows-x64-latest"])
        self.assertEqual((latest / "sentinel.txt").read_text(), "previous-good")


if __name__ == "__main__":
    unittest.main()
