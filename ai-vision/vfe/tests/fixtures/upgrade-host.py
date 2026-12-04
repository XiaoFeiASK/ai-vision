"""Run the browser's copied Bash block on an isolated host with recording tools."""

import base64
import copy
import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile


DB_ID = "sha256:" + "b" * 64
EXT_DB = {
    "DB_ENGINE": "aivision_backend.db_backends.mysql_connector_oceanbase", "DB_NAME": "aivision",
    "DB_HOST": "db.example", "DB_PORT": "2881", "DB_USER": "root@aivision", "DB_PASSWORD": "synthetic:$cash$$token",
}
APP_DRIFT = {
    "managed-target-host": ("DB_HOST", "changed.example"),
    "managed-target-password": ("DB_PASSWORD", "changed-secret"),
    "managed-target-name": ("DB_NAME", "other_db"),
    "seekdb-target-host": ("DB_HOST", "changed.example"),
    "external-target-host": ("DB_HOST", "changed.example"),
    "external-target-password": ("DB_PASSWORD", "changed-secret"),
    "external-target-name": ("DB_NAME", "other_db"),
}


STORE_PROVIDER = "SIGNOZ_TELEMETRYSTORE_PROVIDER"
STORE_DSN = "SIGNOZ_TELEMETRYSTORE_OCEANBASE_DSN"
STORE_PREFIX = "SIGNOZ_TELEMETRYSTORE_OCEANBASE_TABLE__PREFIX"
KUBE_PASSWORD = "fake-private-tenant-password"
KUBE_DSN = "root@aivision:" + KUBE_PASSWORD + "@tcp(oceanbase:2881)/signoz?charset=utf8mb4"
KUBE_PRIVATE_ENV = "unrelated-fixture-value=with\nmultiple-lines"
KUBE_DB_DRIFT = {
    "kube-db-engine": ("DB_ENGINE", "django.db.backends.postgresql"),
    "kube-db-name": ("DB_NAME", "restored_app"),
    "kube-db-host": ("DB_HOST", "other.example"),
    "kube-db-port": ("DB_PORT", "3306"),
    "kube-db-user": ("DB_USER", "other_tenant"),
}
LIVE_POD_ERRORS = {
    "kube-live-claim":"whole writable signoz-metastore PVC",
    "kube-live-subpath":"whole writable signoz-metastore PVC",
    "kube-live-second-claim":"whole writable signoz-metastore PVC",
    "kube-live-rollout":"completed SigNoz rollout",
    "kube-live-pod-uid":"completed SigNoz rollout",
    "kube-live-rs-uid":"completed SigNoz rollout",
    "kube-live-terminating":"completed SigNoz rollout",
    "kube-live-unready":"completed SigNoz rollout",
    "kube-live-empty":"completed SigNoz rollout",
    "kube-live-service-selector":"completed SigNoz rollout",
    "kube-live-denied":"cannot read",
    "kube-live-dsn":"custom Kubernetes SigNoz configuration",
    "kube-live-second-dsn":"custom Kubernetes SigNoz configuration",
    "kube-live-command":"custom Kubernetes SigNoz configuration",
    "kube-live-args":"custom Kubernetes SigNoz configuration",
    "kube-live-storage":"custom Kubernetes SigNoz configuration",
    "kube-live-source":"custom Kubernetes SigNoz configuration",
    "kube-live-executable-mount":"custom Kubernetes SigNoz configuration",
    "kube-live-image":"verify the running Kubernetes SigNoz image against its original release",
    "kube-runtime-second-dsn":"running SigNoz trace-store connection differs",
    "kube-runtime-storage":"running SigNoz trace-store connection differs",
    "kube-runtime-denied":"cannot verify the running SigNoz trace-store connection",
    "kube-runtime-no-reader":"cannot verify the running SigNoz trace-store connection",
    "kube-runtime-truncated":"cannot verify the running SigNoz trace-store connection",
    "kube-runtime-restarted":"cannot verify the running SigNoz trace-store connection",
    "kube-cri-dsn":"running SigNoz trace-store connection differs",
    "kube-cri-id":"cannot verify the running SigNoz trace-store connection",
    "kube-cri-uid":"cannot verify the running SigNoz trace-store connection",
    "kube-cri-command":"cannot verify the running SigNoz trace-store connection",
    "kube-cri-wrong-node":"cannot verify the running SigNoz trace-store connection",
}
OTHER_STORE = "reader:fixture-only-secret@tcp(other.example:2881)/signoz"
APP_IMAGE = "registry.example/aivision-be@sha256:" + "a" * 64
STORE_IMAGE = "registry.example/signoz-ob@sha256:" + "a" * 64
DIAG_IMAGE = "registry.example/agentlens@sha256:" + "a" * 64
DIAG_ENTRY = ["/app/agentlens-entrypoint"]

COMPONENT_ROLES = {"fe":"frontend", "be":"backend", "agentlens":"diagnosis", "antcollector-gw":"ingest-gateway",
                   "signoz-ob":"data-backend", "oceanbase":"database"}
CONTAINER_NAMES = {"frontend":"aivision-fe", "backend":"aivision-be", "diagnosis":"agentlens",
                   "ingest-gateway":"antcollector-gw", "data-backend":"signoz-ob", "database":"oceanbase"}
CONTAINER_VARS = {"fe":"FE_CONTAINER", "be":"BE_CONTAINER", "agentlens":"AGENTLENS_CONTAINER",
                  "antcollector-gw":"GATEWAY_CONTAINER", "signoz-ob":"SIGNOZ_CONTAINER", "oceanbase":"OB_CONTAINER"}
PORTS = {"frontend":[(5174,5174)], "backend":[(8001,8001)], "diagnosis":[(8081,8081)],
         "ingest-gateway":[(4317,4317),(4318,4318),(13133,13133)], "data-backend":[(18091,8080)],
         "database":[(2881,2881)]}
CONNECTIVITY_ERRORS = {"blueprint-backend-network":"target backend network differs from the running container",
                       "blueprint-frontend-port":"target frontend published ports differ from the running container",
                       "gateway-live-bind":"target ingest-gateway published ports differ from the running container",
                       "database-extra-network":"target database network differs from the running container"}


def live_container_name(role, scenario):
    if role == "backend":
        if scenario == "blueprint-name-retained":
            return "retained-backend"
        if scenario == "blueprint-name-fallback":
            return "original-be"
    return CONTAINER_NAMES[role]


def diagnosis_environment(scenario, target=False):
    user = "root" if scenario.startswith("seekdb-") else "root%40aivision"
    host, password = ("db.example", EXT_DB["DB_PASSWORD"]) if scenario.startswith("external") else ("oceanbase", "current")
    base = f"mysql+pymysql://{user}:{password}@{host}:2881/"
    business = "other_schema" if target and scenario == "blueprint-diagnosis-schema" else "agentlens"
    traces = "retained_traces" if not target and scenario == "diagnosis-live-traces" else "signoz"
    return {key: base + schema + "?charset=utf8mb4"
            for key, schema in (("AGENTLENS_OB_URL", business), ("SIGNOZ_OB_URL", traces))}


def diagnosis_blueprint(scenario):
    return {"name":"agentlens", "image":"${AGENTLENS_IMAGE}",
            "env":{key: value.replace(EXT_DB["DB_PASSWORD"], "${OB_TENANT_PASSWORD}")
                   for key, value in diagnosis_environment(scenario, target=True).items()}}

def application_environment(scenario, target=False):
    values = dict(EXT_DB)
    if not scenario.startswith("external"):
        values.update(DB_HOST="oceanbase", DB_PASSWORD="current",
                      DB_USER="root" if scenario.startswith("seekdb-") else "root@aivision")
    if target and scenario in APP_DRIFT:
        key, value = APP_DRIFT[scenario]
        values[key] = value
    return values


def telemetry_environment(scenario, target=False):
    user = "root" if scenario.startswith("seekdb-") else "root@aivision"
    host, password = ("db.example", EXT_DB["DB_PASSWORD"]) if scenario.startswith("external") else ("oceanbase", "current")
    env = {STORE_PROVIDER: "oceanbase", STORE_DSN: f"{user}:{password}@tcp({host}:2881)/signoz?charset=utf8mb4"}
    if target and scenario.endswith("telemetry-dsn"):
        env[STORE_DSN] = OTHER_STORE
    if target and scenario == "blueprint-telemetry-alias-drift":
        env["STORAGE"] = "clickhouse"
    if target and scenario == "blueprint-telemetry-prefix-drift":
        env[STORE_PREFIX] = "newstore"
    if not target and scenario == "telemetry-alias-healthy":
        env["STORAGE"] = env.pop(STORE_PROVIDER)
        env["SIGNOZ_telemetrystore_oceanbase_dsn"] = env.pop(STORE_DSN)
    return env

def signoz_blueprint(mount):
    return {"name":"signoz-ob", "mounts":[mount], "image":"${SIGNOZ_IMAGE}",
            "env":{STORE_PROVIDER:"oceanbase", STORE_DSN:"${OCEANBASE_DSN}"}}


def database_pin(scenario):
    image = "seekdb" if scenario.startswith("seekdb-") else "oceanbase-ce"
    return "oceanbase/" + image + "@sha256:" + "d" * 64


def db_storage(scenario, ns):
    if scenario.startswith("seekdb-"):
        return [("aivforge-seekdb-data-" + ns, "/var/lib/seekdb")]
    name = "retained-private-data" if scenario == "blueprint-retained-volume" else "aivforge-ob-data-" + ns
    return [(name, "/root/ob"), ("aivforge-ob-config-" + ns, "/root/.obd/cluster")]


def exercise_frozen_inputs(root, args):
    # Change the original input files when status returns to the confirmation
    # prompt, then again after gauge. Both lifecycle commands must see the
    # initial inputs, including when the selected path is a retained snapshot.
    source = Path(os.environ["TEST_SOURCE"])
    state = root / "work" / os.environ["TEST_NS"] / "state"
    kit = root / "release"
    saved = state / "vars.json"
    checked, initial = root / "checked-blueprint", root / "checked-vars"
    if args[0] == "status" and not checked.exists():
        checked.write_bytes(source.read_bytes())
        initial.write_bytes(saved.read_bytes())
        source.chmod(0o600)
        source.write_text("changed after preflight: [\n")
        saved.write_text('{"AIV_FIXTURE_CHANGE":"after confirmation"}')
        (kit / "upgrade.vars.yaml").write_text("different settings\n")
        (kit / "upgrade-pins.args").write_text("different settings\n")
        (kit / "aiv").write_text("#!/bin/sh\nexit 88\n")
    if args[0] not in ("gauge", "cast"):
        return
    assert "--reset-vars" in args
    bp = Path(args[args.index("--file") + 1])
    config = Path(args[args.index("--vars-file") + 1])
    assert bp != source and bp.read_bytes() == checked.read_bytes()
    assert json.loads(config.read_text()) == json.loads(initial.read_text())
    assert sum(pin.startswith("FE_IMAGE=registry.example/") for pin in args) == 1
    assert Path.cwd() == root and config.parent.stat().st_mode & 0o777 == 0o700
    assert bp.stat().st_mode & 0o777 == 0o400
    if os.environ.get("TEST_RELEASE_AIV"):
        # Re-render the exact --file/--workdir/vars supplied to the recorded
        # lifecycle operations with the released executable after each edit.
        with tempfile.TemporaryDirectory() as directory:
            flags = args[1:].copy()
            flags[flags.index("--target")+1] = "compose"
            subprocess.run([os.environ["TEST_RELEASE_AIV"], "generate", *flags, "--output", directory], check=True, capture_output=True)
            model = subprocess.check_output([os.environ["TEST_RELEASE_COMPOSE"], "compose", "--file",
                    str(Path(directory)/"compose.yaml"), "--profile", "*", "config", "--format", "json"])
            mounts = json.loads(model)["services"]["data-backend"]["volumes"]
            assert any(m["target"] == "/var/lib/signoz" and m["source"] == str(root/"meta") for m in mounts)
    if args[0] == "gauge":
        if os.environ.get("TEST_FAIL_GAUGE"):
            sys.exit(47)
        source.write_text("changed between gauge and cast: [\n")
        saved.write_text('{"AIV_FIXTURE_CHANGE":"after gauge"}')
    else:
        meta = state / "meta.json"
        identity = json.loads(meta.read_text())
        identity["blueprint"] = str(bp)
        meta.write_text(json.dumps(identity))


def kube_signoz_container(scenario, mounts):
    image = STORE_IMAGE
    if scenario in ("kube-image-history-healthy", "kube-image-unrecorded"):
        image = image.replace("a" * 64, "b" * 64)
    return {"name":"signoz-ob", "image":image, "volumeMounts":mounts,
            "env":[{"name":STORE_PROVIDER,"value":"oceanbase"}],
            "envFrom":[{"secretRef":{"name":"aivision-signoz"}}]}


def kube_process(scenario, pod, root):
    stale = scenario == "kube-cri-dsn" or (scenario == "kube-runtime-second-dsn" and pod == "signoz-1")
    env = {STORE_PROVIDER:"oceanbase", STORE_DSN:OTHER_STORE if stale else KUBE_DSN,
           "SYNTHETIC_UNRELATED_ENV":root.name+KUBE_PRIVATE_ENV}
    if scenario == "kube-runtime-storage":
        env["STORAGE"] = "clickhouse"
    return [k+"="+v for k,v in env.items()]


def signoz_replicas(scenario, namespace):
    count = 2 if scenario in ("kube-live-multiple", "kube-live-second-claim", "kube-live-second-dsn", "kube-runtime-second-dsn") else 1
    status = {"observedGeneration":3, "replicas":count, "updatedReplicas":count,
              "readyReplicas":count, "availableReplicas":count}
    if scenario == "kube-live-rollout":
        status["updatedReplicas"] = 0
    selector = {"app":"signoz-ob"}
    deployment = {"metadata":{"name":"signoz-ob", "namespace":namespace, "uid":"deployment-uid", "generation":3},
                  "spec":{"replicas":count, "selector":{"matchLabels":selector}}, "status":status}
    parent = {"controller":True, "apiVersion":"apps/v1", "kind":"Deployment", "name":"signoz-ob",
              "uid":"replaced-deployment" if scenario == "kube-live-rs-uid" else "deployment-uid"}
    rs = {"metadata":{"name":"signoz-rs", "namespace":namespace, "uid":"rs-uid", "ownerReferences":[parent]}}
    owner = {"controller":True, "apiVersion":"apps/v1", "kind":"ReplicaSet", "name":"signoz-rs",
             "uid":"replaced-rs" if scenario == "kube-live-pod-uid" else "rs-uid"}
    pods = []
    for idx in range(count):
        claim = "restored-metastore" if scenario in ("kube-live-claim", "kube-live-rollout") or (
            scenario == "kube-live-second-claim" and idx == 1) else "signoz-metastore"
        mount = {"name":"pod-local-volume", "mountPath":"/var/lib/signoz"}
        if scenario == "kube-live-subpath":
            mount["subPath"] = "restored"
        container = kube_signoz_container(scenario, [mount])
        volumes = [{"name":"pod-local-volume","persistentVolumeClaim":{"claimName":claim}}]
        if scenario == "kube-live-dsn":
            container["env"].append({"name":STORE_DSN, "value":OTHER_STORE})
        if scenario == "kube-live-second-dsn" and idx == 1:
            container["env"].append({"name":"SIGNOZ_telemetrystore::oceanbase::dsn", "value":OTHER_STORE})
        if scenario == "kube-live-command":
            container["command"] = ["/app/custom-signoz"]
        if scenario == "kube-live-args":
            container["args"] = ["server", "--config=/retained/config.yaml"]
        if scenario == "kube-live-storage":
            container["env"].append({"name":"STORAGE", "value":"clickhouse"})
        if scenario == "kube-live-source":
            container["envFrom"] = [{"secretRef":{"name":"retained-signoz"}}]
        if scenario == "kube-live-image":
            container["image"] = STORE_IMAGE.replace("a" * 64, "c" * 64)
        if scenario in ("kube-live-executable-mount", "kube-live-multiple"):
            path = "/app" if scenario == "kube-live-executable-mount" else "/scratch"
            volumes.append({"name":"extra","emptyDir":{}})
            container["volumeMounts"].append({"name":"extra","mountPath":path})
        if scenario == "kube-live-multiple":
            container["env"].append({"name":"INJECTED_LOG_LABEL", "value":"retained"})
        ready = scenario != "kube-live-unready"
        name = "signoz-" + str(idx)
        pod = {"metadata":{"name":name, "namespace":namespace, "uid":name, "labels":selector, "ownerReferences":[owner]},
               "spec":{"nodeName":"worker-a", "containers":[container], "volumes":volumes},
               "status":{"phase":"Running","conditions":[{"type":"Ready","status":"True" if ready else "False"}],
                         "containerStatuses":[{"name":"signoz-ob","ready":ready,"containerID":"containerd://"+hashlib.sha256(name.encode()).hexdigest()}]}}
        if scenario == "kube-live-terminating":
            pod["metadata"]["deletionTimestamp"] = "2026-12-03T06:00:00Z"
        pods.append(pod)
    if scenario == "kube-live-multiple":
        historical = copy.deepcopy(pods[0])
        historical["metadata"].update(name="historical", uid="historical")
        historical["status"]["phase"] = "Succeeded"
        historical["spec"]["volumes"][0]["persistentVolumeClaim"]["claimName"] = "old-claim"
        pods.append(historical)
    return deployment, rs, [] if scenario == "kube-live-empty" else pods


def recording_tool():
    name = Path(sys.argv[0]).name
    args = sys.argv[1:]
    root = Path(os.environ["TEST_HOST"])
    scenario = os.environ["TEST_CASE"]
    with (root / "calls").open("a") as log:
        print(json.dumps([name, args]), file=log)
    if name == "docker" and os.environ["TEST_MODE"] == "kubernetes":
        assert scenario in ("kube-cri-kind","kube-runtime-no-reader") and args[:6] == ["exec","-i","worker-a","bash","-p","-c"]
        assert args[7:] == ["aiv-signoz-probe",hashlib.sha256(b"signoz-0").hexdigest(),
                            "signoz-0","signoz-0",os.environ["TEST_NS"],"0"]
        # Execute the same comparison inside the simulated node using only
        # the isolated CRI fixture. Only the comparison result may leave it.
        checked = subprocess.run(args[3:], input=sys.stdin.buffer.read(), capture_output=True)
        for private in (KUBE_DSN, OTHER_STORE, KUBE_PRIVATE_ENV.split("=")[0]):
            if private.encode() in checked.stdout + checked.stderr:
                (root/"kind-private-output").touch()
                sys.exit(1)
        sys.stdout.buffer.write(checked.stdout)
        sys.stderr.buffer.write(checked.stderr)
        sys.exit(checked.returncode)
    if name in ("crictl", "sudo"):
        ns = os.environ["TEST_NS"]
        _, _, pods = signoz_replicas(scenario, ns)
        ref = args[-1]
        active = [pod for pod in pods if pod["status"]["phase"] == "Running" and
                  pod["status"]["containerStatuses"][0]["containerID"] == "containerd://"+ref]
        assert len(active) == 1
        pod = active[0]["metadata"]
        command = ["inspect","--output","json",ref]
        if name == "sudo":
            assert scenario == "kube-cri-sudo" and args == ["-n","crictl",*command]
            os.execv(str(root/"bin/crictl"), ["crictl",*command])
        assert args == command
        if scenario.startswith("kube-runtime-"):
            print(KUBE_PRIVATE_ENV, file=sys.stderr)
            sys.exit(1)
        labels = {"io.kubernetes.container.name":"signoz-ob", "io.kubernetes.pod.name":pod["name"],
                  "io.kubernetes.pod.namespace":ns, "io.kubernetes.pod.uid":pod["uid"]}
        if scenario == "kube-cri-uid":
            labels["io.kubernetes.pod.uid"] = "replaced-pod"
        status = {"id":"b"*64 if scenario == "kube-cri-id" else ref, "state":"CONTAINER_RUNNING",
                  "metadata":{"name":"signoz-ob"}, "labels":labels}
        process = {"args":["/app/signoz", "server"], "env":kube_process(scenario, pod["name"], root)}
        if scenario == "kube-cri-command":
            process["args"].append("--config=/retained/config.yaml")
        print(json.dumps({"status":status,"info":{"runtimeSpec":{"process":process}}}))
        return
    if name == "docker" and args == ["context", "show"]:
        print("other" if (root / "default-changed").exists() else "default")
        return
    if name == "docker" and args == ["info", "--format", "{{.ID}}"]:
        if scenario == "docker-context-host":
            print("fixture-private-endpoint: access denied", file=sys.stderr)
            sys.exit(1)
        print("engine-b" if (root / "engine-changed").exists() else "engine-a")
        return
    if scenario.startswith("docker-context-"):
        context, host = os.getenv("DOCKER_CONTEXT"), os.getenv("DOCKER_HOST")
        if scenario == "docker-context-host":
            assert not context and host == "unix:///fixture-private-endpoint"
        elif scenario == "docker-context-explicit":
            assert context == "default" and host == "unix:///fixture-private-endpoint"
        else:
            effective = context or ("other" if (root / "default-changed").exists() else "default")
            assert effective == "default"
        if name == "aiv" and args[0] == "status":
            (root / "default-changed").touch()
        if name == "aiv" and args[0] == "gauge" and scenario == "docker-context-engine-drift":
            (root / "engine-changed").touch()
    if name == "aiv":
        if scenario == "blueprint-frozen-inputs":
            exercise_frozen_inputs(root, args)
        if scenario == "healthy" and os.environ["TEST_MODE"] in ("compose", "kubernetes"):
            stamp = root / "checked-settings"
            source = (next((root/".aivision/deploy/kubernetes").glob("*/*/config.json")) if os.environ["TEST_MODE"] == "kubernetes"
                      else root/"work"/os.environ["TEST_NS"]/"state/vars.json")
            if args[0] == "status" and not stamp.exists():
                stamp.write_bytes(source.read_bytes())
                source.write_text('{"changed":"after confirmation"}')
            if args[0] in ("gauge", "cast"):
                assert "--reset-vars" in args
                assert json.loads(Path(args[args.index("--vars-file")+1]).read_text()) == json.loads(stamp.read_text())
                if args[0] == "gauge":
                    source.write_text('{"changed":"after gauge"}')
        if args == ["--version"]:
            print("aiv 0.6.1")
        if args[0] == "gen":
            if os.environ.get("TEST_RELEASE_AIV"):
                sys.exit(subprocess.run([os.environ["TEST_RELEASE_AIV"], *args]).returncode)
            Path(args[args.index("-o") + 1]).write_text(json.dumps({
                "config":{"vars":{var:CONTAINER_NAMES[COMPONENT_ROLES[k]] for k,var in CONTAINER_VARS.items()}},
                "components":[{"name":k, "containerName":"${" + var + "}"} for k,var in CONTAINER_VARS.items()]}))
        if args[0] == "generate":
            if os.environ.get("TEST_RELEASE_AIV"):
                sys.exit(subprocess.run([os.environ["TEST_RELEASE_AIV"], *args]).returncode)
            output = Path(args[args.index("--output") + 1])
            source = root / "meta"
            if scenario.startswith("blueprint-"):
                assert Path(args[args.index("--file") + 1]) != root / "original.yaml"
            if scenario == "blueprint-new-source":
                source = root / "NEW"
            services = {"data-backend":{"volumes":[{"type":"bind", "source":str(source), "target":"/var/lib/signoz"}]}}
            telemetry = telemetry_environment(scenario, target=True)
            services["data-backend"].update(image=STORE_IMAGE, environment={k:v.replace("$", "$$") for k,v in telemetry.items()})
            if not scenario.startswith("external"):
                assert "OB_IMAGE=" + database_pin(scenario) in args
                services["database"] = {"image": "oceanbase/oceanbase-ce:latest" if scenario=="candidate-db-image-change" else database_pin(scenario)}
            connection = application_environment(scenario, target=True)
            services["backend"] = {"image":APP_IMAGE, "environment": {k:v.replace("$", "$$") for k,v in connection.items()}}
            services["diagnosis"] = {"image":DIAG_IMAGE, "environment": {k:v.replace("$", "$$") for k,v in diagnosis_environment(scenario, target=True).items()}}
            volumes = {}
            if "database" in services:
                mounts = []
                for i, (name, target) in enumerate(db_storage(scenario, os.environ["TEST_NS"])):
                    alias = "retained-" + str(i)
                    volumes[alias] = {"name":"fresh-empty-volume" if scenario == "blueprint-new-db-volume" and i == 0 else name}
                    mounts.append({"type":"volume", "source":alias, "target":target})
                services["database"]["volumes"] = mounts
                if scenario.startswith("seekdb-"):
                    sources = [dict(m) for m in mounts]
                    if scenario == "seekdb-new-initializer-volume":
                        volumes["fresh"] = {"name":"empty-initializer-data"}
                        sources[0]["source"] = "fresh"
                    services["database-initialize"] = {**services["database"], "volumes":sources}
            if scenario == "blueprint-readonly-meta":
                services["data-backend"]["volumes"][0]["read_only"] = True
            for role, ports in PORTS.items():
                if role == "database" and role not in services:
                    continue
                entry = services.setdefault(role, {})
                entry["container_name"] = CONTAINER_NAMES[role]
                if role == "backend" and scenario.startswith("blueprint-name-"):
                    source = json.loads(Path(args[args.index("--file") + 1]).read_text())
                    raw = next(c for c in source["components"] if c["name"] == "be").get("containerName", "")
                    entry["container_name"] = raw.replace("${BE_CONTAINER}", source["config"]["vars"].get("BE_CONTAINER", ""))
                entry["networks"] = {"stack":{}}
                entry["ports"] = ["127.0.0.1:" + str(host) + ":" + str(target) for host, target in ports]
                if role == "frontend" and scenario == "blueprint-frontend-port":
                    entry["ports"] = ["127.0.0.1:15174:5174"]
                if role == "frontend" and scenario == "blueprint-connectivity-retained":
                    entry["ports"] = ["[::1]:15174:5174/udp", "15175:5174"]
            (output / "compose.yaml").write_text(json.dumps({"services":services, "volumes":volumes,
                                                               "networks":{"stack":{"name":"ob-net"}}}))
        if args[0] == "cast":
            if os.environ["TEST_MODE"] != "kubernetes" and "--file" not in args:
                assert not Path("blueprint.yaml").exists()
            assert "AIV_VAR_PUBLIC_HOST" not in os.environ
        return
    if name == "kubectl":
        if "config" in args:
            assert "--minify" in args and "--flatten" in args and "--raw" in args
            ctx = args[args.index("--context") + 1]
            auth = {"auth-provider":{"name":"oidc"}} if scenario == "managed-ingress-healthy" else {"exec":{"command":"cloud-login"}}
            if scenario == "healthy":
                auth = {"exec":{"command":"./plugins/cloud-login"}}
            print(json.dumps({"kind":"Config", "current-context":ctx, "contexts":[{"name":ctx,"context":{"cluster":"cluster","user":"user"}}],
                              "clusters":[{"name":"cluster","cluster":{"server":"https://cluster.example"}}],
                              "users":[{"name":"user","user":auth}]}))
            return
        frozen_auth = json.loads(Path(os.environ["KUBECONFIG"]).read_text())["users"][0]["user"]
        if scenario == "healthy":
            assert frozen_auth["exec"]["command"] == str(root/"credentials/plugins/cloud-login")
        elif scenario == "managed-ingress-healthy":
            assert frozen_auth["auth-provider"]["name"] == "oidc"
        else:
            assert frozen_auth["exec"]["command"] == "cloud-login"
        if "exec" in args:
            ns = os.environ["TEST_NS"]
            pod = args[args.index("exec") + 1]
            _, _, pods = signoz_replicas(scenario, ns)
            assert pod in [p["metadata"]["name"] for p in pods if p["status"]["phase"] == "Running"]
            assert args == ["--context","test-context","--namespace",ns,"exec",pod,"-c","signoz-ob",
                            "--","/bin/cat","/proc/1/environ"]
            # Only the reader-enabled fixtures have an in-container fallback.
            if not scenario.startswith("kube-runtime-") or scenario in ("kube-runtime-no-reader", "kube-runtime-denied"):
                print(KUBE_PRIVATE_ENV, file=sys.stderr)
                sys.stdout.buffer.write(OTHER_STORE.encode())
                sys.exit(1 if scenario == "kube-runtime-denied" else 127)
            raw = b"".join(value.encode()+b"\0" for value in kube_process(scenario, pod, root))
            sys.stdout.buffer.write(raw[:-1] if scenario == "kube-runtime-truncated" else raw)
            return
        resource = args[args.index("get") + 1]
        if resource in ("pods", "replicaset"):
            assert args[args.index("--context") + 1] == "test-context"
            ns = os.environ["TEST_NS"]
            assert args[args.index("--namespace") + 1] == ns
            _, rs, pods = signoz_replicas(scenario, ns)
            if resource == "pods":
                assert args[args.index("-l") + 1] == "app=signoz-ob"
                if scenario == "kube-live-denied":
                    sys.exit(1)
                if scenario == "kube-runtime-restarted":
                    initial_read = root/"original-pod-read"
                    if initial_read.exists():
                        pods[0]["status"]["containerStatuses"][0]["containerID"] = "containerd://"+"c"*64
                    initial_read.touch()
                print(json.dumps({"items":pods}))
            else:
                assert args[args.index("get") + 2] == rs["metadata"]["name"]
                print(json.dumps(rs))
            return
        backend_config = {**EXT_DB, "DB_HOST":"oceanbase", "SITE_URL":"https://vision.example:443"}
        del backend_config["DB_PASSWORD"]
        if scenario in KUBE_DB_DRIFT:
            key, value = KUBE_DB_DRIFT[scenario]
            backend_config[key] = value
        objects = {
            "namespace": {"metadata": {"uid": "existing-cluster"}},
            "configmap": {"data": backend_config},
            "ingress": {
                "spec": {
                    "ingressClassName": "edge",
                    "rules": [{"host": "vision.example"}],
                    "tls": [
                        {
                            "secretName": "public-tls",
                            "hosts": ["wrong.example" if scenario == "wrong-tls-hosts" else "vision.example"],
                        }
                    ],
                }
            },
            "obcluster": {"spec": {"observer": {"image": "existing/ob:custom"}}},
            "pvc": {
                "spec": {"volumeName": "old-pv", "storageClassName": "local"},
                "status": {"phase": "Bound"},
            },
        }
        if resource == "deployment":
            target = args[args.index("get") + 2]
            volumes = []
            if target == "aivision-ingress":
                assert scenario.startswith("managed-ingress-")
                containers = [{"name":"traefik","image":"live/ingress:working"}]
            elif target == "agentlens":
                containers = [{"name":"agentlens","image":DIAG_IMAGE,"envFrom":[{"secretRef":{"name":"aivision-agentlens"}}]}]
                if scenario == "kube-diagnosis-override":
                    containers[0]["env"] = [{"name":"agentlens_ob_url", "value":"private-diagnosis-url"}]
            elif target == "aivision-be":
                refs = [{"configMapRef":{"name":"aivision-backend"}}, {"secretRef":{"name":"aivision-backend"}}]
                be = {"name":"be", "image":APP_IMAGE, "envFrom":refs}
                if scenario == "kube-db-source":
                    refs[1]["secretRef"]["name"] = "restored-backend"
                if scenario == "kube-db-env":
                    be["env"] = [{"name":"DB_HOST", "valueFrom":{"fieldRef":{"fieldPath":"status.hostIP"}}}]
                containers = [be]
            else:
                assert target == "signoz-ob"
                claim = {"claimName":"restored-metastore" if scenario == "kube-metastore-claim" else "signoz-metastore"}
                mount = {"name":"retained", "mountPath":"/var/lib/signoz"}
                mounts = [mount]
                if scenario == "kube-metastore-subpath":
                    mount["subPathExpr"] = "$(CUSTOM_DIRECTORY)"
                if scenario == "kube-metastore-readonly":
                    claim["readOnly"] = True
                if scenario == "kube-metastore-shadow":
                    mounts.append({"name":"shadow","mountPath":"/var/lib/signoz/signoz.db"})
                volumes = [{"name":"retained","persistentVolumeClaim":claim}]
                signoz = kube_signoz_container(scenario, mounts)
                if scenario == "kube-telemetry-env-override":
                    signoz["env"].append({"name":STORE_DSN, "value":OTHER_STORE})
                if scenario == "kube-telemetry-source":
                    signoz["envFrom"] = [{"secretRef":{"name":"redirected"}}]
                if scenario == "kube-image-custom":
                    signoz["image"] = "private.example/redirected:custom"
                containers = [signoz]
            objects[resource] = {"spec":{"template":{"spec":{"containers":containers,"volumes":volumes}}}}
            if target == "signoz-ob":
                dep, _, _ = signoz_replicas(scenario, os.environ["TEST_NS"])
                dep["spec"].update(objects[resource]["spec"])
                objects[resource] = dep
        if resource == "configmap" and scenario in ("kube-image-history-healthy", "kube-image-mirror-healthy", "kube-image-record-drift"):
            old_image = (STORE_IMAGE.replace("registry.example/", "mirror.example/") if scenario == "kube-image-mirror-healthy"
                         else STORE_IMAGE.replace("a" * 64, "b" * 64))
            manifest = {"source_repository":"antgroup/ai-vision","images":{"signoz-ob":old_image,"aivision-be":APP_IMAGE,"agentlens":DIAG_IMAGE}}
            objects[resource]["data"]["AIVISION_RELEASE_MANIFEST_BASE64"] = base64.b64encode(json.dumps(manifest).encode()).decode()
        if resource == "secret":
            target = args[args.index("get") + 2]
            assert target in ("aivision-signoz","aivision-secrets","aivision-agentlens","aivision-backend")
            fields = {"OB_TENANT_PASSWORD":KUBE_PASSWORD} if target == "aivision-secrets" else {
                STORE_DSN: OTHER_STORE if scenario == "kube-telemetry-dsn" else KUBE_DSN,
                "SIGNOZ_INGEST_INTERNAL_KEY":"synthetic-key",
            }
            if target == "aivision-signoz" and scenario == "kube-telemetry-prefix":
                fields[STORE_PREFIX] = "alternate_tables"
            if target == "aivision-signoz" and scenario == "kube-telemetry-secret-denied":
                sys.exit(1)
            if target == "aivision-backend":
                fields = {"DB_PASSWORD":"changed-secret" if scenario == "kube-db-password" else KUBE_PASSWORD}
                if scenario == "kube-db-settings":
                    fields["DJANGO_SETTINGS_MODULE"] = "restored.settings"
                if scenario == "kube-db-secret-override":
                    fields["DB_NAME"] = "other_schema"
            if target == "aivision-agentlens":
                fields = {key: val.replace("current", KUBE_PASSWORD) for key, val in diagnosis_environment(scenario).items()}
                if scenario == "kube-diagnosis-schema":
                    fields["AGENTLENS_OB_URL"] = fields["AGENTLENS_OB_URL"].replace("/agentlens?", "/other_schema?")
            objects[resource] = {"data":{k:base64.b64encode(v.encode()).decode() for k,v in fields.items()}}
        if resource == "service":
            if args[args.index("get") + 2] == "signoz-ob":
                app = "other" if scenario == "kube-live-service-selector" else "signoz-ob"
                print(json.dumps({"spec":{"selector":{"app":app}}}))
                return
            assert scenario.startswith("managed-ingress-")
            assert args[args.index("get") + 2] == "aivision-ingress"
            assert args[args.index("--namespace") + 1] == os.environ["TEST_NS"]
            if scenario == "managed-ingress-missing":
                sys.exit(1)
            objects["service"] = {"spec": {"type": "NodePort", "ports": [
                {"name": "websecure", "port": 443, "nodePort": 31443 if scenario == "managed-ingress-https-drift" else 30443},
                {"name": "web", "port": 80, "nodePort": 30180 if scenario == "managed-ingress-http-drift" else 30080},
            ]}}
        print(json.dumps(objects[resource]))
        return
    mode = os.environ["TEST_MODE"]
    ns = os.environ["TEST_NS"]
    if args[0] == "compose":
        if os.environ.get("TEST_RELEASE_AIV"):
            sys.exit(subprocess.run([os.environ["TEST_RELEASE_COMPOSE"], *args]).returncode)
        if args != ["compose", "version"]:
            source = Path(args[args.index("--file") + 1]).read_text()
            if "--no-interpolate" in args:
                print(json.dumps({"x-blueprint": json.loads(source.split("x-blueprint:\n", 1)[1])}))
            else:
                print(source)
        return
    if args[0] == "ps":
        if scenario != "missing-containers":
            print(args[-1].split("=")[-1])
        return
    if scenario == "missing-containers" or (args[0] == "volume" and scenario == "missing-volume"):
        sys.exit(1)
    key = args[-1]
    if args[:2] == ["version", "--format"]:
        print("linux/arm64" if scenario == "db-platform-change" else "linux/amd64")
        return
    if args[0] == "pull":
        assert args[:3] == ["pull", "--platform", "linux/amd64"] and key in (STORE_IMAGE, APP_IMAGE)
        assert scenario == "telemetry-image-cache"
        (root / ("cached-backend" if key == APP_IMAGE else "cached-image")).touch()
        return
    if args[:2] == ["image", "inspect"] and key == APP_IMAGE:
        if scenario == "telemetry-image-cache" and not (root / "cached-backend").exists():
            sys.exit(1)
        env = ["DJANGO_SETTINGS_MODULE=private.settings"] if scenario == "managed-settings-module" else []
        print(json.dumps([{"Os":"linux", "Architecture":"amd64",
                           "Config":{"Entrypoint":["/usr/local/bin/docker-entrypoint.sh"], "Env":env}}]))
        return
    if args[:2] == ["image", "inspect"] and key == DIAG_IMAGE:
        print(json.dumps([{"Os":"linux", "Architecture":"amd64", "Config":{"Entrypoint":DIAG_ENTRY}}]))
        return
    if args[:2] == ["image", "inspect"] and key == STORE_IMAGE:
        if scenario == "telemetry-image-cache" and not (root / "cached-image").exists():
            sys.exit(1)
        env = ["STORAGE=clickhouse"] if scenario == "telemetry-image-provider" else []
        cmd = ["server", "--config", "/private.yaml"] if scenario == "telemetry-image-command" else ["server"]
        # On an image index the default inspect can still select a different local variant.
        arch = "arm64" if scenario == "telemetry-image-cache" and "--platform" not in args else "amd64"
        print(json.dumps([{"Os":"linux", "Architecture":arch, "Config":{"Entrypoint":["/app/signoz"], "Cmd":cmd, "Env":env}}]))
        return
    if args[:2] == ["image", "inspect"]:
        assert key in (DB_ID, database_pin(scenario)), "a mutable database tag must not be resolved or pulled"
        foreign = "mirror.example/other/oceanbase@sha256:" + "a" * 64
        refs = [foreign] if scenario == "unresolved-db-image" else [foreign, database_pin(scenario)]
        if scenario == "ambiguous-db-image":
            refs.append("oceanbase/oceanbase-ce@sha256:" + "f" * 64)
        image_id = "sha256:" + "0" * 64 if key == database_pin(scenario) and scenario == "different-db-image" else DB_ID
        print(json.dumps([{"Id": image_id, "RepoDigests": refs, "Os": "linux", "Architecture": "amd64"}]))
        return
    if args[0] == "volume":
        print(json.dumps([{"Name": key}]))
        return
    namespace = "somewhere-else" if scenario == "foreign-container" else ns
    if mode == "docker":
        key = next(component for component, role in COMPONENT_ROLES.items() if live_container_name(role, scenario) == key)
    owner, role = (
        ("aivision.forge.namespace", "aivision.forge.component")
        if mode == "docker"
        else ("com.docker.compose.project", "com.docker.compose.service")
    )
    mounts = []
    if key in ("signoz-ob", "data-backend"):
        source = root / ("wrong" if scenario == "wrong-bind" else "meta")
        mounts.append({"Type": "bind", "Source": str(source), "Destination": "/var/lib/signoz", "RW": True})
    if mode == "compose" and key == "diagnosis":
        mounts.append({"Type": "volume", "Name": "aivforge-runtime-" + ns, "Destination": "/run/aivision"})
    if key in ("oceanbase", "database"):
        mounts = [
            {"Type": "volume", "Name": name, "Destination": dest, "RW": True}
            for name, dest in db_storage(scenario, ns)
        ]
    if scenario == "swapped-volumes" and key in ("oceanbase", "database"):
        mounts[0]["Name"], mounts[1]["Name"] = mounts[1]["Name"], mounts[0]["Name"]
    signoz = key in ("signoz-ob", "data-backend")
    diagnosis = key in ("agentlens", "diagnosis")
    environment = diagnosis_environment(scenario) if diagnosis else telemetry_environment(scenario) if signoz else application_environment(scenario)
    db_env = [k + "=" + value for k, value in environment.items()]
    canonical = COMPONENT_ROLES.get(key, key)
    bindings = {str(port) + "/tcp":[{"HostIp":"127.0.0.1","HostPort":str(host)}] for host, port in PORTS[canonical]}
    active = {**bindings, "9999/tcp":None}  # Exposed by an image without a published binding.
    if scenario == "gateway-live-bind" and canonical == "ingest-gateway":
        active["4318/tcp"] = [{"HostIp":"0.0.0.0","HostPort":"4318"}]
    networks = {"ob-net":{}}
    if scenario == "database-extra-network" and canonical == "database":
        networks["private-network"] = {}
    if scenario == "blueprint-connectivity-retained":
        if canonical == "backend" and mode == "docker":
            networks = {"retained-network":{}}
        if canonical == "frontend":
            bindings = {"5174/udp":[{"HostIp":"::1", "HostPort":"15174"}],
                        "5174/tcp":[{"HostIp":"", "HostPort":"15175"}]}
            active = {**bindings, "5174/tcp":[{"HostIp":ip, "HostPort":"15175"} for ip in ("0.0.0.0","::")]}
    print(
        json.dumps(
            [
                {
                    "Id": key,
                    "Name": "/" + live_container_name(canonical, scenario),
                    "Image": DB_ID,
                    "State": {"Running": True},
                    "Config": {"Labels": {owner: namespace, role: key}, "Env": db_env, "Entrypoint":DIAG_ENTRY if diagnosis else ["/app/signoz" if signoz else "/usr/local/bin/docker-entrypoint.sh"], "Cmd":["server"] if signoz else None,
                               "Image": database_pin(scenario) if scenario == "pinned-db-image" or scenario.startswith("seekdb-") else "docker.io/oceanbase/oceanbase-ce:latest"},
                    "Mounts": mounts,
                    "HostConfig":{"PortBindings":bindings},
                    "NetworkSettings":{"Networks":networks, "Ports":active},
                }
            ]
        )
    )


def run(command, mode, root, scenario, success):
    import py_compile
    ns = "original"
    wd = root / "work"
    state = wd / ns / "state"
    stage = root / "release"
    bin_dir = root / "bin"
    for directory in (state, stage, bin_dir, root / "meta"):
        directory.mkdir(parents=True, exist_ok=True)

    def write(path, obj):
        path.write_text(json.dumps(obj))

    # Each resource probe invokes a fresh tool. Compile the fixture once per
    # isolated host instead of parsing the entire matrix on every inspection.
    recorder = bin_dir / "upgrade-recorder.pyc"
    py_compile.compile(__file__, cfile=str(recorder), doraise=True)
    tools = ["docker", "kubectl", "aiv"] + (["crictl","sudo"] if mode == "kubernetes" else [])
    for name in tools:
        path = (stage if name == "aiv" else bin_dir) / name
        path.write_text("#!/bin/sh\nexec " + shlex.quote(sys.executable) + " -S " +
                        shlex.quote(str(recorder)) + " record " + name + ' "$@"\n')
        path.chmod(0o755)
    keys = ("fe", "be", "agentlens", "antcollector-gw", "signoz-ob", "oceanbase")
    write(
        state / "meta.json",
        {
            "namespace": ns,
            "datastoreBackend": "seekdb" if scenario.startswith("seekdb-") else "oceanbase",
            "blueprint": "(built-in)",
            "containers": {k: live_container_name(COMPONENT_ROLES[k], scenario) for k in keys},
        },
    )
    values = {"SIGNOZ_METASTORE_DIR": str(root / "meta"), "OB_TENANT_PASSWORD": "current", "IMAGE_PULL": "always"}
    if scenario.startswith("seekdb-"):
        values.update(OB_BACKEND="seekdb", OB_USER="root")
    if scenario == "pinned-db-image":
        values["OB_IMAGE"] = database_pin(scenario)
    write(state / "vars.json", values)
    write(
        state / ".compose-state.json",
        {
            "namespace": ns,
            "state_dir": str(state),
            "managed": True,
            "backend": values.get("OB_BACKEND", "oceanbase"),
            "metadata_mounts": {"data-backend": str(root / "meta")},
            "volumes": {
                "runtime": "aivforge-runtime-" + ns,
                **{"database-data-" + str(i): name for i, (name, _) in enumerate(db_storage(scenario, ns))},
            },
        },
    )
    bundle = state / "compose/bundles/original"
    bundle.mkdir(parents=True, exist_ok=True)
    (bundle / "compose.yaml").touch()
    write(state / ".compose-cli.json", {"schema": 1, "bundle": str(bundle), "status": "ready"})
    if scenario.startswith("external"):
        meta = json.loads((state / "meta.json").read_text())
        del meta["containers"]["oceanbase"]
        write(state / "meta.json", meta)
        current = json.loads((state / "vars.json").read_text())
        current.update(
            OB_MANAGED="off", OB_HOST="wrong.example" if scenario == "external-stale" else "db.example",
            OB_HOST_PORT=EXT_DB["DB_PORT"], OB_USER=EXT_DB["DB_USER"], OB_TENANT_PASSWORD=EXT_DB["DB_PASSWORD"],
        )
        write(state / "vars.json", current)
        identity = json.loads((state / ".compose-state.json").read_text())
        identity.update(
            managed=False,
            database={"OB_HOST": current["OB_HOST"], "OB_HOST_PORT": "2881", "OB_USER": "root@aivision"},
        )
        write(state / ".compose-state.json", identity)
    original_vars = json.loads((state / "vars.json").read_text())
    write(
        bundle / ".cli-vars.json",
        {"schema": 1, "namespace": ns, "state_dir": str(state), "vars": original_vars},
    )
    if scenario == "stale-state":
        write(state / "vars.json", {})
    images = {
        "FE_IMAGE": "aivision-fe",
        "BE_IMAGE": "aivision-be",
        "SIGNOZ_IMAGE": "signoz-ob",
        "GATEWAY_IMAGE": "antcollector-gw",
        "AGENTLENS_IMAGE": "agentlens",
    }
    manifest = {
        "source_repository": "antgroup/ai-vision",
        "product_version": "0.6.1",
        "release_tag": "v0.6.1",
        "images": {name: "registry.example/" + name + "@sha256:" + "a" * 64 for name in images.values()},
    }
    write(stage / "release-manifest.json", manifest)
    pins = {key: manifest["images"][name] for key, name in images.items()}
    pins["AIVISION_RELEASE_MANIFEST_BASE64"] = base64.b64encode(json.dumps(manifest).encode()).decode()
    if scenario == "stale-overlay":
        pins["OB_HOST"] = "other-host"
    if scenario == "conflicting-alias":
        pins["FRONTEND_IMAGE"] = pins["FE_IMAGE"]
    if scenario == "missing-pin":
        del pins["BE_IMAGE"]
    if scenario == "wrong-digest":
        pins["BE_IMAGE"] = pins["FE_IMAGE"]
    (stage / "upgrade.vars.yaml").write_text("".join(k + ": " + v + "\n" for k, v in pins.items()))
    (stage / "upgrade-pins.args").write_text("".join(k + "=" + v + "\n" for k, v in pins.items()))
    context = "test-context"
    key = hashlib.sha256(b"existing-cluster").hexdigest()[:32]
    config = root / ".aivision/deploy/kubernetes" / key / ns / "config.json"
    config.parent.mkdir(parents=True, exist_ok=True)
    write(
        config,
        {
            "PUBLIC_SCHEME": "https",
            "PUBLIC_HOST": "vision.example",
            "PUBLIC_PORT": "443",
            "INGRESS_CLASS": "edge",
            "INGRESS_CONTROLLER": "managed" if scenario.startswith("managed-ingress-") else "existing",
            "INGRESS_IMAGE": "saved/ingress:stale" if scenario == "managed-ingress-image-drift" else "live/ingress:working",
            "INGRESS_HTTP_NODE_PORT": "30080",
            "INGRESS_HTTPS_NODE_PORT": "30443",
            "INGRESS_TLS_SECRET": "public-tls",
            "STORAGE_CLASS": "local",
            "OB_IMAGE": "existing/ob:custom",
        },
    )
    if scenario == "missing-kube-state":
        config.unlink()
    if scenario == "stale-origin":
        values = json.loads(config.read_text())
        values["PUBLIC_SCHEME"] = "http"
        write(config, values)
    if scenario == "missing-state":
        (state / "vars.json").unlink()
    (root / "blueprint.yaml").write_text("foreign local blueprint\n")
    (root / "calls").write_text("")
    inputs = [context, ns, ns] if mode == "kubernetes" else [str(wd), ns, "", ns]
    if scenario.startswith("blueprint-"):
        custom = root / "original.yaml"
        mount = "type=bind,source=${SIGNOZ_METASTORE_DIR},target=/var/lib/signoz"
        target_mount = mount
        if scenario == "blueprint-readonly-meta":
            target_mount += ",readonly"
        if scenario == "blueprint-ro-alias":
            target_mount += ",ro"
        if scenario == "blueprint-new-source":
            (root / "NEW").mkdir()
            target_mount = mount.replace("${SIGNOZ_METASTORE_DIR}", str(root / "NEW"))
        if scenario == "blueprint-ambient-source":
            # The Compose product export drops this host key; Docker expands it.
            target_mount = mount.replace("${SIGNOZ_METASTORE_DIR}", "${AIV_CHECK_PROBE}" + str(root / "meta"))
        if os.environ.get("TEST_RELEASE_AIV"):
            subprocess.run([os.environ["TEST_RELEASE_AIV"], "gen", "-o", str(custom)], check=True, capture_output=True)
            source = custom.read_text().replace("SIGNOZ_METASTORE_DIR: ${STATE_DIR}/signoz-metastore", "SIGNOZ_METASTORE_DIR: " + str(root / "meta"))
            source = source.replace(mount, target_mount)
            if scenario.startswith("blueprint-name-"):
                marker = "    containerName: ${BE_CONTAINER}\n"
                assert source.count(marker) == 1
                if scenario == "blueprint-name-changed":
                    source = source.replace(marker, "    containerName: renamed-backend\n")
                elif scenario == "blueprint-name-fallback":
                    source = source.replace(marker, "").replace("BE_CONTAINER: aivision-be", "BE_CONTAINER: original-be")
                elif scenario == "blueprint-name-hook":
                    source = source.replace(marker, "    containerName: aivision-be\n").replace("BE_CONTAINER: aivision-be", "BE_CONTAINER: elsewhere")
                elif scenario == "blueprint-name-db-hook":
                    source = source.replace("containerName: ${OB_CONTAINER}", "containerName: oceanbase").replace(
                        "OB_CONTAINER: oceanbase", "OB_CONTAINER: elsewhere").replace("OB_HOST: ${OB_CONTAINER}", "OB_HOST: oceanbase")
                else:
                    source = source.replace("BE_CONTAINER: aivision-be", "BE_CONTAINER: retained-backend")
            if scenario in ("blueprint-backend-network", "blueprint-connectivity-retained"):
                marker = "containerName: ${BE_CONTAINER}\n    network: ${DOCKER_NETWORK}"
                assert source.count(marker) == 1
                network = "bridge" if scenario == "blueprint-backend-network" else "retained-network"
                source = source.replace(marker, marker.replace("${DOCKER_NETWORK}", network))
            if scenario == "blueprint-frontend-port":
                marker = "${BIND_ADDR}:${FE_PORT}:${FE_PORT}"
                assert source.count(marker) == 1
                source = source.replace(marker, "${BIND_ADDR}:15174:${FE_PORT}")
            if scenario == "blueprint-connectivity-retained":
                source = source.replace("- ${BIND_ADDR}:${FE_PORT}:${FE_PORT}",
                                        '- "[::1]:15174:5174/udp"\n      - "15175:5174"')
            if scenario == "blueprint-diagnosis-schema":
                assert source.count("/agentlens?charset=utf8mb4") == 1
                source = source.replace("/agentlens?charset=utf8mb4", "/other_schema?charset=utf8mb4")
            if scenario in ("blueprint-new-db-volume", "blueprint-retained-volume"):
                name = "fresh-empty-volume" if scenario == "blueprint-new-db-volume" else "retained-private-data"
                source = source.replace("aivforge-ob-data-${NAMESPACE}:/root/ob", name + ":/root/ob")
            custom.write_text(source)
        else:
            write(custom, {"config": {"vars": {"SIGNOZ_METASTORE_DIR": str(root / "meta"), "OCEANBASE_DSN": "", "SIGNOZ_IMAGE": "", "BE_IMAGE": ""}}, "components": [
                signoz_blueprint(target_mount), {"name": "oceanbase", "image": "${OB_IMAGE}"},
                {"name":"be", "image":"${BE_IMAGE}", "env":application_environment(scenario)}]})
        if scenario == "blueprint-db-component-image":
            source = custom.read_text()
            assert "${OB_IMAGE}" in source
            custom.write_text(source.replace("${OB_IMAGE}", "${OB_IMAGE}${COMPONENT}", 1))
        if scenario == "blueprint-external-hook":
            if os.environ.get("TEST_RELEASE_AIV"):
                custom.write_text(custom.read_text().replace("    preStart:", "    envFile: deployment.env\n    preStart:", 1))
            else:
                model = json.loads(custom.read_text())
                model["components"][-1]["envFile"] = "deployment.env"
                write(custom, model)
        meta = json.loads((state / "meta.json").read_text())
        meta["blueprint"] = str(custom)
        write(state / "meta.json", meta)
        if scenario == "blueprint-config-only":
            values = json.loads((state / "vars.json").read_text())
            del values["SIGNOZ_METASTORE_DIR"]
            write(state / "vars.json", values)
        inputs[2] = str(custom)
    if scenario in APP_DRIFT or scenario in ("external-custom-healthy", "external-component-host", "external-telemetry-dsn"):
        custom = root / "application.yaml"
        declared = application_environment(scenario)
        declared["DB_PASSWORD"] = "${OB_TENANT_PASSWORD}"
        if scenario in APP_DRIFT:
            field, value = APP_DRIFT[scenario]
            declared[field] = value
        if scenario == "external-component-host":
            declared["DB_HOST"] = "${OB_HOST}${COMPONENT}"
        if os.environ.get("TEST_RELEASE_AIV"):
            subprocess.run([os.environ["TEST_RELEASE_AIV"], "gen", "-o", str(custom)], check=True, capture_output=True)
            source = custom.read_text()
            if scenario in APP_DRIFT or scenario == "external-component-host":
                field = APP_DRIFT[scenario][0] if scenario in APP_DRIFT else "DB_HOST"
                line = next(line for line in source.splitlines() if line.startswith("      " + field + ": "))
                source = source.replace(line, "      " + field + ": " + json.dumps(declared[field]), 1)
            custom.write_text(source)
        else:
            write(custom, {"config": {"vars": {"SIGNOZ_METASTORE_DIR": str(root / "meta"), "OCEANBASE_DSN": "", "SIGNOZ_IMAGE": "", "BE_IMAGE": ""}}, "components": [
                signoz_blueprint("type=bind,source=${SIGNOZ_METASTORE_DIR},target=/var/lib/signoz"),
                {"name": "be", "image":"${BE_IMAGE}", "env": declared}, {"name":"oceanbase", "image":"${OB_IMAGE}"}]})
        meta = json.loads((state / "meta.json").read_text())
        meta["blueprint"] = str(custom)
        write(state / "meta.json", meta)
        inputs[2] = str(custom)
    if scenario.startswith("blueprint-telemetry-") or scenario == "external-telemetry-dsn":
        if os.environ.get("TEST_RELEASE_AIV"):
            source = custom.read_text()
            line = "      " + STORE_DSN + ": ${OCEANBASE_DSN}"
            assert source.count(line) == 1
            replacement = line
            if scenario.endswith("telemetry-dsn"):
                replacement = "      " + STORE_DSN + ": " + OTHER_STORE
            elif scenario in ("blueprint-telemetry-alias-drift", "blueprint-telemetry-prefix-drift"):
                key = "STORAGE" if scenario == "blueprint-telemetry-alias-drift" else STORE_PREFIX
                replacement += "\n      " + key + ": " + telemetry_environment(scenario, target=True)[key]
            elif scenario == "blueprint-telemetry-template":
                replacement += "${COMPONENT}"
            else:
                # The Docker runtime would read this alias; the product exporter omits envFile.
                env_file = root / "signoz.env"
                env_file.write_text("STORAGE=clickhouse\n")
                source = source.replace("  - name: signoz-ob\n", "  - name: signoz-ob\n    envFile: " + str(env_file) + "\n")
            custom.write_text(source.replace(line, replacement))
        else:
            bp = json.loads(custom.read_text())
            component = next(c for c in bp["components"] if c["name"] == "signoz-ob")
            if scenario.endswith("telemetry-dsn"):
                component["env"][STORE_DSN] = OTHER_STORE
            elif scenario in ("blueprint-telemetry-alias-drift", "blueprint-telemetry-prefix-drift"):
                key = "STORAGE" if scenario == "blueprint-telemetry-alias-drift" else STORE_PREFIX
                component["env"][key] = telemetry_environment(scenario, target=True)[key]
            elif scenario == "blueprint-telemetry-template":
                component["env"][STORE_DSN] += "${COMPONENT}"
            else:
                component["envFile"] = "signoz.env"
            write(custom, bp)
    if mode != "kubernetes" and inputs[2] and not os.environ.get("TEST_RELEASE_AIV"):
        custom = Path(inputs[2])
        bp = json.loads(custom.read_text())
        bp["config"]["vars"]["AGENTLENS_IMAGE"] = ""
        bp["components"].append(diagnosis_blueprint(scenario))
        bp["components"].extend([{"name":"fe"}, {"name":"antcollector-gw"}])
        for component in bp["components"]:
            key = CONTAINER_VARS[component["name"]]
            bp["config"]["vars"][key] = CONTAINER_NAMES[COMPONENT_ROLES[component["name"]]]
            component["containerName"] = "${" + key + "}"
        if scenario.startswith("blueprint-name-"):
            backend = next(c for c in bp["components"] if c["name"] == "be")
            if scenario == "blueprint-name-changed":
                backend["containerName"] = "renamed-backend"
            elif scenario == "blueprint-name-fallback":
                del backend["containerName"]
                bp["config"]["vars"]["BE_CONTAINER"] = "original-be"
            elif scenario == "blueprint-name-hook":
                backend["containerName"] = "aivision-be"
                bp["config"]["vars"]["BE_CONTAINER"] = "elsewhere"
            elif scenario == "blueprint-name-db-hook":
                next(c for c in bp["components"] if c["name"] == "oceanbase")["containerName"] = "oceanbase"
                bp["config"]["vars"]["OB_CONTAINER"] = "elsewhere"
            else:
                bp["config"]["vars"]["BE_CONTAINER"] = "retained-backend"
                backend["containerName"] = "${BE_CONTAINER}"
        if scenario == "blueprint-backend-network":
            next(c for c in bp["components"] if c["name"] == "be")["network"] = "bridge"
        if scenario == "blueprint-frontend-port":
            next(c for c in bp["components"] if c["name"] == "fe")["ports"] = ["127.0.0.1:15174:5174"]
        if scenario == "blueprint-connectivity-retained":
            next(c for c in bp["components"] if c["name"] == "be")["network"] = "retained-network"
            next(c for c in bp["components"] if c["name"] == "fe")["ports"] = ["[::1]:15174:5174/udp","15175:5174"]
        write(custom, bp)
    if scenario in ("blueprint-config-only", "external-custom-healthy"):
        # Exercise the Compose-only path on hosts without PyYAML.
        wrapper = bin_dir / "python3"
        wrapper.write_text("#!/bin/sh\nexec " + shlex.quote(sys.executable) + ' -S "$@"\n')
        wrapper.chmod(0o755)
    env = {
            **os.environ,
            "PATH": str(bin_dir) + ":" + os.environ["PATH"],
            "HOME": str(root),
            "TEST_HOST": str(root),
            "AIV_CHECK_PROBE": "/different",
            "TEST_NS": ns,
            "TEST_MODE": mode,
            "TEST_CASE": scenario,
            "AIV_RELEASE_DIR": "release",
            "AIV_VAR_PUBLIC_HOST": "stale.example",
            "DOCKER_DEFAULT_PLATFORM": "",
        }
    if scenario.startswith("docker-context-"):
        env.pop("DOCKER_CONTEXT", None)
        env.pop("DOCKER_HOST", None)
        if scenario in ("docker-context-explicit", "docker-context-host"):
            env["DOCKER_HOST"] = "unix:///fixture-private-endpoint"
        if scenario == "docker-context-explicit":
            env["DOCKER_CONTEXT"] = "default"
    if mode == "kubernetes":
        kube_source = root / "credentials/config"
        kube_source.parent.mkdir()
        kube_source.touch()
        env["KUBECONFIG"] = str(kube_source)
        (root/"private-tmp").mkdir()
        env["TMPDIR"] = str(root/"private-tmp")
        env.pop("AIV_K8S_KIND_NODE", None)
        env.pop("AIV_K8S_NODE_SUDO", None)
        if scenario in ("kube-cri-kind","kube-cri-wrong-node","kube-runtime-no-reader"):
            env["AIV_K8S_KIND_NODE"] = "wrong-node" if scenario == "kube-cri-wrong-node" else "worker-a"
        if scenario == "kube-cri-sudo":
            env["AIV_K8S_NODE_SUDO"] = "1"
    def invoke(lines):
        return subprocess.run(["bash", "-c", command], input="\n".join(lines) + "\n",
                              text=True, cwd=root, capture_output=True, env=env)
    if scenario == "blueprint-frozen-inputs":
        original = root / "original.yaml"
        files = [original, state / "vars.json", stage / "aiv", stage / "upgrade.vars.yaml", stage / "upgrade-pins.args"]
        pristine = {p:p.read_bytes() for p in files}
        # A relative release directory must be resolved before cwd changes.
        env["AIV_RELEASE_DIR"] = "release"
        successes = []
        for use in ("fail", "resume", "original", "original", "snapshot"):
            source = failed_snapshot if use == "resume" else successes[-1] if use == "snapshot" else original
            env["TEST_SOURCE"] = str(source)
            env["TEST_FAIL_GAUGE"] = "yes" if use == "fail" else ""
            inputs[2] = str(source)
            if use == "resume":
                assert not original.exists()
            result = invoke(inputs)
            identity = Path(json.loads((state / "meta.json").read_text())["blueprint"])
            printed = next(row.split(": ",1)[1] for row in result.stdout.splitlines()
                           if row.startswith("Verified deployment blueprint for this and future upgrades: "))
            target = Path(printed)
            assert target != source and target.read_bytes() == pristine[original]
            if use == "fail":
                assert result.returncode != 0 and identity == original
                failed_snapshot = target
            else:
                assert result.returncode == 0 and identity == target, result.stderr
                successes.append(target)
            # Simulate an independently edited or missing original before retry.
            for file,content in pristine.items():
                if file == original and use == "fail":
                    original.unlink()
                else:
                    file.write_bytes(content)
            if source != original:
                source.write_bytes(pristine[original])
                source.chmod(0o400)
            (root / "checked-blueprint").unlink()
        assert successes[1] == successes[2] == failed_snapshot and successes[3] == successes[0]
        assert len(list((state / "upgrade-blueprints").glob("*/blueprint.yaml"))) == 2
        assert len([1 for name,args in map(json.loads,(root/"calls").read_text().splitlines()) if name == "aiv" and args[0] == "cast"]) == 4
        return
    result = invoke(inputs)
    assert (result.returncode == 0) == success, (mode, scenario, result.stdout, result.stderr)
    calls = [json.loads(line) for line in (root / "calls").read_text().splitlines()]
    if "diagnosis" in scenario:
        output = result.stdout + result.stderr
        assert not any(secret in output for secret in ("mysql+pymysql://", "private-diagnosis-url", KUBE_PASSWORD))
        expected = ("custom Kubernetes diagnosis database settings" if scenario == "kube-diagnosis-override"
                    else "Kubernetes diagnosis database connection differs" if mode == "kubernetes"
                    else "target diagnosis database connection differs from the running one")
        assert expected in result.stderr, (scenario, result.stderr)
        assert not any(name == "aiv" and args[0] in ("status", "gauge", "cast") for name, args in calls)
    if "telemetry" in scenario and mode != "kubernetes":
        assert "fixture-only-secret" not in result.stdout + result.stderr
        for field, value in telemetry_environment(scenario).items():
            if field.upper() == STORE_DSN:
                assert value not in result.stdout + result.stderr
        if not success:
            expected = {"telemetry-image-provider": "SigNoz telemetry-store provider and connection",
                        "telemetry-image-command": "custom SigNoz entrypoint, command or configuration file",
                        "blueprint-telemetry-envfile": "SigNoz environment file",
                        "blueprint-telemetry-template": "environment-dependent Docker template",
                        "blueprint-telemetry-alias-drift": "SigNoz telemetry-store provider and connection"}.get(
                           scenario, "target SigNoz telemetry-store connection differs from the running one")
            assert expected in result.stderr, (scenario, result.stderr)
            assert not any(name == "aiv" and args[0] == "status" for name, args in calls)
    pulls = [args for name, args in calls if name == "docker" and args[0] == "pull"]
    expected_images = [STORE_IMAGE, APP_IMAGE] if scenario == "telemetry-image-cache" else []
    assert pulls == [["pull", "--platform", "linux/amd64", image] for image in expected_images]
    if scenario.startswith("external") or scenario in APP_DRIFT:
        for secret in (EXT_DB["DB_PASSWORD"], APP_DRIFT["managed-target-password"][1]):
            assert secret not in result.stdout + result.stderr
        if scenario in APP_DRIFT or scenario == "external-component-host":
            message = ("original maintenance procedure" if scenario == "external-component-host" else
                       "target application database connection differs from the running one (" + APP_DRIFT[scenario][0] + ")")
            assert message in result.stderr, (scenario, result.stderr)
            assert not any(name == "aiv" and args[0] == "status" for name, args in calls)
    if scenario == "managed-settings-module":
        assert "custom Django settings module" in result.stderr
        assert not any(name == "aiv" and args[0] == "status" for name, args in calls)

    name_errors = {"blueprint-name-changed":"target backend container name differs from the running container",
                   "blueprint-name-hook":"target backend lifecycle container name differs from the running container",
                   "blueprint-name-db-hook":"target database lifecycle container name differs from the running container"}
    if scenario in name_errors and not success:
        message = name_errors[scenario]
        assert message in result.stderr
        assert not any(name == "aiv" and args[0] in ("status", "gauge", "cast") for name, args in calls)
    if scenario in CONNECTIVITY_ERRORS:
        assert CONNECTIVITY_ERRORS[scenario] in result.stderr, (result.stdout, result.stderr)
        assert not any(name == "aiv" and args[0] == "status" for name, args in calls)
    if scenario == "blueprint-db-component-image":
        assert "original maintenance procedure" in result.stderr, (result.stdout, result.stderr)
        assert not any(name == "aiv" and args[0] == "status" for name, args in calls)
    if scenario == "blueprint-new-source":
        assert "Upgrade stopped: target metastore bind differs from the running container" in result.stderr, (result.stdout,result.stderr)
        assert not any(name == "aiv" and args[0] == "status" for name, args in calls)
    if scenario in ("blueprint-config-only", "external-custom-healthy"):
        assert any(name == "docker" and "--no-interpolate" in args for name, args in calls)
    if scenario == "blueprint-ambient-source":
        assert "component or environment-dependent Docker template" in result.stderr
        assert not any(name == "aiv" and args[0] == "status" for name, args in calls)
    expected_error = {"blueprint-new-db-volume":"target database volume differs from the running database at /root/ob",
                      "seekdb-new-initializer-volume":"target database-initialize volume differs from the running database at /var/lib/seekdb",
                      "blueprint-readonly-meta":"target data-backend mount must be writable at /var/lib/signoz",
                      "blueprint-ro-alias":"custom Docker mount options"}.get(scenario)
    if expected_error:
        assert expected_error in result.stderr, (result.stdout, result.stderr)
        assert not any(name == "aiv" and args[0] == "status" for name, args in calls)
    for name, args in calls:
        if name == "aiv" and args[0] == "generate":
            assert not Path(args[args.index("--output") + 1]).exists(), "private render was retained"
    writes = [args for name, args in calls if name == "aiv" and args[0] in ("gauge", "cast")]
    if mode == "kubernetes":
        for private_value in (KUBE_PASSWORD, KUBE_DSN, OTHER_STORE, "fixture-only-secret", "changed-secret",
                              KUBE_PRIVATE_ENV, KUBE_PRIVATE_ENV.split("=")[0]):
            assert private_value not in result.stdout + result.stderr
            assert base64.b64encode(private_value.encode()).decode() not in result.stdout + result.stderr
        kube_calls = [args for name,args in calls if name == "kubectl"]
        probes = [args for args in kube_calls if "exec" in args]
        assert all("get" in args or ("config" in args and "view" in args) or
                   args[args.index("--"):] == ["--","/bin/cat","/proc/1/environ"] for args in kube_calls)
        runtime_reads = [args[-1] for name,args in calls if name == "crictl"]
        if success or scenario.startswith(("kube-runtime-", "kube-cri-")):
            replicas = 2 if scenario in ("kube-live-multiple", "kube-runtime-second-dsn") else 1
            names = ["signoz-" + str(i) for i in range(replicas)]
            expected_ids = [] if scenario == "kube-cri-wrong-node" else [hashlib.sha256(n.encode()).hexdigest() for n in names]
            assert runtime_reads == expected_ids, scenario
            assert sum(name == "docker" for name,_ in calls) == int(scenario in ("kube-cri-kind", "kube-runtime-no-reader"))
            assert not (root/"kind-private-output").exists(), "private diagnostic crossed the kind node boundary"
            assert sum(name == "sudo" for name,_ in calls) == int(scenario == "kube-cri-sudo")
            assert [args[args.index("exec") + 1] for args in probes] == (names if scenario.startswith("kube-runtime-") else []), scenario
            marker = (root.name+KUBE_PRIVATE_ENV).encode()
            assert all(marker not in path.read_bytes() for path in root.rglob("*") if path.is_file())
        if scenario in LIVE_POD_ERRORS and not success:
            assert LIVE_POD_ERRORS[scenario] in result.stderr, (scenario, result.stderr)
            assert not any(name == "aiv" and args[0] in ("status", "gauge", "cast") for name,args in calls)
        if not success and (scenario.startswith(("kube-telemetry-", "kube-image-", "kube-metastore-", "kube-db-")) or scenario == "managed-ingress-image-drift"):
            assert not any(name == "aiv" and args[0] == "status" for name,args in calls)
        if scenario.startswith("kube-metastore-"):
            assert "whole writable signoz-metastore PVC" in result.stderr
        if scenario.startswith("kube-db-"):
            assert "Kubernetes application database" in result.stderr
        if scenario.startswith("kube-image-") and not success:
            assert "verify the running Kubernetes SigNoz image against its original release" in result.stderr
    expected_writes = ["gauge", "cast"] if success else []
    if scenario.startswith("docker-context-"):
        captures = sum(name == "docker" and args == ["context", "show"] for name, args in calls)
        assert captures == int(scenario not in ("docker-context-explicit", "docker-context-host"))
        assert "fixture-private-endpoint" not in result.stdout + result.stderr
        if scenario == "docker-context-engine-drift":
            assert "reconnect to the original Docker engine" in result.stderr
            expected_writes = ["gauge"]
    assert [a[0] for a in writes] == expected_writes, (scenario, writes)
    if success:
        for args in writes:
            managed_db = mode != "kubernetes" and not scenario.startswith("external")
            overrides = [args[i + 1] for i, flag in enumerate(args) if flag == "--var"]
            assert [v for v in overrides if v.startswith("OB_IMAGE=")] == (["OB_IMAGE=" + database_pin(scenario)] if managed_db else [])
            assert "--reset-vars" in args and len(overrides) == 6 + int(managed_db)
            saved = Path(args[args.index("--vars-file") + 1])
            assert saved.name == "saved.json" and not saved.parent.exists()



def check_install(commands):
    helper = (Path(__file__).resolve().parents[4] / "aivision-cli/internal/cli/install-prepared-cli.sh").read_text()
    for flow in ("legacy", "prepared"):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            stage, permanent, shadow = root / "stage", root / "bin", root / "shadow"
            for folder in (stage, permanent, shadow):
                folder.mkdir()
            destination, other = permanent / "aiv", shadow / "aiv"
            old = b"#!/bin/sh\necho 'aiv 0.6.0'\n"
            new = b"#!/bin/sh\necho 'aiv 0.6.1'\n"

            def binary(path, code):
                path.write_bytes(code)
                path.chmod(0o755)

            def kit(code):
                binary(stage / "aiv", code)
                (stage / "install-prepared-cli.sh").write_text(
                    helper.replace("@SHA256@", hashlib.sha256(code).hexdigest()).replace("@VERSION@", "0.6.1")
                )

            def run(block, dirs, target=destination, prelude="", **variables):
                return subprocess.run(
                    ["bash", "-c", prelude + "\n" + commands[block]], input=str(target) + "\n", text=True,
                    cwd=permanent, capture_output=True, env={**os.environ, **variables, "AIV_RELEASE_DIR": str(stage),
                    "PATH": os.pathsep.join([*(str(d) for d in dirs), os.environ["PATH"]])},
                )

            def backups():
                return [*stage.glob("aiv.previous.*"), *permanent.glob(".aiv-install.*/previous-aiv")]

            kit(new)
            binary(destination, old)
            os.link(destination, other)
            assert run(flow, [shadow, permanent]).returncode != 0
            assert other.samefile(destination) and destination.read_bytes() == old and not backups()
            assert run(flow, [stage], stage / "aiv").returncode != 0
            other.unlink()
            assert run(flow, [shadow]).returncode != 0 and destination.read_bytes() == old
            function = "function aiv() { echo 'aiv 0.6.1'; }"
            alias = "shopt -s expand_aliases\nalias aiv='echo aiv 0.6.1'"
            for override in (function, alias):
                assert run(flow, [permanent], prelude=override).returncode != 0
                assert run("fresh", [permanent], prelude=override).returncode != 0
                assert destination.read_bytes() == old and not backups()

            via = root / "bin-alias"
            via.symlink_to(permanent, target_is_directory=True)
            os.link(destination, other)
            assert run(flow, [via, shadow], prelude="hash -p " + shlex.quote(str(other)) + " aiv").returncode == 0
            assert destination.read_bytes() == new and any(p.read_bytes() == old for p in backups())
            assert other.read_bytes() == old
            assert run("fresh", [via]).returncode == 0
            assert run("fresh", [Path(".")]).returncode == 0
            other.unlink()
            os.link(destination, other)
            assert run("fresh", [shadow, via]).returncode != 0  # Same version and inode, different winning entry.
            destination.unlink()
            destination.symlink_to(other)
            assert run(flow, [permanent]).returncode != 0 and destination.is_symlink()
            destination.unlink()
            assert run(flow, [permanent, shadow]).returncode == 0  # New preferred entry ahead of the old command.
            assert run("fresh", [permanent, shadow]).returncode == 0
            other.unlink()

            # A different command takes precedence after staging; restore the old executable.
            binary(destination, old)
            kit(b'#!/bin/sh\nif [ ! -e "$TEST_SHADOW" ]; then ln -s /usr/bin/false "$TEST_SHADOW"; fi\necho "aiv 0.6.1"\n')
            failure = run(flow, [shadow, permanent], TEST_SHADOW=str(other))
            assert failure.returncode != 0 and "reverted" in failure.stderr.lower(), (flow, failure.stderr)
            assert other.exists() and destination.read_bytes() == old
            destination.unlink()
            other.unlink()
            failure = run(flow, [shadow, permanent], TEST_SHADOW=str(other))
            assert failure.returncode != 0 and not destination.exists()

            binary(destination, old)
            kit(b'#!/bin/sh\nif [ "$0" = "$TEST_TARGET" ]; then kill -TERM "$PPID"; fi\necho "aiv 0.6.1"\n')
            interrupted = run(flow, [permanent], TEST_TARGET=str(destination))
            assert interrupted.returncode != 0 and destination.read_bytes() == old, (flow, interrupted.stderr)


if Path(sys.argv[0]).name in ("docker", "kubectl", "aiv"):
    recording_tool()
elif sys.argv[1] == "record":
    sys.argv = sys.argv[2:]
    recording_tool()
elif sys.argv[1] == "install":
    check_install(json.load(sys.stdin))
else:
    mode = sys.argv[1]
    command = sys.stdin.read()
    failures = (
        ["missing-kube-state", "stale-origin", "wrong-tls-hosts", "managed-ingress-healthy",
         "managed-ingress-http-drift", "managed-ingress-https-drift", "managed-ingress-missing", "managed-ingress-image-drift",
         "kube-telemetry-dsn", "kube-telemetry-env-override", "kube-telemetry-source", "kube-telemetry-prefix", "kube-telemetry-secret-denied",
         "kube-metastore-claim", "kube-metastore-subpath", "kube-metastore-readonly", "kube-metastore-shadow",
         *LIVE_POD_ERRORS, "kube-live-multiple", "kube-cri-kind", "kube-cri-sudo", "kube-runtime-reader",
         *KUBE_DB_DRIFT, "kube-db-password", "kube-db-source", "kube-db-env", "kube-db-settings", "kube-db-secret-override",
         "kube-image-history-healthy", "kube-image-mirror-healthy", "kube-image-unrecorded", "kube-image-record-drift", "kube-image-custom"]
        if mode == "kubernetes"
        else [
            "missing-state",
            "missing-containers",
            "foreign-container",
            "wrong-bind",
            "missing-volume",
            "swapped-volumes",
        ]
    )
    if mode == "docker":
        failures.extend(["blueprint-name-changed", "blueprint-name-hook", "blueprint-name-db-hook", "blueprint-name-retained", "blueprint-name-fallback",
                         "blueprint-config-only", "blueprint-new-source", "blueprint-ambient-source",
                         "blueprint-readonly-meta", "blueprint-ro-alias", "blueprint-new-db-volume", "blueprint-retained-volume",
                         "blueprint-external-hook"])
    if mode == "docker":
        failures.extend(["blueprint-db-component-image", "blueprint-telemetry-envfile", "blueprint-telemetry-template"])
    if mode == "compose":
        failures.append("stale-state")
    if mode != "kubernetes":
        failures.extend(["blueprint-frontend-port", "gateway-live-bind", "database-extra-network", "blueprint-connectivity-retained"])
        if mode == "docker":
            failures.append("blueprint-backend-network")
        failures.extend(["docker-context-switch", "docker-context-host", "docker-context-explicit", "docker-context-engine-drift"])
        failures.extend(["external-custom-healthy", "managed-settings-module", *(k for k in APP_DRIFT if not k.startswith("seekdb-")), "external-telemetry-dsn", "blueprint-telemetry-dsn",
                         "telemetry-alias-healthy", "blueprint-telemetry-alias-drift", "blueprint-telemetry-prefix-drift",
                         "telemetry-image-cache", "telemetry-image-provider", "telemetry-image-command"])
        if mode == "docker":
            failures.append("external-component-host")
        failures.extend(["external-healthy", "external-stale", "pinned-db-image", "unresolved-db-image",
                         "ambiguous-db-image", "different-db-image", "db-platform-change", "candidate-db-image-change"])
    failures.extend(["kube-diagnosis-schema", "kube-diagnosis-override"] if mode == "kubernetes" else
                    ["blueprint-diagnosis-schema", "diagnosis-live-traces"])
    cases = ["healthy", "stale-overlay", "conflicting-alias", "missing-pin", "wrong-digest"] + failures
    if sys.argv[2:] == ["inputs"]:
        cases = ["blueprint-frozen-inputs"]
    if sys.argv[2:] == ["seekdb"]:
        cases = ["seekdb-healthy", "seekdb-target-host", "seekdb-new-initializer-volume"]
    if len(sys.argv) == 4:
        # Two disjoint batches keep the large CE matrix inside each child process budget.
        part, count = map(int, sys.argv[3].split("/"))
        assert sys.argv[2] == "ce" and 1 <= part <= count
        cases = cases[part-1::count]
    for name in cases:
        with tempfile.TemporaryDirectory() as tmp:
            run(command, mode, Path(tmp).resolve(), name, name in ("docker-context-switch", "docker-context-host", "docker-context-explicit",
                                                                 "healthy", "kube-live-multiple", "kube-cri-kind", "kube-cri-sudo", "kube-runtime-reader", "blueprint-config-only", "blueprint-retained-volume", "blueprint-connectivity-retained",
                                                                 "blueprint-name-retained", "blueprint-name-fallback",
                                                                 "seekdb-healthy", "external-healthy", "external-custom-healthy",
                                                                 "managed-ingress-healthy", "kube-image-history-healthy", "kube-image-mirror-healthy", "pinned-db-image", "telemetry-alias-healthy", "telemetry-image-cache"))
