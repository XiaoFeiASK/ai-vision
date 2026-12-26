# 开发构建与版本发布验证

手动同步 v0.7.1 和用 Docker Hub 镜像冒烟，请参阅 [Docker Hub 镜像同步](dockerhub-mirror.md)。

[部署文档](../README.md) · 简体中文 | [English](../en/dev-image-release.md)

[`Release images`](../../../.github/workflows/release-images.yml) 构建并验收固定的产品候选版。手动运行默认 **`publish=false`**，保留可审阅的制品和验收记录，不创建产品 Release，也不移动滚动标签。标准公开渠道使用源码兼容的服务镜像和普通 CLI，GitHub 仓库为 `antgroup/ai-vision`。当前产品目标为 `0.6.1`，实际可下载版本以 Releases 页面为准。

native 编译由[可选候选工作流](../../../.github/workflows/native-candidate.yml)负责。[临时私有 Skills 交付](../../../deploy/native-packaging/release-contract.md)保留自己的源码排除和访问门禁。用户 Skills 继续维护在 `ob-labs/ai-vision-skills`。

## 发布渠道与测试范围

| 运行方式 | 来源与版本 | 验证通过后的产物 |
| --- | --- | --- |
| 定时 Daily，每天北京时间 02:23 和 13:47 | 默认分支 `develop` 上触发事件对应的提交，版本为 `VERSION-daily.YYYYMMDD` | 同一快照日最多自动发布一个版本，包含 Linux 双架构个人版制品，并更新滚动 `daily` 入口 |
| 手动 `daily`，默认 `publish=false` | 当前默认分支；`VERSION-daily.YYYYMMDD[.N]` | 冻结的候选制品和验收记录，不发布 Release 或产品 alias |
| 手动 `dev`，默认 `publish=false` | 当前默认分支；`VERSION-dev.YYYYMMDD.RUN_NUMBER[.ATTEMPT]` | 冻结的开发候选版，不发布 Release 或产品 alias |
| 手动试用 alias | 所选已推送分支；独立的非版本号 alias 和所选候选渠道 | 仅生成候选制品；发布会在写入版本标签之前被拒绝 |
| 合格 Daily／Dev 的推进发布 | 仍对应当前默认分支 head 的准确成功候选 run／attempt | 用原始冻结制品发布带版本号的预发布和滚动入口 |
| 手动 `release_preview=true` | 所选分支及准确的 `VERSION` | 执行正式发布验收并冻结制品，关闭发布 |
| 推送 `v*` tag | 与 `VERSION` 一致，且指向 `main` 历史中的提交 | 通过受保护审批后的正式 Release 或 RC 预发布 |

GitHub 每天在默认分支 `develop` 上安排两次运行。[GitHub Actions 在高负载时可能延迟或丢弃定时任务](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)。凌晨任务延迟、漏触发或在发布前失败时，下午还有一次机会。两次运行共用队列，执行相同的验收。

准备候选前，工作流会读取滚动 `daily` 入口。如果已经发布了本次提交，或者已发布的快照日期等于或晚于本次快照日期，工作流会核验版本清单的校验和、两个 Git 标签及五个滚动镜像标签，通过后跳过构建。当天发布后的新提交留到下一天。首次发布时，滚动 Release 和 Git 标签均不存在即可继续。发布证据不一致时检查失败，处理方式见 [Daily 和 Dev 发布恢复](#daily-和-dev-发布恢复)。

快照日期取原始运行创建时的 Asia/Shanghai 日期，重跑沿用。定时构建使用修订号 `1`，通过验收并回读 Release 附件后更新滚动入口。

Daily 发布说明按 PR 标签分类。`enhancement`、`bug`、`documentation` 分别对应“新增功能”“问题修复”和“文档更新”，`engineering`、`refactor` 和 `dependencies` 归入“工程与构建”。缺少分类标签时，按标题前缀归类。`feat`、`fix`、`docs` 分别进入新增功能、问题修复和文档更新，`refactor`、`ci`、`build`、`perf`、`test` 等其余规范类型进入工程与构建。无法识别的标题归入其他更新。

滚动 Daily 成功发布或恢复时会执行清理。如果定时任务确认当前 Daily 已覆盖本次运行，也会执行清理。按北京时间的发布日期保留当天及之前 13 个自然日的版本化 Daily。过期 Release 连同下载附件一起删除。滚动入口所指版本、比它更新且可能正在推进或恢复的版本，以及[旧 CI 分支最后一次 Daily](https://github.com/antgroup/ai-vision/releases/tag/v0.6.0-daily.20261123.2)均受保护。Git 标签和 GHCR 镜像单独管理。在仓库根目录运行 `python3 scripts/ci/daily_retention.py` 可以预览过期清单。

手动 Daily／Dev 设置 `publish=true` 后，可在相同源码和制品检查通过后发布。也可以先审阅手动候选，再用推进工作流发布原有的冻结制品。

定时 Daily 和设置了 `publish=true` 的手动 Daily 在写入版本标签前，会比对候选提交与 `develop` 的 `.github/workflows` 目录。两者不同时，[GitHub 会限制创建 Release](https://docs.github.com/en/rest/releases/releases#create-a-release)。如果只有其他文件变化，仍发布已验收的提交。如果工作流有变化且该版本尚未使用，独立作业会用 `actions: write` 权限从最新 `develop` 自动发起一次新运行，保留快照日期和修订号。手动运行时请将 `daily_retry_version` 留空。

原运行摘要会给出新运行的链接。触发成功只表示已排队。新运行会核验排队期间已发布的版本，或重新完成验收后发布。如果工作流再次变化，或者发现变化时已经开始写入版本，发布会停止。重试前请先核对 GHCR 版本镜像、Git 标签和 Release。已有版本标签时，变更内容需要使用新的修订号。

Daily 使用固定的快照日期。按 `YYYYMMDD` 设置 `snapshot_date`，重试或跨午夜时保留它。首个快照使用 `0.6.0-daily.YYYYMMDD`，当天第二个验收快照使用 `0.6.0-daily.YYYYMMDD.2`。重跑保留所选版本，run ID／attempt 用于区分构建身份。已验收的内容改变时，必须使用新的当日修订号。

正式 RC 使用 `0.6.0-rc.1` 作为 VERSION，Git 标签为 `v0.6.0-rc.1`。推送该标签会进入带审批的 RC 流程。验证 CI 时手动运行 Daily 或 Dev 分支试跑，GHCR 暂存标签按运行 ID 和尝试次数生成。

`snapshot_date` 留空时，CI 将原始工作流运行的 `created_at` 转为 Asia/Shanghai 日期，重跑也沿用。`daily_revision` 为正整数字符串，默认 `1`。手动 Dev 保留运行序号格式，正式版／RC 继续以 `VERSION` 为准。为分支试用选择 Daily 渠道不会绕过默认分支发布门禁。

PR 按改动路径选择 Linux 基础检查，包括版本和 release PR。集成检查需显式选择；full Daily 执行完整 Linux 源码验证，full release 调用扩展到已配置的多系统矩阵。见 [CI 说明](../../../scripts/ci/README.md)。源码测试、arm64 镜像编译均不代表对应平台已经完成制品部署验收。

## 候选验收与发布

1. 确定准确的源码 SHA 和已批准的上游 SigNoz 镜像索引 digest。定时和手动滚动 Daily、正式版和 RC 读取[依赖锁文件](../../../deploy/config/release-dependencies.json)中对应基础版本的固定索引。公开候选将同一索引复制到 `ghcr.io/antgroup/ai-vision/data-backend` 并回读校验。
2. 发起手动候选前，确认所选源码通过基础 CI。工作流组装插件包并构建配套普通 CLI。
3. 在 Linux amd64／arm64 构建器上构建变化的自有镜像，或验证从已发布 Release 复用的两个架构。记录实际构建身份和 digest，使用唯一候选 tag。
4. 生成带校验和的 CLI／制品、`release-manifest.json` 和两份固定变量文件。manifest 绑定 `source_repository`、`release_tag`、`product_version`、源码 SHA 和原始 build ID。
5. 验证五个公开候选镜像引用均可匿名读取。SDK、浏览器、诊断和原生 Agent 测试使用同一份候选清单，在写入数据前核对运行容器的镜像 ID，验证当前后端源码与候选 data-backend 镜像的兼容性。制品验收使用打包后的 Linux amd64 CLI 和准确发布镜像，分别部署 OceanBase CE 和 seekdb，验证健康、认证、OTLP 写入和 API 回读（含原生记忆操作）、重新部署后的数据持久性、镜像身份及清理。
6. 将准确的制品大小、哈希及两份脱敏后的成功 smoke 回执冻结到 `candidate-acceptance.json`。包含个人版的运行还会验收双架构制品，并在最终验收记录中加入回执。仅构建候选的运行在验收后结束。
7. 发布时，校验候选来源及当前远端状态，为五个公开镜像添加版本标签，再发布带版本号的 Release。下载并比较实际附件字节后移动滚动标签。正式版和 RC 另需已审阅的说明和受保护审批。

公开候选的 manifest 固定 `ghcr.io/antgroup/ai-vision/` 下的五个服务镜像。发布流程为验收通过的 `frontend`、`backend`、`ingest-gateway`、`diagnosis` 和 `data-backend` 添加产品版本标签和滚动标签。`data-backend` 按 digest 固定获准使用的 `ghcr.io/ob-labs/signoz-ob` 镜像索引副本。`data_backend_mirror` 记录带有相同 digest 的上游和副本引用。SigNoz 维护上游标签及构建证据。OceanBase CE 和 seekdb 继续直接使用固定 digest 的上游镜像。

候选镜像构建、索引组装、制品部署或个人版矩阵内，任一作业失败会取消同一矩阵的其余作业。源码检查与制品部署并行运行，两者都通过后才进入个人版验收或发布。

制品部署验收覆盖 **Linux amd64** 和两个数据库，不覆盖升级、Kubernetes、所有真实模型服务或未执行的平台。native 编译、镜像／CLI 平台可用性分别保留实际证据。

当临时 GitHub 托管 Linux x64 runner 的 SDK 所在文件系统可用空间少于 64 GiB 时，制品 smoke 仅清理未使用的预装 Android SDK，以释放磁盘空间。公开 smoke 会尝试使用新的 Docker 配置。如果该配置连接到原来的 Docker daemon，就用它执行部署，否则沿用 runner 的 Docker context。两种情况下，镜像仓库任务均独立验证候选镜像 digest 可匿名访问。

## 仓库配置与候选触发

在昂贵构建或发布前确认以下条件：

- 评审镜像 digest、上游源码提交和构建回执，并保持 `develop` 上的锁与 `VERSION` 一致。定时和手动 `daily` 都读这把锁，显式传入的 `signoz_image` 必须与锁一致。发布、推进和恢复时会按候选源码提交再次核对。Dev 和独立试验别名使用 `AIVISION_SIGNOZ_IMAGE`，或通过 `signoz_image` 参数指定经批准且包含两个 Linux 架构的 `ghcr.io/ob-labs/signoz-ob@sha256:...`。
- 确认产品仓库已公开，并核对实际操作账户的 Package 和 Release 权限。即使 `publish=false`，候选也会向 GHCR 写入镜像数据。首次获授权的候选可能创建私有 Package，随后在部署 smoke 前停止。为五个 Package 配置仓库关联、工作流访问权限和公开可见性，再重跑候选，由镜像仓库门禁验证匿名访问。
- 正式版／RC：为 `release` environment 配置 required reviewers，禁止自我审批并关闭管理员绕过。如果环境只允许指定的标签，在推送新标签前，把该版本的完整标签加入环境部署规则。按 [Release 模板](../../../.github/RELEASE_TEMPLATE.md)为该标签准备无附件的中英双语草稿。受保护的发布任务定位草稿并回读核验附件，通过后才发布。
- 可选的 `AIVISION_E2E_DOCKER_LINUX_RUNNER` 必须指向可信且足以运行完整系统的 Linux Docker runner。

发布工作流验收五个核心服务。可选 OpenShell 安装见[沙箱插件指南](sandbox-plugins.md)。

在 **Actions → Release images → Run workflow** 选择 `develop`，设置 `tag=daily`、固定日期和修订号，并使用 **`publish=false`**。`candidate_channel` 接受 `auto`、`daily`、`dev`。试用已推送的分支时，选择该分支，设置独立的 `tag` 和明确的候选渠道，并使用 `publish=false`。`latest`、版本号格式和自动生成的 `candidate-*` 名称被保留。定时和手动候选按 Git ref 排队。更新镜像别名和 Release 的发布与恢复任务共用一个队列。两类队列均使用 `queue: max`，每个并发组同时运行一项，最多等待 100 项。

```bash
# 运行前填写实际快照日期／修订号。
SNAPSHOT_DATE=YYYYMMDD
gh workflow run release-images.yml -R antgroup/ai-vision \
  --ref develop -f tag=daily -f publish=false \
  -f snapshot_date="$SNAPSHOT_DATE" -f daily_revision=1
gh run list -R antgroup/ai-vision --workflow release-images.yml --limit 5
```

使用 `tag=daily` 时，工作流从所选提交的依赖锁读取 SigNoz digest，`signoz_image` 留空即可。只有 Dev 和使用独立别名的试跑需要从仓库变量或手动参数取得 digest。新增工作流到达默认分支后，才可按名称手动触发。

[SigNoz 依赖锁工作流](../../../.github/workflows/signoz-dependency.yml)在每小时第 37 分钟检查上游镜像构建，也可在 `develop` 手动运行。它选取比当前锁更新的最近一次成功镜像构建，即使后续重跑失败，仍能找到先前成功的 attempt。工作流从该次构建的回执读取索引 digest，核对两个 Linux 架构的源码提交和 BuildKit 来源记录，再向 `develop` 提交只改依赖锁的 PR。如果仓库令牌缺少跨仓库下载权限，工作流通过 nightly.link 下载公开回执，并按 GitHub 记录的大小和 SHA-256 校验。回执缺失、过期或校验失败时，工作流会停止提议更新。已经合入的锁在回执过期后仍可按 digest 验证。

同一 attempt 已经提过 PR 时，即使 PR 已关闭也不会重新创建。上线后首次更新上游镜像时，确认机器人已向 `develop` 提交 PR，并在 GitHub 提示时批准检查。合入后，核对下一次符合发布条件的定时 Daily 是否已用两种数据库验收该 digest，并将它写入发布清单。

发布计划记录 SDK Docker 覆盖范围和选择原因。上一份已发布基线可核验、
SigNoz 摘要相同且只修改允许范围内的文档或界面时，Daily 运行固定的 SDK
冒烟集。同次运行仍须通过完整 SDK 浏览器检查和制品部署验收。
完整覆盖的触发条件见 [CI 指南](../../../scripts/ci/README.md)。

## 打标签前预演正式发布

在待发布分支运行镜像工作流，设置 `release_preview=true` 和 `publish=false`，
保留 Daily 日期、修订和通道的默认值。工作流按准确 `VERSION`、固定的 SigNoz
依赖和正式发布矩阵验收。核对冻结回执后合入 `main`，在对应提交推送匹配
版本的标签。标签运行验收该次构建，通过后在 `release` 环境等待审批。

仅 v0.7.1 正式发布及其分支预演跳过独立的 Docker SDK 矩阵（包括旧版 SDK 与
Nemo Relay 场景）。SDK 到浏览器验收以及 OceanBase 和 seekdb 制品部署冒烟
测试仍为必需。PR、Daily、其他发布版本与独立测试工作流保持不变。

正式发布级别默认运行 macOS 源码测试。如果托管 runner 容量不足，维护者可以在手动
运行 **CI**（release 级别）或 **Release images** 时显式设置
`skip_macos_source_tests=true`。此选项不影响制品复用、架构和最低系统版本
校验，也不影响发布审批。正式标签发布时，先停止同标签仍在运行的自动任务，
并确认版本尚未发布；然后在同一标签手动运行 **Release images**，设置
`publish=true` 并显式选择跳过。在工作流摘要中核对跳过项，并在发布说明中披露。

正式发布和预演默认在 `macos-26` 上构建 macOS ARM64 CLI 和需要重新编译的 Rust hook。
如果打包任务因容量不足无法启动，可手动运行 **Release images** 并设置
`use_macos_15_arm64=true`，让这些构建改用 `macos-15`。复用已验证的 hook 时，
只有 CLI 构建需要这台机器。自动标签构建、Daily 和 Dev 保持不变。

- 分支预演时，设置 `release_preview=true` 和 `publish=false`。
- 如果标签构建阻塞在验收阶段，先停止该任务，确认尚未开始发布，再在同一标签上
  设置 `publish=true` 手动运行。发布仍需独立审批。若发布中途被打断，
  请按[正式发布恢复流程](#恢复正式版或-rc-发布)处理。

两种机器都要在上传前校验实际交付的二进制文件。架构必须为 ARM64，声明的最低
macOS 版本对 Go CLI 不得高于 12.0，对三个 Rust hook 均不得高于 11.0。
Go CLI 需要 macOS 12 Monterey 或更高版本。复用 ARM64 hook 前，发布流程会按相同标准
检查架构和最低系统版本。只要有一个 hook 要求更高的 macOS 版本，就会重新构建整套 hook。

构建机选择与 `skip_macos_source_tests` 相互独立。正式发布的 macOS ARM64 源码检查仍在 macOS 26 上运行，
其中包括 Native 检查及 Weaver 使用的证据。这些源码作业
共用一个 `queue: max` 队列，每次只申请一台托管 macOS ARM64 runner。数据库制品 smoke 失败时，
Actions 记录最后观测到的部署阶段和固定错误类别，原始日志留在 runner 内。

## 验收 Intel macOS Docker

正式发布必选双架构 Linux 数据库、Linux 平台和制品部署 smoke，以及现有的 macOS
和 Windows 可移植检查。Intel Mac 上依赖 Docker 的数据库、框架 SDK、诊断和原生
Agent 测试由独立手动工作流 [Intel macOS Docker](../../../.github/workflows/intel-macos-docker.yml)
验收。通过后可为对应候选记录这些源码检查的结果。制品部署验收覆盖 Linux amd64。

待工作流进入默认分支后，从候选源码检出目录执行。将 `SOURCE_REF` 设为指向清单中
`source_sha` 的分支或标签，将 `MANIFEST` 设为 **Release images** 工作流中已核验的候选
`release-manifest.json`。传入完整清单后，工作流会核对清单记录的源码 SHA 与实际检出提交，
并使用与正式 CI 相同的固定镜像，包括已核验的 data-backend 镜像。

```bash
SOURCE_REF=...
MANIFEST=release-manifest.json
test "$(git rev-parse "${SOURCE_REF}^{commit}")" = "$(jq -er '.source_sha' "$MANIFEST")" &&
  gh workflow run intel-macos-docker.yml -R antgroup/ai-vision \
    --ref "$SOURCE_REF" -F "release_manifest=@$MANIFEST"
```

核对 Actions 运行的提交 SHA 与 manifest 一致，并把结果与候选回执一同留存。这个
Intel 工作流不发布镜像或 Release。OceanBase 在 Intel macOS 15 的 VZ、QEMU
以及 macOS 26 的 QEMU 对照运行中均在 600 秒后仍返回 MySQL 8001。独立门禁通过前，
Intel macOS Docker 仍待验收。详见 [CI 证据](../../../scripts/ci/README.md#test-tiers)。

## 验收 Windows 钩子性能

Windows 发布源码检查记录 Codex 和 Claude 的 PreToolUse p95，以及 Claude
PostToolUse 将 1 MiB 数据交给队列时的父进程耗时。这几项耗时仅作记录，实际入队
必须成功。钩子功能、原生进程、语义校验及 Windows x64 CLI 制品冒烟仍是发布必选。
Linux 发布源码检查保留原有门槛。macOS 发布 CI 中，Codex PreToolUse p95
仍须低于 50 ms。Codex 延迟启动用例向 worker 注入 150 ms 延迟，要求父进程
在 120 ms 内返回并验证队列排空。
Claude PreToolUse 在 macOS 发布 runner 上的内部 p95 须低于 100 ms，
进程端到端 p95 须低于 120 ms。1 MiB 入队时，
Linux 发布 runner 上的父进程耗时须低于 100 ms，macOS 发布 runner 上须低于 200 ms。

Codex prompt-seed 复用测试要求 PreToolUse 父进程在 Windows 发布 runner 上
耗时低于 300 ms，在 Linux 和 macOS 上低于 50 ms。三个平台均校验钩子的控制响应
和 worker 状态。

[Windows 性能工作流](../../../.github/workflows/windows-native-performance.yml)进入
默认分支后，在候选源码所属分支或标签上手动运行，并核对运行记录的提交 SHA。
该流程独立要求 Codex prompt-seed 复用用例的父进程耗时、Codex 内部 p95、
Claude 内部和进程端到端 p95 均低于 50 ms，以及 Claude PostToolUse 的 1 MiB
入队父进程耗时低于 100 ms。

## 验收 All-in-One 个人版

定时 Daily、正式版和 RC 都包含内嵌 seekdb 的 Linux amd64 和 arm64 单容器个人版。
手动 Daily 可设置 `personal_edition=true` 和 `publish=false` 验收这两个架构。正式预演也会
验证 Windows x64 CLI、个人版和分布式制品。源码检查及双库验收均通过后，原生双架构作业使用同一 attempt
冻结的分布式候选和基础验收凭证，实际安装并验证镜像、CLI、首次使用和数据持久化。
两种架构均使用包内数据后端验证原生记忆操作回读。
最终的 `release-assets` 与 `release-acceptance` 保留分布式附件，加入个人版
安装器、清单、压缩包和验收凭证。晋级使用最终凭证，安装下载使用固定版本 Release。

当产品版本为 `0.8.1` 时，两个原生 Linux 架构的作业会分别从 v0.7.1 和 v0.8.0
升级到候选包。每条路径都要验证预检能拦截异常，并验证迁移失败、就绪超时和安装器中断后的恢复。
每次恢复、升级和重建容器后，都要用原凭据读取历史数据、写入并读回新数据。
最终验收会用历史发布和候选包核对 `personal-upgrades-<attempt>-<architecture>` 中的四份回执，
将结果写入 `candidate-acceptance.json` 的 `personal_upgrades` 字段。发布和重试时会重新核验。参阅
[个人版原地升级和恢复步骤](../../../deploy/all-in-one/README.md#upgrade-an-existing-personal-edition-instance)。

## 审阅并推进冻结候选

成功候选上传 `release-assets-<attempt>`、`release-smoke-<attempt>-oceanbase`、`release-smoke-<attempt>-seekdb` 和 `release-acceptance-<attempt>`。最后一个制品包含 `candidate-acceptance.json`；smoke 制品仅包含经过脱敏的结构化回执，不包含原始日志或私密运行配置。

审阅成功候选并授权发布后执行：

```bash
CANDIDATE_RUN_ID=...
CANDIDATE_ATTEMPT=...
gh workflow run promote-release.yml -R antgroup/ai-vision \
  --ref develop -f candidate_run_id="$CANDIDATE_RUN_ID" \
  -f candidate_run_attempt="$CANDIDATE_ATTEMPT"
```

常规推进要求官方 `release-images.yml` 的最新成功 attempt，且源码仍为**当前默认分支 head**。两个数据库 smoke job 都要成功，制品要与冻结记录完全相符。新的重跑会取代旧验收。过期、外仓或失败的 attempt、改动过的制品、分支试用及正式版／RC 候选均被拒绝。制品保留原始 candidate build ID。发布器在 `promotion-receipts-<publisher-run-id>-<attempt>` 中记录自己的 run 和 attempt。

## 下载并部署被测组合

首次公开安装从[正式 Release](https://github.com/antgroup/ai-vision/releases/latest)选择版本，需要试用时通过 [Daily 入口](https://github.com/antgroup/ai-vision/releases/tag/daily)选择对应的带版本号预览。配套 CLI、`SHA256SUMS`、`release-manifest.json` 和所选变量文件须来自同一版本。OceanBase CE 使用 `release-images.vars.yaml`，seekdb 使用 `release-seekdb.vars.yaml`。校验文件后，将所选变量文件复制到 `deployment.vars.yaml`，填写主机所需配置，再运行 `aiv cast --vars-file ./deployment.vars.yaml`。该文件中的 digest 用于拉取公开镜像。新安装直接运行 `aiv cast` 会使用五个公开镜像包的滚动 `latest` 标签。

如需试用已获授权的候选，下载该候选的 Actions 制品。填写实际通过验收的 run ID 和 attempt：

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

命令面向 Linux amd64。先完成[持久 PATH 配置与新终端验证](../../../aivision-cli/README.md#make-aiv-available-in-new-terminals)，再按 [Docker 说明](docker.md)补充密钥和环境配置，保留镜像 digest。将配置与 manifest 保存在持久的私密目录。试用需要隔离主机，或[独立的名称、端口及状态](../../../aivision-cli/README.md#running-an-isolated-second-stack-same-host)。

```bash
aiv cast --namespace aivision --vars-file deployment.vars.yaml
aiv status --namespace aivision
aiv logs --namespace aivision -n 80 backend
```

后续操作保留实际 target、namespace、workdir、blueprint。修改配置后重复同一 `cast`；授权重建使用 `aiv redeploy --namespace aivision`，保留数据停止使用 `aiv destroy --namespace aivision`。

升级已有部署时，在原私有变量文件中更新五个镜像引用和发布元数据，保留数据库类型及配置、凭据、namespace 和存储目录。若已使用 `DATA_BACKEND_IMAGE` 等角色键，请直接修改该键。同一文件中的角色键优先于 `SIGNOZ_IMAGE` 等旧键。执行 cast 前还需检查环境变量和命令行覆盖项。关于页面按 manifest 核对实际组件，复用镜像仍显示原始 SHA 和版本。


如果现有 OpenShell 部署还会写入无密钥的注册凭据指纹，先升级到写入带密钥指纹、
仍兼容旧重试的后端（[由 #8 引入](https://github.com/antgroup/ai-vision/pull/8)）。
最后一个写入无密钥指纹的后端实例停止服务后，至少等待 60 分钟，再升级到要求带密钥
指纹的后端。如果跳过过渡版本，至少提前 60 分钟暂停签发 OpenShell 安装命令，
等后端升级完成再恢复签发。保留已保存的连接及其主机归属状态。旧命令无法确认注册时，
在 [OpenShell 安装侧栏](sandbox-plugins.md#推荐在-ai-vision-部署主机上自动安装)重新生成命令。

## 复用、失败与恢复

默认复用基线是最近发布的带版本号产品 Release，`reuse_release` 可明确指定。CI 校验 manifest、校验和和源码 tag。构建上下文未变时可保留镜像 digest 与真实原始身份；元数据缺失或输入改变时重新构建。`force_rebuild=true` 用于刷新构建／基础镜像。源码测试和部署验收结论始终重新获取。

工作流摘要会列出 Rust hook 的原始构建 ID 和提交。受版本控制的构建输入未变，且已发布的基线提交属于候选的祖先时，才可整组复用全部 13 个二进制文件。工作流按发布清单核对压缩包和每个文件的校验和，只取出 hook，合包后再次校验。

如果 `rust_hooks` 记录缺少必填字段，或 Release 的附件列表中没有 `plugin-dist.tar.gz`，工作流会重新构建 hook 和提供下载的后端镜像，其他符合条件的镜像仍可复用。构建身份无效、校验和冲突或已列出的附件下载失败，都会中止验收。

每次构建都会在 Node 插件任务中运行安装器检查，复用 hook 时也会执行。重新构建 hook 时，还会在 Linux x64 上运行开发用回放测试，并在各目标平台上检查原生生产制品。

需要刷新工具链或未固定版本的依赖时，设置 `force_rebuild=true`。复用可省去两个 Mac hook 作业。两种架构的 Mac CLI 构建、Node 插件构建、源码测试选择、部署验收和独立审批保持不变。

发布流程中的源码检查依赖镜像仓库校验任务输出的候选镜像列表。如果准备或校验失败，先修复对应步骤再重新验收。制品部署冒烟测试会在不挂载源码的环境下单独验证 Langfuse v1 回读。

候选验收失败后使用 **Re-run all jobs**，确保 CLI、镜像和检查属于同一 attempt。Daily 保留快照日期及修订号。已接受内容改变时使用下一个修订号。失败后唯一候选镜像 tag 可能保留。

### 恢复正式版或 RC 发布

发布任务保存操作日志后中断时，使用原发布 tag、run ID 和 attempt 恢复。该 tag 所指提交须包含支持恢复的工作流。恢复任务从原运行读取发布制品、验收记录和发布日志，这些附件保留 14 天。

先启动恢复任务。重跑原工作流会产生新的 attempt，并取代中断的 attempt。

```bash
RELEASE_TAG=vX.Y.Z
FORMAL_RUN_ID=...
FORMAL_RUN_ATTEMPT=...
gh workflow run release-images.yml -R antgroup/ai-vision \
  --ref "$RELEASE_TAG" -f recover_formal_run_id="$FORMAL_RUN_ID" \
  -f recover_formal_run_attempt="$FORMAL_RUN_ATTEMPT"
```

由发起人以外的审核人在受保护的 `release` 环境中审批恢复任务。任务会核验原始 attempt，确认当前 tag 指向 `main` 历史中的原始源码提交，再继续发布冻结的制品。如果此前中断在候选验收阶段，按候选重跑流程处理。

发布仍是草稿时，恢复任务会核验已审阅的标题、说明和每一份现有附件的字节，再上传缺失文件。附件重复、超出清单或上传不完整时，恢复会停止。Stable 已发布时，GitHub Latest 必须仍指向该 Release，每个 GHCR `:latest` alias 必须仍指向记录中的上一版或已验收的目标。恢复只推进尚未完成的 alias。已发布的 RC 仅做回读核验。

上传返回 HTTP 502 时，GitHub 可能留下状态为 `starter`、大小为零的附件。发布器报告此情况后，先等发布作业停止。用日志中的 `release.release_id` 按 ID 读取 Release，确认它仍是原版本标签的草稿。确认该附件名称在原始冻结制品清单中，且草稿中只有一项同名附件。按附件 ID 重新读取，确认状态仍为 `starter`、大小仍为零。仅按数字 ID 删除这项占位附件，重新列出草稿附件，再用原 run ID 和 attempt 发起恢复。保留 `uploaded` 附件供恢复作业校验。 [GitHub Release 附件 API](https://docs.github.com/en/rest/releases/assets#upload-a-release-asset)

### Daily 和 Dev 发布恢复

上线源码依赖锁校验前，确认滚动 Release 指向最新已发布的版本化 Daily，两个 Git 标签都指向清单中的源码提交，五个 `:daily` 镜像的 digest 也都与清单一致。如果旧版手动 Daily 曾覆盖 SigNoz digest，且仅剩滚动 Release 元数据未写入，请在合入新校验前，用当时 `develop` 上的工作流按下文步骤完成恢复。

Dev alias 附件上传中断后，可以用原候选的 run／attempt 重试推进发布。直接 `publish=true` 的候选若仅在开发发布作业失败，需设置 `recover_dev_publication=true`；校验器要求同一 attempt 的两个 smoke 和冻结验收均已通过，其他失败或取消仍会被拒绝。恢复会验证冻结验收、已发布的带版本制品、原 Dev 构建／源码入口和当前 tag，再恢复同一组字节。原候选说明保留，恢复发布器单独记录。较新、变化或来源无法验证的 alias 状态需要先检查。新的 Dev 发布会先回读上传后的附件，再写入完成说明。

推进 `daily` 时，workflow attempt 必须更新，产品版本也必须保持单调。发布器会通过已发布的带版本 Release、经认证读取的 manifest／校验和及当前 tag 核实既有版本，再按数字基础版本、快照日期和修订号比较。较晚运行不能覆盖更新日期或修订号；历史来源缺失或不一致时停止发布。

滚动 `daily` 入口从 `ci` 切换到 `develop` 时，发布器会核验 `v0.6.0-daily.20261123.2` 的发布来源，并确认候选提交属于已批准的 `develop` 历史。首个 `develop` Daily 的带版本号 Release 和滚动 Release 都会说明这次切换，并指向旧版下载。切换后，后续候选必须使用滚动入口当前的源码提交或其后继提交。[最后一个来自 `ci` 的 Daily](https://github.com/antgroup/ai-vision/releases/tag/v0.6.0-daily.20261123.2)。

如果 Daily 已发布带版本号的 Release 并完成标签更新，写入滚动 Release 元数据时中断，请用原始冻结候选恢复。在 `develop` 运行 **Promote qualified Daily or Dev**，填入 **Release images** 的原始 run ID 和 attempt。同一个 run 的后续重跑如果失败、取消或超时，或手动重跑成功且发布作业已跳过，恢复时仍使用原始 attempt 和冻结制品。

```bash
CANDIDATE_RUN_ID=...
CANDIDATE_ATTEMPT=...
gh workflow run promote-release.yml -R antgroup/ai-vision \
  --ref develop -f candidate_run_id="$CANDIDATE_RUN_ID" \
  -f candidate_run_attempt="$CANDIDATE_ATTEMPT" -f recover_daily_publication=true
```

如果在候选工作流内直接发布，官方 attempt 里仅发布作业可以失败、取消或超时。如果独立的推进发布中断，恢复使用原来成功的手动候选 attempt，其候选工作流内的发布作业应为跳过。两种情况下，原候选提交都必须仍可从当前 `develop` 分支顶端到达。

发布器逐字节核对带版本号的 Release 制品，同时校验 `daily` Git 标签和五个镜像别名。校验通过后，用原带版本号 Release 的说明修复滚动 Release 元数据，并记录推进回执。常规发布遇到滚动元数据和 Git 标签不一致时会停止。

发布中断时保留回执，恢复前检查准确制品、digest 及当前远端状态。不能在已接受版本下重建不同字节、覆盖更新／来源不明的 alias，或手动绕过拒绝门禁。发布涉及多个 GitHub／镜像仓库写入，不是原子操作。账单／权限失败、runner 不可用和必要检查跳过都属于失败或缺少证据。

独立的手动 Product Compose lifecycle 要求 Docker 至少有 14 GiB 内存。默认 runner 容量不足时，将 `AIVISION_E2E_DOCKER_LINUX_RUNNER` 配置为容量足够的 Linux x64 runner。容量检查在 checkout 和构建前执行。
