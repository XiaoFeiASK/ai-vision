# Versions and Updates

Open `/about` from the global help menu to see **the current version, available updates, and release notes**. The root [VERSION](../VERSION) is the product version source, currently set to the release target `0.6.1`. Publication happens separately.

## Page Behavior and Update Checks

- The current product version comes from the installed release manifest supplied by the matching deployment variables. `GET /api/v1/version` returns this release record separately from the backend's actual embedded build identity. The frontend checks its own bundle and the responding backend against their respective expected component builds. Legitimately reused components can have different source SHAs and original build versions. Missing release metadata is shown as unknown; a mismatch is reported without inventing a version. Build details remain collapsed under **Diagnostics** and can be copied.
- The workbench checks on first use each local calendar day. A dot on **Help** opens the matching release, and **Dismiss this version** hides its reminder. In **Versions and updates**, turning off **Automatically check for updates** still allows manual checks. The browser stores these choices per signed-in account and site.
- The history filters show published Stable, RC and Daily records. Selecting another channel changes the list being browsed. Stable installations follow GitHub’s designated latest stable version. Daily installations compare the numeric base version, snapshot date and revision. The RC channel includes formal prereleases such as `beta.2` and `rc.1`. It recommends newer prereleases on the same release line (for example, `beta.2` → `beta.10` → `rc.1`) and the matching final release when available.
- The backend fetches public GitHub metadata anonymously. `GET /api/v1/releases?view=history` reads a bounded window of versioned releases and omits rolling pointers, drafts and Dev builds. A partial window is identified in the UI. Existing clients can continue to call `GET /api/v1/releases` for the stable-only response.
- If a check fails or the administrator disables checks, the local version remains visible. A previously fetched catalog may still be available for reading. Use the permanent **GitHub Releases** link for the full public history.

The backend caches successful checks for five minutes and ordinary failures for one minute. When GitHub rate-limits a request, the stable and history views share a cooldown in each backend process. The backend follows `Retry-After` or `X-RateLimit-Reset` for up to one hour and waits one minute when neither gives a future retry time. A view can still return its own fresh result during the cooldown. [GitHub rate limit guidance](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#handle-rate-limit-errors-appropriately)

Set `AIVISION_UPDATE_CHECK_ENABLED=false` to turn off outbound checks across the deployment. The local version endpoint exposes this setting as `data.update_check_enabled`.

The switch must be set in the **backend process environment**. For Docker deployments, export the current built-in configuration with `aiv gen -o blueprint.yaml`, add `AIVISION_UPDATE_CHECK_ENABLED: "false"` under `env` for the component named `be`, and recreate the backend container using that file with the original namespace and deployment arguments. If already using a custom blueprint, edit that file. For Kubernetes, set the variable on the `be` container in the `aivision-be` Deployment, complete the rollout, and retain it in subsequent deployment configuration. Exporting it only on the host or passing a same-named `--var` to the current built-in blueprint does not automatically forward it to the container. Verify that `/api/v1/releases` returns `data.status: disabled`.

**Check for updates** reads the backend result again and remains subject to these cache durations. A quick retry may return the previous result.

The page displays the GitHub Release body, including both language sections and contributor profile links, and links to the original. It renders Markdown without HTML or images; the contributor avatar wall lives in the READMEs. Component changes belong in the notes; the page does not maintain a separate component inventory.

## Verify a Release or Daily Deployment

For a Stable, RC or Daily deployment, select a published
immutable product tag from `antgroup/ai-vision`. Get the matching CLI, manifest,
checksums and pinned image variables from that same Release. Pass the verified
`release-images.vars.yaml` (OceanBase CE) or `release-seekdb.vars.yaml` (seekdb)
to `aiv cast --vars-file` to select the public digests. For an existing
deployment, follow the [existing installation upgrade steps](#upgrade-an-existing-installation)
to preserve the original settings. The manifest binds
`source_repository`, `release_tag` and `product_version` to the selected product tag.
`daily` is a moving pointer to those versioned assets, not a product version or a
CLI asset download tag.

After deploying and logging in, open **Help → Versions and updates** or `/about` on the actual
Web endpoint. Compare the displayed version with `product_version` in the
verified `release-manifest.json`. The RC channel shows the full prerelease version, such as `X.Y.Z-rc.N`, and a Daily shows its full
`X.Y.Z-daily.YYYYMMDD[.REVISION]` identity. The first snapshot for a date has no
revision suffix; the next accepted snapshot uses `.2`. Expand Diagnostics to compare frontend
and backend build identities against their own entries in that release record,
and copy these details for a mismatch report. Older component SHAs can be valid
when the manifest explicitly reuses those builds. A requested image tag alone
does not establish what is actually running. The page observes only frontend and backend identity; the
release manifest and runtime image inspection cover the other components.

## Follow the upgrade guide

### Upgrade an existing installation

Start here from the target GitHub Release if the installed version has an older About page. On newer installations open **Help → Versions and updates → Upgrade to …**. Select the existing deployment method. Recheck the selected release on GitHub if the page shows a cached guide.

1. **Identify the original instance.** Record the target tag, current installed version, namespace, workdir or cluster context, datastore, persistent mounts and one readable Trace. Verify a recoverable backup for both application and telemetry data, including the SigNoz metastore. Resolve any mismatch shown under Diagnostics before changing the deployment.
2. **Prepare that exact release.** For Docker or CLI-managed Compose, use the original datastore. For the supported Kubernetes flow, use OceanBase CE and the original cluster settings. Run `aiv release prepare --help` on the deployment host. If it lists `--base-vars`, prepare a kit using the original datastore (replace the example tag):

   ```bash
   # A direct Docker cast using its saved configuration
   aiv release prepare --version v0.6.1 --database seekdb

   # Optional: retain a private reference copy for comparison
   aiv release prepare --version v0.6.1 --database ce --base-vars ./production.vars.yaml
   ```

   Both commands create a new directory such as `aiv-release-v0.6.1` containing the target CLI, verified manifest and `upgrade.vars.yaml`. The generated file selects the released service images and manifest. It contains only those six overrides. With `--base-vars`, the kit keeps the supplied private file separately for comparison. The saved deployment settings carry the effective passwords, ports and volumes, including changes made after that file was written. Keep private files on the deployment host.

   **Older or missing CLI.** Open the exact Stable, RC or Daily Release. Verify `install-aiv.sh` against its `SHA256SUMS` before running it on Linux or macOS, then check the installed binary's help. If it lacks `--base-vars`, use the page's older-CLI instructions, or prepare the host CLI archive, manifest, checksums and matching release vars from that tag using the [CLI release instructions](../aivision-cli/README.md#choosing-images-and-upgrading). Verify the selected files and manifest identity. Use a separate overlay or six explicit release overrides for the verified image digests and `AIVISION_RELEASE_MANIFEST_BASE64`. Preserve the saved effective database image, credentials, ports, volumes and trace history start, even if the initial installation used a private file. An RC tag identifies one candidate even when a different release is marked latest.
3. **Upgrade the same instance.** Open **Manual steps** for the selected deployment. Use its preflight for both agent-led and manual upgrades, including the older-CLI path. Run the preflight, confirmation, `gauge` and `cast` as one command block during the maintenance window so they use the configuration that was checked.

   - **Docker and CLI-managed Compose.** Enter the original namespace, workdir and blueprint path. Leave the blueprint blank for the built-in deployment. The target CLI renders the blueprint and checks the running containers, writable SigNoz mount and physical database volumes. For native Docker it verifies that each target container name matches the running container the CLI will replace. It checks the service networks and published host ports and privately compares the application, Trace and diagnosis database connections on the deployment host. It may fetch release-pinned service images to inspect their defaults. For a managed database, the verified running image digest is passed as `--var OB_IMAGE=…` to both lifecycle commands alongside the six release values. For a custom Docker blueprint, keep the printed read-only copy in the namespace state directory for later maintenance. CLI-managed Compose keeps its own deployment bundle. If a custom deployment uses inputs the preflight cannot verify, follow its original maintenance procedure.
   - **Kubernetes.** Use the original CLI home, cluster context and namespace. Check the public endpoint, TLS and OceanBase image. Wait for the SigNoz rollout to finish. The upgrade command checks the Deployment template and follows the serving Pod through its ReplicaSet to verify that both use the whole writable `signoz-metastore` PVC at `/var/lib/signoz`. The original Kubernetes identity needs permission to list Pods and read ReplicaSets in the deployment namespace. A compatible image can be checked with the read-only `pods/exec` probe. Privately compare the backend and diagnosis Deployments’ effective database settings with the fixed target configuration. For managed Ingress, the controller Deployment image and HTTP/HTTPS NodePorts must match the saved settings. The fixed CLI regenerates the SigNoz Secret from the tenant credential. The guide checks the template and each serving Pod's SigNoz image, startup and trace-store configuration. It privately compares both the referenced Secret and the configuration loaded by each running container with the fixed target connection. For stock images such as v0.6.1, use [node runtime access](#kubernetes-node-runtime-access). The preflight stops before confirmation if it cannot verify the running connection. For a release that changes this layout, use its version-specific procedure. If the trace store was redirected, the checker cannot read the required resources, or the settings differ, stop and use the installation's original maintenance procedure.
4. **Verify before switching the permanent CLI.** Compare the version endpoint with the independently verified `release-manifest.json` from the selected tag. Check the release source SHA, build ID, channel and both component records, then match the responding backend to its published component build. Open `/about` in the browser and check Diagnostics for the frontend too. Using the original account, read the recorded Trace, then send and read back a new Trace. For a manually installed CLI, the prepared kit includes `install-prepared-cli.sh` to back up and replace the original executable. For a package-managed installation follow its configured installation source. Before replacing a standalone CLI, verify that its directory entry wins on PATH. Two paths can point to the same old binary through hard links. After replacement and again in a fresh terminal, check the resolved command and exact target version.

**With an agent**, copy the page's prompt to an agent running on the deployment host, or give it the target tag and this section. Ask it to inspect the installation, follow the matching path and report the manifest, component, CLI and Trace checks individually. Credentials stay on the host.

**Personal All-in-One** supports a separate trial with a new instance name, volume and unused ports. The existing volume is bound to its release. Retaining its data across versions requires a separately validated migration and restore procedure. See the [Personal Edition guide](../deploy/all-in-one/README.md). For standalone Compose, source and private builds, use their original lifecycle and confirm compatibility with the maintainer.

### Kubernetes node runtime access

The stock SigNoz image is built from scratch. Run the copied command on the node hosting the ready SigNoz Pod with the original CLI home and kubeconfig. The node needs a configured `crictl`, `bash`, `jq`, and `sha256sum`. If access to the runtime requires sudo, export `AIV_K8S_NODE_SUDO=1`. The command uses existing noninteractive sudo permission for the fixed `crictl inspect` call.

For a local Docker-based kind cluster, find the node serving SigNoz with `kubectl --context <context> -n <namespace> get pod -l app=signoz-ob -o wide`. Set that node’s container name in the same terminal before copying the upgrade command.

```bash
# Replace this with the node shown for your ready SigNoz Pod.
export AIV_K8S_KIND_NODE=aivision-control-plane
```

The probe matches the ready Pod and running container by their IDs and checks the startup routing on the node. Only the comparison result leaves the node. You can use this path when all serving SigNoz containers run on one node. If you cannot access the runtime on that node, use the original maintenance procedure.

## One Set of Product Release Notes

The public product manifest binds the five service images and the companion CLI as one tested combination. The `frontend`, `backend`, `ingest-gateway`, `diagnosis` and `data-backend` packages under `ghcr.io/antgroup/ai-vision/` receive immutable `:<product_version>` tags and rolling aliases on publication. The `data-backend` reference pins the mirrored SigNoz index digest, and `data_backend_mirror` records its upstream and mirror coordinates. The version API validates historical standard and private Skills manifests alongside the public format. Reused images retain their original contents and build identities. Mention dependency changes in product notes when they affect users.

Stable release notes use English and Simplified Chinese in one GitHub Release body, with one shared contributor section. The Release Manager copies the [release-note template](../.github/RELEASE_TEMPLATE.md) into a draft for the intended tag and uses **Generate release notes** for the actual release range. Summarize user-facing changes, affected components, compatibility, upgrade guidance, and known issues consistently in both languages. Follow the [credit guidelines](../CONTRIBUTING.md#recognition-and-release-credits) to recognize verified code and non-code contributions and preserve the generated PR author and full changelog links.

GitHub supplies the release title, so do not repeat it as a heading in the body. Start with user-facing changes; keep source/build IDs and checksum information in an optional collapsed **Build details** section at the end. Generated development/Daily notes follow the same layout. Automation preserves GitHub-generated changes, PR authors and changelog links for the tested source and the previous versioned release, then appends deployment guidance and collapsed build details. It generates this content before publication writes; an existing rolling entry without one unambiguous versioned-asset link must be reconciled before automation can choose its range. Stable and RC drafts retain their reviewed bilingual notes.

The template and GitHub generator do not translate or publish notes automatically. The [release workflow](../.github/workflows/release-images.yml) defaults to candidate-only manual runs. An explicit publication passes source and artifact gates; stable/RC additionally requires the protected release environment and reviewed draft. A separately [promoted Daily/Dev candidate](../.github/workflows/promote-release.yml) reuses its frozen assets after verifying the successful source run/attempt and current default-branch head. Required remote setup and hosted acceptance are tracked in the [release guide](deployment/en/dev-image-release.md). The version page reuses that body, so it needs no separately maintained copy. PR descriptions supply the source material; extra product changelog fragments are not required.

## Build Identity and Validation

The [build identity generator](../scripts/build/build_info.py) reads the root VERSION and the actual Git checkout. It records the component, product and component versions, source SHA, build ID, time, target channel, and dirty state. New stable, RC, and daily builds require a clean, identifiable checkout. Reused images retain their actual original source, build ID and build-time version; these fields are not rewritten to impersonate the new release. Unknown values are not filled with historical internal package versions.

| Artifact | Version source |
|---|---|
| `aivision-fe` | `__AIVISION_BUILD_INFO__`, embedded in the compiled bundle |
| `aivision-be` | `/app/aivision_backend/build-info.json` in the image |
| `antcollector-gw`, `agentlens` | `/etc/aivision/build-info.json` in the image |
| `aiv` | Makefile reads root VERSION; inspect with `aiv --version` |

The manifest records `component_builds` for the four owned images and their build-context fingerprints for optional reuse. The generated vars assets carry `AIVISION_RELEASE_MANIFEST_BASE64`; the blueprint forwards it to the backend. This public release record is validated and allowlisted by the version API, not merged into the image's original build information. The page observes frontend/backend membership only; runtime image inspection covers the remaining services. Update comparison uses the installed product version, not an older reused frontend's build-time version.

The image workflow supplies `AIVISION_BUILD_INFO_BASE64` automatically for new builds. A Daily product version combines root VERSION with a fixed snapshot date, for example `0.6.0-daily.20261118`. The original workflow creation date in Asia/Shanghai supplies an omitted snapshot date; a manual candidate can explicitly retain its selected snapshot date across midnight. The date labels the selected candidate, not the last commit timestamp of every component. Actual source and build timestamps remain in the manifest and Diagnostics.

The first snapshot uses revision `1` without a suffix. If another snapshot for that date must be published after the first was accepted, select revision `2` to produce `0.6.0-daily.20261118.2`, then `3` as needed. Retrying a candidate keeps its date and revision; a workflow rerun does not increment the user-facing version. Published versions remain immutable. The full workflow run ID and attempt remain in the diagnostic build ID, and the cumulative workflow run number is only operational metadata. Manual `dev` builds retain their separate development identity. Builds do not edit VERSION.

For a formal release candidate, set VERSION to `0.6.0-rc.1` on the release commit and use the matching Git tag `v0.6.0-rc.1`. RC builds use the release test tier. Branch trials use the Daily or Dev version and stage images under `candidate-<run_id>-<attempt>`.

The release workflow schedules Daily at 02:23 Asia/Shanghai with a 13:47 catch-up on the default `develop` branch. Successful publication creates a versioned prerelease and advances the rolling `daily` entry after asset readback. Manual candidates default to `publish=false` and retain their frozen assets for review. Manual Daily/Dev promotion requires the exact successful default-branch candidate, frozen asset hashes and both database smoke receipts. See the [release guide](deployment/en/dev-image-release.md) for download and validation details.

Direct Docker builds without this argument keep the identity unknown. Local Vite builds in a complete checkout read root VERSION and Git state. The current source-deployment blueprint mounts only the frontend subdirectory, without root VERSION or Git metadata, and does not generate the backend build file; both build identities may therefore be unknown. Without a valid installed release record, the product release is also unknown. Historical internal image-build entry points also lack this injection. The page never guesses a version from image tags or deployment parameters.

```bash
# Repository root: generate and validate build identity
python3 scripts/build/build_info.py --component aivision-be
python3 -m unittest discover -s scripts/build -p 'test_*.py'

# ai-vision/vfe/
pnpm test:build-info
pnpm test:version-info
pnpm typecheck
pnpm build

# ai-vision/aivision-py-be/
AIVISION_ENV=version-test uv run python manage.py test \
  apps.core.tests.test_build_info apps.core.tests.test_releases apps.core.tests.test_url_routing
```

Automated checks cover version comparison, release-note rendering, offline and failure states, retries, diagnostic details, and copying. API tests use controlled network fixtures. Browser screenshots must identify synthetic data and environment limits; they do not prove a complete image deployment.
