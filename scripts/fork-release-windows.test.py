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


if __name__ == "__main__":
    unittest.main()
