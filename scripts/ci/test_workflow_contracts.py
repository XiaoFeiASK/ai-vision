"""Execute workflow gates and exercise the planner-to-workflow boundary."""

import fnmatch
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import yaml
from plan import CHECKS, FAMILIES, make_plan

ROOT = Path(__file__).resolve().parents[2]
WORKFLOWS = ROOT / ".github/workflows"
EXPRESSION = re.compile(r"\$\{\{\s*(.*?)\s*\}\}")


def workflow(name):
    return yaml.safe_load((WORKFLOWS / name).read_text())


def triggers(document):
    # PyYAML's YAML 1.1 loader treats the Actions `on` key as a boolean.
    return document.get("on", document.get(True))


def render(value, *, inputs=None, needs=None, plan=None):
    """Substitute only the Actions data expressions used by these real gates."""
    inputs, needs = inputs or {}, needs or {}

    def replace(match):
        expression = match[1]
        name_choice = re.fullmatch(r"inputs\.profile == '([^']+)' && '([^']+)' \|\| '([^']+)'", expression)
        if name_choice:
            expected, matched, other = name_choice.groups()
            return matched if inputs.get("profile", "") == expected else other
        conjunction = re.fullmatch(r"inputs\.([a-z_]+) && !inputs\.([a-z_]+)", expression)
        if conjunction:
            left, right = (inputs[key] for key in conjunction.groups())
            if type(left) is not bool or type(right) is not bool:
                raise AssertionError("Scope inputs must be typed booleans")
            return json.dumps(left and not right)
        disjunction = re.fullmatch(r"inputs\.([a-z_]+) \|\| inputs\.([a-z_]+)", expression)
        if disjunction:
            left, right = (inputs[key] for key in disjunction.groups())
            if type(left) is not bool or type(right) is not bool:
                raise AssertionError("Scope inputs must be typed booleans")
            return json.dumps(left or right)
        if expression.startswith("inputs."):
            value = inputs[expression.removeprefix("inputs.")]
            return json.dumps(value) if isinstance(value, bool) else value
        if expression == "toJSON(needs)":
            return json.dumps(needs)
        if expression == "needs.scope.outputs.plan || '{}'":
            return json.dumps(plan or {})
        result = re.fullmatch(r"needs\.([\w-]+)\.result", expression)
        if result:
            return needs.get(result[1], {}).get("result", "")
        raise AssertionError("Unhandled gate expression: " + expression)

    return EXPRESSION.sub(replace, value)


def run_step(step, *, inputs=None, needs=None, plan=None):
    with tempfile.TemporaryDirectory(prefix="aivision-workflow-contract-") as directory:
        summary = Path(directory) / "summary.md"
        env = dict(os.environ, GITHUB_STEP_SUMMARY=str(summary))
        env["PATH"] = str(Path(sys.executable).parent) + os.pathsep + env["PATH"]
        env.update({key: render(value, inputs=inputs, needs=needs, plan=plan)
                    for key, value in step.get("env", {}).items()})
        result = subprocess.run(
            ["bash", "-e", "-o", "pipefail", "-c", step["run"]],
            cwd=ROOT, env=env, capture_output=True, text=True, timeout=10, check=False,
        )
        return result, summary.read_text() if summary.exists() else ""


def call_inputs(job, plan, *, workflow_inputs=None):
    """Resolve the caller's actual input mappings against a generated plan."""
    called = workflow(Path(job["uses"]).name)
    declarations = triggers(called)["workflow_call"]["inputs"]
    inputs = {name: declaration["default"] for name, declaration in declarations.items()
              if "default" in declaration}
    keys = set()
    for name, expression in job.get("with", {}).items():
        if expression == "${{ needs.scope.outputs.tier }}":
            inputs[name] = plan["tier"]
            continue
        if name == "skip_macos_source_tests":
            if expression != "${{ github.event_name == 'workflow_dispatch' && inputs.skip_macos_source_tests == true }}":
                raise AssertionError("Only an explicit manual request may omit macOS source tests")
            if declarations[name]["type"] != "boolean" or inputs.get(name) is not False:
                raise AssertionError("The default must retain macOS source tests")
            continue
        if name == "browser_only":
            if expression != "${{ inputs.browser_only == true }}" or declarations[name]["type"] != "boolean":
                raise AssertionError("Browser-only qualification must be an explicit boolean")
            inputs[name] = (workflow_inputs or {}).get(name) is True
            continue
        if name == "sdk_coverage":
            if expression != "${{ needs.scope.outputs.tier == 'daily' && inputs.sdk_coverage || 'full' }}":
                raise AssertionError("Only the Daily CI tier may select the SDK smoke profile")
            if declarations[name]["type"] != "string" or inputs.get(name) != "full":
                raise AssertionError("The SDK coverage fallback must be full")
            continue
        if expression == "${{ inputs.public_platform_images }}":
            if name != "public_platform_images" or declarations[name]["type"] != "string":
                raise AssertionError("Candidate fixture override must be a typed workflow input")
            continue
        if expression == "${{ toJSON(fromJSON(needs.scope.outputs.plan).native_unit_groups) }}":
            if declarations[name]["type"] != "string":
                raise AssertionError("Native unit scope must be a JSON string input")
            inputs[name] = json.dumps(plan["native_unit_groups"])
            continue
        match = re.fullmatch(r"\$\{\{ fromJSON\(needs\.scope\.outputs\.plan\)\.([a-z_]+) \}\}", expression)
        if not match or match[1] not in CHECKS or type(plan[match[1]]) is not bool:
            raise AssertionError("Caller must pass a typed plan boolean: " + expression)
        inputs[name] = plan[match[1]]
        keys.add(match[1])
    return inputs, keys


def caller_selected(job, plan):
    match = re.fullmatch(r"needs\.scope\.outputs\.([a-z]+) == 'true'", job["if"])
    if not match or match[1] not in FAMILIES:
        raise AssertionError("Caller must select a planned test family: " + job["if"])
    return plan[match[1]]


class WorkflowGateTests(unittest.TestCase):
    def test_daily_requalification_dispatches_once_with_frozen_inputs_and_no_checkout(self):
        document = workflow("release-images.yml")
        jobs = document["jobs"]
        publisher = jobs["publish-development"]
        retry = jobs["requalify-daily"]
        self.assertEqual(retry["permissions"], {"actions": "write"})
        self.assertNotIn("actions", publisher["permissions"])
        self.assertEqual(len(retry["steps"]), 1)
        self.assertIn("needs.publish-development.outputs.requalify == 'true'", retry["if"])
        self.assertIn("!inputs.daily_retry_version", retry["if"])
        self.assertIn("needs.publish-development.outputs.requalify != 'true'", jobs["daily-retention"]["if"])
        self.assertEqual(publisher["outputs"]["requalify"], "${{ steps.publish.outputs.requalify }}")
        self.assertEqual(next(s for s in publisher["steps"] if s.get("id") == "publish")["env"]["DAILY_RETRY_VERSION"],
                         "${{ inputs.daily_retry_version }}")
        step = retry["steps"][0]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            gh = root / "gh"
            gh.write_text('#!/bin/bash\nset -eu\necho "$*" >> "$LOG"\ncat >> "$PAYLOAD"\n'
                          'echo \'{"html_url":"https://github.com/antgroup/ai-vision/actions/runs/789"}\'\n')
            gh.chmod(0o700)
            for personal, rebuild in (("true", ""), ("false", "true")):
                inputs = {"tag": "daily", "publish": "true", "snapshot_date": "20261221",
                          "daily_revision": "2", "personal_edition": personal, "force_rebuild": rebuild or "false",
                          "signoz_image": "", "reuse_release": "v0.7.0", "daily_retry_version": "0.7.1-daily.20261221.2"}
                values = {"secrets.GITHUB_TOKEN": "fixture", "needs.prepare.outputs.product_version": inputs["daily_retry_version"]}
                for name in ("snapshot_date", "daily_revision", "personal_edition"):
                    values["needs.prepare.outputs." + name] = inputs[name]
                values["inputs.force_rebuild"] = rebuild
                for name in ("signoz_image", "reuse_release"):
                    values["inputs." + name] = inputs[name]
                env = {key: values[EXPRESSION.fullmatch(value)[1]] for key, value in step["env"].items()}
                log, payload, summary = (root / (name + personal) for name in ("log", "payload", "summary"))
                result = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", step["run"]],
                    env=dict(os.environ, **env, GITHUB_REPOSITORY="antgroup/ai-vision",
                             PATH=directory + os.pathsep + os.environ["PATH"], LOG=str(log), PAYLOAD=str(payload),
                             GITHUB_STEP_SUMMARY=str(summary)), capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(len(log.read_text().splitlines()), 1)
                self.assertIn("repos/antgroup/ai-vision/actions/workflows/release-images.yml/dispatches", log.read_text())
                self.assertEqual(json.loads(payload.read_text()), {"ref": "develop", "inputs": inputs})
                self.assertIn("/actions/runs/789", summary.read_text())

    def test_scheduled_daily_provenance_precedes_preparation_and_leaves_manual_path_open(self):
        jobs = workflow("release-images.yml")["jobs"]
        self.assertIn("check-scheduled-daily", jobs)
        gate = jobs["check-scheduled-daily"]
        self.assertEqual(gate["if"], "github.repository == 'antgroup/ai-vision'")
        self.assertEqual(gate["steps"][0]["if"], "github.event_name == 'schedule' || inputs.daily_retry_version")
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "result"
            for event in ("workflow_dispatch", "push"):
                output.write_text("")
                subprocess.run(["bash", "-c", gate["steps"][-1]["run"]], check=True, cwd=directory,
                               env={**os.environ, "GITHUB_EVENT_NAME": event, "GITHUB_OUTPUT": str(output)})
                self.assertEqual(output.read_text(), "skip_candidate=false\n")
            invalid = subprocess.run(["bash", "-c", gate["steps"][-1]["run"]], cwd=directory,
                env=dict(os.environ, GITHUB_EVENT_NAME="workflow_dispatch", DAILY_RETRY_VERSION="0.7.1-daily.20261221",
                         RETRY_ALLOWED="false"), capture_output=True, text=True)
            self.assertNotEqual(invalid.returncode, 0)
            self.assertIn("daily_retry_version", invalid.stdout)
        self.assertEqual(gate["permissions"], {"contents": "read", "actions": "read"})
        self.assertIn("release_publish.py check-scheduled-daily", str(gate["steps"]))
        self.assertEqual(jobs["prepare"]["needs"], ["check-scheduled-daily"])
        conditions = jobs["prepare"]["if"]
        self.assertIn("!cancelled()", conditions)
        self.assertIn("needs.check-scheduled-daily.result == 'success'", conditions)
        self.assertEqual(gate["outputs"]["skip_candidate"], "${{ steps.baseline.outputs.skip_candidate }}")
        self.assertIn("needs.check-scheduled-daily.outputs.skip_candidate == 'false'", conditions)
        self.assertNotIn("check-scheduled-daily", jobs["recover-formal"]["needs"])

    def test_daily_plan_uses_original_run_date_across_reruns_and_forwards_selection(self):
        images = workflow("release-images.yml")["jobs"]
        step = next(step for step in images["prepare"]["steps"] if step.get("id") == "plan")
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory)
            root = parent / "source"
            (root / "scripts/ci").mkdir(parents=True)
            (root / "VERSION").write_text("0.0.2\n")
            (root / "scripts/ci/release_plan.py").write_text((ROOT / "scripts/ci/release_plan.py").read_text())
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            subprocess.run(["git", "-C", str(root), "add", "."], check=True)
            subprocess.run(["git", "-C", str(root), "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture"], check=True)
            sha = subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip()
            tools = parent / "tools"
            tools.mkdir()
            gh = tools / "gh"
            gh.write_text(f"#!{sys.executable}\nimport os, sys\n"
                          "arguments = sys.argv[1:]\n"
                          "if arguments == ['api', 'repos/antgroup/ai-vision', '--jq', '.visibility']:\n"
                          "    print('public')\n"
                          "else:\n"
                          "    assert arguments == ['api', 'repos/antgroup/ai-vision/actions/runs/123', '--jq', '.created_at']\n"
                          "    print(os.environ['FIXTURE_CREATED_AT'])\n")
            gh.chmod(0o700)
            for index, (attempt, selected, revision, created, expected) in enumerate((
                ("1", "", "1", "2000-01-01T15:59:59Z", "0.0.2-daily.20000101"),
                ("2", "", "1", "2000-01-01T15:59:59Z", "0.0.2-daily.20000101"),
                ("2", "", "1", "2000-01-01T16:00:00Z", "0.0.2-daily.20000102"),
                ("2", "20261021", "2", "2000-01-01T15:59:59Z", "0.0.2-daily.20261021.2"),
            )):
                runtime = parent / str(index)
                runtime.mkdir()
                env = dict(os.environ, PATH=str(tools) + os.pathsep + str(Path(sys.executable).parent) + os.pathsep + os.environ["PATH"],
                    DEFAULT_BRANCH="main", INPUT_TAG="trial-fixture", INPUT_CANDIDATE_CHANNEL="daily",
                    INPUT_SNAPSHOT_DATE=selected, INPUT_DAILY_REVISION=revision, GH_TOKEN="fixture-token",
                    GITHUB_SHA=sha, GITHUB_EVENT_NAME="workflow_dispatch", GITHUB_REF="refs/heads/fixture",
                    GITHUB_RUN_ID="123", GITHUB_RUN_NUMBER="999", GITHUB_RUN_ATTEMPT=attempt,
                    GITHUB_REPOSITORY="antgroup/ai-vision", PUBLISH="false",
                    RUNNER_TEMP=str(runtime), GITHUB_OUTPUT=str(runtime / "outputs"),
                    FIXTURE_CREATED_AT=created)
                command = step["run"]
                result = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", command], cwd=root,
                                        env=env, capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, 0, result.stderr)
                daily = json.loads((runtime / "release-plan/release-plan.json").read_text())
                self.assertEqual(daily["product_version"], expected)
                self.assertEqual(daily["build_id"], "123." + attempt)
                self.assertEqual(daily["channel"], "daily")
            for created in ("null", "2000-01-01T15:59:59", "2000-02-30T00:00:00Z", "2000-01-01X00:00:00Z"):
                with self.subTest(created=created):
                    env.update(FIXTURE_CREATED_AT=created, INPUT_SNAPSHOT_DATE="")
                    result = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", command], cwd=root,
                                            env=env, capture_output=True, text=True, timeout=10)
                    self.assertNotEqual(result.returncode, 0)
            runtime = parent / "scheduled"
            runtime.mkdir()
            env.update(DEFAULT_BRANCH="develop", GITHUB_EVENT_NAME="schedule", GITHUB_REF="refs/heads/develop",
                       INPUT_TAG="", INPUT_CANDIDATE_CHANNEL="", INPUT_DAILY_REVISION="", INPUT_PERSONAL_EDITION="true",
                       RUNNER_TEMP=str(runtime), GITHUB_OUTPUT=str(runtime / "outputs"),
                       FIXTURE_CREATED_AT="2000-01-01T18:23:00Z")
            result = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", command], cwd=root,
                                    env=env, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            daily = json.loads((runtime / "release-plan/release-plan.json").read_text())
            self.assertEqual(daily["product_version"], "0.0.2-daily.20000102")
            self.assertEqual(daily["alias"], "daily")
            self.assertIs(daily["personal_edition"], True)
            env.update(DEFAULT_BRANCH="main", GITHUB_REF="refs/heads/main")
            result = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", command], cwd=root,
                                    env=env, capture_output=True, text=True, timeout=10)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Scheduled Daily requires develop", result.stdout)
            env.update(DEFAULT_BRANCH="develop", GITHUB_EVENT_NAME="workflow_dispatch", GITHUB_REF="refs/heads/develop",
                       INPUT_TAG="daily", INPUT_SNAPSHOT_DATE="20261221", INPUT_DAILY_REVISION="2", PUBLISH="true")
            for version, allowed in (("0.0.2-daily.20261221.2", True), ("0.0.2-daily.20261221", False),
                                     ("0.0.3-daily.20261221.2", False)):
                with self.subTest(retry_version=version):
                    result = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", command], cwd=root,
                        env=dict(env, DAILY_RETRY_VERSION=version), capture_output=True, text=True, timeout=10)
                    self.assertEqual(result.returncode == 0, allowed, result.stdout + result.stderr)

    def test_formal_release_requires_both_personal_bundles_and_final_receipt(self):
        document = workflow("release-images.yml")
        self.assertIs(triggers(document)["workflow_dispatch"]["inputs"]["release_preview"]["default"], False)
        jobs = document["jobs"]
        self.assertEqual(jobs["prepare"]["outputs"]["personal_edition"],
                         "${{ steps.plan.outputs.personal_edition }}")
        self.assertIn("needs.prepare.outputs.personal_edition == 'true'", jobs["personal"]["if"])
        self.assertNotIn("channel == 'daily'", jobs["personal"]["if"])
        self.assertEqual({row["architecture"] for row in jobs["personal"]["strategy"]["matrix"]["include"]},
                         {"amd64", "arm64"})
        self.assertIn("cli-smoke-${{ github.run_attempt }}-windows-x64", str(jobs["personal-acceptance"]["steps"]))
        self.assertIn("needs.personal.result == 'success'", jobs["personal-acceptance"]["if"])
        for name in ("preflight", "publish-stable"):
            self.assertIn("personal-acceptance", jobs[name]["needs"])
            self.assertIn("!inputs.release_preview", jobs[name]["if"])

    def test_release_cancels_matrix_peers_when_qualification_is_already_blocked(self):
        jobs = workflow("release-images.yml")["jobs"]
        critical_jobs = {
            "build": workflow("release-image-build.yml")["jobs"]["build"],
            "manifest": jobs["manifest"],
            "artifact-smoke": jobs["artifact-smoke"],
            "personal": jobs["personal"],
        }
        for name, job in critical_jobs.items():
            with self.subTest(job=name):
                self.assertIs(job["strategy"]["fail-fast"], True)

    def test_stable_dependency_comes_from_the_versioned_lock(self):
        lock = json.loads((ROOT / "deploy/config/release-dependencies.json").read_text())
        self.assertRegex(lock["product_version"], r"^\d+\.\d+\.\d+$")
        self.assertRegex(lock["signoz"]["image"], r"^ghcr\.io/ob-labs/signoz-ob@sha256:[a-f0-9]{64}$")
        self.assertRegex(lock["signoz"]["source_sha"], r"^[a-f0-9]{40}$")
        prepare = workflow("release-images.yml")["jobs"]["prepare"]
        pin = next(step for step in prepare["steps"] if step.get("name") == "Pin SigNoz before building any product artifact")
        self.assertIn("deploy/config/release-dependencies.json", pin["run"])
        self.assertIn("AIVISION_SIGNOZ_IMAGE", pin["env"]["DEFAULT_SIGNOZ"])

    def test_scheduled_and_manual_rolling_daily_require_the_version_matched_signoz_lock(self):
        lock = json.loads((ROOT / "deploy/config/release-dependencies.json").read_text())
        pin = next(step for step in workflow("release-images.yml")["jobs"]["prepare"]["steps"]
                   if step.get("name") == "Pin SigNoz before building any product artifact")
        with tempfile.TemporaryDirectory() as directory:
            runtime = Path(directory)
            (runtime / "release-plan").mkdir()
            docker = runtime / "docker"
            docker.write_text(f"#!{sys.executable}\n"
                              "import json, os, sys\n"
                              "assert sys.argv[1:4] == ['buildx', 'imagetools', 'inspect']\n"
                              "assert sys.argv[4] == os.environ['EXPECTED_SIGNOZ']\n"
                              "print(json.dumps({'digest': sys.argv[4].split('@')[1], 'manifests': [\n"
                              "    {'platform': {'os': 'linux', 'architecture': a}}\n"
                              "    for a in ('amd64', 'arm64')]}))\n")
            docker.chmod(0o700)
            env = dict(os.environ, PATH=str(runtime) + os.pathsep + os.environ["PATH"],
                       GITHUB_EVENT_NAME="schedule", RELEASE_CHANNEL="daily", RELEASE_ALIAS="daily", RUNNER_TEMP=directory,
                       PRODUCT_VERSION=lock["product_version"] + "-daily.20261127", INPUT_SIGNOZ="",
                       DEFAULT_SIGNOZ="ghcr.io/ob-labs/signoz-ob@sha256:" + "b" * 64,
                       EXPECTED_SIGNOZ=lock["signoz"]["image"])
            command = ["bash", "-e", "-o", "pipefail", "-c", pin["run"]]
            result = subprocess.run(command, cwd=ROOT, env=env, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            output = runtime / "release-plan/signoz-image.txt"
            self.assertEqual(output.read_text().strip(), lock["signoz"]["image"])
            output.unlink()

            env["GITHUB_EVENT_NAME"] = "workflow_dispatch"
            for override in ("", lock["signoz"]["image"]):
                result = subprocess.run(command, cwd=ROOT, env={**env, "INPUT_SIGNOZ": override},
                                        capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(output.read_text().strip(), lock["signoz"]["image"])
                output.unlink()
            result = subprocess.run(command, cwd=ROOT, env={**env, "INPUT_SIGNOZ": env["DEFAULT_SIGNOZ"]},
                                    capture_output=True, text=True, timeout=10)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("requires the reviewed SigNoz lock", result.stdout)
            self.assertFalse(output.exists())

            # A unique, candidate-only trial can still qualify a different digest.
            trial = {**env, "RELEASE_ALIAS": "trial-sdk", "EXPECTED_SIGNOZ": env["DEFAULT_SIGNOZ"]}
            result = subprocess.run(command, cwd=ROOT, env=trial, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(output.read_text().strip(), env["DEFAULT_SIGNOZ"])
            output.unlink()

            env["PRODUCT_VERSION"] = "999.0.0-daily.20261127"
            result = subprocess.run(command, cwd=ROOT, env=env, capture_output=True, text=True, timeout=10)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Lock the approved SigNoz digest for 999.0.0", result.stdout)
            self.assertFalse(output.exists())

    def test_public_daily_runs_full_source_checks_with_verified_candidate_images(self):
        jobs = workflow("release-images.yml")["jobs"]
        self.assertIn("github.repository == 'antgroup/ai-vision'", jobs["prepare"]["if"])
        self.assertIn("!inputs.recover_formal_run_id && !inputs.recover_formal_run_attempt", jobs["prepare"]["if"])
        self.assertNotIn("source-checks", jobs)
        self.assertNotIn("include_openshell", triggers(workflow("release-images.yml"))["workflow_dispatch"]["inputs"])
        full = jobs["public-source-checks"]
        self.assertEqual(full["needs"], ["prepare", "public-registry"])
        self.assertEqual(full["with"]["profile"], "full")
        self.assertEqual(full["with"]["public_platform_images"],
                         "${{ needs.public-registry.outputs.platform_images }}")
        self.assertIn("verify", jobs["public-registry"]["steps"][-1]["run"])
        self.assertIs(full["with"]["require_candidate_images"], True)
        guard = next(s for s in workflow("ci.yml")["jobs"]["scope"]["steps"] if "require_candidate_images" in s.get("if", ""))
        self.assertEqual(guard["if"], "inputs.require_candidate_images && !inputs.public_platform_images")
        self.assertIn("exit 1", guard["run"])
        sdk_step = next(s for s in workflow("framework-e2e.yml")["jobs"]["docker-platform"]["steps"]
                        if "docker_platform.py" in s.get("run", ""))
        self.assertEqual(sdk_step["env"]["CANDIDATE_IMAGES"], "${{ inputs.public_platform_images }}")
        self.assertIn('--candidate-images "$CANDIDATE_IMAGES"', sdk_step["run"])
        projection = jobs["public-registry"]["steps"][-1]["run"]
        self.assertIn("source-fixtures --manifest release/release-manifest.json)", projection)
        self.assertIn('echo "platform_images=$fixtures"', projection)
        self.assertIn("public-source-checks", jobs["acceptance"]["needs"])
        self.assertIn("needs.public-source-checks.result == 'success'", jobs["acceptance"]["if"])
        self.assertNotIn("skipped", jobs["acceptance"]["if"])
        ci = workflow("ci.yml")["jobs"]
        for family in ("framework", "diagnostics", "native"):
            with self.subTest(family=family):
                self.assertEqual(ci[family]["with"]["public_platform_images"],
                                 "${{ inputs.public_platform_images }}")
        self.assertEqual(ci["deployment"]["with"]["public_platform_images"],
                         "${{ inputs.public_platform_images }}")

    def test_platform_workflows_require_explicit_pinned_images(self):
        expected_source = "${{ inputs.public_platform_images || vars.AIVISION_E2E_PLATFORM_IMAGES_JSON }}"
        for filename in ("framework-e2e.yml", "diagnostics-e2e.yml", "native-agent-e2e.yml"):
            jobs = workflow(filename)["jobs"]
            jobs_with_fixtures = [job for job in jobs.values()
                                  if "AIVISION_E2E_PLATFORM_IMAGES_JSON" in job.get("env", {})]
            self.assertTrue(jobs_with_fixtures, filename)
            for job in jobs_with_fixtures:
                self.assertEqual(job["env"]["AIVISION_E2E_PLATFORM_IMAGES_JSON"], expected_source)
                required = "env.AIVISION_E2E_PLATFORM_IMAGES_JSON == ''"
                self.assertEqual(job["steps"][0]["if"], required)
        seekdb = workflow("seekdb-deploy-smoke.yml")["jobs"]["deploy"]
        self.assertEqual(seekdb["env"]["AIVISION_E2E_DEPLOY_IMAGES_JSON"],
                         "${{ inputs.public_platform_images || vars.AIVISION_E2E_DEPLOY_IMAGES_JSON }}")
        command = seekdb["steps"][0]["run"]
        images = {key: "registry.example/" + key + "@sha256:" + "a" * 64
                  for key in ("oceanbase", "agentlens", "backend", "frontend", "gateway", "signoz")}
        with tempfile.TemporaryDirectory() as scratch:
            output = Path(scratch) / "env"
            for supplied in ("", "{}", json.dumps({**images, "gateway": "registry.example/gateway:latest"})):
                env = {**os.environ, "GITHUB_ENV": str(output), "AIVISION_E2E_DEPLOY_IMAGES_JSON": supplied}
                result = subprocess.run(["bash", "-c", command], env=env, capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0, supplied)
                self.assertFalse(output.exists())
            env = {**os.environ, "GITHUB_ENV": str(output), "AIVISION_E2E_DEPLOY_IMAGES_JSON": json.dumps(images)}
            result = subprocess.run(["bash", "-c", command], env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            name, _, value = output.read_text().partition("=")
            self.assertEqual(name, "AIVISION_SEEKDB_SMOKE_IMAGES_JSON")
            self.assertEqual(json.loads(value), {key: ref for key, ref in images.items() if key != "oceanbase"})

    def test_formal_recovery_reuses_the_publication_lock_and_approval(self):
        document = workflow("release-images.yml")
        jobs = document["jobs"]
        normal = jobs["publish-stable"]
        recovery = jobs["recover-formal"]
        validation = jobs["validate-formal-recovery"]
        self.assertEqual(recovery["environment"], normal["environment"])
        self.assertEqual(recovery["concurrency"], normal["concurrency"])
        self.assertEqual(recovery["permissions"], normal["permissions"])
        self.assertEqual(recovery["needs"], "validate-formal-recovery")
        self.assertNotIn("environment", validation)
        self.assertIn("github.event_name == 'workflow_dispatch'", validation["if"])
        inputs = triggers(document)["workflow_dispatch"]["inputs"]
        for name in ("recover_formal_run_id", "recover_formal_run_attempt"):
            self.assertIs(inputs[name]["required"], False)
            self.assertIn(f"inputs.{name}", validation["if"])
        journal = next(step for step in normal["steps"] if step.get("uses") == "actions/upload-artifact@v4")
        self.assertEqual(journal["with"]["name"], "formal-publication-${{ github.run_attempt }}")
        self.assertEqual(journal["with"]["retention-days"], 14)
        self.assertIn("preflight --directory release", normal["steps"][-3]["run"])
        self.assertIn("--formal-journal formal-publication.json", normal["steps"][-1]["run"])
        self.assertIn("--recover-formal", recovery["steps"][-1]["run"])

    def test_formal_recovery_validates_ref_and_inputs_before_approval(self):
        step = workflow("release-images.yml")["jobs"]["validate-formal-recovery"]["steps"][0]
        for ref, run_id, attempt, error in (
            ("refs/heads/develop", "12", "1", "original version tag"),
            ("refs/tags/v0.6.1", "12", "", "both the original run ID and attempt"),
            ("refs/tags/v0.6.1", "", "1", "both the original run ID and attempt"),
            ("refs/tags/v0.6.1", "12", "01", "both the original run ID and attempt"),
            ("refs/tags/v0.6.1-rc.1", "12", "1", None),
        ):
            with self.subTest(ref=ref, run_id=run_id, attempt=attempt), patch.dict(os.environ, GITHUB_REF=ref):
                result, _ = run_step(step, inputs={"recover_formal_run_id": run_id,
                                                   "recover_formal_run_attempt": attempt})
                if error:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(error, result.stdout)
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)

    def test_public_release_candidates_cannot_write_aliases_without_publication(self):
        document = workflow("release-images.yml")
        jobs = document["jobs"]
        self.assertIs(triggers(document)["workflow_dispatch"]["inputs"]["publish"]["default"], False)
        publisher = jobs["publish-development"]
        required = " && ".join(f"needs.{job}.result == 'success'" for job in publisher["needs"])
        condition = " ".join(publisher["if"].split())
        self.assertEqual(condition, f"!cancelled() && {required} && "
                         "((github.event_name == 'schedule' && needs.prepare.outputs.channel == 'daily') || "
                         "(github.event_name == 'workflow_dispatch' && inputs.publish == true && "
                         "(needs.prepare.outputs.channel == 'dev' || needs.prepare.outputs.channel == 'daily')))")
        plan = next(step for step in jobs["prepare"]["steps"] if step.get("id") == "plan")
        self.assertEqual(plan["env"]["INPUT_PERSONAL_EDITION"],
                         "${{ github.event_name == 'schedule' || inputs.personal_edition == true }}")
        stable_gate = (
            "(needs.prepare.outputs.channel == 'stable' || needs.prepare.outputs.channel == 'rc') && "
            "!inputs.release_preview && (github.event_name == 'push' || inputs.publish == true)"
        )
        self.assertEqual(jobs["preflight"]["if"].strip(), stable_gate)
        self.assertEqual(jobs["publish-stable"]["if"].strip(), stable_gate)
        self.assertEqual(jobs["publish-stable"]["environment"], "release")
        for name in ("preflight", "publish-stable", "publish-development"):
            self.assertIn("acceptance", jobs[name]["needs"])
            self.assertTrue(any("--acceptance acceptance/candidate-acceptance.json" in step.get("run", "")
                                for step in jobs[name]["steps"]))
        self.assertIn("public-registry", jobs["artifact-smoke"]["needs"])
        self.assertEqual(jobs["artifact-smoke"]["strategy"]["matrix"]["backend"], ["oceanbase", "seekdb"])
        disk = next(step for step in jobs["artifact-smoke"]["steps"]
                    if "prepare_platform_disk.py" in step.get("run", ""))
        self.assertEqual(disk["if"], "runner.environment == 'github-hosted' && "
                         "runner.os == 'Linux' && runner.arch == 'X64'")
        self.assertEqual(jobs["public-data-backend"]["needs"], ["prepare"])
        self.assertIn("public-data-backend", jobs["assets"]["needs"])
        self.assertNotIn("packages", jobs["public-registry"]["permissions"])
        self.assertTrue(any("push-by-digest=true" in step.get("with", {}).get("outputs", "")
                            for step in workflow("release-image-build.yml")["jobs"]["build"]["steps"]))
        index = next(step for step in jobs["manifest"]["steps"] if "imagetools create" in step.get("run", ""))
        self.assertIn('--tag "$IMAGE_REPOSITORY:$CANDIDATE_TAG"', index["run"])
        from release_plan import make_plan
        for alias in ("dev", "daily"):
            plan = make_plan("1.2.3", "workflow_dispatch", "refs/heads/main", "main", alias,
                             "111", "42", "2", "f" * 40, "20261118")
            self.assertEqual(plan["candidate_tag"], "candidate-111-2")
            self.assertNotEqual(plan["candidate_tag"], plan["alias"])
        tagged = make_plan("1.2.3", "workflow_dispatch", "refs/tags/v1.2.3", "main", "",
                           "111", "42", "2", "f" * 40, "20261118")
        self.assertEqual(tagged["channel"], "stable")
        self.assertEqual(tagged["candidate_tag"], "candidate-111-2")

    def test_candidate_manifest_readback_retries_missing_digest_and_fails_closed(self):
        step = next(step for step in workflow("release-image-build.yml")["jobs"]["build"]["steps"]
                    if step.get("id") == "native")
        push_digest = "sha256:" + "a" * 64
        native_digest = "sha256:" + "b" * 64
        repository = "ghcr.io/antgroup/ai-vision/backend"
        for failures, descriptor_digest, identity_status, expected_delays, outcome in (
            ("missing,unknown", push_digest, 0, ["2", "4"], "success"),
            ("missing,missing,missing,missing,missing,missing", push_digest, 0,
             ["2", "4", "8", "16", "32"], "not found"),
            ("denied", push_digest, 0, [], "unauthorized"),
            ("", native_digest, 0, [], "differs from the registry descriptor"),
            ("", push_digest, 42, [], "identity mismatch"),
        ):
            with self.subTest(failures=failures, outcome=outcome), tempfile.TemporaryDirectory() as directory:
                work = Path(directory)
                manifest = {"digest": descriptor_digest, "manifests": [{
                    "digest": native_digest,
                    "mediaType": "application/vnd.oci.image.manifest.v1+json",
                    "platform": {"os": "linux", "architecture": "amd64"},
                }]}
                (work / "manifest.json").write_text(json.dumps(manifest))
                commands = {
                    "docker": '''#!/bin/bash
set -eu
[[ "$1 $2 $3" == 'buildx imagetools inspect' ]]
printf '%s\\n' "$4" >> "$RUNNER_TEMP/references"
IFS=, read -r -a failures <<< "$FIXTURE_FAILURES"
attempt=$(wc -l < "$RUNNER_TEMP/references")
case ${failures[attempt-1]:-} in
  missing) echo "ERROR: $4: not found" >&2; exit 1 ;;
  unknown) echo "ERROR: $4: manifest unknown" >&2; exit 1 ;;
  denied) echo "ERROR: $4: unauthorized" >&2; exit 1 ;;
esac
cat "$RUNNER_TEMP/manifest.json"
''',
                    "python3": '''#!/bin/bash
if [[ "$1" == scripts/ci/release_image.py ]]; then
  printf '%s\\n' "${@:2}" > "$RUNNER_TEMP/identity-args"
  if [[ "$FIXTURE_IDENTITY_STATUS" != 0 ]]; then echo 'identity mismatch' >&2; fi
  exit "$FIXTURE_IDENTITY_STATUS"
fi
exec "$FIXTURE_PYTHON" "$@"
''',
                    "sleep": '#!/bin/sh\nprintf "%s\\n" "$@" >> "$RUNNER_TEMP/delays"\n',
                }
                for name, contents in commands.items():
                    script = work / name
                    script.write_text(contents)
                    script.chmod(0o700)
                env = dict(os.environ, PATH=str(work) + os.pathsep + os.environ["PATH"],
                           RUNNER_TEMP=directory, GITHUB_OUTPUT=str(work / "output"),
                           IMAGE_REPOSITORY=repository, PUSH_DIGEST=push_digest, ARCH="amd64",
                           IDENTITY="fixture-identity", FIXTURE_FAILURES=failures,
                           FIXTURE_IDENTITY_STATUS=str(identity_status), FIXTURE_PYTHON=sys.executable)
                result = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", step["run"]],
                                        env=env, cwd=ROOT, capture_output=True, text=True, timeout=10)
                delays = work / "delays"
                self.assertEqual(delays.read_text().splitlines() if delays.exists() else [],
                                 expected_delays, result.stderr)
                self.assertEqual((work / "references").read_text().splitlines(),
                                 [f"{repository}@{push_digest}"] * (1 + len(expected_delays)))
                output = work / "output"
                identity = work / "identity-args"
                if outcome == "success":
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(output.read_text(), f"digest={native_digest}\n")
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(outcome, result.stderr)
                    self.assertFalse(output.exists())
                if outcome in {"success", "identity mismatch"}:
                    self.assertEqual(identity.read_text().splitlines(), [
                        "--ref", f"{repository}@{native_digest}", "--arch", "amd64",
                        "--identity", "fixture-identity",
                    ])
                else:
                    self.assertFalse(identity.exists())

    def test_public_release_prepare_stops_private_sources_before_candidate_writes(self):
        prepare = workflow("release-images.yml")["jobs"]["prepare"]
        command = next(step["run"] for step in prepare["steps"] if step.get("id") == "plan")
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            fake_git = work / "git"
            fake_git.write_text('#!/bin/sh\nprintf "%s\\n" "$GITHUB_SHA"\n')
            fake_git.chmod(0o700)
            fake_gh = work / "gh"
            fake_gh.write_text(
                '#!/bin/sh\n'
                'if [ "$*" = "api repos/antgroup/ai-vision --jq .visibility" ]; then\n'
                '  printf "%s\\n" "$FIXTURE_VISIBILITY"\n'
                'else\n'
                '  exit 91\n'
                'fi\n'
            )
            fake_gh.chmod(0o700)
            env = dict(os.environ, PATH=str(work) + os.pathsep + os.environ["PATH"],
                       GITHUB_REPOSITORY="antgroup/ai-vision", GITHUB_SHA="f" * 40,
                       GITHUB_REF="refs/heads/main", DEFAULT_BRANCH="main", RUNNER_TEMP=str(work),
                       GITHUB_EVENT_NAME="workflow_dispatch")
            for visibility, ref, publish, diagnostic in (
                ("private", "refs/heads/main", "false", "requires a public product repository"),
                ("public", "refs/heads/pr-branch", "true", "manual candidate-only run"),
            ):
                with self.subTest(visibility=visibility, ref=ref):
                    env.update(FIXTURE_VISIBILITY=visibility, GITHUB_REF=ref, PUBLISH=publish)
                    result = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", command],
                                            cwd=work, env=env, capture_output=True, text=True, timeout=10)
                    self.assertEqual(result.returncode, 1)
                    self.assertIn(diagnostic, result.stdout)
                    self.assertFalse((work / "release-plan").exists())
            env.update(FIXTURE_VISIBILITY="public", GITHUB_REF="refs/heads/ci", PUBLISH="false")
            checks = command.split('mkdir -p "$RUNNER_TEMP/release-plan"', 1)[0]
            result = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", checks],
                                    cwd=work, env=env, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_inline_aggregates_require_actual_success_for_every_selected_job(self):
        for name in ("framework-e2e.yml", "diagnostics-e2e.yml", "native-agent-e2e.yml"):
            document = workflow(name)
            declarations = triggers(document)["workflow_call"]["inputs"]
            inputs = {key: (True if declaration["type"] == "boolean" else declaration.get("default", ""))
                      for key, declaration in declarations.items() if key != "tier"}
            for opt_in in ("browser_only", "intel_docker"):
                if opt_in in inputs:
                    inputs[opt_in] = False
            inputs["tier"] = "pr"
            gate = document["jobs"]["result"]
            step = gate["steps"][0]
            selected = json.loads(render(step["env"]["SELECTED_JSON"], inputs=inputs))
            self.assertEqual(set(gate["needs"]), set(selected))
            good = {job: {"result": "success"} for job in selected}
            result, summary = run_step(step, inputs=inputs, needs=good)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("Selected checks", summary)
            for job in selected:
                for status in ("skipped", "failure", "cancelled", None):
                    with self.subTest(workflow=name, job=job, status=status):
                        needs = {**good, job: {"result": status}}
                        if status is None:
                            needs.pop(job)
                        result, _ = run_step(step, inputs=inputs, needs=needs)
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn(job, result.stderr)
            # Non-applicable jobs may be skipped, but an unknown tier may not pass.
            inputs.update({key: False for key, declaration in declarations.items()
                           if declaration["type"] == "boolean"})
            skipped = {job: {"result": "skipped"} for job in selected}
            result, _ = run_step(step, inputs=inputs, needs=skipped)
            self.assertEqual(result.returncode, 0, result.stderr)
            inputs["tier"] = "unknown"
            result, _ = run_step(step, inputs=inputs, needs=skipped)
            self.assertNotEqual(result.returncode, 0)

    def test_browser_only_is_explicit_and_does_not_weaken_selected_integration(self):
        document = workflow("framework-e2e.yml")
        for trigger in ("workflow_call", "workflow_dispatch"):
            declaration = triggers(document)[trigger]["inputs"].get("browser_only")
            self.assertIsNotNone(declaration, trigger)
            self.assertEqual(declaration["type"], "boolean")
            self.assertIs(declaration["default"], False)
        caller = workflow("ci.yml")["jobs"]["framework"]
        self.assertEqual(caller["with"]["browser_only"], "${{ inputs.browser_only == true }}")
        for tier in ("pr", "daily", "release"):
            plan = make_plan([".github/workflows/framework-e2e.yml"], tier=tier, profile="full")
            inputs, _ = call_inputs(caller, plan)
            self.assertIs(inputs["browser_only"], False)
            step = document["jobs"]["result"]["steps"][0]
            selected = json.loads(render(step["env"]["SELECTED_JSON"], inputs=inputs))
            self.assertTrue(selected["browser-platform"])
            self.assertTrue(selected["docker-platform"])
        jobs = document["jobs"]
        self.assertIn("inputs.platform && !inputs.browser_only", jobs["docker-platform"]["if"])
        for job in ("browser-platform", "browser-platform-nvidia", "nvidia-result"):
            self.assertNotIn("browser_only", jobs[job]["if"])

    def test_v071_formal_release_omits_only_standalone_docker_sdk_matrix(self):
        ci = workflow("ci.yml")
        declaration = triggers(ci)["workflow_call"]["inputs"]["browser_only"]
        self.assertEqual(declaration["type"], "boolean")
        self.assertIs(declaration["default"], False)
        self.assertNotIn("browser_only", triggers(ci)["workflow_dispatch"]["inputs"])
        release = workflow("release-images.yml")["jobs"]
        self.assertEqual(
            release["public-source-checks"]["with"]["browser_only"],
            "${{ needs.prepare.outputs.tier == 'release' && needs.prepare.outputs.product_version == '0.7.1' }}",
        )
        plan = make_plan([".github/workflows/framework-e2e.yml"], tier="release", profile="full")
        inputs, _ = call_inputs(ci["jobs"]["framework"], plan, workflow_inputs={"browser_only": True})
        self.assertIs(inputs["browser_only"], True)
        self.assertIs(inputs["platform"], True)
        gate = workflow("framework-e2e.yml")["jobs"]["result"]["steps"][0]
        selected = json.loads(render(gate["env"]["SELECTED_JSON"], inputs=inputs))
        self.assertTrue(selected["browser-platform"])
        self.assertFalse(selected["docker-platform"])
        self.assertEqual(release["artifact-smoke"]["strategy"]["matrix"]["backend"], ["oceanbase", "seekdb"])
        self.assertIn("artifact-smoke", release["acceptance"]["needs"])

    def test_browser_only_gate_executes_the_selected_scope_and_rejects_incomplete_browser(self):
        document = workflow("framework-e2e.yml")
        declarations = triggers(document)["workflow_call"]["inputs"]
        step = document["jobs"]["result"]["steps"][0]
        for tier in ("pr", "daily", "release"):
            for platform, browser_only in ((True, True), (True, False), (False, True)):
                with self.subTest(tier=tier, platform=platform, browser_only=browser_only):
                    inputs = {key: definition["default"] for key, definition in declarations.items()
                              if key != "tier"}
                    inputs.update(tier=tier, platform=platform, browser_only=browser_only)
                    required = {"browser-platform"} if platform else set()
                    if platform and not browser_only:
                        required.add("docker-platform")
                    needs = {job: {"result": "success" if job in required else "skipped"}
                             for job in document["jobs"]["result"]["needs"]}
                    result, summary = run_step(step, inputs=inputs, needs=needs)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn("Selected checks", summary)
                    selected = json.loads(render(step["env"]["SELECTED_JSON"], inputs=inputs))
                    self.assertEqual({job for job, value in selected.items() if value}, required)
                    for job in required:
                        for status in ("failure", "skipped", "cancelled", None):
                            broken = {**needs, job: {"result": status}}
                            if status is None:
                                broken.pop(job)
                            result, _ = run_step(step, inputs=inputs, needs=broken)
                            self.assertNotEqual(result.returncode, 0, (job, status))
                            self.assertIn(job, result.stderr)
        inputs.update(tier="unknown", platform=True, browser_only=True)
        needs["browser-platform"] = {"result": "success"}
        result, _ = run_step(step, inputs=inputs, needs=needs)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Unknown test tier", result.stderr)

    def test_framework_gate_rejects_conflicting_platform_modes(self):
        document = workflow("framework-e2e.yml")
        declarations = triggers(document)["workflow_call"]["inputs"]
        inputs = {key: definition["default"] for key, definition in declarations.items() if key != "tier"}
        inputs.update(tier="release", platform=True, intel_docker=True, browser_only=True)
        gate = document["jobs"]["result"]
        needs = {job: {"result": "skipped"} for job in gate["needs"]}
        result, _ = run_step(gate["steps"][0], inputs=inputs, needs=needs)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Intel Docker and browser-only are mutually exclusive for platform checks", result.stderr)

    def test_daily_sdk_smoke_requires_both_live_platform_gates(self):
        document = workflow("framework-e2e.yml")
        declarations = triggers(document)["workflow_call"]["inputs"]
        gate = document["jobs"]["result"]
        inputs = {key: definition["default"] for key, definition in declarations.items() if key != "tier"}
        inputs.update(tier="daily", sdk_coverage="smoke", platform=True)
        needs = {job: {"result": "skipped"} for job in gate["needs"]}
        required = ("browser-platform", "docker-platform")
        needs.update({job: {"result": "success"} for job in required})
        result, summary = run_step(gate["steps"][0], inputs=inputs, needs=needs)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Docker SDK coverage `smoke`", summary)
        for job in required:
            with self.subTest(missing=job):
                result, _ = run_step(gate["steps"][0], inputs=inputs,
                                     needs={**needs, job: {"result": "skipped"}})
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(job, result.stderr)
        for override in ({"tier": "release"}, {"browser_only": True}, {"intel_docker": True},
                         {"sdk_coverage": "unknown"}):
            with self.subTest(override=override):
                result, _ = run_step(gate["steps"][0], inputs={**inputs, **override}, needs=needs)
                self.assertNotEqual(result.returncode, 0)

    def test_deployment_gate_does_not_accept_a_fork_skip(self):
        gate = workflow("seekdb-deploy-smoke.yml")["jobs"]["gate"]
        for status in ("success", "skipped", "failure", "cancelled", None):
            with self.subTest(status=status):
                needs = {"deploy": {"result": status}} if status else {}
                result, _ = run_step(gate["steps"][0], needs=needs)
                self.assertEqual(result.returncode == 0, status == "success")

    def test_requested_nvidia_acceptance_rejects_failure_cancellation_and_skip(self):
        # Exercise the real gate without contacting a provider or reading secrets.
        gate = workflow("framework-e2e.yml")["jobs"]["nvidia-result"]
        self.assertEqual(gate["needs"], "browser-platform-nvidia")
        for status in ("success", "skipped", "failure", "cancelled", None):
            with self.subTest(status=status):
                needs = {"browser-platform-nvidia": {"result": status}} if status else {}
                result, _ = run_step(gate["steps"][0], needs=needs)
                self.assertEqual(result.returncode == 0, status == "success")

    def test_central_gate_executes_the_real_plan_checker(self):
        step = workflow("ci.yml")["jobs"]["ci-gate"]["steps"][-1]
        for paths, tier in ((["README.md"], "pr"), (["ai-vision/vfe/src/App.tsx"], "pr"), ([], "daily"), ([], "release")):
            plan = make_plan(paths, tier=tier, profile="basic" if tier == "pr" else "full")
            required = {"scope", "metadata", *(family for family in FAMILIES if plan[family])}
            good = {job: {"result": "success" if job in required else "skipped"}
                    for job in ("scope", "metadata", *FAMILIES)}
            result, _ = run_step(step, plan=plan, needs=good)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            for job in required:
                for status in ("skipped", "failure", "cancelled", None):
                    with self.subTest(paths=paths, tier=tier, job=job, status=status):
                        needs = {**good, job: {"result": status}}
                        if status is None:
                            needs.pop(job)
                        result, _ = run_step(step, plan=plan, needs=needs)
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn(job, result.stdout)
        result, _ = run_step(step, plan={}, needs=good)
        self.assertNotEqual(result.returncode, 0)


class CallerContractTests(unittest.TestCase):
    def test_pr_basics_and_manual_integration_have_distinct_entrypoints(self):
        ci = workflow("ci.yml")
        dispatch = triggers(ci)["workflow_dispatch"]["inputs"]
        self.assertEqual(dispatch["tier"]["default"], "pr")
        self.assertEqual(dispatch["profile"]["default"], "basic")
        self.assertEqual(triggers(ci)["workflow_call"]["inputs"]["profile"]["default"], "full")
        step = ci["jobs"]["scope"]["steps"][-1]
        self.assertEqual(step["env"]["REQUESTED_PROFILE"], "${{ inputs.profile || 'basic' }}")
        self.assertIn('--profile "$REQUESTED_PROFILE"', step["run"])
        integration = workflow("integration-ci.yml")
        self.assertEqual(set(triggers(integration)), {"workflow_dispatch"})
        caller = integration["jobs"]["integration"]
        self.assertEqual(caller["uses"], "./.github/workflows/ci.yml")
        self.assertEqual(caller["with"], {"tier": "pr", "profile": "integration"})

    def test_basic_native_units_cannot_select_official_or_platform_suites(self):
        ci = workflow("ci.yml")
        plan = make_plan([".github/workflows/ci.yml"], profile="basic")
        inputs, _ = call_inputs(ci["jobs"]["native"], plan)
        self.assertIs(inputs["units"], True)
        self.assertIs(inputs["source"], False)
        self.assertIs(inputs["platform"], False)
        self.assertFalse(plan["framework_platform"])
        self.assertFalse(plan["diagnostics_platform"])
        self.assertFalse(plan["deployment"])

    def test_gate_identity_cannot_substitute_integration_for_basic_coverage(self):
        jobs = workflow("ci.yml")["jobs"]
        basic_gate, integration_gate = jobs["ci-gate"], jobs["integration-gate"]
        self.assertEqual(basic_gate["if"], "always() && inputs.profile != 'integration'")
        self.assertEqual(integration_gate["if"], "always() && inputs.profile == 'integration'")
        self.assertNotIn("needs.scope", basic_gate["name"])
        for requested in ("", "basic", "full", "integration"):
            name = render(basic_gate["name"], inputs={"profile": requested})
            self.assertEqual(name == "ci-gate", requested != "integration")
        # A skipped check can satisfy a required status on GitHub. Integration
        # must never emit the reserved basic check name, even if scope fails.
        self.assertEqual(render(basic_gate["name"], inputs={"profile": "integration"}),
                         "Integration plan guard")
        for profile in ("basic", "integration", "full"):
            plan = make_plan([".github/workflows/ci.yml"], profile=profile)
            required = {"scope", "metadata", *(family for family in FAMILIES if plan[family])}
            needs = {job: {"result": "success" if job in required else "skipped"}
                     for job in ("scope", "metadata", *FAMILIES)}
            for gate, accepted in ((basic_gate, profile != "integration"),
                                   (integration_gate, profile == "integration")):
                result, _ = run_step(gate["steps"][-1], plan=plan, needs=needs)
                self.assertEqual(result.returncode == 0, accepted, (profile, result.stdout, result.stderr))

    def test_cli_validates_the_callers_allocated_run_number(self):
        images = workflow("release-images.yml")["jobs"]
        self.assertEqual(
            images["prepare"]["outputs"]["run_number"],
            "${{ steps.plan.outputs.run_number }}",
        )
        self.assertEqual(
            images["cli"]["with"]["run_number"],
            "${{ needs.prepare.outputs.run_number }}",
        )
        cli = workflow("release-cli.yml")
        self.assertEqual(
            triggers(cli)["workflow_call"]["inputs"]["run_number"]["type"], "string"
        )
        step = next(
            step for step in cli["jobs"]["build"]["steps"]
            if step.get("name") == "Test and build"
        )
        self.assertEqual(step["env"]["RELEASE_RUN_NUMBER"], "${{ inputs.run_number }}")
        # Run the real identity command with a different callee run number. The
        # CLI must accept only the number allocated by the image workflow.
        command = re.search(
            r"python3 ../scripts/build/build_info\.py[\s\S]*?>/dev/null", step["run"]
        )[0]
        # Isolate the generator's VERSION and Git identity from future product
        # bumps, including an RC in the real checkout.
        with tempfile.TemporaryDirectory(prefix="aivision-release-number-") as directory:
            root = Path(directory)
            base_version = "0.0.2"
            (root / "VERSION").write_text(base_version + "\n")
            (root / "aivision-cli").mkdir()
            (root / "scripts/build").mkdir(parents=True)
            (root / "scripts/build/build_info.py").write_bytes(
                (ROOT / "scripts/build/build_info.py").read_bytes()
            )
            for args in (
                ("init", "-q"),
                ("add", "."),
                ("-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                 "commit", "-qm", "fixture"),
            ):
                subprocess.run(["git", "-C", str(root), *args], check=True)
            source_sha = subprocess.check_output(
                ["git", "rev-parse", "HEAD"], cwd=root, text=True
            ).strip()
            for allocated, succeeds in (("7", True), ("8", False), ("", False)):
                with self.subTest(allocated=allocated):
                    result = subprocess.run(
                        ["bash", "-e", "-o", "pipefail", "-c", command],
                        cwd=root / "aivision-cli",
                        env=dict(
                            os.environ,
                            GITHUB_SHA=source_sha,
                            GITHUB_RUN_ID="123",
                            GITHUB_RUN_ATTEMPT="2",
                            GITHUB_RUN_NUMBER="999",
                            RELEASE_RUN_NUMBER=allocated,
                            RELEASE_CHANNEL="dev",
                            RELEASE_SNAPSHOT_DATE="",
                            RELEASE_DAILY_REVISION="1",
                            PRODUCT_VERSION=f"{base_version}-dev.20261019.7.2",
                        ),
                        capture_output=True, text=True, timeout=10, check=False,
                    )
                    self.assertEqual(result.returncode == 0, succeeds, result.stderr)
            for channel, selected, revision, version, succeeds in (
                ("daily", "20261021", "1", "0.0.2-daily.20261021", True),
                ("daily", "20261021", "2", "0.0.2-daily.20261021.2", True),
                ("daily", "20261022", "1", "0.0.2-daily.20261021", False),
                ("daily", "20261021", "1", "0.0.2-daily.20261021.2", False),
                ("dev", "20261021", "1", "0.0.2-daily.20261021", False),
            ):
                with self.subTest(channel=channel, selected=selected, revision=revision):
                    result = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", command],
                        cwd=root / "aivision-cli", capture_output=True, text=True, timeout=10,
                        env=dict(os.environ, GITHUB_SHA=source_sha, GITHUB_RUN_ID="123", GITHUB_RUN_ATTEMPT="2",
                            GITHUB_RUN_NUMBER="999", RELEASE_RUN_NUMBER="18", RELEASE_CHANNEL=channel,
                            RELEASE_SNAPSHOT_DATE=selected, RELEASE_DAILY_REVISION=revision, PRODUCT_VERSION=version))
                    self.assertEqual(result.returncode == 0, succeeds, result.stderr)

    def test_contract_documents_run_required_metadata_without_runtime_suites(self):
        ci = workflow("ci.yml")
        metadata = ci["jobs"]["metadata"]
        self.assertEqual(metadata["if"], "always() && !cancelled()")
        self.assertEqual(metadata["needs"], "scope")
        step = next(step for step in metadata["steps"] if step.get("id") == "document-contracts")
        self.assertNotIn("if", step)
        required = {
            "ai-vision/agent-plugins/scripts/validate_capabilities.py",
            "ai-vision/agent-plugins/weaver/scripts/spec_sync.py",
        }
        self.assertEqual({shlex.split(line)[1] for line in step["run"].splitlines() if line.strip()}, required)
        for path in (
            "ai-vision/agent-plugins/CAPABILITIES.md",
            "ai-vision/agent-plugins/hermes/capabilities/E3.md",
            "ai-vision/agent-plugins/weaver/policies/aivision/events/README.md",
        ):
            plan = make_plan([path])
            self.assertFalse(any(plan[key] for key in CHECKS), path)
            self.assertFalse(any(caller_selected(ci["jobs"][family], plan) for family in FAMILIES), path)
        # Run the actual inexpensive validators against this checkout.
        result, _ = run_step(step)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        # Either validator's failure must stop the actual metadata shell step.
        for rejected in required:
            with self.subTest(rejected=rejected), tempfile.TemporaryDirectory() as directory:
                wrapper = Path(directory) / "python"
                wrapper.write_text(
                    f"#!{sys.executable}\nimport os, subprocess, sys\n"
                    "if sys.argv[1] == os.environ['REJECT_SCRIPT']:\n"
                    "    raise SystemExit(23)\n"
                    "raise SystemExit(subprocess.call([sys.executable, *sys.argv[1:]]))\n"
                )
                wrapper.chmod(0o700)
                result = subprocess.run(
                    ["bash", "-e", "-o", "pipefail", "-c", step["run"]],
                    cwd=ROOT, env=dict(os.environ, PATH=directory + os.pathsep + os.environ["PATH"], REJECT_SCRIPT=rejected),
                    capture_output=True, text=True, check=False, timeout=10,
                )
                self.assertEqual(result.returncode, 23, result.stdout + result.stderr)

    def test_full_plans_reach_all_reusable_boolean_inputs(self):
        ci = workflow("ci.yml")
        for tier in ("daily", "release"):
            plan = make_plan(["README.md"], tier=tier, profile="full")
            covered = set()
            for family, checks in FAMILIES.items():
                caller = ci["jobs"][family]
                self.assertTrue(caller_selected(caller, plan), family)
                if not caller.get("uses") or family == "deployment":
                    self.assertEqual(checks, (family,))
                    covered.add(family)
                    continue
                called = workflow(Path(caller["uses"]).name)
                declarations = triggers(called)["workflow_call"]["inputs"]
                inputs, keys = call_inputs(caller, plan)
                self.assertEqual(keys, set(checks), family)
                self.assertEqual(set(inputs), set(declarations), family)
                self.assertEqual(inputs.pop("tier"), tier)
                self.assertEqual(inputs.pop("public_platform_images"), "")
                self.assertNotIn("public_platform_images", triggers(called)["workflow_dispatch"]["inputs"])
                for opt_in in ("browser_only", "intel_docker", "skip_macos_source_tests"):
                    if opt_in in inputs:
                        self.assertIs(inputs.pop(opt_in), False)
                if "sdk_coverage" in inputs:
                    self.assertEqual(inputs.pop("sdk_coverage"), "full")
                    self.assertEqual(declarations["sdk_coverage"]["type"], "string")
                    self.assertEqual(declarations["sdk_coverage"]["default"], "full")
                    manual_coverage = triggers(called)["workflow_dispatch"]["inputs"]["sdk_coverage"]
                    self.assertEqual(manual_coverage["default"], "full")
                if "unit_scope" in inputs:
                    from native_unit_scope import UNIT_GROUPS
                    self.assertEqual(json.loads(inputs.pop("unit_scope")), list(UNIT_GROUPS))
                    self.assertEqual(declarations["unit_scope"]["type"], "string")
                    self.assertEqual(declarations["unit_scope"]["default"], "all")
                self.assertTrue(all(type(value) is bool and value for value in inputs.values()))
                for name in inputs:
                    self.assertEqual(declarations[name]["type"], "boolean")
                    self.assertFalse(declarations[name]["default"])
                    self.assertEqual(
                        triggers(called)["workflow_dispatch"]["inputs"][name]["default"],
                        name != "units",
                    )
                covered.update(keys)
            self.assertEqual(covered, set(CHECKS))

    def test_basic_plugin_scope_reaches_the_native_workflow_as_json(self):
        plan = make_plan(["ai-vision/agent-plugins/pi/observ-pi/src/config.ts"])
        self.assertIn("native_unit_groups", plan, "the plan must carry the selected plugin unit groups")
        inputs, keys = call_inputs(workflow("ci.yml")["jobs"]["native"], plan)
        self.assertEqual(json.loads(inputs["unit_scope"]), ["pi", "onboarding", "harness"])
        self.assertTrue(inputs["units"])
        self.assertFalse(inputs["source"])
        self.assertEqual(keys, {"native_units", "native_source", "native_platform"})

    def test_targeted_plans_select_the_expected_inner_jobs(self):
        ci = workflow("ci.yml")
        scenarios = (
            (["README.md"], {}),
            (["ai-vision/vfe/src/App.tsx"], {"framework": {"frontend", "frontend-browser"}}),
            (["aivision-cli/internal/query/render.go"], {"framework": {"cli"}}),
            (["ai-vision/agent-plugins/langfuse/tests/js6/package.json"], {
                "framework": {"frontend", "frontend-browser", "backend-contracts", "contracts", "js-contracts"},
            }),
            (["ai-vision/aivision-py-be/apps/core/views/spaces.py"], {
                "framework": {"backend-contracts", "contracts", "js-contracts", "docker-database"},
                "diagnostics": {"application-contracts"},
            }),
        )
        for paths, expected in scenarios:
            plan = make_plan(paths)
            actual = {}
            for family in ("framework", "diagnostics", "native"):
                caller = ci["jobs"][family]
                if not caller_selected(caller, plan):
                    continue
                inputs, _ = call_inputs(caller, plan)
                called = workflow(Path(caller["uses"]).name)
                step = called["jobs"]["result"]["steps"][0]
                selected = json.loads(render(step["env"]["SELECTED_JSON"], inputs=inputs))
                actual[family] = {job for job, required in selected.items() if required}
            self.assertEqual(actual, expected, paths)

    def test_sdk_and_browser_additions_keep_scope_and_trust_boundaries(self):
        document = workflow("framework-e2e.yml")
        jobs = document["jobs"]
        self.assertEqual(jobs["contracts"]["strategy"]["matrix"]["sdk"], ["lf3", "lf4", "lf5"])
        self.assertEqual(jobs["js-contracts"]["strategy"]["matrix"]["sdk"], ["js", "js6"])
        self.assertEqual(jobs["js-contracts"]["if"], "inputs.contracts")
        self.assertIn("inputs.platform", jobs["browser-platform"]["if"])
        self.assertIn("github.event.pull_request.head.repo.full_name == github.repository", jobs["browser-platform"]["if"])
        for name in ("browser-platform", "docker-platform", "docker-database"):
            # Public PR code must stay on disposable hosted runners, even when a
            # persistent integration runner is configured for trusted dispatches.
            self.assertIn("github.event_name != 'pull_request' && vars.AIVISION_E2E_DOCKER_LINUX_RUNNER", jobs[name]["runs-on"])
        declarations = triggers(document)
        self.assertFalse(declarations["workflow_dispatch"]["inputs"]["nvidia_browser"]["default"])
        self.assertNotIn("nvidia_browser", declarations["workflow_call"]["inputs"])
        nvidia = jobs["browser-platform-nvidia"]
        self.assertEqual(nvidia["environment"], "nvidia-e2e")
        self.assertIn("github.event_name == 'workflow_dispatch' && inputs.nvidia_browser", nvidia["if"])
        self.assertIn("github.event.repository.default_branch", nvidia["if"])
        self.assertIn("github.event_name == 'workflow_dispatch' && inputs.nvidia_browser", jobs["nvidia-result"]["if"])
        self.assertNotIn("browser-platform-nvidia", jobs["result"]["needs"])

    def test_platform_jobs_wait_for_both_selected_frontend_checks(self):
        jobs = workflow("framework-e2e.yml")["jobs"]
        frontend_guard = (
            "(!inputs.frontend || (needs.frontend.result == 'success' && "
            "needs.frontend-browser.result == 'success'))"
        )
        for name in ("browser-platform", "browser-platform-nvidia", "docker-platform"):
            with self.subTest(job=name):
                self.assertEqual(set(jobs[name]["needs"]), {"frontend", "frontend-browser"})
                self.assertIn(frontend_guard, jobs[name]["if"])

    def test_windows_relay_runtime_applies_to_the_full_collector_matrix(self):
        steps = workflow("framework-e2e.yml")["jobs"]["contracts"]["steps"]
        named = {step["name"]: step for step in steps if "name" in step}
        setup = next(step for step in steps if step.get("id") == "windows-relay-python")
        self.assertEqual(setup["with"], {"python-version": "3.13", "update-environment": False})
        lifecycle = named["Relay lifecycle and exporter regressions on Windows"]
        collector = named["Relay RAG scenarios and official SDK export on Windows"]
        self.assertEqual(collector["if"], lifecycle["if"])
        self.assertEqual(collector["if"], "runner.os == 'Windows' && matrix.sdk != 'lf5'")
        self.assertEqual(collector["env"]["RELAY_PYTHON"], "${{ steps.windows-relay-python.outputs.python-path }}")
        self.assertIn("& $env:RELAY_PYTHON ai-vision/agent-plugins/tests/framework_e2e/suite.py", collector["run"])
        self.assertIn("--sdks nemo-relay", collector["run"])
        standard = named["Fake-model RAG scenarios and official SDK export (runner-local)"]
        self.assertIn("(matrix.sdk == 'lf5' || runner.os == 'Windows') && 'langfuse' || 'langfuse nemo-relay'", standard["run"])
        self.assertTrue(standard["run"].startswith("python "))

    def test_daily_is_linux_and_release_retains_cross_platform_coverage(self):
        ci = workflow("ci.yml")
        manual_skip = "github.event_name == 'workflow_dispatch' && inputs.skip_macos_source_tests == true"
        windows = {
            "frontend", "backend-contracts", "contracts", "js-contracts",
            "portable-contracts", "native-source",
        }
        families = {
            name: workflow(Path(ci["jobs"][name]["uses"]).name)["jobs"]
            for name in ("framework", "diagnostics", "native")
        }
        families["ci"] = {"collector": ci["jobs"]["collector"]}
        for family, jobs in families.items():
            for job, definition in jobs.items():
                matrix = definition.get("strategy", {}).get("matrix")
                if not matrix:
                    continue
                with self.subTest(family=family, job=job):
                    if job == "frontend-browser":
                        self.assertEqual(definition["runs-on"], "ubuntu-24.04")
                        self.assertEqual(matrix, {"shard": [1, 2, 3, 4]})
                        self.assertEqual(definition["strategy"]["max-parallel"], 2)
                        continue
                    if job in {"docker-platform", "docker-database", "owned-database", "owned-platform-quick"}:
                        # Docker runner routing is tested separately from source platform coverage.
                        continue
                    tier = "needs.scope.outputs.tier" if family == "ci" else "inputs.tier"
                    match = re.fullmatch(
                        r"\$\{\{ fromJSON\(" + re.escape(tier) + r" == 'release' && \("
                        + re.escape(manual_skip if family == "ci" else "inputs.skip_macos_source_tests == true") + r" && '([^']+)' \|\| '([^']+)'\)"
                        r" \|\| '([^']+)'\) \}\}",
                        matrix["os"],
                    )
                    self.assertIsNotNone(match, matrix["os"])
                    without_macos, release, default = map(json.loads, match.groups())
                    self.assertEqual(default, ["ubuntu-24.04"])
                    self.assertIn("ubuntu-24.04", release)
                    self.assertEqual(release.count("macos-26"), 1)
                    if job in windows:
                        self.assertIn("windows-2025", release)
                    self.assertEqual(without_macos, [platform for platform in release if platform != "macos-26"])

    def test_collector_smoke_is_linux_only_and_keeps_the_gates_blocking(self):
        ci = workflow("ci.yml")
        collector = ci["jobs"]["collector"]
        self.assertEqual(collector["if"], "needs.scope.outputs.collector == 'true'")
        self.assertEqual(
            collector["timeout-minutes"],
            "${{ matrix.os == 'ubuntu-24.04' && 75 || 20 }}",
        )
        steps = collector["steps"]
        compile_step = next(
            step for step in steps if step.get("name") == "Test and compile the current gateway"
        )
        self.assertIn("go test -mod=vendor ./...", compile_step["run"])
        self.assertIn("go build -mod=vendor", compile_step["run"])
        setup_python = next(
            step for step in steps
            if str(step.get("uses", "")).startswith("actions/setup-python@")
        )
        self.assertEqual(setup_python["if"], "matrix.os == 'ubuntu-24.04'")
        disk_step = steps[steps.index(setup_python) + 1]
        self.assertEqual(
            disk_step["if"],
            "runner.environment == 'github-hosted' && runner.os == 'Linux' "
            "&& runner.arch == 'X64'",
        )
        self.assertEqual(disk_step["working-directory"], ".")
        self.assertEqual(disk_step["run"], "python scripts/ci/prepare_platform_disk.py")
        smoke = next(step for step in steps if step.get("id") == "collector-smoke")
        self.assertEqual(smoke["if"], "matrix.os == 'ubuntu-24.04'")
        self.assertEqual(smoke["working-directory"], ".")
        self.assertIn("python scripts/ci/collector_smoke.py", smoke["run"])
        for option in (
            "--gateway-image",
            "--backend-image",
            "--frontend-image",
            "--runtime-base",
            "--out",
        ):
            self.assertIn(option, smoke["run"])
        self.assertIn("aivision-collector-smoke:", smoke["run"])
        self.assertIn("aivision-collector-smoke-backend:", smoke["run"])
        self.assertIn("aivision-collector-smoke-frontend:", smoke["run"])
        artifact = next(
            step for step in steps if step.get("name") == "Preserve collector smoke evidence"
        )
        self.assertEqual(
            artifact["if"],
            "always() && matrix.os == 'ubuntu-24.04' "
            "&& steps.collector-smoke.outcome != 'skipped'",
        )
        self.assertEqual(
            artifact["with"]["name"],
            "collector-smoke-linux-amd64-${{ github.run_attempt }}",
        )
        self.assertIn(
            "${{ runner.temp }}/collector-smoke-evidence-${{ github.run_attempt }}/*.json",
            artifact["with"]["path"],
        )
        self.assertIn(
            "${{ runner.temp }}/collector-smoke-evidence-${{ github.run_attempt }}/*.log",
            artifact["with"]["path"],
        )
        self.assertEqual(artifact["with"]["if-no-files-found"], "error")
        checkout_index = next(
            i for i, step in enumerate(steps)
            if str(step.get("uses", "")).startswith("actions/checkout@")
        )
        self.assertLess(checkout_index, steps.index(setup_python))
        self.assertLess(steps.index(disk_step), steps.index(compile_step))
        self.assertLess(steps.index(compile_step), steps.index(smoke))
        self.assertLess(steps.index(smoke), steps.index(artifact))
        for gate in ("ci-gate", "integration-gate"):
            self.assertIn("collector", ci["jobs"][gate]["needs"])

    def test_macos_source_skip_is_manual_and_keeps_release_packaging(self):
        flag = "skip_macos_source_tests"
        requested = "${{ github.event_name == 'workflow_dispatch' && inputs.skip_macos_source_tests == true }}"
        ci = workflow("ci.yml")
        release = workflow("release-images.yml")
        for document, trigger in (
            (ci, "workflow_dispatch"), (ci, "workflow_call"), (release, "workflow_dispatch"),
        ):
            spec = triggers(document)[trigger]["inputs"][flag]
            self.assertEqual(spec["type"], "boolean")
            self.assertIs(spec["default"], False)
        self.assertEqual(release["jobs"]["public-source-checks"]["with"][flag], requested)
        for family in ("framework", "diagnostics", "native"):
            caller = ci["jobs"][family]
            child = workflow(Path(caller["uses"]).name)
            spec = triggers(child)["workflow_call"]["inputs"][flag]
            self.assertEqual(spec["type"], "boolean")
            self.assertIs(spec["default"], False)
            self.assertEqual(caller["with"][flag], requested)
            self.assertNotIn(flag, triggers(child)["workflow_dispatch"]["inputs"])
        for name in ("cli", "plugins"):
            self.assertNotIn(flag, release["jobs"][name]["with"])
            self.assertEqual(
                release["jobs"][name]["with"]["formal_release"], "${{ needs.prepare.outputs.tier == 'release' }}",
            )
        self.assertEqual(release["jobs"]["publish-stable"]["environment"], "release")
        native = workflow("native-agent-e2e.yml")["jobs"]
        step = next(step for job in native.values() for step in job.get("steps", [])
                    if "OMIT_MACOS_SOURCE_TESTS" in step.get("env", {}))
        self.assertEqual(step["env"]["OMIT_MACOS_SOURCE_TESTS"], "${{ inputs.skip_macos_source_tests == true }}")
        self.assertIn('if [ "$OMIT_MACOS_SOURCE_TESTS" != true ]; then', step["run"])

    def test_release_macos_source_jobs_share_one_non_canceling_queue(self):
        found = set()
        for filename in ("ci.yml", "framework-e2e.yml", "diagnostics-e2e.yml", "native-agent-e2e.yml"):
            for job, definition in workflow(filename)["jobs"].items():
                platforms = definition.get("strategy", {}).get("matrix", {}).get("os", "")
                if "macos-26" not in platforms:
                    continue
                with self.subTest(workflow=filename, job=job):
                    self.assertEqual(definition["runs-on"], "${{ matrix.os }}")
                    concurrency = definition["concurrency"]
                    self.assertEqual(concurrency["queue"], "max")
                    self.assertIs(concurrency.get("cancel-in-progress", False), False)
                    self.assertIn("matrix.os == 'macos-26' && 'aivision-release-macos-arm64'", concurrency["group"])
                    fallback = f"{Path(filename).stem}-{job}-{{0}}-{{1}}-{{2}}"
                    self.assertIn(
                        f"format('{fallback}', github.run_id, github.run_attempt, strategy.job-index)",
                        concurrency["group"],
                    )
                    found.add(filename)
        self.assertEqual(found, {"ci.yml", "framework-e2e.yml", "diagnostics-e2e.yml", "native-agent-e2e.yml"})

    def test_intel_docker_is_opt_in_and_reuses_strict_selected_gates(self):
        ci = workflow("ci.yml")
        families = {
            "framework": {"docker-database", "docker-platform"},
            "diagnostics": {"owned-database", "owned-platform-quick"},
            "native": {"docker-platform"},
        }
        for family, required in families.items():
            caller = ci["jobs"][family]
            self.assertNotIn("intel_docker", caller["with"])
            called = workflow(Path(caller["uses"]).name)
            declarations = triggers(called)["workflow_call"]["inputs"]
            self.assertEqual(declarations["intel_docker"]["type"], "boolean")
            self.assertIs(declarations["intel_docker"]["default"], False)
            self.assertNotIn("intel_docker", triggers(called)["workflow_dispatch"]["inputs"])
            jobs = called["jobs"]
            for job in required:
                with self.subTest(family=family, job=job):
                    matrix = jobs[job]["strategy"]["matrix"]
                    match = re.fullmatch(
                        r"\$\{\{ fromJSON\(inputs\.intel_docker && '([^']+)'"
                        r"(?: \|\| \(inputs\.tier == 'release' \|\| inputs\.tier == 'daily'\) && '([^']+)')?"
                        r" \|\| '([^']+)'\) \}\}",
                        matrix["os"],
                    )
                    self.assertIsNotNone(match, matrix["os"])
                    intel, linux_extended, linux_default = match.groups()
                    self.assertEqual(json.loads(intel), ["macos-15-intel"])
                    self.assertEqual(json.loads(linux_default), ["ubuntu-24.04"])
                    if job.endswith("-database"):
                        self.assertEqual(json.loads(linux_extended), ["ubuntu-24.04", "ubuntu-24.04-arm"])
                        self.assertEqual(matrix["backend"], ["oceanbase", "seekdb"])
                    else:
                        self.assertIsNone(linux_extended)
            if family == "framework":
                self.assertIn("inputs.platform && !inputs.intel_docker", jobs["browser-platform"]["if"])
            gate = jobs["result"]
            step = gate["steps"][0]
            inputs = {key: definition["default"] for key, definition in declarations.items() if key != "tier"}
            inputs.update(tier="release", intel_docker=True, platform=True)
            if family != "native":
                inputs["database"] = True
            selected = json.loads(render(step["env"]["SELECTED_JSON"], inputs=inputs))
            self.assertEqual({job for job, value in selected.items() if value}, required)
            needs = {job: {"result": "success" if job in required else "skipped"} for job in gate["needs"]}
            result, _ = run_step(step, inputs=inputs, needs=needs)
            self.assertEqual(result.returncode, 0, result.stderr)
            for job in required:
                with self.subTest(family=family, job=job):
                    result, _ = run_step(step, inputs=inputs, needs={**needs, job: {"result": "skipped"}})
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(job, result.stderr)

    def test_intel_docker_wrapper_is_manual_read_only_and_requires_all_suites(self):
        document = workflow("intel-macos-docker.yml")
        self.assertEqual(set(triggers(document)), {"workflow_dispatch"})
        declarations = triggers(document)["workflow_dispatch"]["inputs"]
        self.assertEqual(set(declarations), {"release_manifest"})
        self.assertEqual(declarations["release_manifest"]["type"], "string")
        self.assertIs(declarations["release_manifest"]["required"], True)
        self.assertEqual(document["permissions"], {"contents": "read", "packages": "read"})
        jobs = document["jobs"]
        fixture_step = jobs["inputs"]["steps"][-1]["id"]
        self.assertEqual(jobs["inputs"]["outputs"], {
            "public_platform_images": f"${{{{ steps.{fixture_step}.outputs.public_platform_images }}}}",
        })
        families = {
            "framework": ("framework-e2e.yml", {"database": True}),
            "diagnostics": ("diagnostics-e2e.yml", {"database": True}),
            "native": ("native-agent-e2e.yml", {"units": False, "source": False}),
        }
        self.assertEqual(set(jobs), {"inputs", "result", *families})
        for family, (filename, selectors) in families.items():
            with self.subTest(family=family):
                self.assertEqual(jobs[family]["needs"], "inputs")
                self.assertEqual(jobs[family]["uses"], f"./.github/workflows/{filename}")
                self.assertEqual(jobs[family]["with"], {
                    "tier": "release", "intel_docker": True, "platform": True,
                    "public_platform_images": "${{ needs.inputs.outputs.public_platform_images }}", **selectors,
                })
        for job in jobs.values():
            self.assertNotIn("permissions", job)
            self.assertFalse(job.get("continue-on-error", False))
            self.assertNotIn("secrets", job)
        gate = jobs["result"]
        self.assertEqual(gate["if"], "always()")
        self.assertEqual(set(gate["needs"]), {"inputs", *families})
        good = {job: {"result": "success"} for job in gate["needs"]}
        step = gate["steps"][0]
        result, _ = run_step(step, needs=good)
        self.assertEqual(result.returncode, 0, result.stderr)
        for job in gate["needs"]:
            for status in ("failure", "skipped", "cancelled", None):
                with self.subTest(job=job, status=status):
                    needs = {**good, job: {"result": status}}
                    if status is None:
                        needs.pop(job)
                    result, _ = run_step(step, needs=needs)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(job, result.stderr)

    def test_intel_docker_wrapper_only_projects_fixtures_from_the_checked_out_candidate(self):
        from public_registry import PUBLIC_REPOSITORY, product_image_repositories, source_fixtures
        from product_registry import UPSTREAM_SIGNOZ

        step = workflow("intel-macos-docker.yml")["jobs"]["inputs"]["steps"][-1]
        sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
        images = {role: f"{repo}@sha256:{index:064x}"
                  for index, (role, repo) in enumerate(product_image_repositories().items(), 1)}
        manifest = {
            "source_repository": PUBLIC_REPOSITORY,
            "source_sha": sha,
            "images": images,
            "databases": {"oceanbase": "oceanbase/oceanbase-ce@sha256:" + "a" * 64},
        }
        manifest["data_backend_mirror"] = {
            "mirror_ref": images["signoz-ob"],
            "upstream_ref": UPSTREAM_SIGNOZ + "@" + images["signoz-ob"].split("@")[1],
        }
        expected = source_fixtures(manifest)
        self.assertEqual(expected["signoz"], images["signoz-ob"])

        def run_manifest(raw):
            with tempfile.TemporaryDirectory(prefix="aivision-intel-fixtures-") as directory:
                output = Path(directory) / "output"
                env = dict(os.environ, GITHUB_SHA=sha, GITHUB_OUTPUT=str(output))
                env.update({key: render(value, inputs={"release_manifest": raw})
                            for key, value in step["env"].items()})
                result = subprocess.run(["bash", "-e", "-o", "pipefail", "-c", step["run"]],
                                        cwd=ROOT, env=env, capture_output=True, text=True, timeout=10)
                return result, output.read_text() if output.exists() else ""

        result, output = run_manifest(json.dumps(manifest, indent=2))
        self.assertEqual(result.returncode, 0, result.stderr)
        name, data = output.strip().split("=", 1)
        self.assertEqual(name, "public_platform_images")
        self.assertEqual(json.loads(data), expected)
        for case, invalid in {
            "empty": "",
            "malformed": "{",
            "array": json.dumps([]),
            "missing source SHA": json.dumps({}),
            "bare fixture map": json.dumps(expected),
            "stale SHA": json.dumps({**manifest, "source_sha": "0" * 40}),
            "wrong source repository": json.dumps({**manifest, "source_repository": "example/ai-vision"}),
            "mutable image": json.dumps({**manifest, "images": {**images, "aivision-fe": images["aivision-fe"].split("@")[0] + ":latest"}}),
            "wrong image repository": json.dumps({**manifest, "images": {**images, "aivision-fe": "example.invalid/fixture@sha256:" + "a" * 64}}),
        }.items():
            with self.subTest(case=case):
                result, output = run_manifest(invalid)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(output, "")

    def test_database_architecture_reaches_helpers_and_keeps_release_image_pins(self):
        from release_assets import DATABASES

        for filename, name in (("framework-e2e.yml", "docker-database"),
                               ("diagnostics-e2e.yml", "owned-database")):
            with self.subTest(workflow=filename):
                jobs = workflow(filename)["jobs"]
                job = jobs[name]
                self.assertFalse(job.get("continue-on-error", False))
                self.assertIn(name, jobs["result"]["needs"])
                # A persistent x64 integration override must never steal the ARM job.
                self.assertTrue(job["runs-on"].startswith("${{ matrix.os == 'ubuntu-24.04' && "))
                self.assertEqual(job["env"]["DATABASE_PLATFORM"],
                    "${{ matrix.os == 'ubuntu-24.04-arm' && 'linux/arm64' || 'linux/amd64' }}")
                steps = [step for step in job["steps"] if "docker_database.py" in step.get("run", "")]
                self.assertEqual(len(steps), 1)
                self.assertIn('--platform "$DATABASE_PLATFORM"', steps[0]["run"])
                self.assertFalse(steps[0].get("continue-on-error", False))
                env = job["env"]
                images = json.loads(env["AIVISION_E2E_DB_IMAGES_JSON"]) if name == "docker-database" else {
                    "oceanbase": env["OCEANBASE_IMAGE"], "seekdb": env["SEEKDB_IMAGE"]}
                self.assertEqual(images, DATABASES)


class ArtifactContractTests(unittest.TestCase):
    def test_reusable_evidence_names_are_separate_for_each_attempt(self):
        names = {attempt: set() for attempt in (1, 2)}
        for filename in ("framework-e2e.yml", "diagnostics-e2e.yml", "native-agent-e2e.yml", "seekdb-deploy-smoke.yml"):
            for job_name, job in workflow(filename)["jobs"].items():
                for step in job.get("steps", []):
                    if not step.get("uses", "").startswith("actions/upload-artifact@"):
                        continue
                    name = step["with"]["name"]
                    if filename == "framework-e2e.yml" and job_name == "frontend":
                        # Static source bundle reuse allows a failed browser
                        # retry. Runtime/semantic evidence still stays scoped
                        # to its exact workflow attempt below.
                        self.assertEqual(name, "frontend-fixture-${{ github.run_id }}-${{ github.sha }}")
                        self.assertEqual(step["with"]["path"], "ai-vision/dist/")
                        self.assertIs(step["with"]["overwrite"], True)
                        continue
                    self.assertIn("${{ github.run_attempt }}", name, filename)
                    for attempt, attempt_names in names.items():
                        attempt_names.add(name.replace("${{ github.run_attempt }}", str(attempt)))
        self.assertTrue(names[1])
        self.assertTrue(names[1].isdisjoint(names[2]))

    def test_actual_weaver_command_consumes_only_current_attempt_artifacts(self):
        jobs = workflow("native-agent-e2e.yml")["jobs"]
        uploader = next(step["with"] for step in jobs["native-source"]["steps"]
                        if step.get("uses", "").startswith("actions/upload-artifact@"))
        upload = uploader["name"]
        download = next(step["with"]["pattern"] for step in jobs["native-semantics"]["steps"]
                        if step.get("uses", "").startswith("actions/download-artifact@"))
        step = next(step for step in jobs["native-semantics"]["steps"]
                    if "weaver_gate.py" in step.get("run", ""))
        for tier, skip_macos in (("pr", False), ("daily", False), ("release", False), ("release", True)):
            platforms = ["ubuntu-24.04"]
            if tier == "release":
                if not skip_macos:
                    platforms.append("macos-26")
                platforms.append("windows-2025")
            for attempt in (1, 2):
                with self.subTest(tier=tier, skip_macos=skip_macos, attempt=attempt), tempfile.TemporaryDirectory() as directory:
                    root = Path(directory)
                    log = root / "commands.jsonl"
                    expected = [upload.replace("${{ matrix.os }}", platform).replace("${{ github.run_attempt }}", str(attempt))
                                for platform in platforms]
                    # Multiple upload paths retain their shared ancestor. The
                    # Hermes reports are siblings of native-source, as in the
                    # actual hosted artifact; summary.json is not at its root.
                    source = root / "upload-source"
                    for relative in ("native-source/summary.json", "native-source/example/evidence.json",
                                     "hermes-turn-numbering/report.json", "hermes-compression/report.json"):
                        path = source / relative
                        path.parent.mkdir(parents=True, exist_ok=True)
                        path.write_text("{}")
                    selected = [path for expression in uploader["path"].splitlines()
                                for path in source.glob(expression.removeprefix("${{ runner.temp }}/")) if path.is_file()]
                    ancestor = Path(os.path.commonpath([path.parent for path in selected]))
                    for name in expected:
                        for path in selected:
                            downloaded = root / "native-source-artifacts" / name / path.relative_to(ancestor)
                            downloaded.parent.mkdir(parents=True, exist_ok=True)
                            downloaded.write_bytes(path.read_bytes())
                    # Execute the workflow's shell argument construction, while
                    # replacing heavyweight build/test commands with argv capture.
                    for executable in ("python", "make"):
                        fake = root / executable
                        fake.write_text(
                            f"#!{sys.executable}\nimport json, os, sys\nfrom pathlib import Path\n"
                            "with open(os.environ['COMMAND_LOG'], 'a') as log:\n"
                            "    log.write(json.dumps(sys.argv[1:]) + '\\n')\n"
                            "if sys.argv[1].endswith('weaver_gate.py'):\n"
                            "    for index, value in enumerate(sys.argv):\n"
                            "        if value == '--input-dir':\n"
                            "            json.loads((Path(sys.argv[index + 1]) / 'summary.json').read_text())\n"
                        )
                        fake.chmod(0o700)
                    command = step["run"].replace("${{ runner.temp }}", directory).replace("${{ github.run_attempt }}", str(attempt))
                    result = subprocess.run(
                        ["bash", "-e", "-o", "pipefail", "-c", command],
                        env=dict(os.environ, PATH=directory + os.pathsep + os.environ["PATH"], TEST_TIER=tier,
                                 OMIT_MACOS_SOURCE_TESTS=json.dumps(skip_macos), COMMAND_LOG=str(log),
                                 GITHUB_STEP_SUMMARY=str(root / "step-summary.md")),
                        cwd=ROOT, capture_output=True, text=True, check=False, timeout=10,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    commands = [json.loads(line) for line in log.read_text().splitlines()]
                    weaver = next(args for args in commands if args[0].endswith("weaver_gate.py"))
                    directories = [Path(weaver[index + 1]) for index, value in enumerate(weaver) if value == "--input-dir"]
                    self.assertEqual([path.parent.name for path in directories], expected)
                    self.assertEqual((root / "step-summary.md").exists(), skip_macos)
                    if skip_macos:
                        self.assertIn("macOS native source receipt omitted", (root / "step-summary.md").read_text())
                    self.assertTrue(all((path / "summary.json").is_file() for path in directories))
                    pattern = download.replace("${{ github.run_attempt }}", str(attempt))
                    previous = download.replace("${{ github.run_attempt }}", str(3 - attempt))
                    self.assertTrue(all(fnmatch.fnmatch(name, pattern) for name in expected))
                    self.assertFalse(any(fnmatch.fnmatch(name, previous) for name in expected))


@unittest.skipUnless(os.name == 'posix', 'Executes the Linux/macOS build shell with a POSIX Docker fixture')
class OwnedBuilderContractTests(unittest.TestCase):
    def execute_build(self, *, fail_build='', cleanup_failure=False, create_failure=False, macos=False):
        steps = workflow('diagnostics-e2e.yml')['jobs']['owned-platform-quick']['steps']
        step = next(step for step in steps
                    if step.get('name') == 'Build owned Codex and deployment CLI images')
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state_path, calls_path = root / 'docker-state.json', root / 'docker-calls.jsonl'
            calls_path.touch()
            state_path.write_text(json.dumps({'selected': 'user-selected',
                'builders': {'user-selected': 'existing-user-cache'},
                'images': {'user-image': 'existing-user-image'},
                'containers': {'user-container': 'user-image'}, 'volumes': ['user-volume'],
                'buildx_installed': not macos}))
            (root / 'python').symlink_to(sys.executable)
            docker = root / 'docker'
            docker.write_text('#!' + sys.executable + '\n' + '''
import json, os, pathlib, sys
state_path, calls_path = pathlib.Path(os.environ['DOCKER_STATE']), pathlib.Path(os.environ['DOCKER_CALLS'])
args = sys.argv[1:]
with calls_path.open('a') as output:
    output.write(json.dumps(args) + '\\n')
state = json.loads(state_path.read_text())
def save(): state_path.write_text(json.dumps(state))
if args[0] == 'buildx' and not state['buildx_installed']: raise SystemExit(127)
if args[:2] == ['buildx', 'version']:
    print('buildx fixture')
elif args[:2] == ['buildx', 'ls']:
    assert args[2:] == ['--format', '{{.Name}}']
    print(*state['builders'], sep=chr(10))
elif args[:2] == ['container', 'ls']:
    assert args[2:] == ['--all', '--format', '{{.Names}}']
    print(*state['containers'], sep=chr(10))
elif args[:2] == ['volume', 'ls']:
    assert args[2:] == ['--format', '{{.Name}}']
    print(*state['volumes'], sep=chr(10))
elif args[:2] == ['buildx', 'create']:
    name = args[args.index('--name') + 1]
    assert '--node' not in args and '--append' not in args
    assert name not in state['builders']
    if os.environ['CREATE_FAILURE'] == '1':
        # Simulate another job claiming the name after the read-only precheck.
        state['builders'][name] = 'concurrent-user-cache'
        save()
        raise SystemExit(29)
    state['builders'][name] = 'owned-cache'
    if '--use' in args: state['selected'] = name
    save()
elif args[:2] == ['buildx', 'build']:
    builder = args[args.index('--builder') + 1]
    assert state['builders'][builder] == 'owned-cache'
    image = args[args.index('-t') + 1]
    container = 'buildx_buildkit_' + builder + '0'
    volume = container + '_state'
    state['containers'][container] = 'owned-builder-container'
    if volume not in state['volumes']:
        state['volumes'].append(volume)
    save()
    if os.environ['FAIL_BUILD'] and os.environ['FAIL_BUILD'] in image: raise SystemExit(23)
    if '--load' in args:
        state['images'][image] = 'loaded-' + image
    save()
elif args[:2] == ['buildx', 'rm']:
    name = args[-1]
    assert name != 'user-selected' and state['builders'][name] == 'owned-cache'
    if os.environ['CLEANUP_FAILURE'] == '1': raise SystemExit(17)
    del state['builders'][name]
    container = 'buildx_buildkit_' + name + '0'
    del state['containers'][container]
    state['volumes'].remove(container + '_state')
    save()
elif args[0] == 'create':
    assert args[-1] in state['images']
    state['containers']['owned-export-container'] = args[-1]
    save()
    print('owned-export-container')
elif args[0] == 'cp':
    assert args[1].split(':')[0] in state['containers']
    pathlib.Path(args[2]).write_bytes(b'production-hook')
elif args[0] == 'rm':
    assert args[-1] == 'owned-export-container'
    del state['containers'][args[-1]]
    save()
elif args[:2] == ['image', 'inspect']:
    assert all(image in state['images'] for image in args[2:])
    assert state['builders'] == {'user-selected': 'existing-user-cache'}
else:
    raise SystemExit(97)
''')
            docker.chmod(0o700)
            command = step['run'].replace('${{ runner.temp }}', directory)
            if macos:
                # Execute the real macOS package-install argv, then require its
                # plugin to be available to the actual build-step shell.
                install = next(step for step in steps if step.get('name') == 'Start local Docker on macOS Intel')
                brew_line = next(line.strip() for line in install['run'].splitlines()
                                 if line.strip().startswith('brew install '))
                brew = root / 'brew'
                brew.write_text('#!' + sys.executable + '\n' + '''
import json, os, pathlib, sys
path = pathlib.Path(os.environ['DOCKER_STATE'])
state = json.loads(path.read_text())
if 'docker-buildx' in sys.argv[2:]: state['buildx_installed'] = True
path.write_text(json.dumps(state))
''')
                brew.chmod(0o700)
                command = brew_line + '\n' + command
            completed = subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', command],
                cwd=ROOT, env=dict(os.environ, PATH=str(root) + os.pathsep + os.environ['PATH'],
                    GITHUB_RUN_ID='123', GITHUB_RUN_ATTEMPT='2', DOCKER_STATE=str(state_path),
                    DOCKER_CALLS=str(calls_path), FAIL_BUILD=fail_build,
                    CLEANUP_FAILURE='1' if cleanup_failure else '0', CREATE_FAILURE='1' if create_failure else '0'),
                capture_output=True, text=True, timeout=10)
            return completed, [json.loads(line) for line in calls_path.read_text().splitlines()], json.loads(state_path.read_text())

    def test_success_removes_only_owned_cache_and_preserves_loaded_images_and_selection(self):
        completed, calls, state = self.execute_build()
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(calls[0], ['buildx', 'version'])
        self.assertEqual(state['selected'], 'user-selected')
        self.assertEqual(state['builders'], {'user-selected': 'existing-user-cache'})
        self.assertEqual(state['images']['user-image'], 'existing-user-image')
        self.assertEqual(set(state['images']), {'user-image', 'aivision-diagnostics-codex:ci',
                                               'aivision-diagnostics-docker-cli:local'})
        self.assertEqual(state['containers'], {'user-container': 'user-image'})
        self.assertEqual(state['volumes'], ['user-volume'])
        create = next(args for args in calls if args[:2] == ['buildx', 'create'])
        name = create[create.index('--name') + 1]
        self.assertTrue(name.startswith('aiv-diagnostics-123-2-'))
        self.assertEqual(create[create.index('--driver') + 1], 'docker-container')
        self.assertIn('--allow-insecure-entitlement network.host', create)
        self.assertIn('network=host', create)
        builds = [args for args in calls if args[:2] == ['buildx', 'build']]
        self.assertEqual(len(builds), 2)
        for args in builds:
            self.assertEqual(args[args.index('--builder') + 1], name)
            self.assertIn('--load', args)
        self.assertIn('--network=host', builds[0])
        self.assertEqual(builds[0][builds[0].index('--allow') + 1], 'network.host')
        removal = next(index for index, args in enumerate(calls) if args[:2] == ['buildx', 'rm'])
        inspection = next(index for index, args in enumerate(calls) if args[:2] == ['image', 'inspect'])
        self.assertLess(removal, inspection)
        self.assertFalse(any('--use' in args or 'prune' in args or args[:2] == ['buildx', 'use'] for args in calls))

    def test_build_failure_still_removes_owned_builder_and_preserves_original_exit(self):
        for image in ('codex', 'docker-cli'):
            with self.subTest(image=image):
                completed, calls, state = self.execute_build(fail_build=image)
                self.assertEqual(completed.returncode, 23, completed.stderr)
                self.assertTrue(any(args[:2] == ['buildx', 'rm'] for args in calls))
                self.assertEqual(state['builders'], {'user-selected': 'existing-user-cache'})
                self.assertEqual(state['selected'], 'user-selected')

    def test_cleanup_failure_blocks_success_without_masking_an_earlier_build_failure(self):
        for fail_build, expected in (('', 1), ('codex', 23)):
            with self.subTest(fail_build=fail_build):
                completed, calls, state = self.execute_build(fail_build=fail_build, cleanup_failure=True)
                self.assertEqual(completed.returncode, expected, completed.stderr)
                self.assertIn('Could not remove job-owned Buildx resources', completed.stderr)
                self.assertEqual(state['selected'], 'user-selected')
                self.assertFalse(any(args[:2] == ['image', 'inspect'] for args in calls))

    def test_failed_create_never_removes_or_changes_an_existing_builder(self):
        completed, calls, state = self.execute_build(create_failure=True)
        self.assertEqual(completed.returncode, 29, completed.stderr)
        self.assertFalse(any(args[0] == 'rm' or args[1:2] == ['rm'] for args in calls))
        create = next(args for args in calls if args[:2] == ['buildx', 'create'])
        name = create[create.index('--name') + 1]
        self.assertEqual(state['builders'], {
            'user-selected': 'existing-user-cache', name: 'concurrent-user-cache',
        })
        self.assertEqual(state['selected'], 'user-selected')
        self.assertEqual(state['containers'], {'user-container': 'user-image'})
        self.assertEqual(state['volumes'], ['user-volume'])

    def test_macos_installs_the_plugin_before_running_the_owned_builder_shell(self):
        completed, calls, state = self.execute_build(macos=True)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertTrue(state['buildx_installed'])
        self.assertEqual(state['selected'], 'user-selected')


if __name__ == "__main__":
    unittest.main()
