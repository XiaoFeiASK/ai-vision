# Contributing to AI Vision

Contributions through usage feedback, issues, reproductions, documentation, tests, reviews, and code are welcome. Core maintainers from Ant Group and OceanBase lead the bootstrap phase; responsibilities and decisions are described in [GOVERNANCE.md](GOVERNANCE.md). Reporting a problem does not require contributing code first.

## Start with the problem

- Not sure what to work on, or which record an observation needs? Follow [finding contribution opportunities](docs/contributing/finding-opportunities.md) to establish the evidence and describe what you observed; if you plan to implement it, bound the change there too. Then use the matching path below. A defect is one kind of contribution; capability gaps, documentation, verification, and maintainability also count.
- Usage questions or defects: check existing [issues](https://github.com/antgroup/ai-vision/issues), then use the [bug report form](https://github.com/antgroup/ai-vision/issues/new?template=1-bug-report.yml) to describe the scenario, minimal reproduction, expected and actual results, environment, and actual version. If the version cannot be determined, write `unknown` and explain why.
- Feature requests: use the [feature request form](https://github.com/antgroup/ai-vision/issues/new?template=2-feature-request.yml) to explain the use case and desired outcome. Blank issues remain available for questions and other feedback; reporting does not commit you to implementing a fix.
- For a change to the internal structure that preserves observable behavior, use the [refactor form](https://github.com/antgroup/ai-vision/issues/new?template=4-refactor.yml). Describe what makes the code hard to maintain and how reviewers can verify that callers get the same results. If the work also changes behavior, use `enhancement` for a new or improved capability and `bug` for a correction to expected behavior.
- To help look after an area on an ongoing basis, read about [project Members](GOVERNANCE.md#project-members) and use the [Member nomination form](https://github.com/antgroup/ai-vision/issues/new?template=3-member-nomination.yml). Self-nominations are welcome. This public form is for community nominations. Do not include records from [internally confirmed appointments](GOVERNANCE.md#internally-confirmed-appointments).
- Focused fixes, tests, and documentation corrections: use or open a related issue, then submit a focused PR. An RFC is not required first.
- Cross-component protocols, public contracts, major architecture changes, or governance changes: align on scope and tradeoffs in an issue or RFC first. See the [RFC index](docs/rfcs/README.md) for process proposals. Existing [AgentLens ADRs](agentlens/docs/adr/README.md) retain their structure.

Follow the [Code of Conduct](CODE_OF_CONDUCT.md). Redact public materials: do not include credentials, personal information, private traces, or complete business prompts. Use the [security reporting guide](SECURITY.md) for vulnerabilities and the conduct guide for private incident reports. Recipients and contact routes are [pending confirmation](GOVERNANCE.md#pending-owner-and-contact-confirmations); do not post incident or exploit details in public issues.

## Documentation language

Write engineering documentation, `AGENTS.md`, RFCs and ADRs, PR titles and descriptions, and independent-package changelog entries in English, except in explicitly localized files. Stable product release notes are bilingual: English and Simplified Chinese in one GitHub Release body, using the [release-note template](.github/RELEASE_TEMPLATE.md). Keep both language sections consistent; names and links in shared contributor credits need not be duplicated. Historical ADR records and entries in independently versioned plugin changelogs may retain their original language. Respond to users in their preferred language.

Write organization names in full: **OceanBase** and **Ant Group**. Use the official localized name in localized documents. Preserve exact product names, repository paths, URLs, and configuration identifiers.

Optimize README images before submitting: prefer WebP for large illustrations, preserve readable text, and update all affected language links. The [README asset guide](docs/assets/readme/README.md#image-size-and-automatic-optimization) covers local compression and the optional same-repository PR bot. Review any bot changes and confirm checks cover its latest commit before merging; fork contributors compress images locally.

## Prepare the development environment

Read the [root AGENTS.md](AGENTS.md), then the instructions in the target directory and its parents. Use the [repository knowledge index](docs/README.md) to find source code, contracts, configuration, tests, and ADRs. Each component manages its own dependencies and validation entry points; there is no single root installation or test command.

| Change scope | Environment and validation entry points |
|---|---|
| Platform and frontend/backend call paths | [Platform instructions](ai-vision/AGENTS.md), [architecture overview](ai-vision/docs/architecture-overview.md) |
| React frontend | [VFE instructions](ai-vision/vfe/AGENTS.md), [package.json](ai-vision/vfe/package.json) |
| Django backend | [Backend README](ai-vision/aivision-py-be/README.md), [backend instructions](ai-vision/aivision-py-be/AGENTS.md) |
| Diagnostics, tasks, and scheduling | [AgentLens instructions](agentlens/AGENTS.md), [README](agentlens/README.md), and relevant ADRs |
| Collection plugins and integrations | [Plugin instructions](ai-vision/agent-plugins/AGENTS.md), [framework E2E](ai-vision/agent-plugins/tests/framework_e2e/README.md) |
| Collection service | [Antcollector README](antcollector/README.md) |
| CLI and deployment | [CLI README](aivision-cli/README.md), [deployment index](docs/deployment/README.md) |

User tutorials are published on the [AI Vision documentation site](https://aivision.mintlify.site/en/introduction) from the separate `ai-vision-docs` repository. This repository keeps engineering contracts, configuration, validation, and decision records. If a change affects user workflows, identify the documentation updates needed and their status in the PR.

## Branches and PRs

Use the repository's default branch as the baseline and PR target unless maintainers designate another branch. The naming convention below follows [lightweight Gitflow](docs/rfcs/0002-versioning-and-releases.md#lightweight-gitflow).

### Name the branch and PR

Name an ordinary branch `<prefix>/<short-slug>`. Use lowercase letters and digits in the slug, with hyphens between words. Choose a prefix that describes the change; people and agents use the same prefixes. For example, from an up-to-date baseline, run `git switch -c cicd/check-pr-names`. Use the change's purpose in place of a tool-generated `codex/*` name. Use `cicd/` for CI changes because Git cannot store branches under `ci/` while the `ci` branch exists. When editing from a fork, create a correctly named branch first.

Start a PR title with `<type>: <summary>` or `<type>(<scope>): <summary>`. To mark a breaking change, insert `!` before the colon. A scope uses the same lowercase, hyphen-separated format as the branch slug. Write a brief English summary of what the PR changes. The title type must match the branch prefix. Use `feat` for `feature/` and `ci` for `cicd/`.

| Branch prefix | Title type | Example |
|---|---|---|
| `feature/` | `feat` | `feature/add-windows-cli` → `feat(cli): Add Windows x64 support` |
| `fix/` | `fix` | `fix/retry-otlp-export` → `fix(collector): Retry OTLP export after HTTP 503` |
| `refactor/` | `refactor` | `refactor/share-skill-recognition` → `refactor(skill): Share recognition logic between views` |
| `docs/` | `docs` | `docs/personal-setup` → `docs: Explain Personal Edition setup` |
| `cicd/` | `ci` | `cicd/check-pr-names` → `ci: Check Gitflow branch names and PR titles` |
| `build/`, `test/`, `perf/`, `style/`, `chore/`, `revert/` | Same as the branch prefix without the slash | `test/seekdb-upgrade` → `test(deploy): Cover seekdb upgrades` |

Track a pure refactor with the `refactor` label on both the issue and the PR. The refactor form applies the issue label. Anyone with Triage access or higher can add it to the linked PR or an existing issue from the **Labels** menu or with [`/label refactor`](#use-slash-commands).

Maintainers use `release/<major.minor.patch>` with title type `release` and `hotfix/<major.minor.patch>` with title type `fix`. Use a plain version such as `release/0.6.0`, without the tag's `v` or a candidate suffix. These branches must be in the target repository and open PRs to `main`. Merge `main` back into `develop` or an active release branch with a `release` title, for example `release: Merge 0.6.0 back into develop`. Cut release branches from `develop` and hotfix branches from the applicable stable tag. Do not open PRs directly from `develop`. Branch protection, release approval, and moving Daily builds to `develop` are separate migration steps.

The PR check validates the current source branch name and title. If an open PR has an older name, fix its title and use a correctly named branch. If GitHub cannot update the PR's source branch, open a replacement PR and link the original. Dependabot PRs from its own generated branches are exempt from the naming rule; the PR body requirement still applies.

Keep each PR focused on one clear problem. Do not include unrelated refactoring, dependencies, or lockfile updates. Use the four [PR template](.github/PULL_REQUEST_TEMPLATE.md) sections: **Problem and impact**, **Validation**, **Screenshots and interaction**, and **Compatibility and unverified scope**. Larger changes may start as draft PRs. Merging requires review by a relevant maintainer other than the author; changes spanning components need confirmation from the relevant maintainers.

### Track RFCs and delivery milestones

Keep one umbrella GitHub issue per RFC. Reuse its existing issue instead of opening a second tracker. Record the proposal, decisions, and overall scope there, and link the RFC document if it lives separately. For an RFC that ships in stages, create a separate feature issue for each independently deliverable slice and add it to the RFC as a GitHub sub-issue. Give each feature its own scope, acceptance criteria, and target milestone once scheduled. Keep the RFC parent outside release milestones, even if its features ship in a single release. Use the child feature issues to track milestone progress, and keep the parent open while any agreed scope remains. An RFC is not required for routine fixes or documentation changes.

### Reference or close an issue

Put an issue line under **Problem and impact**. Verify the target is the intended issue, not a PR, and check the PR's base against the repository's current default branch. AI Vision currently uses `develop` as its default; do not infer this from the name `main`.

| Use | When |
| --- | --- |
| `Refs #123` | The PR delivers part of the issue, is a prerequisite or a stacked change, links a broader parent tracker, targets a non-default branch, or cannot yet establish that the issue's acceptance criteria are covered. State what remains and link the follow-up if one exists. |
| `Closes #123` | The PR targets the current default branch, the merge is intended to close the issue, and the PR delivers the remaining agreed scope with appropriate verification. For explicitly approved deferrals, link the follow-up and record the scope decision before using a closing keyword. |

`Refs` is a plain reference, not an automatic close. GitHub also recognizes variants of `Fixes` and `Resolves`; use `Closes` here for consistency. Give each issue its own line when intent differs, and use `owner/repo#123` for an issue in another repository. Close only the completed child issue, not its parent, unless the merge completes the entire parent scope. For a non-default base, keep the reference non-closing and revisit closure when the complete fix reaches the default branch. Do not use closing keywords in commit messages as a workaround.

When a PR completes a feature issue under an RFC, use `Closes #123` for the feature and `Refs #100` for the RFC parent. If both lines currently say `Refs`, promote the feature line to `Closes` once the PR meets its acceptance criteria and targets the default branch. Recheck the issue line if the PR's scope or base changes. Before merging, verify that each auto-close is intended; after merging, verify the affected issues are in the expected state. Do not close an issue manually just because a partial PR merged. See [GitHub's issue-linking rules](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue).

Reviewers follow [REVIEW.md](REVIEW.md), separating required fixes from non-blocking suggestions. For an RFC, start with the [proposal template](docs/rfcs/TEMPLATE.md). Authorized decision makers can use the [decision-comment example](docs/rfcs/decision-comment.md). A PR implementing an RFC or ADR links that record and its tracking issue, and states the scope delivered and remaining work.

## Create an issue or PR

Use the [issue forms](https://github.com/antgroup/ai-vision/issues/new/choose) on the web. For CLI or API submissions, mirror the required fields of the appropriate form as Markdown headings. Use the [bug report](.github/ISSUE_TEMPLATE/1-bug-report.yml), [feature request](.github/ISSUE_TEMPLATE/2-feature-request.yml), [refactor](.github/ISSUE_TEMPLATE/4-refactor.yml), or [Member nomination](.github/ISSUE_TEMPLATE/3-member-nomination.yml). Use a specific title, verify any version and reproduction information, and state what is unknown. Optional fields can be omitted. Follow the [security policy](SECURITY.md) when reporting a vulnerability.

For every PR, reference at least one existing issue in this repository in the [PR body](.github/PULL_REQUEST_TEMPLATE.md). Use `Refs #123` for related or partially addressed work, including PRs to non-default branches. Use `Closes #123` when a PR to the default branch fully resolves that issue. Release and backmerge PRs can reuse the relevant tracking issue, even after it closes. Small changes can use short natural sentences. For example, a docs change can report the paths and links checked and indicate whether example commands were run.

When using an agent, review the proposed branch name, title, and actual Markdown before submission. Every command, result, screenshot, link, and version in the body should come from evidence the author can verify. Write down any blocked check and its reason. Use the same title and body file for preflight and submission. For example, from a correctly named branch:

```bash
gh issue create --title "<specific title>" --body-file /tmp/issue.md
pr_title='ci: Check Gitflow branch names and PR titles'
python3 scripts/ci/pr_evidence.py --body-file /tmp/pr.md \
  --branch "$(git branch --show-current)" --title "$pr_title"
gh pr create --base "<target branch>" --title "$pr_title" --body-file /tmp/pr.md
```

### Use slash commands

Post one command as a new comment in the Conversation tab of an issue or PR. Start the comment with `/`. Assignment, label, and issue triage commands require Triage access or higher. LGTM requires Write access or higher, and Git tags require Maintain or Admin.

| Command | Effect |
|---|---|
| `/assign` or `/assign @login` | Assign yourself or the specified eligible GitHub user. |
| `/unassign` or `/unassign @login` | Remove that assignment. |
| `/label bug` or `/unlabel bug` | Add or remove an existing repository label. The label name can contain spaces. |
| `/lgtm`, `/lgtm <full-commit-sha>`, or `/lgtm cancel` | Record or withdraw an advisory review signal for the current PR commit. Supply the SHA to require that exact revision. The PR author cannot give LGTM to their own PR. |
| `/triage close`, `/triage close not-planned`, or `/triage reopen` | Close an issue as completed, close it as not planned, or reopen it. |
| `/tag <name> <full-commit-sha>` | Create a lightweight Git tag for a commit on the default branch or `develop`. |

Submit required PR approvals through GitHub. Use the [release procedure](docs/deployment/en/dev-image-release.md#rehearse-a-formal-release-before-tagging) for product release tags. See the [CI guide](scripts/ci/README.md#slash-command-workflow) for activation and workflow behavior.

## Validation and screenshots

Choose checks based on behavioral impact, prioritizing reproduction, critical paths, and relevant failure cases. Documentation changes do not require running the full stack, and small changes do not need new tests that merely restate the implementation.

| Change type | Validation to provide |
|---|---|
| Documentation or comments | Links, paths, command sources, and diff review; configuration examples also need checks against the actual parsing rules |
| Backend, CLI, collection, or internal logic | Inputs, outputs, affected contracts, and regression results; cover errors, permissions, and boundaries as needed |
| Visible UI | Comparable before/after screenshots from the running application, identifying the page and state; explain when a new page has no before screenshot |
| User interaction | Behavioral assertions or a reviewable recording of actions, state changes, and results; screenshots alone do not prove interaction behavior |
| Cross-component changes, deployment, or migration | Affected call paths and actual component combinations; check installation, upgrade, data retention, and failure recovery as needed |

For each set of results, state the environment, commands and working directories or interaction steps, expected and actual results, and relevant logs, responses, screenshots, or CI run links. Record the full SHA actually tested. When testing a dirty worktree before committing, identify the baseline SHA and change scope, including new files. After creating a commit or updating a PR, confirm that the evidence still corresponds to the code and rerun affected checks when content changes. Do not relabel old results as validation of a new commit.

Distinguish manual execution from CI, passing from failing, and unexecuted from inapplicable checks. Missing environments, permissions, or dependencies mean "unverified"; explain why. Explain why an inapplicable check is unaffected. UI evidence should identify relevant browser, viewport, and data conditions. Separate fixtures and mocks from real services, and never present design mockups as runtime screenshots. Local success does not prove untested platforms or deployment combinations work.

Attachments and CI artifacts must be accessible to reviewers and redacted before upload. Do not commit temporary logs, screenshots, or recordings by default. Archive evidence or rerun checks as needed when links expire.

The PR check verifies the issue reference and confirms that the four body sections exist and contain content. Maintainers check that the issue covers the change, judge the evidence, and reproduce behavior when needed. See the [PR check documentation](scripts/ci/README.md) for activation and limitations.

## Compatibility and versions

The [tick-tock release cadence](GOVERNANCE.md#tick-tock-release-cadence) guides the focus of each minor release. Check the GitHub milestone to see whether an issue is planned for that release.

Ordinary feature or fix PRs do not bump versions independently. For changes affecting APIs, configuration, data formats, installation, upgrades, or independent packages, explain compatibility changes, migration steps, and unverified scope. Record actual tested combinations for cross-component changes; floating tags do not establish version consistency.

Describe user-visible changes and affected components in the PR. At release time, consolidate them into one bilingual GitHub Release body covering compatibility, upgrade considerations, known issues, and contributor credits. No additional product changelog fragment is required. Independently released packages retain their native versions and existing changelogs. The root [VERSION](VERSION) is the product build version source, shared by the core images and CLI. See the [version guide](docs/version-info.md) for the current version, update checks, and release notes. [CI profiles](scripts/ci/README.md#test-tiers) select validation by impact: ordinary PRs run relevant Linux basic checks and report affected deployment/platform integration separately as deferred. A basic pass does not qualify deployment; maintainers must request the relevant integration and broader version/release qualification explicitly. Selected failed, cancelled or unexecuted checks never count as passing. Daily/Release qualification is separate: the standard product channel uses the source-compatible CLI/images and pinned external SigNoz digest, then qualifies the actual packaged combination. Native compilation is optional; the temporary private Skills distribution retains its own stricter contract. Source-fixture checks do not establish candidate acceptance. The remaining Gitflow and release policy changes are tracked in [RFC 0002](docs/rfcs/0002-versioning-and-releases.md).

## Recognition and release credits

The README editions link to the [GitHub contributors graph](https://github.com/antgroup/ai-vision/graphs/contributors), which reflects GitHub-attributed code contributions. Release credits also recognize issue reports, reproductions, testing, reviews, documentation, and community help. Maintenance rights follow the [governance guide](GOVERNANCE.md).

For each stable release, the release lead prepares one shared **Contributors / 贡献者** section:

- Start with GitHub's **Generate release notes** for the intended tag and previous stable release, or the initial release range. The [release configuration](.github/release.yml) groups PRs by existing labels; generated PR titles are source material, not a translated release summary.
- Verify credits against PRs and issues included in that release. Link contributor profiles and the relevant work, including co-authors, issue reporters, testers, reviewers, and documentation contributors where supported by public records. Keep the generated PR author links and full changelog link.
- List each person once in the shared credits. Identify first-time contributors only when confirmed. Preserve automation-authored changes in the changelog, but do not count bots or coding tools as human contributors. Do not infer identities from private email addresses or invent acknowledgments.
- Copy the [release-note template](.github/RELEASE_TEMPLATE.md) into the draft Release and replace its guidance with actual content. Review English and Chinese summaries together, remove empty sections, and preserve upgrade requirements and known limitations in both languages. The template and native GitHub generator do not publish a release or translate prose automatically.

To request a missing or corrected credit, link the public contribution in an issue or PR. Respect a contributor's preferred public attribution. Credit for non-code work does not depend on appearing in the avatar wall.

## Coding agents and final checks

Coding agents and human contributions follow the same quality standards. Human submitters must understand changes, confirm that source material may be used, verify actual behavior, and respond to reviews and regressions. Briefly disclose substantive AI assistance in the PR; original prompts, full conversations, and reasoning transcripts are not required.

Agents first read the applicable `AGENTS.md`, contracts, and accepted decisions. Draft RFCs describe proposals only; test summaries cannot replace execution records. Do not run `git commit` or `git push` without an explicit user request.

Before submitting, review the diff and new files, run `git diff --check`, and confirm that no credentials, temporary artifacts, or unrelated changes are included. Update affected contracts and operating instructions. Preserve executed checks, actual results, and unfinished work in the PR.
