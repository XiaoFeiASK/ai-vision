# AI Vision Bootstrap Governance

During the initial open-source phase, core maintainers from Ant Group and OceanBase lead AI Vision development, review, and releases. Participation through usage, feedback, issues, reproductions, documentation, and code is welcome. Launch does not depend on the volume of external code contributions.

This agreement takes effect when the PR introducing it receives approval from at least one existing maintainer other than the author and is merged into `main`. The approval and merge records establish that decision. Until then, it remains a proposed working agreement. This decision accepts this document and the corresponding contribution process; it does not automatically accept every [bootstrap RFC](docs/rfcs/README.md) or establish that GitHub permissions and checks have been configured.

## Responsibilities

| Participant | Current responsibility |
|---|---|
| Users and contributors | Report problems, provide reproductions or improvements, and take responsibility for submitted content and validation claims |
| [Project Members](#project-members) | Help triage reports, verify fixes, and support contributors in an agreed area |
| Relevant maintainers | Triage issues, review changes, confirm component contracts and validation scope, and follow up on regressions |
| Core maintainers | Coordinate direction across components, resolve disagreements, assign maintenance responsibilities, and plan releases |
| Release lead | Assemble the release scope, artifact validation, release notes, and open issues; carry out the approved release |

Existing repository permissions remain in place. This document grants no new permissions and does not assume that anyone has accepted additional responsibilities. The public entry points are this repository's [Issues](https://github.com/antgroup/ai-vision/issues) and [Pull requests](https://github.com/antgroup/ai-vision/pulls). Existing maintainers take ownership and coordinate reviews in those records; core maintainers assign work when ownership is unclear. Anyone unable to continue should record that fact and arrange a handoff.

### Maintainer roster

| GitHub handle | Project role |
|---|---|
| [webup](https://github.com/webup) | Maintainer |

This roster records public roles only. It does not assign component ownership, update `CODEOWNERS`, or grant repository permissions. Record component ownership separately once responsibilities are assigned and accepted.

## Pending owner and contact confirmations

The following details have not been confirmed for publication in this working agreement. They are open setup items, not appointments or evidence that existing repository permissions are absent. Existing maintainers continue to coordinate through issue and PR assignments.

| Responsibility | Details to confirm |
|---|---|
| Platform frontend and backend | Named maintainers, accepted review scope, and public review route |
| AgentLens diagnostics and scheduling | Named maintainers, accepted review scope, and public review route |
| Collection service and agent integrations | Named maintainers, accepted review scope, and public review route |
| CLI and deployment | Named maintainers, accepted review scope, and public review route |
| Governance and release coordination | Named coordinator; release lead, reviewer, and handoff for each release |
| Private security reports | Recipient and backup, tested private channel, supported release coverage, and response expectations |
| Private conduct reports and appeals | Primary handler, uninvolved alternate, and tested private contact route |

Record confirmations only after the people involved consent to the responsibility and public attribution. Authorized administrators verify any required access and contact routing. Then update this section and the linked reporting documents; add `CODEOWNERS` only for confirmed owners. Before treating reporting channels as available for public launch, confirm their recipients and verify delivery. Do not copy organization-wide email addresses, response deadlines, or reward promises without confirmation that they cover this project.

## Contributions and decisions

- Submit focused PRs for routine fixes, refactors, tests, and documentation. When triaging a refactor, identify the behavior callers rely on. During review, check that the change preserves it. Follow the [contribution guide](CONTRIBUTING.md#branches-and-prs) for the current PR target, classification, and naming.
- AI Vision is licensed under the [Apache License 2.0](LICENSE). By intentionally submitting a contribution for inclusion in this repository, you license that contribution under Apache License 2.0 on the terms of Section 5 (Submission of Contributions), unless you conspicuously mark the communication as "Not a Contribution" or you have a separate written agreement with the Licensor covering that submission. This working agreement does not add a Contributor License Agreement (CLA) or Developer Certificate of Origin (DCO) requirement beyond Apache License 2.0.
- Do not submit code, data, or other material you are not authorized to contribute. Keep credentials, real user traces, complete business prompts, personal data, and other sensitive content out of public issues, pull requests, discussions, screenshots, and other public materials. Redact them before upload. Report vulnerabilities through the [security reporting guide](SECURITY.md), not in public records.
- Before merging, obtain review from at least one relevant maintainer other than the author, using [REVIEW.md](REVIEW.md). For changes spanning components, ask the relevant maintainers to confirm interfaces and impact. One person may review multiple components they understand. Existing maintainers arrange suitable reviewers.
- Authors provide validation, results, and unverified scope that correspond to the change. Visible UI changes need real screenshots; interaction changes need behavioral assertions or a recording. The contribution guide defines when each applies.
- Align on cross-component protocols, public compatibility commitments, major architecture changes, or governance changes through an issue or RFC before implementation. Record the decision maker, rationale, scope, and effective conditions in the PR or discussion. Routine changes do not require an RFC.
- Relevant maintainers first discuss disagreements. If they cannot resolve them, core maintainers record a named decision and its rationale. Anyone may request reconsideration in the original record, with review by a maintainer who did not participate in the original decision. People whose own permissions or direct interests are involved must recuse themselves from the final decision.

CI results are part of the review evidence. A complete PR description, passing checks, or a coding agent's conclusion cannot replace maintainer judgment about actual behavior and remaining risks. State which checks were not run; a missing environment is not a passing result.

## Releases and feedback

Each release PR or release record identifies its lead, scope, actual version and artifacts, validation results, and known limitations. Another relevant maintainer must confirm the release. If evidence is insufficient, reduce scope that has not yet been promised or postpone the release. Dates and version numbers do not replace acceptance checks.

Each product version has one GitHub Release body. Stable release notes use English and Simplified Chinese, following the [documentation language policy](CONTRIBUTING.md#documentation-language), and cover user-visible changes, affected components, upgrade considerations, known issues, and one shared contributor section. Follow the [credit guidelines](CONTRIBUTING.md#recognition-and-release-credits) for evidence-based recognition of code and non-code contributions. Independently released SDKs and plugins retain their own versions and changelogs. [RFC 0002](docs/rfcs/0002-versioning-and-releases.md) records broader versioning, Gitflow, and Daily build proposals, subject to separate acceptance and implementation.

Issue handling should state the next step and responsible scope. Link fixes to their PRs, validation, and the version containing them. When closing an issue, distinguish what maintainers have verified from environments still awaiting user confirmation. Explain why a request is declined or when it could be reopened.

Follow the [Code of Conduct](CODE_OF_CONDUCT.md) in project collaboration. Use the [security reporting guide](SECURITY.md) for vulnerabilities. Both follow this working agreement's acceptance conditions. Private report handlers and contact routes remain pending confirmation above; these documents do not activate a service or appoint recipients. Keep incident details, credentials, and exploit information out of public issues and PRs.

### Tick-tock release cadence

Ant AI Vision follows an Intel-inspired tick-tock cadence for product minor releases. The middle number (`Regular`) in `Proud.Regular.Fix` determines the phase.

- **Tick.** Even-numbered minor releases, such as `0.8.0`, introduce major features.
- **Tock.** Odd-numbered minor releases refine the preceding even-numbered release line with fixes, stability improvements, and small enhancements. For example, `0.7.0` builds on the `0.6` series.

A patch release such as `0.6.1` increments `Fix` within the same minor line. The cadence advances with the next minor release.

Track planned scope and target dates in [GitHub milestones](https://github.com/antgroup/ai-vision/milestones). Assign concrete standalone issues and sub-issues that can be delivered independently. Keep parent trackers and RFC proposals outside release milestones. Link implementation PRs to the issues they address, following the [contribution guide](CONTRIBUTING.md#create-an-issue-or-pr). Milestone dates are targets subject to the release acceptance checks above.

Refresh the current stable release and next two milestone references across all README editions when release plans change or a new stable release is published.

## Project Members

The Member process takes effect when a core maintainer other than the author explicitly approves the policy PR linked from [the proposal](https://github.com/antgroup/ai-vision/issues/107) and the PR merges into the repository's default branch.

A Member is a contributor who agrees to help look after an area of `antgroup/ai-vision`. For example, a Member helping with frontend regressions might ask a reporter for reproduction steps, verify a fix, and follow up with the reporter. Members can also guide new contributors and review PRs in an advisory capacity. Useful work on issues, documentation, tests, code, and community support all counts. Look for repeated contributions and follow-through in the proposed area. There is no minimum PR count or tenure.

### Nominate a Member

1. **Agree on the scope.** Contributors can nominate themselves. Anyone proposing someone else first obtains their consent to a public nomination. Open a [Member nomination](https://github.com/antgroup/ai-vision/issues/new?template=3-member-nomination.yml) with the candidate's handle, links to their work, and the responsibilities they are willing to take on. The candidate confirms the scope in the issue. A self-nomination already records that confirmation.
2. **Find a sponsor.** A current maintainer familiar with the work comments in the issue, explains why the evidence supports the proposed scope, and agrees to help the Member get started. A candidate can ask for a sponsor in the nomination.
3. **Record the decision.** A core maintainer other than the candidate or sponsor considers the evidence and any concerns. They record approval, deferral, or decline with a reason in the issue. For approval, they state the agreed scope and effective date. For a deferral, they explain what would support reconsideration. The sponsor adds the approved appointment to the roster below by PR.

### Internally confirmed appointments

An existing maintainer who is not an appointee or the sponsor verifies the appointment and consent to public attribution before approving a roster PR. This review does not appoint the reviewer or the candidates by itself. Keep the appointment decision, agreed scope, and effective date in the internal record. Publish the person's GitHub handle and project role. Include an affiliation or broad focus area only when approved for public display. A focus area helps contributors route questions; it does not assign component ownership. Do not put internal decision links or details in public issues or PRs.

The [public nomination process](#nominate-a-member) remains the route for community nominations and retains its public decision record. A roster entry does not change GitHub permissions. An authorized administrator handles any separately approved access change.

### Access and handoff

After a nomination is approved, an authorized administrator checks the Member's effective access to `antgroup/ai-vision`. The standard repository role for a Member is **Triage**. If existing access already covers Triage, record that verification in the nomination issue. Otherwise, invite someone outside the `antgroup` organization to this repository as an [outside collaborator](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-outside-collaborators/adding-outside-collaborators-to-repositories-in-your-organization) and explicitly select Triage. For an organization member, grant Triage on this repository. Record a new invitation as pending, then confirm effective access in the issue once the Member accepts.

Triage applies across the repository. Members use it within their agreed area to apply existing labels, assign issues and PRs, request reviews, and close or reopen reports. They can submit advisory reviews. Required PR approvals, pushes, merges, and release publication require higher permissions. See [GitHub's repository roles](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization) and the project's [triage commands](CONTRIBUTING.md#use-slash-commands).

If the agreed work requires **Write**, such as pushing updates to a shared branch in this repository, a core maintainer other than the candidate or sponsor may authorize it in the nomination issue at appointment or later. Record the reason and agreed responsibilities, then have an administrator grant and verify Write. Write applies to the entire repository. GitHub can count a Write holder's review toward a branch's required approvals. The project still requires [review by a relevant maintainer other than the PR author](#contributions-and-decisions).

A Member can narrow their scope or step back by updating the appointment record and handing off open work. To expand the scope, record the Member's consent, sponsorship, and independent confirmation in the same record. Keep internally confirmed appointments and changes in the internal record. For an involuntary change, a core maintainer gives the Member an opportunity to respond and records the decision. The sponsor or a core maintainer updates the roster. An administrator adjusts access to the new duties or, on departure, cancels any pending invitation and removes access granted solely for membership. Preserve access held for other responsibilities and historical credit. The [reconsideration process](#contributions-and-decisions) applies.

### Member roster

For publicly nominated Members, record the GitHub handle, agreed area, effective date, and nomination decision. Mark former Members with their end date. For internally confirmed Members, use the separate minimal listing below.

#### Public nominations

| Member | Agreed responsibilities | Effective date | Nomination record |
|---|---|---|---|
| [@knqiufan](https://github.com/knqiufan) | Web platform: triage user-reported issues and verify fixes against the original reports. | 2026-12-01 | [Approval](https://github.com/antgroup/ai-vision/issues/111#issuecomment-7298394546), [recommendation](https://github.com/antgroup/ai-vision/issues/111#issuecomment-7297688153) |
| [@XiaoFeiASK](https://github.com/XiaoFeiASK) | Web platform: triage user-reported issues and verify fixes against the original reports, initially in Trace views and Space settings. | 2026-12-08 | [Approval](https://github.com/antgroup/ai-vision/issues/253#issuecomment-7515725888), [sponsorship](https://github.com/antgroup/ai-vision/issues/253#issuecomment-7515451425) |

#### Internally confirmed Members

| GitHub handle | Project role | Public focus area |
|---|---|---|
| [kic635](https://github.com/kic635) | Project Member (OceanBase) | General project support |
| [longbingljw](https://github.com/longbingljw) | Project Member (OceanBase) | Diagnosis |
| [sc-source](https://github.com/sc-source) | Project Member (OceanBase) | Tracing |

## Contributor growth and future governance

Maintenance responsibilities can grow from reproductions, documentation, tests, reviews, and focused implementations. Existing maintainers may nominate contributors, and contributors may apply. Core maintainers decide based on sustained responsibility, domain knowledge, review quality, and collaboration, recording the scope the person agrees to own and the permissions needed. Employer, job title, or PR count does not automatically confer permissions.

Authorized administrators carry out and record permission changes. Departing maintainers hand over unfinished work, while historical contribution credit is preserved. Permission decisions may be reconsidered through the process above.

As the project matures, a new governance proposal may establish a Project Management Committee (PMC). The basis is sustained maintenance, open participation, and a practical handoff, rather than release dates, fixed membership counts, or meeting frequency. `1.0.0` does not automatically establish a PMC. Existing core maintainers remain responsible until new rules are accepted and the handoff is complete.
