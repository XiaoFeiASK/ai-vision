// The deployment CLI records --file in Docker metadata. Keep a private,
// content-addressed blueprint for later maintenance; all other inputs are temporary.
export const captureBlueprint = String.raw`import hashlib, json, os, pathlib, re, sys
plan, workdir, ns, mode, supplied = sys.argv[1:]
plan = pathlib.Path(plan)
if ns in ("", ".", "..") or "/" in ns:
    raise SystemExit("Upgrade stopped: invalid namespace")
state = (pathlib.Path(workdir) / ns / "state").resolve(strict=True)
store = state / "upgrade-blueprints"
original = pathlib.Path(supplied).resolve(strict=True)
def identifier(path):
    return hashlib.sha256(os.fsencode(path)).hexdigest()
def receipt(path):
    if path.name == "blueprint.yaml" and path.parent.parent == store:
        return re.fullmatch(r"([a-f0-9]{64})-([a-f0-9]{64})(?:-copy)?", path.parent.name)
source = original.read_bytes()
digest = hashlib.sha256(source).hexdigest()
prior = receipt(original)
if prior and prior[2] != digest:
    raise SystemExit("Upgrade stopped: saved blueprint snapshot content has changed")
origin = prior[1] if prior else identifier(original)
if mode == "docker":
    path = pathlib.Path(json.loads((state / "meta.json").read_text())["blueprint"])
    if not path.is_absolute():
        raise SystemExit("Upgrade stopped: this installation does not record a custom blueprint")
    recorded = path.resolve()
    recorded_receipt = receipt(recorded)
    from_recorded_source = prior and not recorded_receipt and origin == identifier(recorded)
    if recorded != original and not from_recorded_source and not (recorded_receipt and recorded_receipt[1] == origin):
        raise SystemExit("Upgrade stopped: use the original blueprint or the snapshot recorded by the CLI")
(plan / "blueprint.yaml").write_bytes(source)
slot = origin + "-" + digest
if original == store / slot / "blueprint.yaml":
    slot += "-copy"
(plan / "destination").write_text(str(store / slot / "blueprint.yaml"))`

// Publish only after confirmation. Renaming a complete non-empty directory never
// replaces an existing non-empty snapshot when two runs choose the same bytes.
export const retainBlueprint = String.raw`import hashlib, os, pathlib, shutil, stat, sys, tempfile
plan = pathlib.Path(sys.argv[1])
target = pathlib.Path((plan / "destination").read_text())
store = target.parent.parent
store.mkdir(mode=0o700, exist_ok=True)
def private(path, mode):
    s = path.lstat()
    return s.st_uid == os.getuid() and stat.S_IMODE(s.st_mode) == mode and not path.is_symlink()
if not private(store, 0o700):
    raise SystemExit("Upgrade stopped: the deployment blueprint directory must be private")
source = (plan / "blueprint.yaml").read_bytes()
if target.parent.name.split("-")[1] != hashlib.sha256(source).hexdigest():
    raise SystemExit("Upgrade stopped: private blueprint snapshot changed")
if not target.parent.exists():
    work = pathlib.Path(tempfile.mkdtemp(dir=store))
    try:
        (work / target.name).write_bytes(source)
        (work / target.name).chmod(0o400)
        try:
            work.rename(target.parent)
        except OSError:
            if not target.parent.is_dir():
                raise
    finally:
        if work.exists():
            shutil.rmtree(work)
if not private(target.parent, 0o700) or not private(target, 0o400) or target.read_bytes() != source:
    raise SystemExit("Upgrade stopped: the retained blueprint does not match the verified snapshot")
print(target)`

// --flatten embeds certificates but may leave an exec command relative to the
// original kubeconfig. Keep PATH plugins and their credential refresh intact.
export const bindKubeCredentials = String.raw`import json, os, pathlib, sys
path, context = sys.argv[1:]
path = pathlib.Path(path)
kube = json.loads(path.read_text())
if (kube.get("current-context") != context or len(kube.get("contexts", [])) != 1
        or kube["contexts"][0]["name"] != context or len(kube.get("clusters", [])) != 1):
    raise SystemExit("Upgrade stopped: could not capture the selected Kubernetes context")
inputs = os.environ.get("KUBECONFIG") or str(pathlib.Path.home() / ".kube/config")
sources = {pathlib.Path(p).absolute() for p in inputs.split(os.pathsep) if p and pathlib.Path(p).is_file()}

def bind(obj, key, command=False):
    value = obj.get(key)
    if not value or os.path.isabs(value) or (command and os.sep not in value):
        return
    if len(sources) != 1:
        raise SystemExit("Upgrade stopped: use an absolute credential path or the original cluster maintenance procedure for a multi-file kubeconfig")
    obj[key] = os.path.normpath(next(iter(sources)).parent / value)

for record in kube.get("users", []):
    user = record["user"]
    for key in ("client-certificate", "client-key", "tokenFile"):
        bind(user, key)
    bind(user.get("exec") or {}, "command", True)
path.write_text(json.dumps(kube))`
