# Development builds and release validation

For the manually triggered v0.7.1 Docker Hub mirror and registry-source smoke,
see [Docker Hub mirroring](dockerhub-mirror.md).

[Deployment guides](../README.md) · [简体中文](../zh-CN/dev-image-release.md) | English

[`Release images`](../../../.github/workflows/release-images.yml) builds and qualifies a fixed product candidate. Manual runs default to **`publish=false`**. They retain reviewable assets and acceptance without creating a product Release or moving product aliases. The standard public channel uses source-compatible service images and the ordinary CLI. Its GitHub repository is `antgroup/ai-vision`. The current product target is `0.6.1`; check the Releases page for available downloads.

Native compilation is available through an [optional candidate workflow](../../../.github/workflows/native-candidate.yml). The [temporary private Skills delivery](../../../deploy/native-packaging/release-contract.md) retains its own source-exclusion and access gates. User-facing Skills remain in `ob-labs/ai-vision-skills`.

## Channels and test scope

| Run | Source and version | Result after validation |
| --- | --- | --- |
| Scheduled Daily, 02:23 and 13:47 Asia/Shanghai | Exact event commit on the default `develop` branch. `VERSION-daily.YYYYMMDD` | At most one scheduled prerelease per Shanghai snapshot day, with both Linux Personal Edition kits and an updated rolling `daily` entry |
| Manual `daily`, default `publish=false` | Current default branch; `VERSION-daily.YYYYMMDD[.N]` | Frozen candidate assets and acceptance; no Release or product aliases |
| Manual `dev`, default `publish=false` | Current default branch; `VERSION-dev.YYYYMMDD.RUN_NUMBER[.ATTEMPT]` | Frozen development candidate; no Release or product aliases |
| Manual trial alias | Selected pushed branch; unique non-version alias and selected candidate channel | Candidate assets only; publication is rejected before version-tag writes |
| Qualified Daily/Dev promotion | Exact successful candidate run/attempt, still at the current default-branch head | Versioned prerelease and rolling entry using the original frozen assets |
| Manual `release_preview=true` | Selected branch and exact `VERSION` | Formal release qualification and frozen artifacts with publication disabled |
| Push of a `v*` tag | Tag matches `VERSION` and identifies a commit in `main` history | Reviewed stable Release or RC prerelease after protected approval |

GitHub schedules two runs on the default `develop` branch. [GitHub Actions can delay or drop scheduled events during high load](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule). The afternoon run gives Daily a second chance if the first event was delayed, missed, or failed before publication. Both runs use the same queue and qualification checks.

Before preparing a candidate, each run reads the rolling `daily` entry. If it already points to the event commit or to a snapshot dated the same day or later, the run verifies the versioned manifest checksum, both Git tags and all five rolling image aliases before skipping the build. Later commits are eligible the next day. A first Daily proceeds when both the rolling Release and its Git tag are absent. Inconsistent publication evidence fails the check. See [Daily and Dev publication recovery](#daily-and-dev-publication-recovery) for interrupted publications.

The snapshot date comes from the original run creation time in Asia/Shanghai and stays fixed on reruns. Scheduled builds use revision `1`. After qualification, the workflow publishes the versioned prerelease, downloads and verifies its assets, then advances the rolling `daily` entry.

Daily notes group PRs labelled `enhancement`, `bug` or `documentation` under Features, Fixes or Documentation, respectively. PRs labelled `engineering`, `refactor` or `dependencies` appear under Engineering. For an uncategorized PR, the publisher reads its title prefix. `feat`, `fix` and `docs` appear under features, fixes and documentation. Other recognized types, including `refactor`, `ci`, `build`, `perf` and `test`, appear under engineering. Unrecognized titles stay under other changes.

Cleanup runs after a successful rolling Daily publication or recovery, and when a scheduled check confirms the published Daily already covers the run. It retains versioned Daily Releases published today and on the preceding 13 calendar dates in Asia/Shanghai. It deletes expired Releases and their downloadable assets. The rolling target, versions awaiting promotion or recovery, and the [last Daily from the legacy CI branch](https://github.com/antgroup/ai-vision/releases/tag/v0.6.0-daily.20261123.2) are protected. Git tags and GHCR images have separate lifecycles. Run `python3 scripts/ci/daily_retention.py` from the repository root to preview the expired Releases.

An explicit `publish=true` manual Daily/Dev run still publishes after the same source and artifact gates. Use the separate promotion workflow to review a manual candidate and publish its frozen assets.

For scheduled and manual `publish=true` Daily runs, the publisher compares the candidate's `.github/workflows` directory with the one on `develop` before writing version tags. [GitHub restricts Release creation](https://docs.github.com/en/rest/releases/releases#create-a-release) when those files differ. If only other files changed, publication keeps the verified commit. If workflows changed and the version is still unused, a separate job with `actions: write` queues one fresh run on `develop` with the same snapshot date and revision. Leave `daily_retry_version` blank on manual runs.

Follow the replacement link in the original run summary. A successful dispatch only confirms queuing. The replacement verifies an already published version or repeats qualification before publishing. If workflows change again or publication has started when a change is detected, the publisher stops. Check the versioned GHCR images, Git tag and Release before retrying. Use a new revision for changed content once any version tags exist.

Daily uses a fixed snapshot date. Set `snapshot_date` as `YYYYMMDD` and retain it through retries or work crossing midnight. Revision `1` omits the suffix; the next accepted snapshot for the same date uses `.2`. The version format is `0.6.0-daily.YYYYMMDD`, or `0.6.0-daily.YYYYMMDD.2` for revision 2. A rerun keeps the selected version; run ID/attempt only distinguish build identity. Changed accepted content requires a fresh Daily revision.

A formal RC uses `0.6.0-rc.1` in VERSION and the matching Git tag `v0.6.0-rc.1`. Pushing that tag starts the reviewed RC workflow. Use a manual Daily/Dev branch trial when validating CI setup. Its GHCR staging tags identify the exact run and attempt.

If `snapshot_date` is blank, CI uses the original workflow run's `created_at` in Asia/Shanghai, including reruns. `daily_revision` is a positive integer string, default `1`. Manual Dev versions keep their run-number format. Stable/RC versions continue to come from `VERSION`. Selecting the Daily channel for a branch trial does not bypass default-branch publication gates.

PRs select Linux basic checks by changed paths, including version/release PRs. Integration is explicit; full Daily uses Linux source coverage, while full release callers expand supported OS matrices. See [CI policy](../../../scripts/ci/README.md). Source checks and arm64 image compilation do not establish artifact deployment acceptance on those platforms.

## Candidate validation and publication

1. Resolve the exact source SHA and approve an immutable upstream SigNoz index. Scheduled and manual rolling Daily, Stable and RC builds use the index recorded in [the dependency lock](../../../deploy/config/release-dependencies.json) for the numeric product version. For public candidates, stage and verify the same index as `ghcr.io/antgroup/ai-vision/data-backend`.
2. Before a manual candidate run, confirm basic CI passed on the selected source. The workflow assembles the plugin bundle and builds the matching ordinary CLI.
3. Build changed product-owned images on Linux amd64/arm64 builders, or verify both architectures reused from a published Release. Record their actual build identities and digests under unique candidate tags.
4. Assemble checksummed CLI/assets, `release-manifest.json` and both pinned vars files. The manifest binds `source_repository`, `release_tag`, `product_version`, source SHA and original build ID.
5. Verify anonymous access to all five public candidate image references. The SDK, browser, diagnostics and native Agent suites share the manifest's verified data-backend mirror. They check the running image IDs before ingestion and exercise the current backend source against that mirror. Deploy the packaged Linux amd64 CLI and exact release images separately against OceanBase CE and seekdb. Require health, authentication, OTLP ingestion and API readback (including native memory operations), recast persistence, image identity and cleanup checks.
6. Freeze the exact asset sizes and hashes and both sanitized passed smoke receipts in `candidate-acceptance.json`. When the run includes Personal Edition, qualify both kits and add their receipts to final acceptance. Candidate-only runs stop after acceptance.
7. During publication, validate candidate provenance and current remote state, tag the five public packages, publish the versioned Release, then download and compare its actual asset bytes before moving rolling aliases. Stable and RC additionally require reviewed notes and protected approval.

A failure cancels the remaining jobs in the same image build, index assembly, packaged deployment smoke, or Personal Edition matrix. The source checks and packaged deployment checks run in parallel and must both pass before qualification proceeds to Personal Edition or publication.

The public manifest pins five service images under `ghcr.io/antgroup/ai-vision/`. Publication applies product-version and rolling tags to the qualified `frontend`, `backend`, `ingest-gateway`, `diagnosis` and `data-backend` packages. The `data-backend` package carries a digest-pinned copy of an approved `ghcr.io/ob-labs/signoz-ob` index. `data_backend_mirror` records both references with the same digest. SigNoz owns its upstream tags and build evidence. The OceanBase CE and seekdb references remain pinned to their upstream images.

Artifact deployment acceptance covers **Linux amd64** with both databases. It does not cover upgrades, Kubernetes, every real model/provider or unexecuted platforms. Native compilation and image/CLI platform availability have separate evidence.

On disposable GitHub-hosted Linux x64 runners with less than 64 GiB free on the SDK filesystem, artifact smoke reclaims disk space by removing only the unused preinstalled Android SDK. Public smoke uses a fresh Docker configuration when it reaches the same daemon, and otherwise keeps the runner's configured Docker context. The separate registry job verifies anonymous access to the candidate digests in either case.

## Repository setup and candidate triggering

Confirm these prerequisites before expensive builds or publication:

- Keep the dependency lock matched to `VERSION` on `develop`. Scheduled and manual `daily` use this lock. An explicit `signoz_image` must match it. Publication, promotion and recovery verify the frozen candidate against the lock at its source commit. For Dev or a unique trial alias, set `AIVISION_SIGNOZ_IMAGE` or pass `signoz_image` with an approved `ghcr.io/ob-labs/signoz-ob@sha256:...` index containing both Linux architectures.
- Confirm that the product repository is public and the intended actor has package and Release access. Candidate runs stage bytes in GHCR even when `publish=false`. The first authorized staging run can create private packages and stop before deployment smoke. Configure repository association, workflow access and public visibility for all five packages in GHCR. Then rerun the candidate so the registry gate can verify anonymous access.
- For stable/RC, configure the `release` environment with required reviewers, prevention of self-review and administrator bypass disabled. If deployment is restricted to selected tags, add the exact new version tag to the environment's deployment rules before pushing it. Prepare an asset-free draft for that tag with reviewed English and Chinese notes using the [release template](../../../.github/RELEASE_TEMPLATE.md). The protected publishing job resolves that draft and verifies its uploaded assets before publication.
- An optional `AIVISION_E2E_DOCKER_LINUX_RUNNER` must identify a trusted Linux Docker runner with enough resources for the full stack.

The release workflow qualifies the five core services. Optional OpenShell installation is documented separately in the [sandbox plugin guide](sandbox-plugins.md).

In **Actions → Release images → Run workflow**, select `develop`, `tag=daily`, the fixed snapshot and revision, and **`publish=false`**. `candidate_channel` accepts `auto`, `daily` or `dev`. For a pushed branch trial, select that branch, set a unique `tag` and an explicit candidate channel, and keep `publish=false`. `latest`, version-like aliases and generated `candidate-*` names are reserved. Scheduled and manual candidates queue by Git ref. Publication and recovery jobs share a queue for package aliases and Releases. Both queues use `queue: max`, with one active entry and up to 100 waiting entries per group.

```bash
# Select the actual snapshot date/revision before running.
SNAPSHOT_DATE=YYYYMMDD
gh workflow run release-images.yml -R antgroup/ai-vision \
  --ref develop -f tag=daily -f publish=false \
  -f snapshot_date="$SNAPSHOT_DATE" -f daily_revision=1
gh run list -R antgroup/ai-vision --workflow release-images.yml --limit 5
```

With `tag=daily`, the workflow reads the SigNoz digest from the dependency lock at the selected commit. Leave `signoz_image` empty. Only Dev and unique trial aliases need a digest from the repository variable or an explicit input. A newly added workflow is dispatchable by name after reaching the default branch.

The [SigNoz lock workflow](../../../.github/workflows/signoz-dependency.yml) checks the upstream image workflow hourly at minute 37 and can also run manually on `develop`. It selects the newest successful image attempt newer than the lock, even if a later rerun failed. It reads the index digest from that attempt's build receipt and verifies both Linux images' source revision and BuildKit provenance before opening a lock-only PR against `develop`. If the repository token lacks cross-repository artifact access, the workflow downloads the public archive through nightly.link and checks its size and SHA-256 against GitHub's artifact metadata. A missing, expired or invalid receipt stops the proposal. An existing lock can still be verified by digest after the receipt expires.

An existing open, merged or declined PR for an attempt is left alone. For the first upstream update after rollout, confirm the bot opened the PR against `develop` and approve its checks if GitHub requests it. After merge, check that the next eligible scheduled Daily qualifies that digest with both databases and that the published Daily manifest records it.

The release plan records the SDK Docker coverage and selection reason.
A Daily with a verified published baseline, an unchanged SigNoz digest and
only allowlisted documentation or presentation changes uses the fixed SDK
smoke. The same run still needs the complete SDK/browser job and the usual
artifact deployment acceptance. The [CI guide](../../../scripts/ci/README.md)
describes the full-coverage conditions.

## Rehearse a formal release before tagging

Run the image workflow on the proposed release branch with `release_preview=true`
and `publish=false`. Leave the Daily date, revision, and channel settings at
their defaults. The run uses the exact `VERSION`, pinned SigNoz dependency and
formal release matrix. Review the frozen acceptance before merging. After merging,
push the matching version tag at the accepted `main` commit. The tag run
qualifies its own build and then waits for approval in the `release` environment.

For v0.7.1 only, the formal release and its branch preview omit the standalone
Docker SDK matrix (including its older SDK and Nemo Relay scenarios). They still
require SDK-to-browser acceptance and both packaged OceanBase and seekdb smokes.
PR, Daily, other release versions, and the standalone test workflow are unchanged.

Release-tier macOS source tests run by default. If hosted capacity blocks those
jobs, a maintainer can explicitly set `skip_macos_source_tests=true` when manually
running **CI** (release tier) or **Release images**. This option leaves artifact
selection, architecture and minimum-OS checks, and release approval unchanged.
For a tagged release, first stop any still-active automatic run for that tag and
verify the release was not published. Then manually dispatch **Release images**
on the same tag with `publish=true` and the explicit skip. Review the omission in
the workflow summary and disclose it in the release notes.

Formal releases and previews build the macOS ARM64 CLI and any new Rust hooks
on `macos-26` by default. If capacity blocks packaging, manually dispatch
**Release images** with `use_macos_15_arm64=true` to use `macos-15` for these
builds. When the workflow reuses verified hooks, only the CLI needs this runner.
Automatic tag runs, Daily and Dev are unchanged.

- For a branch preview, set `release_preview=true` and `publish=false`.
- If a tag run stalls during qualification, stop it and confirm publication
  has not started. Dispatch on the same tag with `publish=true`. The release
  still requires independent approval. For an interrupted publication, follow
  [the recovery procedure](#recover-a-formal-release-publication).

On either runner the workflow checks the ARM64 architecture and minimum macOS
version before upload. The Go CLI requires macOS 12 Monterey or later and must
declare a minimum version no higher than 12.0. All three Rust hooks must declare
11.0 or lower. The release planner checks the same architecture and version
limits before reusing ARM64 hooks. If any hook requires a newer macOS version,
the workflow rebuilds the full hook set.

Runner selection is independent of `skip_macos_source_tests`.
Release-tier macOS ARM64 source checks still use macOS 26, including the Native
checks and the evidence consumed by Weaver. These source jobs share a
`queue: max` group and request one hosted macOS ARM64 runner at a time. A failed packaged
database smoke reports the last observed deployment phase and fixed error
categories in Actions. Its runner-local logs stay on the runner.

## Qualify Docker on Intel macOS

Formal release requires both Linux database architectures, Linux platform and
packaged deployment smoke, and the existing portable macOS and Windows checks.
Use the separate manual [Intel macOS Docker](../../../.github/workflows/intel-macos-docker.yml)
gate for Docker-backed Intel Mac database, framework SDK, diagnostics and native
Agent coverage. Its success qualifies those source checks for the selected
candidate. Packaged deployment acceptance covers Linux amd64.

Run from a checkout of the candidate source after the workflow reaches the default
branch. Set `SOURCE_REF` to a branch or tag at the manifest's `source_sha` and
`MANIFEST` to that candidate's verified `release-manifest.json` from **Release images**.
Pass the full manifest. The workflow checks its source SHA against the checkout
and uses the same pinned images as formal CI, including the verified
data-backend mirror.

```bash
SOURCE_REF=...
MANIFEST=release-manifest.json
test "$(git rev-parse "${SOURCE_REF}^{commit}")" = "$(jq -er '.source_sha' "$MANIFEST")" &&
  gh workflow run intel-macos-docker.yml -R antgroup/ai-vision \
    --ref "$SOURCE_REF" -F "release_manifest=@$MANIFEST"
```

Check the Actions run SHA against the manifest and record its result with the
candidate's evidence. The Intel gate publishes no images or releases. OceanBase
on the tested Intel macOS 15 VZ and QEMU runners and the macOS 26 QEMU control
returned MySQL 8001 at the 600-second deadline. Intel macOS Docker remains
unverified until its gate passes. See the
[CI evidence](../../../scripts/ci/README.md#test-tiers).

## Qualify Windows hook performance

The Windows release source jobs record Codex and Claude PreToolUse p95 and
the parent latency for the Claude PostToolUse 1 MiB queue handoff. These
latencies are report-only on the Windows release runner. The actual handoff
must succeed. Windows hook functionality, native processes, semantic checks,
and x64 CLI artifact acceptance remain required. Linux release source jobs
enforce their original thresholds. On macOS release runners, Codex PreToolUse
p95 must be below 50 ms. The separate Codex delayed-worker fixture requires the
parent to return in under 120 ms and the queue to drain. The fixture injects
150 ms of delay into the worker. On these macOS runners, Claude PreToolUse
internal p95 must be below 100 ms and process wall p95 below 120 ms. The 1 MiB
handoff parent latency must be below 100 ms on Linux and below 200 ms on
macOS release runners.

The Codex prompt-seed reuse test requires the PreToolUse parent to return in
under 300 ms on Windows release runners and under 50 ms on Linux and macOS.
The test checks the hook control response and worker state on all three
platforms.

After the [manual Windows performance workflow](../../../.github/workflows/windows-native-performance.yml)
reaches the default branch, dispatch it on the candidate source ref and verify
the run's commit SHA. The workflow independently requires Codex prompt-seed
parent latency, Codex internal p95, and Claude internal and process wall p95
below 50 ms. It also requires Claude's 1 MiB PostToolUse parent latency below
100 ms.

## Qualify the All-in-One Personal Edition

Scheduled Daily, Stable and RC builds include the Linux amd64 and arm64
single-container edition with embedded seekdb. On a manual Daily run, select
`personal_edition=true` and `publish=false` to qualify those same platforms.
Formal previews also qualify the Windows x64 CLI alongside the Personal Edition
and distributed artifacts. The native jobs consume the frozen distributed
candidate and the base acceptance receipt from the same workflow attempt after
the source checks and both database smokes pass.
Both run actual installs from the candidate files and record packaged image and
CLI identities and persistent first-use results. Each architecture also checks
native memory operation readback on the packaged data backend. The final `release-assets`
and `release-acceptance` artifacts contain the original distributed assets,
the Personal Edition installers, manifests, archives, and verified receipts.
Use the final acceptance for promotion and the versioned Release for downloads.

For product version `0.8.1`, each native Linux job upgrades both v0.7.1 and
v0.8.0 to the packaged candidate. Each path tests preflight refusals, recovery
after migration failure, readiness timeout and installer interruption, and
authenticated reads and writes after recovery, upgrade and recreation.
The final job checks all four `personal-upgrades-<attempt>-<architecture>`
receipts against the historical releases and candidate files. It records
them under `personal_upgrades` in `candidate-acceptance.json`. Publication
and retries recheck these receipts. See the
[upgrade and recovery procedure](../../../deploy/all-in-one/README.md#upgrade-an-existing-personal-edition-instance).

## Review and promote the frozen candidate

A successful candidate uploads `release-assets-<attempt>`, `release-smoke-<attempt>-oceanbase`, `release-smoke-<attempt>-seekdb` and `release-acceptance-<attempt>`. The last artifact contains `candidate-acceptance.json`; smoke artifacts contain only sanitized typed receipts, without raw logs or private runtime configuration.

After reviewing the successful candidate and authorizing publication, run:

```bash
CANDIDATE_RUN_ID=...
CANDIDATE_ATTEMPT=...
gh workflow run promote-release.yml -R antgroup/ai-vision \
  --ref develop -f candidate_run_id="$CANDIDATE_RUN_ID" \
  -f candidate_run_attempt="$CANDIDATE_ATTEMPT"
```

Ordinary promotion requires the latest successful attempt of the official `release-images.yml` workflow from the **current default-branch head**, both successful database smoke jobs and exact frozen assets. A newer rerun supersedes old acceptance. Stale, foreign or failed attempts, changed assets, branch trials and stable/RC candidates are rejected. The assets retain the original candidate build ID. The publisher records its own run and attempt in `promotion-receipts-<publisher-run-id>-<attempt>`.

## Download and deploy the tested combination

For a first public install, use the [stable Release](https://github.com/antgroup/ai-vision/releases/latest), or follow the [Daily pointer](https://github.com/antgroup/ai-vision/releases/tag/daily) to a specific versioned preview when explicitly selected. Download the CLI, `SHA256SUMS`, `release-manifest.json` and one vars file from that same versioned Release. Choose `release-images.vars.yaml` for OceanBase CE or `release-seekdb.vars.yaml` for seekdb. Verify the checksums, copy the selected vars file to `deployment.vars.yaml`, configure it for your host, and run `aiv cast --vars-file ./deployment.vars.yaml`. The vars file selects the public image digests. A bare `aiv cast` on a fresh installation selects the rolling `latest` tag for the five public service packages.

For an authorized candidate trial, use the matching Actions assets instead. Replace the placeholders with the actual successful run ID and attempt:

```bash
RUN_ID=...
ATTEMPT=...
gh run watch "$RUN_ID" -R antgroup/ai-vision --exit-status
gh run download "$RUN_ID" -R antgroup/ai-vision \
  -n "release-assets-$ATTEMPT" -D release-assets
cd release-assets
sha256sum -c SHA256SUMS
tar -xzf aiv-linux-x64.tar.gz aiv
install -d "$HOME/.local/bin"
install -m 755 aiv "$HOME/.local/bin/aiv"
export PATH="$HOME/.local/bin:$PATH"
command -v aiv
aiv --version
cp release-images.vars.yaml deployment.vars.yaml
chmod 600 deployment.vars.yaml
```

These commands target Linux amd64. Complete [durable PATH setup and fresh-shell verification](../../../aivision-cli/README.md#make-aiv-available-in-new-terminals), then add deployment-specific secrets/settings using the [Docker guide](docker.md), preserving digests. Keep the configuration and manifest in a durable private directory. A trial needs an isolated host or [separate names, ports and state](../../../aivision-cli/README.md#running-an-isolated-second-stack-same-host).

```bash
aiv cast --namespace aivision --vars-file deployment.vars.yaml
aiv status --namespace aivision
aiv logs --namespace aivision -n 80 backend
```

Retain the actual target, namespace, workdir and blueprint on subsequent operations. Repeat the same `cast` after configuration changes; an authorized rebuild uses `aiv redeploy --namespace aivision`, and a data-preserving stop uses `aiv destroy --namespace aivision`.

When upgrading an existing deployment, update all five image overrides and the release metadata in the original private vars file. Preserve the original database type and configuration, credentials, namespace and storage. If the file uses role aliases such as `DATA_BACKEND_IMAGE`, update that spelling since it takes precedence over `SIGNOZ_IMAGE` in the same file. Check environment and CLI overrides before casting. About checks each observed component against its own manifest entry, including reused builds that retain their original SHA and version.


For an existing OpenShell deployment with unkeyed enrollment fingerprints, first
deploy a backend that writes keyed fingerprints and can still verify old retries
([introduced in #8](https://github.com/antgroup/ai-vision/pull/8)). Wait at least
60 minutes after the last backend instance that writes unkeyed fingerprints
stops serving before deploying the backend that requires keyed fingerprints.
If you skip the intermediate backend, pause issuance of new OpenShell setup
commands at least 60 minutes before upgrading and keep it paused until the
upgrade finishes.
Keep saved connections and their owned host state. If an earlier command can no
longer confirm its registration, generate a new command from the
[OpenShell setup drawer](sandbox-plugins.md#recommended-install-on-the-ai-vision-deployment-host).

## Reuse, failures and recovery

The latest published versioned product Release is the default reuse baseline; `reuse_release` selects one explicitly. CI verifies its manifest, checksum and source tag. Unchanged tracked build contexts may retain their image digest and actual original identity; missing metadata or changed inputs trigger a new build. `force_rebuild=true` refreshes builds/base images. Source and deployment test success are never reused.

The workflow summary reports the original Rust hook build ID and commit.
Candidates can reuse all 13 binaries together from a published ancestor when
the tracked inputs match. The workflow checks the archive and each file against
the release manifest, stages only the hooks and checks the merged bundle again.

If the `rust_hooks` record lacks a required field or the Release no longer lists
`plugin-dist.tar.gz`, the workflow rebuilds the hooks and the backend that serves
them. Other eligible images remain reusable. Invalid build identities, conflicting
checksums and failures downloading a listed archive stop qualification.

Installer checks run in the Node plugin job on every build, including reuse.
Fresh hook builds also run developer replay checks on Linux x64 and native
production checks on each target.

Use `force_rebuild=true` to refresh the toolchain or unpinned dependencies.
Reusing hooks removes both Mac hook jobs. Both Mac CLI jobs, Node plugin builds,
source test selection, deployment acceptance and independent approval remain.

Release source checks require the candidate image set from the registry verification job. If preparation or registry verification fails, fix that step before rerunning qualification. The packaged deployment smokes separately verify Langfuse v1 readback without source mounts.

If candidate qualification fails, use **Re-run all jobs** to keep CLI, images and checks within one attempt. Preserve the Daily snapshot date and revision. Changed accepted content requires the next revision. Unique candidate image tags can remain after failure.

### Recover a formal release publication

If Stable or RC publication was interrupted after the publisher saved its journal, use the original release tag, run ID and attempt. The tag must contain the recovery-capable workflow. The recovery run retrieves the original release assets, acceptance and journal, which the workflow retains for 14 days.

Start recovery before rerunning the original workflow. A new attempt supersedes the interrupted attempt.

```bash
RELEASE_TAG=vX.Y.Z
FORMAL_RUN_ID=...
FORMAL_RUN_ATTEMPT=...
gh workflow run release-images.yml -R antgroup/ai-vision \
  --ref "$RELEASE_TAG" -f recover_formal_run_id="$FORMAL_RUN_ID" \
  -f recover_formal_run_attempt="$FORMAL_RUN_ATTEMPT"
```

A reviewer other than the person who starts recovery approves the job in the protected `release` environment. The job verifies the original attempt and the live tag against the source commit in `main` history, then resumes publication using the frozen assets. For an earlier failure during qualification, follow the candidate rerun procedure.

For a draft, recovery verifies the reviewed title and notes and the exact bytes of every existing attachment before uploading missing files. Duplicate, unexpected, or incomplete uploads stop recovery. If Stable has already published, GitHub Latest must still point to that Release, and each GHCR `:latest` alias must still match the recorded predecessor or the accepted target. Recovery moves only the unfinished aliases. An already-published RC is verified without updating aliases.

An HTTP 502 during upload can leave a zero-byte attachment in the `starter` state. If the publisher reports one, wait for the publishing jobs to stop. Use `release.release_id` from the journal to read the Release by ID and verify it is still a draft for the original version tag. Check that the reported attachment is the only entry with that name and that the name appears in the original frozen assets. Re-read the attachment by ID and confirm its state is still `starter` and its size is zero. Delete just that placeholder by its numeric attachment ID, list the draft attachments again, then dispatch recovery with the original run ID and attempt. Leave `uploaded` attachments in place for the recovery job to verify. [GitHub release asset API](https://docs.github.com/en/rest/releases/assets#upload-a-release-asset)

### Daily and Dev publication recovery

Before rolling out the source-lock requirement, check that the rolling Release points to the newest published versioned Daily, that both Git tags match its manifest's source SHA, and that all five `:daily` image digests match the manifest. If a legacy manual Daily used a SigNoz override and only the rolling Release metadata is pending, complete the metadata recovery below on the existing `develop` workflow before merging the source-lock change.

Advancing `daily` requires both a newer workflow attempt and a product version that does not move backward. The publisher verifies the current version through its published versioned Release, authenticated manifest/checksum and live tags, then compares the numeric base version, snapshot date and revision. A later run cannot replace a newer date or revision; unknown or inconsistent prior provenance stops publication.

The one-time move of the rolling `daily` entry from `ci` to `develop` requires the publisher to authenticate `v0.6.0-daily.20261123.2` and check the candidate against the approved `develop` history. The versioned and rolling Release notes for the first `develop` Daily explain the migration and link to the preserved `ci` downloads. Subsequent candidates must match or descend from the rolling entry's current source commit. [Last Daily from `ci`](https://github.com/antgroup/ai-vision/releases/tag/v0.6.0-daily.20261123.2).

For an interrupted Dev alias upload, retry promotion with the original candidate run and attempt. If a direct `publish=true` candidate run failed only in the development publication job, set `recover_dev_publication=true`; the verifier requires both smokes and frozen acceptance to have passed in that exact attempt and rejects every other failure or cancellation. Recovery verifies the frozen acceptance, exact published versioned assets, original Dev build/source pointer and live tag before restoring the same bytes. It preserves the original candidate notes and records the recovery publisher separately. Newer, changed or unprovable alias state requires inspection. A fresh Dev publication verifies uploaded alias assets before committing its completion notes.

If the Daily publisher finished the versioned Release and all tag updates but stopped before updating the rolling Release metadata, recover it with the original frozen candidate. Run **Promote qualified Daily or Dev** on `develop` using the original run ID and attempt from **Release images**. Use the same original attempt and frozen assets after a later failed, cancelled or timed-out rerun, or after a successful manual rerun whose publication job was skipped.

```bash
CANDIDATE_RUN_ID=...
CANDIDATE_ATTEMPT=...
gh workflow run promote-release.yml -R antgroup/ai-vision \
  --ref develop -f candidate_run_id="$CANDIDATE_RUN_ID" \
  -f candidate_run_attempt="$CANDIDATE_ATTEMPT" -f recover_daily_publication=true
```

For inline publication, the verifier requires the publication job to be the sole failed, cancelled or timed-out job in the official attempt. If a separate promotion was interrupted, recovery uses the original successful manual candidate attempt with its inline publication job skipped. In both cases, the original candidate commit must still be reachable from the current `develop` head.

The publisher compares the versioned Release assets byte for byte and verifies the exact `daily` Git tag and all five image aliases. It then updates only the rolling Release metadata from the original versioned notes and records a promotion receipt. Ordinary publication stops when the rolling metadata and Git tag disagree.

If publication is interrupted, preserve receipts and inspect exact assets, digests and current remote state before recovery. Do not rebuild different bytes under an accepted version, overwrite newer/unknown aliases or manually bypass a rejected gate. Publication spans several GitHub/registry writes and is not atomic. Billing/access failures, unavailable runners and skipped required checks remain failures or missing evidence.

The separate manual Product Compose lifecycle requires at least 14 GiB of Docker memory. Configure `AIVISION_E2E_DOCKER_LINUX_RUNNER` with sufficient Linux x64 capacity if the default runner falls short. Capacity is checked before checkout and build work.
