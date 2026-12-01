"""Exercise upstream selection, per-platform provenance and the generated lock PR."""
import hashlib
from io import BytesIO
import json
from pathlib import Path
import unittest
from unittest.mock import Mock, patch
from zipfile import ZipFile

import yaml

import signoz_dependency as sync


ROOT = Path(__file__).resolve().parents[2]
SHA = "e" * 40
RUN = dict(id=90, run_attempt=2, status="completed", conclusion="success",
           event="workflow_dispatch", head_sha=SHA, path=sync.WORKFLOW,
           repository={"full_name": sync.REPOSITORY}, head_repository={"full_name": sync.REPOSITORY})
URL = f"{sync.RUN_URL}/90/attempts/2"


def registry_fixture(*, builder=URL, arm_source=SHA, arm_builder=None, arm_subject=None, arm_proof=True):
    objects, rows = {}, []

    def store(kind, value):
        data = json.dumps(value).encode()
        digest = "sha256:" + hashlib.sha256(data).hexdigest()
        objects[kind, digest] = data
        return dict(digest=digest, size=len(data))

    for arch in ("amd64", "arm64"):
        src = SHA if arch == "amd64" else arm_source
        config = store("blobs", {"architecture": arch, "os": "linux", "config": {"Labels": {
            "org.opencontainers.image.revision": src,
            "org.opencontainers.image.source": f"https://github.com/{sync.REPOSITORY}"}}})
        image = store("manifests", {"config": config})
        rows.append(dict(image, platform={"architecture": arch, "os": "linux"}))
        if arch == "arm64" and not arm_proof:
            continue
        subject = image["digest"][7:] if arch != "arm64" or arm_subject is None else arm_subject
        layer = store("blobs", {"subject": [{"digest": {"sha256": subject}}], "predicateType": sync.SLSA,
            "predicate": {"runDetails": {"builder": {"id": arm_builder if arch == "arm64" and arm_builder else builder}},
                          "buildDefinition": {"internalParameters": {
                              "github_workflow_sha": SHA, "github_event_name": RUN["event"],
                              "github_ref": "refs/heads/main",
                              "github_workflow_ref": f"{sync.REPOSITORY}/{sync.WORKFLOW}@refs/heads/main"}}}})
        proof = store("manifests", {"layers": [dict(layer, annotations={"in-toto.io/predicate-type": sync.SLSA})]})
        rows.append(dict(proof, platform={"os": "unknown", "architecture": "unknown"}, annotations={
            "vnd.docker.reference.type": "attestation-manifest", "vnd.docker.reference.digest": image["digest"]}))
    index = store("manifests", {"schemaVersion": 2, "mediaType": "application/vnd.oci.image.index.v1+json",
                                "manifests": rows})["digest"]
    objects["manifests", "sha-" + SHA[:7]] = objects["manifests", index]
    return index, objects


def receipt_fixture(digest, *, receipt_attempt=2, filename="signoz-ob-build-receipt.json"):
    ref = "refs/heads/main"
    receipt = {"schema_version": 1, "artifact_type": "signoz-ob-image-build",
               "source": {"repository": sync.REPOSITORY, "sha": SHA, "ref": ref},
               "build": {"workflow_ref": f"{sync.REPOSITORY}/{sync.WORKFLOW}@{ref}", "workflow_sha": SHA,
                         "run_id": 90, "run_attempt": receipt_attempt, "run_url": URL},
               "image": {"name": sync.IMAGE, "digest": digest, "reference": f"{sync.IMAGE}@{digest}"}}
    buffer = BytesIO()
    with ZipFile(buffer, "w") as archive:
        archive.writestr(filename, json.dumps(receipt))
    data = buffer.getvalue()
    artifact = {"name": "signoz-ob-build-receipt-90-2", "expired": False, "id": 1234,
                "workflow_run": {"id": 90, "head_sha": SHA}, "size_in_bytes": len(data),
                "digest": "sha256:" + hashlib.sha256(data).hexdigest()}
    return {"total_count": 1, "artifacts": [artifact]}, data


class SigNozDependencyTests(unittest.TestCase):
    def test_skip_non_image_releases_and_accept_newer_attempt_of_locked_run(self):
        api = Mock(side_effect=[
            {"workflow_runs": [dict(RUN, id=91, run_attempt=1), RUN]},
            {"jobs": [{"name": "image", "conclusion": "skipped"}]},
            {"jobs": [{"name": "image", "conclusion": "success"}]},
        ])
        self.assertEqual(sync.newest_build(f"{sync.RUN_URL}/90/attempts/1", api), RUN)
        self.assertIn("/90/attempts/2/jobs", api.call_args.args[0])

    def test_failed_or_running_rerun_preserves_the_preceding_published_image(self):
        earlier = dict(RUN, id=91, run_attempt=1)
        for status, conclusion in (("completed", "failure"), ("in_progress", None)):
            with self.subTest(status=status):
                endpoints = {
                    "actions/workflows/release-ob-image.yaml/runs?per_page=100&page=1":
                        {"workflow_runs": [dict(earlier, run_attempt=2, status=status, conclusion=conclusion), RUN]},
                    "actions/runs/91/attempts/1": earlier,
                    "actions/runs/91/attempts/1/jobs?per_page=100": {"jobs": [{"name": "image", "conclusion": "success"}]},
                }
                self.assertEqual(sync.newest_build(URL, endpoints.__getitem__), earlier)

    def test_history_stops_at_locked_attempt_and_rejects_wrong_attempt_metadata(self):
        failed = dict(RUN, run_attempt=3, conclusion="failure")
        api = Mock(return_value={"workflow_runs": [failed]})
        self.assertIsNone(sync.newest_build(URL, api))
        api.assert_called_once()
        with self.assertRaisesRegex(ValueError, "requested identity"):
            sync.newest_build(URL, Mock(side_effect=[{"workflow_runs": [dict(failed, id=91)]}, RUN]))

    def test_equal_and_older_runs_do_not_propose_a_change(self):
        for row in (RUN, dict(RUN, id=89, run_attempt=8)):
            api = Mock(return_value={"workflow_runs": [row]})
            self.assertIsNone(sync.newest_build(URL, api))
            api.assert_called_once()

    def test_other_workflows_failed_or_missing_image_jobs_cannot_propose(self):
        for field, value in (("path", ".github/workflows/other.yml"), ("event", "pull_request"),
                             ("conclusion", "failure"), ("head_repository", {"full_name": "test/signoz"})):
            with self.subTest(field=field), self.assertRaises(ValueError):
                sync.published_image(dict(RUN, **{field: value}), Mock())
        for jobs in ([], [{"name": "image", "conclusion": "failure"}]):
            with self.assertRaises(ValueError):
                sync.published_image(RUN, Mock(return_value={"jobs": jobs}))

    def test_discovery_and_readback_use_the_receipted_attempt_when_an_older_run_moves_the_tag(self):
        digest, objects = registry_fixture()
        older_url = f"{sync.RUN_URL}/89/attempts/3"
        older_digest, older = registry_fixture(builder=older_url)
        objects.update(older)
        read = lambda kind, ref: objects[kind, ref]
        self.assertNotEqual(older_digest, digest)
        self.assertEqual(read("manifests", "sha-" + SHA[:7]), read("manifests", older_digest))
        older_pin = sync.verified_pin(dict(RUN, id=89, run_attempt=3), read, pinned_digest=older_digest)
        self.assertEqual(older_pin["build_run"], older_url)
        listing, data = receipt_fixture(digest)
        api, download = Mock(return_value=listing), Mock(return_value=data)
        discovered = sync.receipt_digest(RUN, api, download)
        api.assert_called_once_with("actions/runs/90/artifacts?name=signoz-ob-build-receipt-90-2&per_page=2")
        download.assert_called_once_with(1234)
        expected = {"image": f"{sync.IMAGE}@{digest}", "source_sha": SHA, "build_run": URL}
        self.assertEqual(sync.verified_pin(RUN, read, pinned_digest=discovered), expected)
        with self.assertRaisesRegex(ValueError, "provenance"):
            sync.verified_pin(RUN, read, pinned_digest=older_digest)
        del objects["manifests", "sha-" + SHA[:7]]
        self.assertEqual(sync.verified_pin(RUN, read, pinned_digest=digest), expected)
        objects["manifests", digest] += b" "
        with self.assertRaisesRegex(ValueError, "digest"):
            sync.verified_pin(RUN, read, pinned_digest=digest)

    def test_receipt_rejects_missing_expired_tampered_and_wrong_attempt_evidence(self):
        digest = "sha256:" + "c" * 64
        listing, data = receipt_fixture(digest)
        with self.assertRaisesRegex(ValueError, "artifact digest"):
            sync.receipt_digest(RUN, Mock(return_value=listing), lambda _: data[:-1] + b"x")
        for args in ({"receipt_attempt": 1}, {"filename": "another.json"}):
            listing, data = receipt_fixture(digest, **args)
            with self.subTest(args=args), self.assertRaises(ValueError):
                sync.receipt_digest(RUN, Mock(return_value=listing), lambda _: data)
        listing["artifacts"][0]["expired"] = True
        for invalid in (listing, {"total_count": 0, "artifacts": []}, dict(listing, total_count=2)):
            with self.assertRaises(ValueError):
                sync.receipt_digest(RUN, Mock(return_value=invalid), self.fail)

    def test_public_archive_fallback_does_not_forward_the_product_token(self):
        direct = Mock(returncode=0, stdout=b"direct")
        denied = Mock(returncode=1, stderr=b"gh: unavailable (HTTP 403)")
        with patch.object(sync.subprocess, "run", side_effect=[direct, denied]), \
                patch.object(sync.registry, "_read", return_value=b"public") as relay:
            self.assertEqual(sync.download_receipt(1234), b"direct")
            relay.assert_not_called()
            self.assertEqual(sync.download_receipt(1234), b"public")
            relay.assert_called_once_with(f"https://nightly.link/{sync.REPOSITORY}/actions/artifacts/1234.zip",
                                          accept="application/zip")

    def test_both_platforms_must_link_the_same_source_subject_and_build_attempt(self):
        for invalid in (dict(arm_source="a"*40), dict(arm_builder=URL[:-1]+"1"),
                        dict(arm_proof=False), dict(arm_subject="b"*64)):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                digest, objects = registry_fixture(**invalid)
                sync.verified_pin(RUN, lambda kind, ref: objects[kind, ref], pinned_digest=digest)

    def test_only_the_proposal_job_can_open_a_pr_and_only_for_the_lock(self):
        jobs = yaml.safe_load((ROOT / ".github/workflows/signoz-dependency.yml").read_text())["jobs"]
        self.assertEqual(jobs["verify"]["permissions"], {"contents": "read"})
        proposal = jobs["propose"]
        self.assertIn("refs/heads/develop", proposal["if"])
        creator, = [s for s in proposal["steps"] if "create-pull-request@" in s.get("uses", "")]
        self.assertEqual(creator["if"], "steps.prior.outputs.count == '0'")
        self.assertEqual(creator["with"]["base"], "develop")
        self.assertEqual(creator["with"]["add-paths"], str(sync.LOCK))
        self.assertIn("steps.pin.outputs.build", creator["with"]["branch"])


if __name__ == "__main__":
    unittest.main()
