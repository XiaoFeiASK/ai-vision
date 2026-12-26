"""Exercise native hook reuse with Git history and bounded fixture archives."""

import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tarfile
import tomllib
import unittest
from unittest.mock import patch

import release_hooks as hooks
import release_reuse
import test_release
import test_release_reuse
from product_registry import PUBLIC_REPOSITORY
from release_publish import validate_bundle


def plugin_archive(path, *, minimum=11, corrupt=None, node=b"portable"):
    members = {"opencode/1.0.0/plugin.tgz": node}
    for agent, binary in hooks.HOOKS.items():
        downloads = []
        targets = sorted(hooks.TARGETS) + ([("windows", "x64")] if agent == "codex" else [])
        for system, arch in targets:
            suffix = ".exe" if system == "windows" else ""
            name = f"{binary}-1.0.0-{system}-{arch}{suffix}"
            data = name.encode()
            if (system, arch) == ("darwin", "arm64"):
                data = struct.pack("<8I6I", 0xFEEDFACF, 0x0100000C, 0, 2, 1, 24, 0, 0,
                                   0x32, 24, 1, minimum << 16, 0, 0)
            downloads.append(dict(platform=system, arch=arch, filename=name,
                                  target_filename=binary + suffix, collection_modes=["full", "privacy"],
                                  sha256=hashlib.sha256(data).hexdigest()))
            members[f"{agent}/1.0.0/{name}"] = data
        members[f"{agent}/latest.json"] = json.dumps(dict(version="1.0.0", downloads=downloads)).encode()
    if corrupt:
        corrupt(members)
    with tarfile.open(path, "w:gz") as archive:
        for name, payload in members.items():
            info = tarfile.TarInfo("./" + name)
            info.size = len(payload)
            archive.addfile(info, io.BytesIO(payload))


class HookReuseTests(unittest.TestCase):
    def setUp(self):
        repo = test_release_reuse.ReuseTests()
        repo.setUp()
        self.addCleanup(repo.doCleanups)
        self.repo = repo
        self.root = repo.root
        self.catalog = self.root / hooks.PLUGINS / "agents.json"
        self.catalog.parent.mkdir(parents=True)
        shutil.copyfile(test_release_reuse.ROOT / hooks.PLUGINS / "agents.json", self.catalog)
        repo.commit()
        self.origin = repo.sha()
        self.archive = repo.directory.parent / hooks.ARCHIVE
        self.output = repo.directory.parent / "fragment"
        plugin_archive(self.archive)
        self.build = dict(source_sha=self.origin, context_sha256=hooks.context(self.root, self.origin),
                          build_id="112.3")
        self.prior = dict(release_tag="v0.8.0", source_sha=self.origin,
                          rust_hooks=hooks.receipt(self.archive, self.build))
        # Exercise the real manifest, tag and archive checks against a local Release.
        fake = repo.directory.parent / "gh"
        fake.write_text("""#!/bin/sh
set -eu
cd "$(dirname "$0")"
case "$1 $2" in
  "api repos/antgroup/ai-vision/releases/tags/v0.8.0") cat release.json ;;
  "api repos/antgroup/ai-vision/git/ref/tags/v0.8.0") cat tag.json ;;
  "release download")
    test "$3" = v0.8.0 && test "$5" = antgroup/ai-vision || exit 1
    case "$7" in
      release-manifest.json) test "$9" = SHA256SUMS; cp release-manifest.json SHA256SUMS "${11}/" ;;
      plugin-dist.tar.gz) touch download-attempted; cp plugin-dist.tar.gz "$9/" ;;
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac
""")
        fake.chmod(0o755)
        env = patch.dict(os.environ, PATH=str(fake.parent) + os.pathsep + os.environ["PATH"])
        env.start()
        self.addCleanup(env.stop)

    def plan(self):
        plan = dict(source_sha=self.repo.sha(), build_id="234.1", tier="release")
        return hooks.plan_hooks(self.root, plan, self.prior, self.output, PUBLIC_REPOSITORY)

    def test_two_hops_keep_original_build_and_only_stage_rust_hooks(self):
        catalog = json.loads(self.catalog.read_text())
        catalog[0]["pilot"] = {"agent_id": "renamed"}
        self.catalog.write_text(json.dumps(catalog))
        self.repo.commit()
        first = self.plan()
        self.assertEqual(len(first["files"]), 13)
        self.assertEqual({p.name for p in self.output.iterdir()}, set(hooks.HOOKS))
        for name, digest in first["files"].items():
            self.assertEqual(hashlib.sha256((self.output / name).read_bytes()).hexdigest(), digest)
        self.output = self.output.with_name("next")
        plugin_archive(self.archive, node=b"new Node build")
        self.prior.update(source_sha=self.repo.sha(), rust_hooks=hooks.receipt(self.archive, first))
        (self.root / "VERSION").write_text("0.9.0\n")
        self.repo.commit()
        self.assertEqual(self.plan(), dict(self.build, files=first["files"]))

    def test_build_inputs_invalidate_but_unrelated_changes_do_not(self):
        for name in (hooks.PLUGINS + "/codex/cdxhooks/Cargo.lock",
                     hooks.PLUGINS + "/scripts/build_plugins.py",
                     ".github/workflows/release-plugins.yml", ".cargo/config.toml",
                     "scripts/ci/check_macos_arm64_release.py"):
            with self.subTest(name=name):
                path = self.root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("changed")
                self.repo.commit()
                self.assertNotIn("files", self.plan())
                path.unlink()
                self.repo.commit()
                self.assertEqual(hooks.context(self.root, "HEAD"), self.build["context_sha256"])
        catalog = json.loads(self.catalog.read_text())
        catalog[0]["features"] = "different"
        self.catalog.write_text(json.dumps(catalog))
        self.repo.commit()
        self.assertNotIn("files", self.plan())
        self.assertFalse(self.output.exists())

    def test_each_local_cargo_dependency_affects_the_hook_fingerprint(self):
        root = test_release_reuse.ROOT.resolve()
        pending = {root / hooks.PLUGINS / agent["source"]
                   for agent in json.loads(self.catalog.read_text()) if agent.get("binary")}
        visited = set()
        while pending:
            crate = pending.pop()
            if crate in visited:
                continue
            visited.add(crate)
            manifest = tomllib.loads((crate / "Cargo.toml").read_text())
            for section in (manifest, *manifest.get("target", {}).values()):
                for group in ("dependencies", "build-dependencies", "dev-dependencies"):
                    for spec in section.get(group, {}).values():
                        if isinstance(spec, dict) and "path" in spec:
                            pending.add((crate / spec["path"]).resolve())
            with self.subTest(crate=crate.relative_to(root)):
                source = self.root / crate.relative_to(root) / "src/lib.rs"
                source.parent.mkdir(parents=True, exist_ok=True)
                before = hooks.context(self.root, "HEAD")
                source.write_text("// changed local source\n")
                self.repo.commit()
                self.assertNotEqual(hooks.context(self.root, "HEAD"), before)

    def test_legacy_and_higher_macos_floor_rebuild_without_staging(self):
        del self.prior["rust_hooks"]
        self.assertNotIn("files", self.plan())
        plugin_archive(self.archive, minimum=12)
        self.prior["rust_hooks"] = hooks.receipt(self.archive, self.build)
        self.assertNotIn("files", self.plan())
        self.assertFalse(self.output.exists())

    def test_archive_or_per_file_digest_mismatch_fails_closed(self):
        files = self.prior["rust_hooks"]["files"]
        files[next(iter(files))] = "f" * 64
        with self.assertRaisesRegex(ValueError, "hashes"):
            self.plan()
        self.archive.write_bytes(b"replaced")
        with self.assertRaisesRegex(ValueError, "checksum"):
            self.plan()
        self.assertFalse(self.output.exists())

    def test_malformed_fragments_and_wrong_merged_bytes_never_pass(self):
        for change in (
            lambda m: m.pop("codex/1.0.0/cdxhooks-1.0.0-windows-x64.exe"),
            lambda m: m.update({"kimi/1.0.0/kimihooks-1.0.0-linux-gnu-x64": b"replaced"}),
            lambda m: m.update({"codex/../escape": b"untrusted"}),
            lambda m: m.update({"codex/1.0.0/extra": b"unlisted"}),
        ):
            plugin_archive(self.archive, corrupt=change)
            with self.assertRaises(ValueError):
                hooks.read_hooks(self.archive)
        plugin_archive(self.archive, minimum=10)
        with self.assertRaisesRegex(ValueError, "merged"):
            hooks.receipt(self.archive, self.prior["rust_hooks"])

    def prepare_release(self, record, *, listed=True, checksum=None):
        directory = self.archive.parent
        names = ["release-manifest.json", "SHA256SUMS"] + ([hooks.ARCHIVE] if listed else [])
        release = dict(tag_name="v0.8.0", draft=False, published_at="2026-12-20T00:00:00Z",
                       assets=[dict(name=name) for name in names])
        (directory / "release.json").write_text(json.dumps(release))
        (directory / "tag.json").write_text(json.dumps({"object": dict(type="commit", sha=self.origin)}))
        # Include the plugin catalog added by setUp in the reusable backend context.
        self.repo.write_plan("125", "9")
        previous = release_reuse.prepare(self.root, self.repo.directory)
        prior = dict(self.repo.prior, product_version="0.8.0", release_tag="v0.8.0",
                     source_sha=self.origin, rust_hooks=record,
                     component_inputs={k: v["context_sha256"] for k, v in previous.items()},
                     component_builds={k: v["identity"] for k, v in previous.items()})
        payload = json.dumps(prior).encode()
        (directory / "release-manifest.json").write_bytes(payload)
        digest = checksum or self.prior["rust_hooks"]["archive_sha256"]
        (directory / "SHA256SUMS").write_text(
            f"{hashlib.sha256(payload).hexdigest()}  release-manifest.json\n{digest}  {hooks.ARCHIVE}\n")
        self.repo.write_plan("126", "10")
        output = self.output.with_name("output")
        output.write_text("")
        argv = ["release_reuse.py", "prepare", "--root", str(self.root), "--directory",
                str(self.repo.directory), "--hooks-dir", str(self.output), "--release", "v0.8.0"]
        with (patch.object(sys, "argv", argv),
              patch.dict(os.environ, GITHUB_REPOSITORY=PUBLIC_REPOSITORY, GITHUB_OUTPUT=str(output))):
            release_reuse.main()
        plan = json.loads((self.repo.directory / "release-plan.json").read_text())
        components = json.loads((self.repo.directory / "component-plan.json").read_text())
        return plan, components, output.read_text().splitlines()

    def test_planner_marks_only_verified_fragments_for_upload(self):
        plan, images, output = self.prepare_release(self.prior["rust_hooks"])
        self.assertIn("reuse_hooks=true", output)
        self.assertEqual(images["aivision-be"]["ref"], self.repo.prior["images"]["aivision-be"])
        self.assertEqual(plan["rust_hooks"]["files"], self.prior["rust_hooks"]["files"])
        self.assertEqual(plan["rust_hooks"]["build_id"], "112.3")
        self.assertTrue((self.output / "codex/latest.json").is_file())

    def test_missing_hook_proof_or_unlisted_archive_rebuilds_only_hooks_and_backend(self):
        for missing in ("context_sha256", "source_sha", "build_id", "files", "archive_sha256", "asset"):
            with self.subTest(missing=missing):
                record = {k: v for k, v in self.prior["rust_hooks"].items() if k != missing}
                plan, images, output = self.prepare_release(record, listed=missing != "asset")
                self.assertIn("reuse_hooks=false", output)
                self.assertNotIn("files", plan["rust_hooks"])
                self.assertEqual(plan["rust_hooks"]["build_id"], plan["build_id"])
                self.assertFalse(self.output.exists())
                self.assertFalse((self.archive.parent / "download-attempted").exists())
                self.assertIsNone(images["aivision-be"]["ref"])
                self.assertEqual(images["aivision-be"]["identity"]["build_id"], plan["build_id"])
                for name, ref in self.repo.prior["images"].items():
                    if name != "aivision-be":
                        self.assertEqual(images[name]["ref"], ref)

    def test_missing_proof_does_not_hide_conflicting_evidence_or_download_errors(self):
        record = dict(self.prior["rust_hooks"])
        del record["files"]
        with self.assertRaisesRegex(ValueError, "archive checksum"):
            self.prepare_release(record, listed=False, checksum="f" * 64)
        for key in ("source_sha", "build_id"):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "identity"):
                self.prepare_release(dict(record, **{key: "invalid"}))
        with self.assertRaisesRegex(ValueError, "hashes"):
            self.prepare_release(dict(record, files={}))
        self.archive.unlink()
        with self.assertRaises(subprocess.CalledProcessError):
            self.prepare_release(self.prior["rust_hooks"])
        self.assertTrue((self.archive.parent / "download-attempted").exists())
        self.assertFalse(self.output.exists())

    def test_force_bypasses_release_lookup(self):
        self.repo.write_plan("126", "10")
        argv = ["release_reuse.py", "prepare", "--root", str(self.root), "--directory",
                str(self.repo.directory), "--hooks-dir", str(self.output), "--force"]
        output = self.output.with_name("output")
        with (patch.object(sys, "argv", argv),
              patch.dict(os.environ, GITHUB_REPOSITORY=PUBLIC_REPOSITORY, GITHUB_OUTPUT=str(output)),
              patch("release_reuse.latest_release") as latest, patch("release_reuse.published_manifest") as load):
            release_reuse.main()
        latest.assert_not_called()
        load.assert_not_called()
        self.assertIn("reuse_hooks=false", output.read_text())
        plan = json.loads((self.repo.directory / "release-plan.json").read_text())
        self.assertEqual(plan["rust_hooks"]["source_sha"], self.origin)
        self.assertNotIn("files", plan["rust_hooks"])


class HookPublicationTests(unittest.TestCase):
    def test_reused_hooks_merge_with_fresh_node_plugins_and_retain_provenance(self):
        reuse = HookReuseTests()
        reuse.setUp()
        self.addCleanup(reuse.doCleanups)
        assets = test_release.AssetTests()
        assets.setUp()
        self.addCleanup(assets.doCleanups)
        directory = assets.directory
        assets.plan["rust_hooks"] = reuse.plan()
        (directory / "release-plan.json").write_text(json.dumps(assets.plan))

        node, dist = directory.parent / "node", directory.parent / "dist"
        package = node / "opencode/1.0.0/plugin.tgz"
        package.parent.mkdir(parents=True)
        package.write_bytes(b"new Node build")
        download = dict(platform="all", arch="all", filename=package.name,
                        sha256=hashlib.sha256(package.read_bytes()).hexdigest())
        (node / "opencode/latest.json").write_text(json.dumps(dict(version="1.0.0", downloads=[download])))
        merge = test_release_reuse.ROOT / hooks.PLUGINS / "scripts/merge_plugin_dist.py"
        subprocess.run([sys.executable, merge, "--output", dist, node, reuse.output],
                       check=True, stdout=subprocess.DEVNULL, timeout=30)
        bundle = directory / hooks.ARCHIVE
        with tarfile.open(bundle, "w:gz") as archive:
            archive.add(dist, arcname=".")

        assets.assemble()
        validate_bundle(directory, test_release.SHA, "123.2")
        with tarfile.open(bundle) as archive:
            self.assertEqual(archive.extractfile("./opencode/1.0.0/plugin.tgz").read(), package.read_bytes())
        manifest = json.loads((directory / "release-manifest.json").read_text())
        digest = hashlib.sha256(bundle.read_bytes()).hexdigest()
        self.assertEqual(manifest["rust_hooks"], dict(reuse.prior["rust_hooks"], archive_sha256=digest))
        assets.plan["rust_hooks"]["build_id"] = "999.1"
        (directory / "release-plan.json").write_text(json.dumps(assets.plan))
        with self.assertRaisesRegex(ValueError, "provenance"):
            validate_bundle(directory, test_release.SHA, "123.2")
