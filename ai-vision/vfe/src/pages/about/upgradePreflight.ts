import {
  bindKubeCredentials,
  captureBlueprint,
  retainBlueprint,
} from "./upgradeInputs.ts"

// Run on the original deployment host before invoking any CLI lifecycle command.
// The probes inspect selected fields and never print saved vars or container env.
const dockerPreflight = String.raw`import ipaddress, json, os, pathlib, re, subprocess, sys, tempfile, textwrap

mode, workdir, ns, database, blueprint, cli, plan, *config = sys.argv[1:]
plan = pathlib.Path(plan)
backend = "seekdb" if database == "seekdb" else "oceanbase"

def require(ok, message):
    if not ok:
        raise SystemExit("Upgrade stopped: " + message)

def saved(name):
    return json.loads((state / name).read_text())

def docker(*args):
    return subprocess.check_output(["docker", *args], text=True).strip()

def inspect(kind, name):
    result = json.loads(docker(kind, "inspect", name))
    require(len(result) == 1, "ambiguous Docker resource")
    return result[0]

require(ns not in ("", ".", "..") and "/" not in ns, "invalid namespace")
state = (pathlib.Path(workdir) / ns / "state").resolve()
require((state / "vars.json").is_file(), "restore the original CLI settings in " + str(state))
values = saved("vars.json")
require(isinstance(values, dict), "restore the saved CLI settings")
(plan / "saved.json").write_text(json.dumps(values))
if mode == "docker":
    meta = saved("meta.json")
    require(meta.get("namespace") == ns and meta.get("datastoreBackend") == backend, "namespace or datastore differs")
    original = meta.get("blueprint", "")
    require(blueprint or original == "(built-in)", "use the original blueprint")
    names = meta["containers"]
    roles = {"frontend":"fe", "backend":"be", "diagnosis":"agentlens", "ingest-gateway":"antcollector-gw", "data-backend":"signoz-ob"}
    managed = "oceanbase" in names
    configured = values.get("DATABASE_MANAGED", values.get("OB_MANAGED"))
    if configured is not None or not blueprint:
        expected_managed = str(configured).strip().lower() not in ("false", "0", "no", "off")
        require(managed == expected_managed, "database ownership disagrees with saved settings")
    owner, service = "aivision.forge.namespace", "aivision.forge.component"
else:
    identity = saved(".compose-state.json")
    require(identity.get("namespace") == ns and pathlib.Path(identity["state_dir"]).resolve() == state and identity.get("backend") == backend, "restore the original Compose identity")
    pointer = saved(".compose-cli.json")
    bundle = pathlib.Path(pointer["bundle"]).resolve()
    require(pointer.get("schema") == 1 and pointer.get("status") == "ready" and bundle.parent == state / "compose/bundles"
            and (bundle / "compose.yaml").is_file(), "restore the last ready CLI-managed Compose bundle")
    sidecar = json.loads((bundle / ".cli-vars.json").read_text())
    require(sidecar.get("schema") == 1 and sidecar.get("namespace") == ns and pathlib.Path(sidecar["state_dir"]).resolve() == state
            and sidecar.get("vars") == values, "saved Compose settings disagree with the last deployment bundle")
    roles = {k:k for k in ("frontend","backend","diagnosis","ingest-gateway","data-backend")}
    managed = identity["managed"]
    require(isinstance(managed, bool), "unknown database ownership")
    owner, service = "com.docker.compose.project", "com.docker.compose.service"
    expected_meta = identity["metadata_mounts"]["data-backend"]
if managed:
    roles["database"] = "oceanbase" if mode == "docker" else "database"

resources = {}
for role, key in roles.items():
    if mode == "docker":
        name = names[key]
    else:
        matches = docker("ps", "-aq", "--filter", "label=" + owner + "=" + ns, "--filter", "label=" + service + "=" + key).splitlines()
        require(len(matches) == 1, "missing or ambiguous service " + role)
        name = matches[0]
    obj = inspect("container", name)
    labels = obj["Config"].get("Labels") or {}
    require(obj.get("Id") and labels.get(owner) == ns and labels.get(service) == key, "wrong owner for " + role)
    resources[role] = obj

db_fields = ("DB_ENGINE", "DB_NAME", "DB_HOST", "DB_PORT", "DB_USER", "DB_PASSWORD")
provider_key = "SIGNOZ_TELEMETRYSTORE_PROVIDER"
dsn_key = "SIGNOZ_TELEMETRYSTORE_OCEANBASE_DSN"
prefix_key = "SIGNOZ_TELEMETRYSTORE_OCEANBASE_TABLE__PREFIX"
store_fields = (provider_key, dsn_key, prefix_key, "STORAGE")
diagnosis_urls = ("AGENTLENS_OB_URL", "SIGNOZ_OB_URL")
diagnosis_fields = diagnosis_urls + ("SIGNOZ_SPANS_TABLE",)

def connection_env(rows, fields, rendered=False, defaults=(), case_insensitive=False):
    # Docker overrides image env by exact name. SigNoz then folds the suffix of
    # SIGNOZ_ keys to lowercase, making differently cased duplicates ambiguous.
    selected = {}
    def key(name):
        return name.upper() if case_insensitive or name.startswith("SIGNOZ_") else name
    for source, unescape in ((defaults, False), (rows, rendered)):
        seen = set()
        for name, value in source:
            if key(name) not in fields:
                continue
            require(name not in seen and isinstance(value, str), "verify the ambiguous database connection settings")
            seen.add(name)
            if unescape:
                require("$" not in value.replace("$$", ""), "use the original maintenance procedure for an unresolved connection setting")
                value = value.replace("$$", "$")
            selected[name] = value
    result = {key(name): value for name, value in selected.items()}
    require(len(result) == len(selected), "verify the ambiguous database connection settings")
    return result

def container_env(config):
    for row in config.get("Env") or []:
        name, sep, value = row.partition("=")
        if sep:
            yield name, value

def telemetry_store(env):
    # The published SigNoz gives the historical STORAGE variable precedence.
    provider = env.get("STORAGE") or env.get(provider_key)
    require(provider == "oceanbase" and env.get(dsn_key),
            "use the original maintenance procedure to verify the SigNoz telemetry-store provider and connection")
    return provider, env[dsn_key], env.get(prefix_key, "signoz")

def verify_signoz_command(entrypoint, command):
    require(entrypoint == ["/app/signoz"] and command == ["server"],
            "use the original maintenance procedure for a custom SigNoz entrypoint, command or configuration file")

require(resources["data-backend"]["State"]["Running"], "start or verify the original running SigNoz container")
current_signoz = resources["data-backend"]["Config"]
verify_signoz_command(current_signoz.get("Entrypoint"), current_signoz.get("Cmd"))
live_store = telemetry_store(connection_env(container_env(current_signoz), store_fields))
require(resources["backend"]["State"]["Running"], "verify the running application backend")
application_fields = db_fields + ("DJANGO_SETTINGS_MODULE",)
def verify_application_startup(entrypoint, command):
    require(entrypoint in (["/usr/local/bin/docker-entrypoint.sh"], ["/app/docker-entrypoint.sh"]) and not command,
            "use the original maintenance procedure for a custom application startup")

def verify_application_settings(env):
    require(env.get("DJANGO_SETTINGS_MODULE", "aivision_backend.settings") == "aivision_backend.settings",
            "use the original maintenance procedure for a custom Django settings module")
    require(all(env.get(key) for key in db_fields), "verify the application database settings on this host")
    require(not any(env[key].startswith("$") for key in db_fields),
            "use the original maintenance procedure for indirect Django database settings")

current_app = resources["backend"]["Config"]
verify_application_startup(current_app.get("Entrypoint"), current_app.get("Cmd"))
live = connection_env(container_env(current_app), application_fields)
verify_application_settings(live)
def diagnosis_database(env):
    # Settings and Alembic use the same explicit business URL. If it is
    # absent, image dotenv files and DB_* determine the effective connection.
    require(all(re.fullmatch(r"mysql\+pymysql://[^\s/?#]+@[^\s/?#]+/[^\s/?#]+(?:\?[^\s#]*)?", env.get(key, "")) for key in diagnosis_urls),
            "use the original maintenance procedure to verify the diagnosis database URLs")
    return tuple(env[key] for key in diagnosis_urls) + (env.get("SIGNOZ_SPANS_TABLE", "signoz_traces"),)

def verify_diagnosis_startup(entrypoint, command):
    require(entrypoint in (["/app/agentlens-entrypoint"], ["/usr/local/bin/agentlens-entrypoint"]) and not command,
            "use the original maintenance procedure for a custom diagnosis startup")

require(resources["diagnosis"]["State"]["Running"], "verify the running diagnosis service")
current_diagnosis = resources["diagnosis"]["Config"]
verify_diagnosis_startup(current_diagnosis.get("Entrypoint"), current_diagnosis.get("Cmd"))
live_diagnosis = diagnosis_database(connection_env(container_env(current_diagnosis), diagnosis_fields, case_insensitive=True))
if not managed:
    if mode == "compose":
        db = identity["database"]
        expected_db = (db["OB_HOST"], db["OB_HOST_PORT"], db["OB_USER"])
    else:
        db_host = values.get("DATABASE_HOST", values.get("OB_HOST"))
        db_port = values.get("DATABASE_HOST_PORT", values.get("OB_HOST_PORT", None if blueprint else "2881"))
        db_user = values.get("DATABASE_USER", values.get("OB_USER"))
        if not db_user and not blueprint:
            db_user = "root" if backend == "seekdb" else "root@" + values.get("OB_TENANT", "aivision")
        expected_db = (db_host, db_port, db_user)
    require(all(expected_db) and expected_db == tuple(live.get(k) for k in ("DB_HOST", "DB_PORT", "DB_USER")),
            "restore and verify the running external database connection before upgrading")
    require(values.get("OB_TENANT_PASSWORD") and values["OB_TENANT_PASSWORD"] == live.get("DB_PASSWORD"),
            "restore the current external database credential on this host")

# Bind the override to the running image ID. Looking up the old tag could
# select a newer image after a pull, including when IMAGE_PULL=always.
def platform(value):
    return {"linux/arm64": "linux/arm64/v8", "linux/amd64": "linux/amd64/v1"}.get(value, value)

def image_platform(image):
    return image["Os"] + "/" + image["Architecture"] + ("/" + image["Variant"] if image.get("Variant") else "")

default_platform = os.environ.get("DOCKER_DEFAULT_PLATFORM") or docker("version", "--format", "{{.Server.Os}}/{{.Server.Arch}}")
db_pin = ""
if managed:
    db = resources["database"]
    image_id, original = db["Image"], db["Config"]["Image"]
    require(db["State"]["Running"] and re.fullmatch(r"sha256:[0-9a-f]{64}", image_id), "identify the running database image")

    def repository(ref):
        path, _, name = ref.split("@", 1)[0].rpartition("/")
        repo = (path + "/" if path else "") + name.split(":")[0]
        for prefix in ("docker.io/", "index.docker.io/"):
            if repo.startswith(prefix):
                repo = repo[len(prefix):]
        return repo if "/" in repo else "library/" + repo

    if "@" in original:
        candidates = [original]
    else:
        image = inspect("image", image_id)
        candidates = sorted({ref for ref in image.get("RepoDigests") or [] if repository(ref) == repository(original)})
    require(len(candidates) == 1 and re.fullmatch(r"[a-z0-9][a-zA-Z0-9._/:-]*@sha256:[0-9a-f]{64}", candidates[0]),
            "establish one immutable digest from the running database image's repository")
    db_pin = candidates[0]
    pinned = inspect("image", db_pin)
    require(pinned.get("Id") == image_id, "the database digest does not resolve to the running image")
    running_platform = image_platform(pinned)
    require(platform(default_platform) == platform(running_platform), "the target Docker platform differs from the running database image")

def mount(role, destination):
    matches = [m for m in resources[role]["Mounts"] if m.get("Destination") == destination]
    require(len(matches) == 1, "missing persistent mount " + destination)
    return matches[0]

def release_image_config(image, target_platform, role):
    require(isinstance(target_platform, str) and re.fullmatch(r"[a-z0-9_.-]+/[a-z0-9_.-]+(?:/[a-z0-9_.-]+)?", target_platform),
            "verify the target " + role + " platform")
    def cached():
        # The first form works on older Engines. An index can contain multiple
        # local variants on newer Engines, so request the specific one if needed.
        for selection in ([], ["--platform", target_platform]):
            run = subprocess.run(["docker", "image", "inspect", *selection, image],
                                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            if run.returncode:
                return None
            images = json.loads(run.stdout)
            if len(images) == 1 and platform(image_platform(images[0])) == platform(target_platform):
                return images[0].get("Config")
    config = cached()
    if config is None:
        print("Caching the verified " + role + " image to inspect its database settings.", file=sys.stderr)
        run = subprocess.run(["docker", "pull", "--platform", target_platform, image],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        require(run.returncode == 0, "cache the prepared " + role + " image on this host and retry: docker pull --platform " + target_platform + " " + image)
        config = cached()
    require(isinstance(config, dict), "verify the prepared " + role + " image for the deployment platform")
    return config

def verify_container_targets(model):
    # Product Compose always attaches services to its named stack. Native Docker
    # passes component.network and each component port to docker run directly.
    components = {item["name"]: item for item in native_bp["components"]} if mode == "docker" else {}
    normalized_names = False
    for role, key in roles.items():
        target = model.get("services", {}).get(role)
        require(isinstance(target, dict), "identify the target " + role + " service")
        network_reason = "target " + role + " network differs from the running container"
        declared = target.get("networks")
        require(isinstance(declared, (list, dict)) and declared, network_reason)
        networks = {model.get("networks", {}).get(name, {}).get("name") for name in declared}
        container = resources[role]
        if mode == "docker":
            require(key in components, "identify the original " + role + " component")
            component = components[key]
            declared_name = component.get("containerName")
            if declared_name is None or declared_name == "":
                # Native ContainerName supplies this fallback; product Compose emits an empty name.
                name = ns + "-" + key
                target["container_name"] = name
                normalized_names = True
            else:
                require_global_template(declared_name)
                name = target.get("container_name")
            require(isinstance(name, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", name)
                    and container.get("Name") == "/" + name, "target " + role + " container name differs from the running container")
            # Native bootstrap/initialization also addresses the backend/database through its global name.
            hooks = {"backend": ("BE_CONTAINER", "BACKEND_CONTAINER"), "database": ("OB_CONTAINER", "DATABASE_CONTAINER")}
            if role in hooks and declared_name != "$" + "{" + hooks[role][0] + "}":
                keys = hooks[role]
                hook_names = [values[k] for k in keys if k in values] or [native_vars[k] for k in keys if k in native_vars]
                require(hook_names and all(v == name for v in hook_names),
                        "target " + role + " lifecycle container name differs from the running container")
        if original_bp:
            network = component.get("network")
            if network and network != "$" + "{DOCKER_NETWORK}":
                require(isinstance(network, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", network),
                        "use the original maintenance procedure for a custom Docker network template")
                networks = {network}
            for spec in component.get("ports", []):
                require_global_template(spec)
        active = container.get("NetworkSettings") or {}
        require(None not in networks and networks == set(active.get("Networks") or {}), network_reason)

        reason = "target " + role + " published ports differ from the running container"
        def binding(ip, published, target_port, protocol):
            require(protocol in ("tcp", "udp", "sctp") and
                    all(str(p).isdigit() and 0 < int(p) <= 65535 for p in (published, target_port)), reason)
            try:
                address = str(ipaddress.ip_address(ip)) if ip else ""
            except ValueError:
                raise SystemExit("Upgrade stopped: " + reason)
            return (address, int(published), int(target_port), protocol)

        expected = set()
        for spec in target.get("ports", []):
            # A private product export contains Docker short syntax. A range or
            # ephemeral host port cannot guarantee the same published endpoint.
            require(isinstance(spec, str), reason)
            ports, _, protocol = spec.partition("/")
            parts = ports.rsplit(":", 2)
            require(len(parts) >= 2, "use the original maintenance procedure for dynamically published ports")
            ip = parts[0] if len(parts) == 3 else ""
            if ip.startswith("[") and ip.endswith("]"):
                ip = ip[1:-1]
            expected.add(binding(ip, parts[-2], parts[-1], protocol or "tcp"))

        def inspected(rows):
            require(isinstance(rows, dict) or (not expected and rows is None), reason)
            result = set()
            for endpoint, mappings in (rows or {}).items():
                port, _, protocol = endpoint.partition("/")
                for mapping in mappings or []:
                    result.add(binding(mapping["HostIp"], mapping["HostPort"], port, protocol))
            return result

        configured = inspected((container.get("HostConfig") or {}).get("PortBindings"))
        published = inspected(active.get("Ports"))
        # An unspecified host IP can resolve to both IPv4 and IPv6 wildcards.
        # Explicit IPs (especially loopback) must remain bound to that exact IP.
        effective = {("", *b[1:]) if b[0] in ("0.0.0.0", "::") and ("", *b[1:]) in expected else b for b in published}
        require(configured == expected and effective == expected, reason)
    return normalized_names

def render_target(overrides):
    # "generate" uses the target CLI's blueprint, saved namespace vars and final overrides.
    # Files may contain credentials. Keep them private and discard them after reading.
    with tempfile.TemporaryDirectory(prefix="aiv-upgrade-render-") as folder:
        args = [cli, "generate", "--target", "compose", "--namespace", ns, "--workdir", workdir, "--output", folder]
        if blueprint:
            args.extend(["--file", blueprint])
        run = subprocess.run(args + overrides, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        require(run.returncode == 0, "the target CLI could not render the selected blueprint and settings")
        file = pathlib.Path(folder) / "compose.yaml"
        # Compare the literal private export before Compose interpolation or re-escaping.
        model = read_blueprint(file)
        if verify_container_targets(model):
            # Compose rejects the empty names emitted for native Docker fallbacks.
            file.write_text(json.dumps(model))
        services = model.get("services", {})
        def target_environment(role, fields, defaults=(), case_insensitive=False):
            env = services.get(role, {}).get("environment", {})
            require(isinstance(env, dict), "verify the target database environment")
            return connection_env(env.items(), fields, rendered=True, defaults=defaults, case_insensitive=case_insensitive)

        signoz = services.get("data-backend", {})
        images = json.loads((pathlib.Path(cli).parent / "release-manifest.json").read_bytes())["images"]
        image = images["signoz-ob"]
        require(signoz.get("image") == image, "verify the target data-backend image against the prepared release")
        require(not signoz.get("env_file"), "use the original maintenance procedure for a SigNoz environment file")
        defaults = release_image_config(image, signoz.get("platform") or default_platform, "data-backend")
        # Overriding an entrypoint also clears the image command unless one is supplied.
        entrypoint = signoz.get("entrypoint", defaults.get("Entrypoint"))
        command = signoz.get("command", None if "entrypoint" in signoz else defaults.get("Cmd"))
        verify_signoz_command(entrypoint, command)
        require(telemetry_store(target_environment("data-backend", store_fields, container_env(defaults))) == live_store,
                "target SigNoz telemetry-store connection differs from the running one")
        app = services.get("backend", {})
        require(not app.get("env_file"), "use the original maintenance procedure for an application environment file")
        image = images["aivision-be"]
        require(app.get("image") == image, "verify the target backend image against the prepared release")
        defaults = release_image_config(image, app.get("platform") or default_platform, "backend")
        verify_application_startup(app.get("entrypoint", defaults.get("Entrypoint")),
                                   app.get("command", None if "entrypoint" in app else defaults.get("Cmd")))
        target = target_environment("backend", application_fields, container_env(defaults))
        verify_application_settings(target)
        for key in db_fields:
            require(target[key] == live[key], "target application database connection differs from the running one (" + key + ")")
        diagnosis = services.get("diagnosis", {})
        image = images["agentlens"]
        require(diagnosis.get("image") == image and not diagnosis.get("env_file"),
                "verify the target diagnosis image and environment against the prepared release")
        defaults = release_image_config(image, diagnosis.get("platform") or default_platform, "diagnosis")
        verify_diagnosis_startup(diagnosis.get("entrypoint", defaults.get("Entrypoint")),
                                 diagnosis.get("command", None if "entrypoint" in diagnosis else defaults.get("Cmd")))
        target = target_environment("diagnosis", diagnosis_fields, container_env(defaults), case_insensitive=True)
        require(diagnosis_database(target) == live_diagnosis, "target diagnosis database connection differs from the running one")
        # Compose config normalizes the target service model without a running daemon.
        version = subprocess.run(["docker", "compose", "version"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if version.returncode == 0:
            compose = subprocess.run(["docker", "compose", "--env-file", os.devnull, "--file", str(file),
                                      "--profile", "*", "config", "--format", "json"],
                                     env={k:v for k,v in os.environ.items() if not k.startswith("COMPOSE_")},
                                     stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            require(compose.returncode == 0, "Docker Compose could not resolve the private target render")
            return json.loads(compose.stdout)
        # Standalone Docker hosts can read the same private product export using PyYAML.
        require("x-aivision" in model, "use the original maintenance procedure for a non-product blueprint")
        for entry in model["services"].values():
            entry["image"] = entry.get("image", "").replace("$$", "$")
        for volume in model.get("volumes", {}).values():
            if volume and "name" in volume:
                volume["name"] = volume["name"].replace("$$", "$")
        for role in ("data-backend", "database", "database-initialize"):
            if role not in model["services"]:
                continue
            entry = model["services"][role]
            mounts = []
            for spec in entry.get("volumes", []):
                parts = spec.split(":") if isinstance(spec, str) else []
                require(len(parts) in (2, 3) and (len(parts) == 2 or parts[2] in ("ro", "rw")),
                        "ambiguous mount in the target product render")
                source, target = (v.replace("$$", "$") for v in parts[:2])
                mounts.append({"source":source, "target":target, "type":"volume" if source in model.get("volumes", {}) else "bind",
                               "read_only":len(parts) == 3 and parts[2] == "ro"})
            entry["volumes"] = mounts
        return model

def read_blueprint(path):
    source = pathlib.Path(path).read_text()
    try:
        import yaml
    except ImportError:
        # A Compose extension preserves the original YAML structure.
        with tempfile.TemporaryDirectory(prefix="aiv-upgrade-blueprint-") as folder:
            file = pathlib.Path(folder) / "compose.yaml"
            file.write_text("name: aivprobe\nservices: {}\nx-blueprint:\n" + textwrap.indent(source, "  "))
            run = subprocess.run(["docker", "compose", "--env-file", os.devnull, "--file", str(file), "config",
                                  "--no-interpolate", "--format", "json"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                 env={k:v for k,v in os.environ.items() if not k.startswith("COMPOSE_")})
            require(run.returncode == 0, "reading the original blueprint requires Docker Compose v2 or Python PyYAML")
            return json.loads(run.stdout)["x-blueprint"]
    try:
        return yaml.safe_load(source)
    except yaml.YAMLError:
        raise SystemExit("Upgrade stopped: could not read the original deployment blueprint")

original_bp = read_blueprint(blueprint) if mode == "docker" and blueprint else None
if blueprint or mode == "docker":
    builtin_file = plan / "builtin.yaml"
    result = subprocess.run([cli, "gen", "-o", str(builtin_file)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    require(result.returncode == 0, "could not establish the target product blueprint")
    builtin = read_blueprint(builtin_file)
if mode == "docker":
    native_bp = original_bp or builtin
    native_vars = native_bp.get("config", {}).get("vars", {})
    # Docker expands component and host variables that the product Compose export omits.
    common = set(native_vars) | set(values) | {
        "NAMESPACE", "SOURCE_ROOT", "WORKDIR", "STATE_DIR", "LOG_DIR", "ARTIFACT_DIR", "OB_IMAGE", "DATABASE_IMAGE"}
    common -= {"COMPONENT", "COMPONENT_KIND", "COMPONENT_REPO", "COMPONENT_DIR", "CONTAINER_NAME"}
    def require_global_template(value):
        token = re.compile(r"\$\{([A-Za-z_][A-Za-z_0-9]*)\}")
        require(isinstance(value, str) and "$" not in token.sub("", value) and set(token.findall(value)) <= common,
                "use the original maintenance procedure for a component or environment-dependent Docker template")
if original_bp is not None:
    signoz = [item for item in original_bp["components"] if item.get("name") == "signoz-ob"]
    require(len(signoz) == 1, "identify the data-backend component in the original blueprint")
    def check_storage_templates(component):
        for spec in component.get("volumes", []) + component.get("mounts", []):
            require_global_template(spec)
        # The product export projects source, destination and readonly. Docker also
        # accepts options such as ro and volume-subpath that it cannot represent.
        for spec in component.get("mounts", []):
            require(all(field.partition("=")[0] in ("type", "src", "source", "dst", "target", "destination", "readonly")
                        for field in spec.split(",")), "use the original maintenance procedure for custom Docker mount options")
    check_storage_templates(signoz[0])

    def environment_templates(component, fields, case_insensitive=False):
        declared = component.get("env", {})
        require(isinstance(declared, dict) and all(isinstance(k, str) and "$" not in k for k in declared),
                "use the original maintenance procedure for dynamically named Docker environment keys")
        selected = connection_env(((k, str(v)) for k, v in declared.items()), fields, case_insensitive=case_insensitive)
        for value in selected.values():
            require_global_template(value)
        return selected

    # The Docker runtime reads envFile and component-local expansions. Product
    # Compose omits envFile and expands values with global variables alone.
    require(not signoz[0].get("envFile"), "use the original maintenance procedure for a SigNoz environment file")
    require_global_template(signoz[0].get("image"))
    verify_signoz_command(signoz[0].get("entrypoint") or ["/app/signoz"], signoz[0].get("command") or ["server"])
    declared_store = environment_templates(signoz[0], store_fields)
    require(dsn_key in declared_store and (provider_key in declared_store or "STORAGE" in declared_store),
            "use the original maintenance procedure for telemetry-store settings inherited from an image")

    if managed:
        entries = [c for c in original_bp["components"] if c.get("name") == "oceanbase"]
        require(len(entries) == 1, "identify the original database blueprint component")
        require_global_template(entries[0].get("image"))
        check_storage_templates(entries[0])

    entries = [c for c in original_bp["components"] if c.get("name") == "be"]
    require(len(entries) == 1, "identify the original backend blueprint component")
    app = entries[0]
    require(not app.get("envFile"), "use the original maintenance procedure for an application environment file")
    require_global_template(app.get("image"))
    if app.get("entrypoint") or app.get("command"):
        verify_application_startup(app.get("entrypoint"), app.get("command"))
    declared = environment_templates(app, application_fields)
    require(all(key in declared for key in db_fields),
            "use the original maintenance procedure for application database settings inherited from an env file or image")
    entries = [c for c in original_bp["components"] if c.get("name") == "agentlens"]
    require(len(entries) == 1 and not entries[0].get("envFile"), "verify the original diagnosis component and environment")
    diagnosis = entries[0]
    require_global_template(diagnosis.get("image"))
    # The CLI derives OB_USER_URL from the final OB_USER for product blueprints.
    if "OB_BACKEND" in original_bp.get("config", {}).get("vars", {}):
        common.add("OB_USER_URL")
    declared = environment_templates(diagnosis, diagnosis_fields, case_insensitive=True)
    require(all(key in declared for key in diagnosis_urls),
            "use the original maintenance procedure for diagnosis database settings inherited from a file or image")

if blueprint:
    # aiv loads a standalone YAML document. Host-side hooks, environment files
    # and additional config mounts cannot be captured by copying that document.
    custom = original_bp if original_bp is not None else read_blueprint(blueprint)
    stock = {item["name"]:item for item in builtin["components"]}
    reason = "use the original maintenance procedure for a blueprint with external configuration or custom lifecycle hooks"
    require(custom.get("config", {}).get("tools") == builtin.get("config", {}).get("tools"), reason)
    require("BLUEPRINT_PATH" not in json.dumps([custom, values]), reason)
    for item in custom["components"]:
        name = item["name"]
        original = stock.get(name)
        require(original is not None, reason)
        flexible = {"name", "title", "ports", "enabled", "env", "image", "memoryLimit", "network", "containerName"}
        if name in ("signoz-ob", "oceanbase"):
            flexible |= {"mounts", "volumes"}
            destinations = {"/var/lib/signoz"} if name == "signoz-ob" else {"/root/ob", "/root/.obd/cluster", "/var/lib/seekdb"}
            for mount_spec in item.get("mounts", []):
                targets = [pair.split("=", 1)[1] for pair in mount_spec.split(",") if pair.partition("=")[0] in ("dst", "target", "destination")]
                require(len(targets) == 1 and targets[0] in destinations, reason)
            for volume in item.get("volumes", []):
                require(len(volume.split(":")) >= 2 and volume.split(":")[1] in destinations, reason)
        require(all(item.get(key) == original.get(key) for key in (set(item) | set(original)) - flexible), reason)
    defaults = builtin.get("config", {}).get("vars", {})
    settings = {**custom.get("config", {}).get("vars", {}), **values}
    require(all(value == defaults.get(key) for key,value in settings.items() if key.endswith(("_CMD", "_SCRIPT", "_FILE"))), reason)

candidate = render_target(config + (["--var", "OB_IMAGE=" + db_pin] if db_pin else []))
services = candidate["services"]
require(("database" in services) == managed, "target database ownership differs from the running deployment")
if managed:
    for role in (["database", "database-initialize"] if database == "seekdb" else ["database"]):
        service = services.get(role, {})
        require(service.get("image") == db_pin and platform(service.get("platform") or default_platform) == platform(running_platform),
                "the target " + role + " service will not use the running database image and platform")
require("data-backend" in services, "could not identify the target data-backend service")
def target_mount(role, destination, kind):
    matches = [m for m in services[role].get("volumes", []) if m.get("target") == destination]
    require(len(matches) == 1 and matches[0].get("type") == kind, "target " + role + " requires one " + kind + " at " + destination)
    require(matches[0].get("read_only", False) is False, "target " + role + " mount must be writable at " + destination)
    return matches[0]

source = pathlib.Path(target_mount("data-backend", "/var/lib/signoz", "bind")["source"])
metastore = mount("data-backend", "/var/lib/signoz")
require(metastore.get("RW") is True, "running metastore mount must be writable")
require(source.is_absolute() and source.is_dir() and metastore["Type"] == "bind" and
        pathlib.Path(metastore["Source"]).resolve() == source.resolve(), "target metastore bind differs from the running container")
if mode == "compose":
    require(pathlib.Path(expected_meta).resolve() == source.resolve(), "target metastore bind differs from the saved Compose project")

if mode == "compose":
    runtime = mount("diagnosis", "/run/aivision")
    name = identity["volumes"]["runtime"]
    require(runtime["Type"] == "volume" and runtime["Name"] == name and inspect("volume", name)["Name"] == name, "runtime volume differs from saved storage")
if managed:
    expected = ([("/var/lib/seekdb", "aivforge-seekdb-data-")] if database == "seekdb" else
                [("/root/ob", "aivforge-ob-data-"), ("/root/.obd/cluster", "aivforge-ob-config-")])
    for index, (destination, prefix) in enumerate(expected):
        actual = mount("database", destination)
        name = actual.get("Name")
        require(actual["Type"] == "volume" and name and actual.get("RW") is True, "running database requires a writable named volume at " + destination)
        if mode == "compose" or not blueprint:
            expected_name = prefix + ns if mode == "docker" else identity["volumes"].get("database-data-" + str(index))
            require(name == expected_name, "unexpected database volume at " + destination)
        for role in (["database", "database-initialize"] if database == "seekdb" else ["database"]):
            planned = target_mount(role, destination, "volume")
            resource = candidate.get("volumes", {}).get(planned.get("source")) or {}
            require(resource.get("name") == name and not (planned.get("volume") or {}).get("subpath"),
                    "target " + role + " volume differs from the running database at " + destination)
        require(inspect("volume", name)["Name"] == name, "missing database volume")
print("Verified existing " + ns + " containers and persistent storage.", file=sys.stderr)
print(db_pin)`

const kubernetesPreflight = String.raw`import base64, hashlib, ipaddress, json, os, pathlib, re, secrets, subprocess, sys

context, ns, plan = sys.argv[1:]
def require(ok, reason):
    if not ok:
        raise SystemExit("Upgrade stopped: " + reason)

def get(kind, name=None, cluster=False, selector=None):
    args = ["kubectl", "--context", context]
    if not cluster:
        args += ["--namespace", ns]
    selection = ["-l", selector] if selector else [name]
    resource = kind + ("/" + name if name else "")
    result = subprocess.run(args + ["get", kind] + selection + ["-o", "json"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    require(result.returncode == 0, "cannot read " + resource + " in the selected cluster")
    try:
        return json.loads(result.stdout)
    except ValueError:
        raise SystemExit("Upgrade stopped: cannot verify " + resource)

def pod_spec(deployment):
    return get("deployment", deployment)["spec"]["template"]["spec"]

def container(deployment, name, pod=None):
    if pod is None:
        pod = pod_spec(deployment)
    found = [c for c in pod.get("containers", []) if c.get("name") == name]
    require(len(found) == 1, "cannot identify the expected container in Deployment/" + deployment)
    return found[0]

def secret_value(data, key, reason="restore the original Kubernetes trace-store credentials before upgrading"):
    try:
        value = base64.b64decode(data.get(key, ""), validate=True)
    except (ValueError, TypeError):
        value = b""
    require(value, reason)
    return value

uid = get("namespace", "kube-system", True)["metadata"]["uid"]
require(uid and "/" not in ns and ns not in ("", ".", ".."), "invalid cluster or namespace")
cluster_key = hashlib.sha256(uid.encode()).hexdigest()[:32]
path = pathlib.Path.home() / ".aivision/deploy/kubernetes" / cluster_key / ns / "config.json"
require(path.is_file(), "restore the original cluster and namespace config.json on this host")
v = json.loads(path.read_text())
(pathlib.Path(plan) / "saved.json").write_text(json.dumps(v))
fields = ("PUBLIC_SCHEME", "PUBLIC_HOST", "PUBLIC_PORT", "INGRESS_CLASS", "INGRESS_CONTROLLER", "INGRESS_TLS_SECRET", "OB_IMAGE", "STORAGE_CLASS")
require(isinstance(v, dict) and all(k in v for k in fields), "incomplete saved Kubernetes settings")
host = v["PUBLIC_HOST"]
try:
    address = ipaddress.ip_address(host)
    origin_host = "[" + host + "]" if address.version == 6 else host
    ingress_host = ""
except ValueError:
    origin_host = ingress_host = host
origin = v["PUBLIC_SCHEME"] + "://" + origin_host + ":" + v["PUBLIC_PORT"]
backend_config = get("configmap", "aivision-backend")["data"]
require(backend_config["SITE_URL"] == origin, "public origin differs from saved settings")
ingress = get("ingress", "aivision")["spec"]
tls = [(t.get("secretName"), t.get("hosts")) for t in ingress.get("tls") or []]
require(ingress["ingressClassName"] == v["INGRESS_CLASS"] and ingress["rules"][0].get("host", "") == ingress_host
        and tls == ([(v["INGRESS_TLS_SECRET"], [ingress_host])] if v["PUBLIC_SCHEME"] == "https" else []), "ingress or TLS differs from saved settings")
require(v["INGRESS_CONTROLLER"] in ("managed", "existing"), "unknown ingress controller mode")
if v["INGRESS_CONTROLLER"] == "managed":
    image = container("aivision-ingress", "traefik").get("image")
    require(isinstance(image, str) and image and image == v.get("INGRESS_IMAGE"),
            "managed ingress controller image differs from the saved configuration; reconcile it before upgrading")
    service = get("service", "aivision-ingress")["spec"]
    expected = {"web": (80, int(v["INGRESS_HTTP_NODE_PORT"])), "websecure": (443, int(v["INGRESS_HTTPS_NODE_PORT"]))}
    ports = service.get("ports") or []
    require(service.get("type") == "NodePort" and len(ports) == len(expected)
            and all(port.get("protocol", "TCP") == "TCP" for port in ports)
            and {p["name"]: (p["port"], p.get("nodePort")) for p in ports} == expected,
            "managed ingress NodePorts differ from saved settings; reconcile the live HTTP and HTTPS ports before upgrading")
pvc = get("pvc", "signoz-metastore")
require(not pvc.get("metadata", {}).get("deletionTimestamp") and pvc["status"]["phase"] == "Bound"
        and pvc["spec"].get("volumeName") and pvc["spec"].get("storageClassName") == v["STORAGE_CLASS"]
        and pvc["spec"].get("volumeMode", "Filesystem") == "Filesystem", "metastore PVC binding or storage class differs")
def verify_metastore(spec):
    signoz = container("signoz-ob", "signoz-ob", spec)
    reason = "verify that /var/lib/signoz mounts the whole writable signoz-metastore PVC before upgrading"
    destination = pathlib.PurePosixPath("/var/lib/signoz")
    overlap = []
    for mount in signoz.get("volumeMounts", []):
        path = pathlib.PurePosixPath(mount.get("mountPath", ""))
        require(path.is_absolute() and ".." not in path.parts, reason)
        if path == destination or destination in path.parents or path in destination.parents:
            overlap.append(mount)
    require(len(overlap) == 1, reason)
    mount = overlap[0]
    require(pathlib.PurePosixPath(mount["mountPath"]) == destination and not mount.get("readOnly")
            and not mount.get("subPath") and not mount.get("subPathExpr")
            and mount.get("mountPropagation", "None") == "None", reason)
    volumes = [v for v in spec.get("volumes", []) if v.get("name") == mount.get("name")]
    require(len(volumes) == 1, reason)
    claim = volumes[0].get("persistentVolumeClaim") or {}
    require(claim.get("claimName") == "signoz-metastore" and not claim.get("readOnly"), reason)
    return signoz

rollout_reason = "verify a completed SigNoz rollout and the Pods serving the original metastore before upgrading"
def controller(meta, kind):
    owners = [ref for ref in meta.get("ownerReferences", []) if ref.get("controller") is True]
    require(len(owners) == 1 and owners[0].get("kind") == kind and owners[0].get("uid")
            and re.fullmatch(r"[a-z0-9][a-z0-9.-]*", owners[0].get("name", "")), rollout_reason)
    return owners[0]["name"], owners[0]["uid"]

deployment = get("deployment", "signoz-ob")
meta, spec, status = deployment["metadata"], deployment["spec"], deployment.get("status", {})
signoz_containers = [verify_metastore(spec["template"]["spec"])]
desired = spec.get("replicas", 1)
require(meta.get("uid") and not meta.get("deletionTimestamp") and not spec.get("paused")
        and meta.get("generation", 0) > 0 and status.get("observedGeneration") == meta["generation"]
        and desired > 0 and all(status.get(k) == desired for k in ("replicas", "updatedReplicas", "readyReplicas", "availableReplicas"))
        and not status.get("unavailableReplicas") and not status.get("terminatingReplicas"), rollout_reason)
for condition in status.get("conditions", []):
    if condition.get("type") in ("Available", "Progressing"):
        require(condition.get("status") == "True", rollout_reason)
selector = {"app":"signoz-ob"}
service = get("service", "signoz-ob")["spec"]
require(spec.get("selector", {}).get("matchLabels") == selector and not spec["selector"].get("matchExpressions")
        and service.get("selector") == selector and service.get("type") != "ExternalName"
        and not service.get("publishNotReadyAddresses"), rollout_reason)
# The template can already point to the target claim while an old ReplicaSet
# serves traffic. Inspect the Service's active Pods, then verify their controller UIDs.
pods = get("pods", selector="app=signoz-ob").get("items", [])
active = [p for p in pods if p.get("status", {}).get("phase") not in ("Succeeded", "Failed")]
require(len(active) == desired, rollout_reason)
owners = set()
for pod in active:
    pod_meta, pod_status = pod.get("metadata", {}), pod.get("status", {})
    ready = [c.get("status") for c in pod_status.get("conditions", []) if c.get("type") == "Ready"]
    require(not pod_meta.get("deletionTimestamp") and pod_status.get("phase") == "Running" and ready == ["True"], rollout_reason)
    owners.add(controller(pod_meta, "ReplicaSet"))
    signoz_containers.append(verify_metastore(pod["spec"]))
require(len(owners) == 1, rollout_reason)
rs_name, rs_uid = owners.pop()
rs = get("replicaset", rs_name)["metadata"]
require(rs.get("uid") == rs_uid and not rs.get("deletionTimestamp")
        and controller(rs, "Deployment") == ("signoz-ob", meta["uid"]), rollout_reason)
require(get("obcluster", "oceanbase")["spec"]["observer"]["image"] == v["OB_IMAGE"], "database image differs")
# PodSpec does not expose image defaults. Use the recorded release digest
# for each service, or the prepared digest if the installation reused it.
def pinned_image(ref, reason):
    m = re.fullmatch(r"([^@\s]+)@(sha256:[0-9a-f]{64})", ref) if isinstance(ref, str) else None
    require(m is not None, reason)
    return m.groups()
target = json.loads((pathlib.Path(plan) / "release-manifest.json").read_bytes())
recorded = backend_config.get("AIVISION_RELEASE_MANIFEST_BASE64")
installed = {}
if recorded:
    try:
        installed = json.loads(base64.b64decode(recorded, validate=True))
    except (ValueError, TypeError):
        raise SystemExit("Upgrade stopped: verify the original Kubernetes release manifest")
    require(isinstance(installed, dict) and installed.get("source_repository") == "antgroup/ai-vision"
            and isinstance(installed.get("images"), dict), "verify the original Kubernetes release manifest")
def verify_image(component, ref):
    label = {"aivision-be":"backend", "signoz-ob":"SigNoz", "agentlens":"diagnosis"}[component]
    reason = "verify the running Kubernetes " + label + " image against its original release before upgrading"
    repository, digest = pinned_image(target["images"].get(component), reason)
    if installed:
        original_repo, recorded_digest = pinned_image(installed["images"].get(component), reason)
        require(original_repo == repository or recorded_digest == digest, reason)
        digest = recorded_digest
    require(pinned_image(ref, reason)[1] == digest, reason)

provider = "SIGNOZ_TELEMETRYSTORE_PROVIDER"
dsn = "SIGNOZ_TELEMETRYSTORE_OCEANBASE_DSN"
table_prefix = "SIGNOZ_TELEMETRYSTORE_OCEANBASE_TABLE__PREFIX"
def routing_key(name):
    if name.startswith("SIGNOZ_"):
        # SigNoz accepts both single underscores and its native :: path delimiter.
        name = name.upper().replace("::", "_")
    return name if name in (provider, dsn, table_prefix, "STORAGE") else None
reason = "use the original maintenance procedure for custom Kubernetes SigNoz configuration"
entrypoint = pathlib.PurePosixPath("/app/signoz")
for signoz in signoz_containers:
    # Pod admission can change a container after the Deployment template was saved.
    verify_image("signoz-ob", signoz.get("image"))
    require(not signoz.get("command") and not signoz.get("args"), reason)
    for mount in signoz.get("volumeMounts", []):
        path = pathlib.PurePosixPath("/", mount["mountPath"].lstrip("/"))
        require(path != entrypoint and path not in entrypoint.parents, reason)
    refs = signoz.get("envFrom") or []
    require(len(refs) == 1 and not refs[0].get("prefix") and
            refs[0].get("secretRef", {}).get("name") == "aivision-signoz" and not refs[0]["secretRef"].get("optional"), reason)
    explicit = [e for e in signoz.get("env", []) if routing_key(e["name"])]
    require(len(explicit) == 1 and explicit[0].get("name") == provider and explicit[0].get("value") == "oceanbase"
            and not explicit[0].get("valueFrom"), reason)
# All containers use that same Secret. The fixed CLI derives its value from
# the original tenant password; compare it privately without printing the DSN.
live = get("secret", "aivision-signoz").get("data", {})
require([key for key in live if routing_key(key)] == [dsn], reason)
password = secret_value(get("secret", "aivision-secrets").get("data", {}), "OB_TENANT_PASSWORD")
require(not any(c in password for c in b"""@:/?#%\\"' \r\n"""), "restore the CLI-supported Kubernetes tenant credential")
expected_dsn = b"root@aivision:" + password + b"@tcp(oceanbase:2881)/signoz?charset=utf8mb4"
require(secret_value(live, dsn) == expected_dsn,
        "the Kubernetes SigNoz trace-store connection differs from the one the release CLI will apply; use the original maintenance procedure")

# Secret/envFrom updates do not change an already-running process. The stock
# scratch image has no reader; attest the serving container's OCI launch on its node.
read_reason = ("cannot verify the running SigNoz trace-store connection. Use the serving node's authorized crictl, "
               "or select its Docker kind node with AIV_K8S_KIND_NODE. Otherwise use the original maintenance procedure.")
mismatch = "the running SigNoz trace-store connection differs from the release CLI; use the original maintenance procedure"
def instance(pod):
    meta = pod.get("metadata", {})
    status = pod.get("status", {})
    statuses = [s for s in status.get("containerStatuses", []) if s.get("name") == "signoz-ob"]
    name = meta.get("name", "")
    require(re.fullmatch(r"[a-z0-9][a-z0-9.-]*", name) and meta.get("uid") and not meta.get("deletionTimestamp")
            and status.get("phase") == "Running" and any(c.get("type") == "Ready" and c.get("status") == "True" for c in status.get("conditions", []))
            and len(statuses) == 1 and statuses[0].get("ready") is True and statuses[0].get("containerID"), read_reason)
    return name, meta["uid"], statuses[0]["containerID"]

# Only the outcome leaves the node. A fresh challenge binds the comparison to
# this invocation without putting the DSN or a reusable digest on the command line.
node_probe = r"""
exec 2>/dev/null
set +x
for tool in crictl jq sha256sum; do command -v "$tool" >/dev/null || exit 69; done
IFS= read -r challenge && IFS= read -r expected || exit 65
[[ "$challenge" =~ ^[0-9a-f]{64}$ && "$expected" =~ ^[0-9a-f]{64}$ ]] || exit 65
id=$1; pod=$2; uid=$3; ns=$4
if [[ "$5" = 1 ]]; then set -- sudo -n crictl; else set -- crictl; fi
actual=$(
  "$@" inspect --output json "$id" | jq -jesr --arg id "$id" --arg pod "$pod" --arg uid "$uid" --arg ns "$ns" --arg challenge "$challenge" '
    def reject: "" | halt_error(65);
    def drift: "" | halt_error(44);
    def route: if startswith("SIGNOZ_") then ascii_upcase | gsub("::"; "_") else . end;
    if length != 1 then reject else .[0] end
    | .status as $s | $s.labels as $l | .info.runtimeSpec.process as $p
    | if $s.id != $id or $s.state != "CONTAINER_RUNNING" or $s.metadata.name != "signoz-ob"
         or $l["io.kubernetes.pod.uid"] != $uid or $l["io.kubernetes.pod.name"] != $pod
         or $l["io.kubernetes.pod.namespace"] != $ns or $l["io.kubernetes.container.name"] != "signoz-ob"
         or $p.args != ["/app/signoz","server"] or ($p.env | type) != "array" or ($p.env | length) == 0
      then reject else $p.env end
    | reduce .[] as $row ({}; if ($row | type) != "string" then reject else . end
        | ($row | index("=")) as $pos
        | if $pos == null or $pos == 0 or ($row | index("\u0000")) != null then reject else . end
        | ($row[0:$pos] | route) as $k
        | if ($k | startswith("LD_")) then reject
          elif (["SIGNOZ_TELEMETRYSTORE_PROVIDER","SIGNOZ_TELEMETRYSTORE_OCEANBASE_DSN",
                  "SIGNOZ_TELEMETRYSTORE_OCEANBASE_TABLE__PREFIX","STORAGE"] | index($k)) != null
          then if has($k) then reject else .[$k] = $row[$pos+1:] end else . end)
    | if .SIGNOZ_TELEMETRYSTORE_PROVIDER == "oceanbase" and (.SIGNOZ_TELEMETRYSTORE_OCEANBASE_TABLE__PREFIX // "signoz") == "signoz"
         and ((.STORAGE // "") == "" or .STORAGE == "oceanbase") and (.SIGNOZ_TELEMETRYSTORE_OCEANBASE_DSN | type) == "string"
      then $challenge + .SIGNOZ_TELEMETRYSTORE_OCEANBASE_DSN else drift end
  ' | sha256sum
  (( cri_status=PIPESTATUS[0], jq_status=PIPESTATUS[1], hash_status=PIPESTATUS[2], 1 ))
  (( cri_status == 0 )) || exit 69
  (( jq_status != 44 )) || exit 44
  (( jq_status == 0 && hash_status == 0 )) || exit 65
) || exit $?
[[ "$actual" = "$expected  -" ]] || exit 44
printf '%s\n' 'verified'
"""
kind_node = os.environ.get("AIV_K8S_KIND_NODE", "")
node_sudo = os.environ.get("AIV_K8S_NODE_SUDO", "") or "0"
require(node_sudo in ("0", "1") and (not kind_node or
        (node_sudo == "0" and re.fullmatch(r"[a-z0-9][a-z0-9.-]*", kind_node))), read_reason)
nodes = {p["spec"].get("nodeName") for p in active}
require(len(nodes) == 1 and all(nodes) and (not kind_node or kind_node in nodes), read_reason)

def attest_on_node(pod):
    name, uid, ref = instance(pod)
    match = re.fullmatch(r"(?:containerd|cri-o)://([0-9a-f]{64})", ref)
    if not match:
        return False
    args = ["docker", "exec", "-i", kind_node] if kind_node else []
    args += ["bash", "-p", "-c", node_probe, "aiv-signoz-probe", match[1], name, uid, ns, node_sudo]
    challenge = secrets.token_hex(32)
    expected = hashlib.sha256(challenge.encode() + expected_dsn).hexdigest()
    try:
        result = subprocess.run(args, input=(challenge + "\n" + expected + "\n").encode(), stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        return False
    if result.returncode in (69, 126, 127) or (kind_node and result.returncode == 1):
        return False
    require(result.returncode != 44, mismatch)
    require(result.returncode == 0 and result.stdout == b"verified\n", read_reason)
    return True

def verify_process(pod):
    spec = pod["spec"]
    signoz = container("signoz-ob", "signoz-ob", spec)
    require(not spec.get("hostPID") and not spec.get("shareProcessNamespace") and not spec.get("runtimeClassName") and not spec.get("ephemeralContainers")
            and not signoz.get("lifecycle") and not signoz.get("volumeDevices")
            and not any(e["name"].startswith("LD_") for e in signoz.get("env", []))
            and not any(key.startswith("LD_") for key in live), read_reason)
    for mount in signoz.get("volumeMounts", []):
        path = pathlib.PurePosixPath("/", mount["mountPath"].lstrip("/"))
        require(len(path.parts) > 1 and path.parts[1] not in ("bin", "usr", "lib", "lib64", "proc")
                and path != pathlib.PurePosixPath("/etc") and not str(path).startswith("/etc/ld.so"), read_reason)
    if attest_on_node(pod):
        return
    name, _, _ = instance(pod)
    try:
        result = subprocess.run(["kubectl", "--context", context, "--namespace", ns, "exec", name, "-c", "signoz-ob",
                                 "--", "/bin/cat", "/proc/1/environ"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        raise SystemExit("Upgrade stopped: " + read_reason) from None
    require(result.returncode == 0 and result.stdout.endswith(b"\0"), read_reason)
    routes = {}
    for row in result.stdout[:-1].split(b"\0"):
        key, sep, value = row.partition(b"=")
        require(key and sep and not key.startswith(b"LD_"), read_reason)
        if not key.isascii():
            continue
        key = routing_key(key.decode("ascii"))
        if key:
            require(key not in routes, read_reason)
            routes[key] = value
    require(routes.get(provider) == b"oceanbase" and routes.get("STORAGE", b"") in (b"", b"oceanbase")
            and routes.get(dsn) == expected_dsn and routes.get(table_prefix, b"signoz") == b"signoz",
            mismatch)

# The fixed backend reads the five public DB fields from ConfigMap/envFrom
# and DB_PASSWORD from the derived Secret. Kubelet gives the later source
# precedence for duplicate keys. Compare credentials without displaying them.
be = container("aivision-be", "be")
verify_image("aivision-be", be.get("image"))
db_reason = "use the original maintenance procedure to verify the Kubernetes application database connection"
expected_db = {"DB_ENGINE":b"aivision_backend.db_backends.mysql_connector_oceanbase", "DB_NAME":b"aivision",
               "DB_HOST":b"oceanbase", "DB_PORT":b"2881", "DB_USER":b"root@aivision", "DB_PASSWORD":password}
db_settings = set(expected_db) | {"DJANGO_SETTINGS_MODULE", "PYTHONPATH"}
require(not be.get("command") and not be.get("args") and not be.get("volumeMounts")
        and not any(e.get("name") in db_settings for e in be.get("env", [])), db_reason)
refs = be.get("envFrom") or []
require(len(refs) == 2, db_reason)
for ref, kind in zip(refs, ("configMapRef", "secretRef")):
    source = ref.get(kind) or {}
    require(not ref.get("prefix") and source.get("name") == "aivision-backend" and not source.get("optional"), db_reason)
effective = {k: v.encode() for k, v in backend_config.items() if k in db_settings}
secret = get("secret", "aivision-backend").get("data", {})
effective.update({k: secret_value(secret, k, db_reason) for k in secret if k in db_settings})
require(effective.get("DJANGO_SETTINGS_MODULE", b"aivision_backend.settings") == b"aivision_backend.settings"
        and "PYTHONPATH" not in effective and not password.startswith(b"$"), db_reason)
for key, value in expected_db.items():
    require(effective.get(key) == value, "Kubernetes application database " + key + " differs from the release CLI; use the original maintenance procedure")
diagnosis = container("agentlens", "agentlens")
verify_image("agentlens", diagnosis.get("image"))
reason = "use the original maintenance procedure for custom Kubernetes diagnosis database settings"
sources = diagnosis.get("envFrom") or []
keys = ("AGENTLENS_OB_URL", "SIGNOZ_OB_URL", "SIGNOZ_SPANS_TABLE")
require(not diagnosis.get("command") and not diagnosis.get("args") and not diagnosis.get("volumeMounts") and len(sources) == 1 and
        not sources[0].get("prefix") and sources[0].get("secretRef", {}).get("name") == "aivision-agentlens" and
        not sources[0]["secretRef"].get("optional") and
        not any(e["name"].upper() in keys for e in diagnosis.get("env", [])), reason)
data = get("secret", "aivision-agentlens").get("data", {})
require({key for key in data if key.upper() in keys} == set(keys[:2]), reason)
for key, schema in ((keys[0], b"agentlens"), (keys[1], b"signoz")):
    expected = b"mysql+pymysql://root%40aivision:" + password + b"@oceanbase:2881/" + schema + b"?charset=utf8mb4"
    require(secret_value(data, key, reason) == expected, "Kubernetes diagnosis database connection differs from the one the release CLI will apply")
for pod in active:
    verify_process(pod)
# Exec addresses a Pod by name. Check UID and container ID again so evidence
# from a replacement Pod or a restarted container cannot confirm this rollout.
after = get("pods", selector="app=signoz-ob").get("items", [])
require({instance(p) for p in active} == {instance(p) for p in after if p.get("status", {}).get("phase") not in ("Succeeded", "Failed")}, read_reason)
print("Verified saved settings, ingress, database image, mounted metastore PVC, and application, diagnosis and Trace database connections.")`

// Validate the actual override file before giving it to either generation of CLI.
// Prepared YAML is a flat six-line scalar map emitted by aiv, not arbitrary user YAML.
const releasePinsCheck = String.raw`import base64, json, pathlib, re, sys
root, plan, tag, version, filename, separator = sys.argv[1:]
root = pathlib.Path(root)
manifest = json.loads((root / "release-manifest.json").read_bytes())
if (manifest.get("source_repository"), manifest.get("release_tag"), manifest.get("product_version")) != ("antgroup/ai-vision", tag, version):
    raise SystemExit("Upgrade stopped: wrong prepared release manifest")
keys = {"FE_IMAGE":"aivision-fe", "BE_IMAGE":"aivision-be", "AGENTLENS_IMAGE":"agentlens", "GATEWAY_IMAGE":"antcollector-gw", "SIGNOZ_IMAGE":"signoz-ob"}
ident = "AIVISION_RELEASE_MANIFEST_BASE64"
pins = {}
for row in (root / filename).read_text().splitlines():
    key, sep, value = row.partition(separator)
    if not sep or key in pins or (key not in keys and key != ident):
        raise SystemExit("Upgrade stopped: expected only six release pins")
    pins[key] = value.strip()
if set(pins) != set(keys) | {ident}:
    raise SystemExit("Upgrade stopped: incomplete release pins")
for key, image in keys.items():
    if pins[key] != manifest["images"][image] or not re.fullmatch(r"[^\s@]+@sha256:[0-9a-f]{64}", pins[key]):
        raise SystemExit("Upgrade stopped: image differs from verified manifest")
if json.loads(base64.b64decode(pins[ident], validate=True)) != manifest:
    raise SystemExit("Upgrade stopped: embedded manifest differs from verified manifest")
(pathlib.Path(plan) / "release-manifest.json").write_text(json.dumps(manifest))
(pathlib.Path(plan) / "release-pins").write_text("".join(k + "=" + v + "\n" for k,v in pins.items()))`

export function askValue(variable: string) {
  return `read -r -p '${variable}: ' ${variable}`
}

export function castCommands(
  mode: "docker" | "compose" | "kubernetes",
  version: string,
  legacy: boolean,
  database: string,
  tag = "v" + version
) {
  const cluster = mode === "kubernetes"
  const selectors = cluster
    ? '--context "${AIV_CONTEXT:?}" --namespace "${AIV_NAMESPACE:?}"'
    : '--namespace "${AIV_NAMESPACE:?}" --workdir "${AIV_WORKDIR:?}"'
  const setup = [
    "(",
    "set +x",
    "set -e",
    "umask 077",
    'kit="$(cd -- "${AIV_RELEASE_DIR:?}" && pwd -P)"',
    'plan="$(mktemp -d)"',
    'plan="$(cd -- "$plan" && pwd -P)"',
    `trap 'rm -rf -- "$plan"' EXIT`,
    "trap 'exit 1' HUP INT TERM",
    'cli="$plan/aiv"',
    'cp "$kit/aiv" "$cli"',
    ...[cluster ? "AIV_CONTEXT" : "AIV_WORKDIR", "AIV_NAMESPACE"].map(askValue),
  ]
  if (!cluster)
    setup.push(
      '[[ "$AIV_WORKDIR" == /* && -d "$AIV_WORKDIR" ]] || { echo "Use the absolute original workdir." >&2; exit 1; }',
      'AIV_WORKDIR="$(cd -- "$AIV_WORKDIR" && pwd -P)"'
    )
  setup.push(`selectors=(--target ${mode} ${selectors})`)
  if (cluster)
    setup.push(
      'kubectl --context "${AIV_CONTEXT:?}" config view --raw --minify --flatten -o json > "$plan/kubeconfig" 2>/dev/null || { echo "Could not capture the selected Kubernetes context." >&2; exit 1; }',
      `python3 - "$plan/kubeconfig" "$AIV_CONTEXT" <<'PY'`,
      bindKubeCredentials,
      "PY",
      'export KUBECONFIG="$plan/kubeconfig"'
    )
  else
    setup.push(
      'if [[ -z "${DOCKER_CONTEXT:-}" && -z "${DOCKER_HOST:-}" ]]; then',
      '  DOCKER_CONTEXT="$(docker context show 2>/dev/null)" && [[ -n "$DOCKER_CONTEXT" ]] || { echo "Could not identify the active Docker context." >&2; exit 1; }',
      "  export DOCKER_CONTEXT",
      "fi",
      "docker_engine_id() { docker info --format '{{.ID}}' 2>/dev/null; }",
      'engine_id="$(docker_engine_id)" || engine_id=',
      "verify_engine() {",
      '  [[ -z "$engine_id" || "$engine_id" == "<no value>" ]] && return 0',
      "  local current_id",
      '  current_id="$(docker_engine_id)" && [[ "$current_id" == "$engine_id" ]] || { echo "Upgrade stopped: reconnect to the original Docker engine." >&2; return 1; }',
      "}",
      askValue("AIV_BLUEPRINT"),
      'if [[ -n "$AIV_BLUEPRINT" ]]; then',
      '  [[ "$AIV_BLUEPRINT" == /* && -f "$AIV_BLUEPRINT" ]] || { echo "Use the absolute original blueprint path." >&2; exit 1; }',
      `  python3 - "$plan" "$AIV_WORKDIR" "$AIV_NAMESPACE" ${mode} "$AIV_BLUEPRINT" <<'PY'`,
      captureBlueprint,
      "PY",
      '  AIV_BLUEPRINT="$plan/blueprint.yaml"',
      '  selectors+=(--file "$AIV_BLUEPRINT")',
      "else",
      '  mkdir "$plan/empty"; cd "$plan/empty"',
      "fi"
    )
  return [
    ...setup,
    `while IFS= read -r key; do unset "$key"; done < <(compgen -e | awk '/^AIV_VAR_/')`,
    `python3 - "$kit" "$plan" '${tag}' '${version}' ${legacy ? "upgrade-pins.args '='" : "upgrade.vars.yaml ':'"} <<'PY'`,
    releasePinsCheck,
    "PY",
    'config=(--reset-vars --vars-file "$plan/saved.json")',
    'while IFS= read -r pin; do config+=(--var "$pin"); done < "$plan/release-pins"',
    `test "$("$cli" --version)" = 'aiv ${version}' || exit 1`,
    ...(cluster
      ? [
          `python3 - "$AIV_CONTEXT" "$AIV_NAMESPACE" "$plan" <<'PY'`,
          kubernetesPreflight,
          "PY",
        ]
      : [
          "check_existing_stack() {",
          `python3 - ${mode} "$AIV_WORKDIR" "$AIV_NAMESPACE" ${database} "$AIV_BLUEPRINT" "$cli" "$plan" "\${config[@]}" <<'PY'`,
          dockerPreflight,
          "PY",
          "}",
          'db_pin="$(check_existing_stack)"',
          'if [[ -n "$db_pin" ]]; then config+=(--var "OB_IMAGE=$db_pin"); fi',
        ]),
    ...(!cluster ? ["verify_engine || exit 1"] : []),
    '"$cli" status "${selectors[@]}" || exit 1',
    'printf "%s\\n" "Verify that the selected resources and persistent storage belong to the existing installation."',
    "if ! read -r -p 'AIV_CONFIRM_EXISTING_NAMESPACE (blank to stop): ' AIV_CONFIRM_EXISTING_NAMESPACE ||",
    '   [[ "$AIV_CONFIRM_EXISTING_NAMESPACE" != "$AIV_NAMESPACE" ]]; then',
    '  printf "%s\\n" "Upgrade stopped. Confirm the original deployment namespace before continuing." >&2',
    "  exit 1",
    "fi",
    ...(mode === "docker"
      ? [
          'if [[ -n "$AIV_BLUEPRINT" ]]; then',
          `  retained="$(python3 - "$plan" <<'PY'`,
          retainBlueprint,
          "PY",
          '  )"',
          `  selectors=(--target ${mode} --namespace "$AIV_NAMESPACE" --workdir "$AIV_WORKDIR" --file "$retained")`,
          '  printf "Verified deployment blueprint for this and future upgrades: %s\\n" "$retained"',
          "fi",
        ]
      : []),
    ...(!cluster ? ["verify_engine || exit 1"] : []),
    '"$cli" gauge "${selectors[@]}" "${config[@]}" &&',
    ...(!cluster ? ["verify_engine &&"] : []),
    '"$cli" cast "${selectors[@]}" "${config[@]}" &&',
    ...(!cluster ? ["verify_engine &&"] : []),
    '"$cli" status "${selectors[@]}"',
    ")",
  ].join("\n")
}
