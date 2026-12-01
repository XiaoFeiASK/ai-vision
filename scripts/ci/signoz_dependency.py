"""Propose the newest published SigNoz build using public Actions and GHCR data."""
import argparse
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import re
import subprocess
from zipfile import ZipFile

import public_registry as registry


REPOSITORY = "ob-labs/signoz"
WORKFLOW = ".github/workflows/release-ob-image.yaml"
RUN_URL = f"https://github.com/{REPOSITORY}/actions/runs"
IMAGE = "ghcr.io/ob-labs/signoz-ob"
SLSA = "https://slsa.dev/provenance/v1"
LOCK = Path("deploy/config/release-dependencies.json")
RECEIPT_LIMIT = 64 * 1024


def upstream_api(path):
    # Prefer the authenticated public API quota. Installation tokens can lack
    # cross-repository Actions access even when the endpoint is public.
    result = subprocess.run(["gh", "api", f"repos/{REPOSITORY}/{path}"], capture_output=True, text=True)
    if result.returncode == 0:
        return json.loads(result.stdout)
    if "HTTP 403" not in result.stderr and "HTTP 404" not in result.stderr:
        raise RuntimeError(result.stderr.strip())
    return json.loads(registry._read(f"https://api.github.com/repos/{REPOSITORY}/{path}",
                                     accept="application/vnd.github+json"))


def build_identity(url):
    match = re.fullmatch(re.escape(RUN_URL) + r"/([1-9][0-9]*)/attempts/([1-9][0-9]*)", url)
    if not match:
        raise ValueError("unrecognized upstream build URL in the dependency lock")
    return tuple(map(int, match.groups()))


def published_image(run, api):
    if (run["status"] != "completed" or run["conclusion"] != "success" or
            run["path"] != WORKFLOW or run["repository"]["full_name"] != REPOSITORY or
            run["head_repository"]["full_name"] != REPOSITORY or
            run["event"] not in ("release", "workflow_dispatch") or
            not re.fullmatch("[0-9a-f]{40}", run["head_sha"])):
        raise ValueError("unexpected upstream release workflow metadata")
    jobs = api(f"actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100")["jobs"]
    outcomes = [job["conclusion"] for job in jobs if job["name"] == "image"]
    if outcomes == ["skipped"]:
        return False  # Upstream excludes histogram-quantile releases.
    if outcomes != ["success"]:
        raise ValueError("expected a single successful upstream image job")
    return True


def newest_build(current_url, api):
    baseline = build_identity(current_url)
    page = 1
    while True:
        rows = api(f"actions/workflows/release-ob-image.yaml/runs?per_page=100&page={page}")["workflow_runs"]
        for run in rows:
            run_id, latest = run["id"], run["run_attempt"]
            if not all(type(n) is int and n > 0 for n in (run_id, latest)):
                raise ValueError("invalid upstream run identity")
            if (run_id, latest) <= baseline:
                return None
            floor = baseline[1] if run_id == baseline[0] else 0
            for attempt in range(latest, floor, -1):
                candidate = run if attempt == latest else api(f"actions/runs/{run_id}/attempts/{attempt}")
                if (candidate["id"], candidate["run_attempt"]) != (run_id, attempt):
                    raise ValueError("upstream attempt differs from the requested identity")
                if candidate["status"] == "completed" and candidate["conclusion"] == "success":
                    if published_image(candidate, api):
                        return candidate
        if len(rows) < 100:
            return None
        page += 1


def download_receipt(artifact_id):
    result = subprocess.run(["gh", "api", f"repos/{REPOSITORY}/actions/artifacts/{artifact_id}/zip"],
                            capture_output=True)
    if result.returncode == 0:
        return result.stdout
    if not any(code in result.stderr for code in (b"HTTP 403", b"HTTP 404")):
        raise RuntimeError(result.stderr.decode().strip())
    # The product installation token can lack upstream Actions download access.
    # The public relay receives no credentials. GitHub supplies the expected hash.
    return registry._read(f"https://nightly.link/{REPOSITORY}/actions/artifacts/{artifact_id}.zip",
                          accept="application/zip")


def receipt_digest(run, api, download):
    run_id, attempt, sha = run["id"], run["run_attempt"], run["head_sha"]
    name = f"signoz-ob-build-receipt-{run_id}-{attempt}"
    listing = api(f"actions/runs/{run_id}/artifacts?name={name}&per_page=2")
    if listing["total_count"] != 1 or len(listing["artifacts"]) != 1:
        raise ValueError(f"expected one upstream artifact named {name}")
    artifact = listing["artifacts"][0]
    if (artifact["name"] != name or artifact["expired"] is not False
            or type(artifact["id"]) is not int or artifact["id"] <= 0
            or not 0 < artifact["size_in_bytes"] <= RECEIPT_LIMIT
            or artifact["workflow_run"]["id"] != run_id or artifact["workflow_run"]["head_sha"] != sha):
        raise ValueError(f"invalid or expired upstream artifact {name}")
    data = download(artifact["id"])
    if (len(data) != artifact["size_in_bytes"]
            or "sha256:" + hashlib.sha256(data).hexdigest() != artifact["digest"]):
        raise ValueError("receipt archive differs from the GitHub artifact digest or size")
    with ZipFile(BytesIO(data)) as archive:
        entries = archive.infolist()
        if (len(entries) != 1 or entries[0].filename != "signoz-ob-build-receipt.json"
                or entries[0].file_size > RECEIPT_LIMIT):
            raise ValueError("unexpected upstream receipt archive contents")
        receipt = json.loads(archive.read(entries[0]))
    source, build, image = receipt["source"], receipt["build"], receipt["image"]
    digest = image["digest"]
    if (receipt["schema_version"] != 1 or receipt["artifact_type"] != "signoz-ob-image-build"
            or source["repository"] != REPOSITORY or source["sha"] != sha
            or build["workflow_ref"] != f"{REPOSITORY}/{WORKFLOW}@{source['ref']}" or build["workflow_sha"] != sha
            or (build["run_id"], build["run_attempt"]) != (run_id, attempt)
            or build["run_url"] != f"{RUN_URL}/{run_id}/attempts/{attempt}"
            or not re.fullmatch(r"sha256:[a-f0-9]{64}", digest)
            or image["name"] != IMAGE or image["reference"] != f"{IMAGE}@{digest}"):
        raise ValueError("SigNoz build receipt differs from the selected upstream attempt")
    return digest


def verified_pin(run, fetch, *, pinned_digest):
    sha = run["head_sha"]
    url = f"{RUN_URL}/{run['id']}/attempts/{run['run_attempt']}"
    rows = registry._index(fetch("manifests", pinned_digest), pinned_digest)

    def read(kind, descriptor):
        expected = registry._descriptor_digest(descriptor)
        return registry._checked_json(fetch(kind, expected), expected, descriptor["size"])

    for row in rows:
        if row["platform"].get("os") != "linux":
            continue
        child = read("manifests", row)
        config = read("blobs", child["config"])
        labels = config["config"]["Labels"]
        if (config["os"] != "linux" or config["architecture"] != row["platform"]["architecture"] or
                labels.get("org.opencontainers.image.revision") != sha or
                labels.get("org.opencontainers.image.source") != f"https://github.com/{REPOSITORY}"):
            raise ValueError("SigNoz image identity differs from the upstream workflow source")

        attestations = [item for item in rows if
                        item.get("annotations", {}).get("vnd.docker.reference.type") == "attestation-manifest" and
                        item["annotations"].get("vnd.docker.reference.digest") == row["digest"]]
        if len(attestations) != 1:
            raise ValueError("expected one build attestation per Linux image")
        layers = [layer for layer in read("manifests", attestations[0])["layers"]
                  if layer.get("annotations", {}).get("in-toto.io/predicate-type") == SLSA]
        if len(layers) != 1:
            raise ValueError("expected one SLSA provenance statement per Linux image")
        statement = read("blobs", layers[0])
        predicate = statement["predicate"]
        params = predicate["buildDefinition"]["internalParameters"]
        if (statement["predicateType"] != SLSA or
                [s["digest"].get("sha256") for s in statement["subject"]] != [row["digest"].split(":")[1]] or
                predicate["runDetails"]["builder"]["id"] != url or
                params.get("github_workflow_ref") != f"{REPOSITORY}/{WORKFLOW}@{params['github_ref']}" or
                params.get("github_workflow_sha") != sha or params.get("github_event_name") != run["event"]):
            raise ValueError("SigNoz provenance differs from the successful workflow attempt")
    return {"image": f"{IMAGE}@{pinned_digest}", "source_sha": sha, "build_run": url}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lock", type=Path, default=LOCK)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--write", action="store_true", help="update the local lock after verification")
    mode.add_argument("--verify", action="store_true", help="verify the exact build already in the lock")
    args = parser.parse_args()
    lock = json.loads(args.lock.read_text())
    if args.verify:
        pin = lock["signoz"]
        run_id, attempt = build_identity(pin["build_run"])
        run = upstream_api(f"actions/runs/{run_id}/attempts/{attempt}")
        match = re.fullmatch(re.escape(IMAGE) + r"@(sha256:[a-f0-9]{64})", pin["image"])
        if (not match or (run["id"], run["run_attempt"]) != (run_id, attempt)
                or not published_image(run, upstream_api)
                or verified_pin(run, registry._anonymous_reader(IMAGE), pinned_digest=match[1]) != pin):
            raise ValueError("dependency lock differs from the published upstream build")
        print(f"Verified {pin['image']} against {pin['build_run']}")
        return
    run = newest_build(lock["signoz"]["build_run"], upstream_api)
    if not run:
        print("No newer published SigNoz build.")
        return
    digest = receipt_digest(run, upstream_api, download_receipt)
    pin = verified_pin(run, registry._anonymous_reader(IMAGE), pinned_digest=digest)
    print(json.dumps(pin, indent=2))
    if args.write:
        lock["signoz"] = pin
        args.lock.write_text(json.dumps(lock, indent=2) + "\n")
        if output := os.environ.get("GITHUB_OUTPUT"):
            with open(output, "a") as stream:
                print(f"build={run['id']}-{run['run_attempt']}", f"source={pin['source_sha']}",
                      f"image={pin['image']}", f"url={pin['build_run']}", sep="\n", file=stream)


if __name__ == "__main__":
    main()
