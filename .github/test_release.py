"""Exercise release preparation and delivery without a GitHub token or a network."""
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import release


def fixture(version="1.2.0"):
    return {
        release.MANIFEST: json.dumps({"version": version}),
        release.LOCK: json.dumps({"version": version, "packages": {"": {"version": version},
                                                                   "lib": {"version": version}}}),
        release.README: (f'<img alt="ATHENA Fork {version}" src="/badge/fork-{version}-blue" />\n\n'
                         f"## What's new in {version}\n\n- Old notes\n\n## Setup\n"),
    }


class Versions(unittest.TestCase):
    def test_numeric_order_and_increments(self):
        for kind, expected in (("patch", "1.2.10"), ("minor", "1.3.0"), ("major", "2.0.0")):
            self.assertEqual(release.next_version("1.2.9", kind), expected)
            self.assertEqual(release.validate(fixture(expected), "1.2.9")[0], expected)
        for version in ("1.2.9", "1.2.8", "1.2.10-beta", "01.3.0", "1.3.65536", "1.3.0\nbad"):
            with self.subTest(version=version), self.assertRaises(ValueError):
                release.validate(fixture(version), "1.2.9")

    def test_guard_detects_inconsistent_metadata(self):
        for path, old in ((release.LOCK, "1.2.0"), (release.MANIFEST, "1.2.0"),
                          (release.README, "fork-1.2.0"), (release.README, "- Old notes")):
            texts = fixture()
            texts[path] = texts[path].replace(old, "1.3.0", 1)
            with self.assertRaises(ValueError):
                release.validate(texts)

    def test_initial_workflow_setup_runs_checks_without_creating_a_release(self):
        changed = "\n".join(sorted(release.SETUP_FILES))
        with patch.object(release, "command", return_value=changed), \
             patch.object(release, "read_files", return_value=fixture()), \
             patch.object(release, "previous_version", return_value="1.2.0"):
            self.assertIsNone(release.plan(release.SETUP_BASE))
            with self.assertRaises(ValueError):
                release.check(release.SETUP_BASE)
            with self.assertRaises(ValueError):
                release.plan("f" * 40)

    def test_application_changes_cannot_use_the_setup_exception(self):
        changed = "\n".join(sorted(release.SETUP_FILES | {"client/src/main.tsx"}))
        with patch.object(release, "command", return_value=changed), \
             patch.object(release, "previous_version", return_value="1.2.0"):
            with patch.object(release, "read_files", return_value=fixture()), self.assertRaises(ValueError):
                release.plan(release.SETUP_BASE)
            with patch.object(release, "read_files", return_value=fixture("1.3.0")):
                self.assertEqual(release.plan(release.SETUP_BASE), "1.3.0")
                self.assertEqual(release.plan("f" * 40), "1.3.0")

    def test_prepare_preserves_dependencies_line_endings_and_rest_of_readme(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            with patch.multiple(release, MANIFEST=path/"package.json", LOCK=path/"package-lock.json",
                                README=path/"README.md"):
                for file, text in fixture().items():
                    file.write_bytes(text.replace("\n", "\r\n").encode())
                with patch.object(release, "command", side_effect=["a"*40, "", fixture()[release.MANIFEST],
                                                                   "New feature\nFix setup"]):
                    release.prepare("minor")
                texts = release.read_files()
                self.assertEqual(release.validate(texts, "1.2.0"), ("1.3.0", "- New feature\n- Fix setup"))
                self.assertEqual(json.loads(texts[release.LOCK])["packages"]["lib"]["version"], "1.2.0")
                self.assertTrue(release.README.read_bytes().endswith(b"## Setup\r\n"))


class Drafts(unittest.TestCase):
    def test_only_main_pushes_can_write(self):
        for event, ref in [("pull_request", "refs/heads/main"), ("workflow_dispatch", "refs/heads/main"),
                           ("push", "refs/tags/v1.3.0"), ("push", "refs/heads/develop")]:
            with patch.dict(os.environ, GITHUB_EVENT_NAME=event, GITHUB_REF=ref), \
                 patch.object(release, "command") as call, self.assertRaises(ValueError):
                release.draft("a"*40)
            call.assert_not_called()

    def test_tag_and_draft_are_bound_to_the_checked_commit(self):
        sha = "a"*40
        with patch.object(release, "api", side_effect=[[], [[]], {}, {"draft": True}]) as api:
            draft = release.ensure_draft("1.3.0", "- More features", sha, "e"*64)
        self.assertTrue(draft["draft"])
        tag, create = (call.args for call in api.call_args_list[-2:])
        self.assertIn("ref=refs/tags/v1.3.0", tag)
        self.assertIn(f"sha={sha}", tag)
        self.assertIn("draft=true", create)
        self.assertIn(f"target_commitish={sha}", create)
        self.assertIn("More features", create[-1])

    def test_conflicts_and_public_releases_are_never_overwritten(self):
        sha = "a"*40
        tag = {"ref": "refs/tags/v1.3.0", "object": {"sha": sha}}
        other = {**tag, "object": {"sha": "b"*40}}
        draft = {"tag_name": "v1.3.0", "draft": True, "body": f"<!-- athena-windows:{sha} -->", "assets": [{}]}
        for responses in [ [[other]], [[tag], [[{**draft, "draft": False}]]],
                           [[tag], [[{**draft, "body": "Manual draft"}]]], [[], [[draft]]] ]:
            with patch.object(release, "api", side_effect=responses) as api, self.assertRaises(ValueError):
                release.ensure_draft("1.3.0", "- Notes", sha, "e"*64)
            self.assertFalse(any("POST" in call.args for call in api.call_args_list))
        with patch.object(release, "api", side_effect=[[tag], [[draft]]]):
            self.assertEqual(release.ensure_draft("1.3.0", "- Notes", sha, "e"*64), draft)

    def test_retry_empty_draft_refreshes_only_the_original_checksum(self):
        sha = "a"*40
        tag = {"ref": "refs/tags/v1.3.0", "object": {"sha": sha}}
        body = f"Edited notes\nSHA-256 {'f'*64}\n<!-- athena-windows:{sha} -->"
        draft = {"tag_name": "v1.3.0", "draft": True, "id": 8, "body": body, "assets": []}
        with patch.object(release, "api", side_effect=[[tag], [[draft]], {}]) as api:
            release.ensure_draft("1.3.0", "- Notes", sha, "e"*64)
            self.assertEqual(api.call_args.args, ("releases/8", "-X", "PATCH", "-f",
                                                  "body=" + body.replace("f"*64, "e"*64)))

    def test_verify_upload_resume_after_interruption_and_skip_complete_pair(self):
        remote = {"draft": True, "id": 7, "tag_name": "v1.3.0", "assets": []}
        uploads = {}

        def upload(*args):
            self.assertEqual(args[:4], ("gh", "release", "upload", "v1.3.0"))
            path = Path(args[4])
            data = path.read_bytes()
            uploads[path.name] = data
            remote["assets"].append({"name": path.name, "state": "uploaded",
                                     "digest": "sha256:" + hashlib.sha256(data).hexdigest()})

        with tempfile.TemporaryDirectory() as temp, patch.object(release, "command", side_effect=upload) as gh, \
             patch.object(release, "api", return_value=remote):
            directory = Path(temp)
            installer = directory / "Setup.exe"
            installer.write_bytes(b"first build")
            remote["body"] = f"SHA-256 {release.digest(installer)}"
            release.stage_assets(remote, installer, directory)
            name = "ATHENA-Fork-Setup-1.3.0.exe"
            self.assertEqual(uploads[name + ".sha256"], f"{release.digest(installer)}  {name}\n".encode())
            installer.write_bytes(b"second build")
            release.stage_assets(remote, installer, directory)
            self.assertEqual(gh.call_count, 2)
            remote["assets"].pop()
            verified = remote["assets"][0]["digest"]
            remote["assets"][0]["digest"] = "sha256:" + "a"*64
            with self.assertRaises(ValueError):
                release.stage_assets(remote, installer, directory)
            self.assertEqual(gh.call_count, 2)
            remote["assets"][0]["digest"] = verified
            release.stage_assets(remote, installer, directory)
            self.assertEqual(gh.call_count, 3)
            self.assertEqual(uploads[name], b"first build")
            remote["assets"][1]["digest"] = "sha256:" + "0"*64
            with self.assertRaises(ValueError):
                release.stage_assets(remote, installer, directory)
            self.assertEqual(gh.call_count, 3)

    def test_github_must_confirm_the_correct_bytes(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(release, "command"), \
             patch.object(release, "api", return_value={"draft": True, "assets": [
                 {"name": "Setup.exe", "state": "uploaded", "digest": "sha256:" + "0"*64}]}):
            path = Path(temp) / "Setup.exe"
            path.write_bytes(b"expected bytes")
            with self.assertRaises(ValueError):
                release.attach({"draft": True, "id": 7, "tag_name": "v1.3.0"}, path)
