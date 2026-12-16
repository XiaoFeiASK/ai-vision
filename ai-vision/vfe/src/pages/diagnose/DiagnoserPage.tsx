import {
  pathStartsWith,
  managementStatuses,
  statusKeys,
} from "@/components/diagnose/diagnoser/management"
import { genericBuiltinModelConfigAllowed } from "@/components/diagnose/specialistPolicy"
import { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link, useSearchParams } from "react-router-dom"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import {
  Info,
  Plus,
  Loader2,
  Search,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react"
import { toast } from "sonner"

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@/components/ui/select"
import { DirectorySettings } from "@/components/diagnose/diagnoser/DirectorySettings"
import { SpaceAgentGuard } from "@/components/error/SpaceAgentGuard"
import { resolveAgentInstanceDisplayName } from "@/agents/lib/agent-display"
import { PageBreadcrumb } from "@/components/layout/PageBreadcrumb"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { AlertDialogContent } from "@/components/dialogs/AlertDialogContent"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { useAgent } from "@/contexts/AgentContext"
import { useSpace } from "@/contexts/SpaceContext"
import { useTimeFilter } from "@/contexts/TimeFilterContext"
import { SpaceType } from "@/lib/schemas/space"

import { SpecialistConfigurationForm } from "@/components/diagnose/diagnoser/SpecialistConfigurationForm"
import {
  DiagnoserDirectory,
  type DirectoryFolder,
} from "@/components/diagnose/diagnoser/DiagnoserDirectory"
import { DiagnoserStatusMenu } from "@/components/diagnose/diagnoser/DiagnoserStatusMenu"
import { DiagnoserCard } from "@/components/diagnose/diagnoser/DiagnoserCard"
import { DiagnoserDetailDrawer } from "@/components/diagnose/diagnoser/DiagnoserDetailDrawer"
import { BuiltinRuleConfigurationDialog } from "@/components/diagnose/diagnoser/BuiltinRuleConfigurationDialog"
import { ModelConnectionPickerModal } from "@/components/diagnose/diagnoser/ModelConnectionPickerModal"
import { savedCoreVariant } from "@/components/diagnose/diagnosisRunLabels"
import {
  builtinRuleSource,
  builtinRuleThreshold,
  isManagedBuiltinRule,
} from "@/components/diagnose/builtinDiagnoserPolicy"
import {
  CreateDiagnoserModal,
  type DiagnoserEditTarget,
} from "@/components/diagnose/diagnoser/CreateDiagnoserModal"
import {
  listDiagnosers,
  listJobs,
  deleteDiagnoser,
  listModelConnections,
  toDiagnoser,
  toDiagnoserDetailSpec,
} from "@/components/diagnose/diagnoseApi"
import {
  type Diagnoser,
  type DiagnoserDTO,
  type JobDTO,
  type ModelConnection,
} from "@/components/diagnose/types"

const filterColors: Record<string, string> = {
  上线: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  调试中: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
  custom: "bg-cyan-500/10 text-cyan-700 dark:text-cyan-400",
  rule: "bg-sky-500/10 text-sky-700 dark:text-sky-400",
  llm: "bg-violet-500/10 text-violet-700 dark:text-violet-400",
}
const CARD_GRID =
  "grid grid-cols-[repeat(auto-fill,minmax(min(100%,_340px),1fr))] gap-5"

function deletionImpact(uuid: string, jobs: JobDTO[]) {
  const affected = jobs.filter((job) => job.diagnoser_uuids.includes(uuid))
  const confirmedJobs: Record<string, "unbind" | "disable"> = {}
  const disabledNames: string[] = []
  for (const job of affected) {
    const disable = job.diagnoser_uuids.every((id) => id === uuid)
    confirmedJobs[job.uuid] = disable ? "disable" : "unbind"
    if (disable) disabledNames.push(job.name)
  }
  return {
    confirmedJobs,
    disabledNames,
    names: affected.map((job) => job.name),
  }
}

type DeleteTarget = Pick<Diagnoser, "uuid" | "name"> &
  ReturnType<typeof deletionImpact>

export function DiagnoserPage() {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const {
    currentAgent,
    agentTypes,
    agents,
    loading: agentsLoading,
  } = useAgent()
  const { currentSpace } = useSpace()
  const { refreshTick } = useTimeFilter()
  const [searchParams, setSearchParams] = useSearchParams()
  const detailUuid = searchParams.get("diagnoser")
  const setDetailUuid = (uuid: string | null) => {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous)
        if (uuid) next.set("diagnoser", uuid)
        else next.delete("diagnoser")
        return next
      },
      { replace: true }
    )
  }

  const spaceId = currentSpace?.id ?? ""
  const agentUuid = currentAgent?.uuid ?? ""
  const agentDisplayName =
    (currentAgent &&
      resolveAgentInstanceDisplayName(currentAgent, agentTypes)) ||
    t("diagnose.currentChannel")
  const hasManagePermission =
    currentSpace?.permissions.includes("diagnosis.manage") === true
  const canManageDiagnosers = !!spaceId && !!agentUuid && hasManagePermission
  const waitingForAgent = !agentUuid && agentsLoading
  const canSetUpAgent =
    hasManagePermission && currentSpace?.permissions.includes("agent.manage")
  let agentHint = null
  if (spaceId && !agentUuid && !agentsLoading) {
    if (agents.length) agentHint = t("diagnose.diagnoser.selectAgent")
    else if (canSetUpAgent) agentHint = t("diagnose.diagnoser.connectAgent")
    else agentHint = t("diagnose.diagnoser.askAdminToConnectAgent")
  }
  const createDisabledReason =
    !currentSpace || waitingForAgent
      ? t("common.loading")
      : !hasManagePermission
        ? t("diagnose.diagnoser.createPermissionDenied")
        : agentHint
  const canManageJobs =
    currentSpace?.permissions.includes("diagnosis.job.manage") === true
  const canTrialSpecialist =
    !!spaceId &&
    !!agentUuid &&
    currentSpace?.permissions.includes("diagnosis.execute") === true
  const [modelConfigTarget, setModelConfigTarget] = useState<{
    uuid: string
    name: string
    spec: Record<string, unknown>
    spaceId: string
    agentUuid: string
    availableModelsOnly: boolean
  } | null>(null)
  const activeModelTarget =
    canManageDiagnosers &&
    modelConfigTarget?.spaceId === spaceId &&
    modelConfigTarget.agentUuid === agentUuid
      ? modelConfigTarget
      : null
  if (modelConfigTarget && !activeModelTarget) setModelConfigTarget(null)
  const [editor, setEditor] = useState<{
    spaceId: string
    agentUuid: string
    editing?: DiagnoserEditTarget
  } | null>(null)
  const activeEditor =
    editor?.spaceId === spaceId && editor.agentUuid === agentUuid
      ? editor
      : null
  const [specialistOpen, setSpecialistOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null)
  const [ruleDialog, setRuleDialog] = useState<{
    target: DiagnoserDTO
    displayName: string
  } | null>(null)

  const [directoryVisible, setDirectoryVisible] = useState(true)
  const DirectoryIcon = directoryVisible ? PanelLeftClose : PanelLeftOpen
  const directoryToggleLabel = t(
    directoryVisible
      ? "diagnose.diagnoser.hideDirectory"
      : "diagnose.diagnoser.showDirectory"
  )
  const [selectedPath, setSelectedPath] = useState<string[]>([])
  const [source, setSource] = useState("")
  const [engine, setEngine] = useState("")
  const [status, setStatus] = useState("")
  const [search, setSearch] = useState("")
  const scope = JSON.stringify([spaceId, agentUuid])
  const [filterScope, setFilterScope] = useState(scope)
  if (filterScope !== scope) {
    setFilterScope(scope)
    setSelectedPath([])
    setSearch("")
    setSource("")
    setEngine("")
    setStatus("")
  }
  const diagnosersQueryKey = ["diagnosers", spaceId, agentUuid, refreshTick]
  const diagnosersQuery = useQuery({
    queryKey: diagnosersQueryKey,
    queryFn: () => listDiagnosers(spaceId, agentUuid),
    enabled: !!spaceId && !!agentUuid,
  })

  const jobsQuery = useQuery({
    queryKey: ["diagnose-jobs", spaceId, agentUuid, refreshTick],
    queryFn: () => listJobs(spaceId, { agent_uuid: agentUuid }),
    enabled: !!spaceId && !!agentUuid,
  })

  const modelConnectionsQuery = useQuery({
    queryKey: ["model-connections", spaceId, refreshTick],
    queryFn: () => listModelConnections(spaceId),
    enabled: !!spaceId,
    staleTime: 30_000,
  })

  const modelConnections = useMemo<ModelConnection[]>(
    () => modelConnectionsQuery.data?.items ?? [],
    [modelConnectionsQuery.data?.items]
  )

  const diagnosers = useMemo(() => {
    if (!diagnosersQuery.data?.items) return []
    return diagnosersQuery.data.items.map((dto) =>
      toDiagnoser(dto, modelConnections, t)
    )
  }, [diagnosersQuery.data, modelConnections, t])

  // 详情翻译仅用于展示，编辑与执行继续使用原始 DTO。
  const detailDiagnoser = detailUuid
    ? (diagnosers.find((d) => d.uuid === detailUuid) ?? null)
    : null
  const detailDto = diagnosersQuery.data?.items.find(
    (d) => d.uuid === detailUuid
  )
  const detailSpec = useMemo(
    () => (detailDto ? toDiagnoserDetailSpec(detailDto, t) : null),
    [detailDto, t]
  )
  const canManageDetail =
    canManageDiagnosers &&
    detailDto?.space_uuid === spaceId &&
    detailDto.agent_uuid === agentUuid
  const managedBuiltinRule = canManageDetail && isManagedBuiltinRule(detailDto)
  const copiedRule = canManageDetail && !!builtinRuleSource(detailDto.spec)
  const canConfigureDetail =
    copiedRule ||
    (managedBuiltinRule && !!builtinRuleThreshold(detailDto.spec.executor))
  const detailCore = detailDto ? savedCoreVariant(detailDto) : null

  const pathOf = (d: Diagnoser) =>
    d.categoryPath?.length ? d.categoryPath : [""]
  if (
    selectedPath.length &&
    diagnosersQuery.isSuccess &&
    !diagnosers.some((d) => pathStartsWith(pathOf(d), selectedPath))
  ) {
    setSelectedPath([])
  }
  const visibleDiagnosers = diagnosers.filter(
    (d) =>
      pathStartsWith(pathOf(d), selectedPath) &&
      (!source || d.type === source) &&
      (!engine || d.engine === engine) &&
      (!status || d.managementStatus === status) &&
      d.name.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())
  )
  const rootFolder: DirectoryFolder = {
    key: "all",
    label: t("diagnose.diagnoser.directoryAll"),
    count: diagnosers.length,
    selected: !selectedPath.length,
    onSelect: () => setSelectedPath([]),
    children: [],
  }
  for (const d of diagnosers) {
    let parent = rootFolder
    const path = pathOf(d)
    for (const [index, part] of path.entries()) {
      const prefix = path.slice(0, index + 1)
      const children = (parent.children ??= [])
      let node = children.find((child) => child.key === part)
      if (!node) {
        node = {
          key: part,
          label: part || t("diagnose.diagnoser.management.uncategorized"),
          count: 0,
          selected:
            prefix.length === selectedPath.length &&
            pathStartsWith(selectedPath, prefix),
          onSelect: () => setSelectedPath(prefix),
        }
        children.push(node)
      }
      if (index === 0 && d.legacyCategoryLabelKey) {
        node.label = t(d.legacyCategoryLabelKey)
      }
      node.count++
      parent = node
    }
  }
  const rootFolders = rootFolder.children ?? []
  const categoryOptions = rootFolders.filter((node) => node.key)
  const rootKeys = new Set(categoryOptions.map((node) => node.key))
  for (const node of rootFolders) {
    if (node.label === node.key || !rootKeys.has(node.label)) continue
    const label = node.key
      ? `${node.label} (${node.key})`
      : t("diagnose.diagnoser.management.systemUncategorized")
    node.label = label
    for (let i = 2; rootKeys.has(node.label); i++) {
      node.label = `${label} (${i})`
    }
  }
  const hasFilters = !!(
    selectedPath.length ||
    source ||
    engine ||
    status ||
    search
  )
  const clearAll = () => {
    setSelectedPath([])
    setSource("")
    setEngine("")
    setStatus("")
    setSearch("")
  }
  const openCopyDraft = (dto: DiagnoserDTO) => {
    const nameKey = "diagnose.diagnoser.ruleManagement.copyName"
    const roomForName = 128 - t(nameKey, { name: "" }).length
    setEditor({
      spaceId,
      agentUuid,
      editing: {
        copyAsDraft: true,
        version: dto.version,
        mode: dto.mode,
        uuid: dto.uuid,
        name: t(nameKey, { name: dto.name.slice(0, roomForName) }),
        description: dto.description,
        spec: { ...dto.spec, status: "调试中" },
      },
    })
  }

  const openEditLlm = (uuid: string) => {
    const dto = diagnosersQuery.data?.items.find((item) => item.uuid === uuid)
    if (!dto) return
    setEditor({
      spaceId,
      agentUuid,
      editing: {
        mode: "llm",
        uuid: dto.uuid,
        name: dto.name,
        description: dto.description,
        spec: dto.spec,
      },
    })
  }

  const openModelConfig = (uuid: string) => {
    const dto = diagnosersQuery.data?.items.find((item) => item.uuid === uuid)
    if (
      !canManageDiagnosers ||
      dto?.space_uuid !== spaceId ||
      dto.agent_uuid !== agentUuid
    ) {
      return
    }
    setModelConfigTarget({
      uuid: dto.uuid,
      name: diagnosers.find((item) => item.uuid === uuid)?.name ?? dto.name,
      spec: dto.spec,
      spaceId,
      agentUuid,
      availableModelsOnly:
        currentSpace?.type === SpaceType.Personal && !!savedCoreVariant(dto),
    })
  }

  const openEditRule = (uuid: string) => {
    const dto = diagnosersQuery.data?.items.find((item) => item.uuid === uuid)
    if (!dto) return
    setEditor({
      spaceId,
      agentUuid,
      editing: {
        mode: "rule",
        uuid: dto.uuid,
        name: dto.name,
        description: dto.description,
        spec: dto.spec,
      },
    })
  }

  const openRuleDialog = () => {
    if (!detailDto || !detailDiagnoser) return
    setRuleDialog({
      target: detailDto,
      displayName: detailDiagnoser.name,
    })
  }

  const onRuleSaved = (row: DiagnoserDTO) => {
    queryClient.setQueryData<{ items: DiagnoserDTO[]; total: number }>(
      diagnosersQueryKey,
      (previous) => {
        const items = previous?.items ?? []
        return (
          previous && {
            ...previous,
            items: items.map((item) => (item.uuid === row.uuid ? row : item)),
          }
        )
      }
    )
    setRuleDialog(null)
    toast.success(t("diagnose.diagnoser.rule.updateSuccess"))
    void queryClient.invalidateQueries({
      queryKey: ["diagnosers", spaceId, agentUuid],
    })
  }

  const isLoading =
    waitingForAgent || diagnosersQuery.isLoading || jobsQuery.isLoading

  const deleteMutation = useMutation({
    mutationFn: ({ uuid, confirmedJobs }: DeleteTarget) =>
      deleteDiagnoser(spaceId, uuid, agentUuid, confirmedJobs),
    onSuccess: () => {
      toast.success(t("diagnose.diagnoser.deleteSuccess"))
      setDeleteTarget(null)
      diagnosersQuery.refetch()
      jobsQuery.refetch()
    },
    onError: async (_, target) => {
      // Keep confirmation disabled until the dialog shows the current impact.
      const refreshed = await jobsQuery.refetch()
      if (refreshed.isSuccess) {
        const impact = deletionImpact(target.uuid, refreshed.data.items)
        setDeleteTarget((current) =>
          current === target ? { ...target, ...impact } : current
        )
        if (
          Object.entries(impact.confirmedJobs).some(
            ([id, action]) => target.confirmedJobs[id] !== action
          )
        ) {
          toast.warning(t("diagnose.diagnoser.deleteImpactChanged"))
          return
        }
      }
      toast.error(t("diagnose.diagnoser.deleteFail"))
    },
  })

  const handleDelete = ({ uuid, name }: Diagnoser) => {
    // A background refetch must not silently change what the user confirms.
    setDeleteTarget({
      uuid,
      name,
      ...deletionImpact(uuid, jobsQuery.data?.items ?? []),
    })
  }

  const noResults = visibleDiagnosers.length === 0
  const showNoBuiltins =
    diagnosersQuery.isSuccess &&
    !diagnosersQuery.data.items.some((dto) => dto.type === "builtin")

  return (
    <SpaceAgentGuard>
      <div className="flex min-w-0 flex-col gap-4 overflow-hidden px-4 pt-3 pb-6">
        {/* 标题 + 操作 */}
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <PageBreadcrumb
            pageTitle={t("diagnose.diagnoser.title")}
            agent={currentAgent}
          />
          <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
            {canTrialSpecialist && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setSpecialistOpen(true)}
              >
                {t("diagnose.specialist.open")}
              </Button>
            )}
            {canManageDiagnosers ? (
              <Button
                size="sm"
                onClick={() => setEditor({ spaceId, agentUuid })}
              >
                <Plus className="mr-1 size-3.5" />
                {t("diagnose.diagnoser.create")}
              </Button>
            ) : (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex" tabIndex={0}>
                    <Button size="sm" disabled>
                      <Plus className="mr-1 size-3.5" />
                      {t("diagnose.diagnoser.create")}
                    </Button>
                  </span>
                </TooltipTrigger>
                <TooltipContent>{createDisabledReason}</TooltipContent>
              </Tooltip>
            )}
          </div>
        </div>

        {showNoBuiltins && (
          <Alert>
            <Info />
            <AlertDescription>
              {t("diagnose.diagnoser.noBuiltinDiagnosers", {
                agent: agentDisplayName,
              })}
            </AlertDescription>
          </Alert>
        )}

        {isLoading ? (
          <div className="flex items-center justify-center py-16 text-sm text-muted-foreground">
            <Loader2 className="mr-2 size-4 animate-spin" />
            {t("common.loading")}
          </div>
        ) : agentHint ? (
          <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed bg-muted/20 px-4 py-16 text-center text-sm text-muted-foreground">
            <p>{agentHint}</p>
            {agents.length === 0 && canSetUpAgent && (
              <Button asChild variant="outline" size="sm">
                <Link to={`/access?${new URLSearchParams({ spaceId })}`}>
                  {t("error.openAgentAccess")}
                </Link>
              </Button>
            )}
          </div>
        ) : (
          <div
            className={`grid min-w-0 grid-cols-1 items-start gap-4 ${directoryVisible ? "lg:grid-cols-[clamp(13rem,19vw,17rem)_minmax(0,1fr)] lg:grid-rows-[max-content_1fr]" : ""}`}
          >
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <Button
                variant="outline"
                size="icon"
                className="size-8 rounded-full"
                aria-controls="diagnoser-directory"
                aria-expanded={directoryVisible}
                aria-label={directoryToggleLabel}
                title={directoryToggleLabel}
                onClick={() => setDirectoryVisible((visible) => !visible)}
              >
                <DirectoryIcon className="size-4" />
              </Button>
              <input
                type="search"
                className="h-8 min-w-0 rounded-full border bg-background px-3 text-sm"
                placeholder={t("diagnose.diagnoser.management.search")}
                aria-label={t("diagnose.diagnoser.management.search")}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              {[
                {
                  label: t("diagnose.diagnoser.management.status"),
                  value: status,
                  set: setStatus,
                  choices: [...managementStatuses, "unknown" as const].map(
                    (key) => [key, t(statusKeys[key])]
                  ),
                },
                {
                  label: t("diagnose.diagnoser.filterSource"),
                  value: source,
                  set: setSource,
                  choices: [
                    ["builtin", t("diagnose.diagnoser.sourceBuiltin")],
                    ["custom", t("diagnose.diagnoser.sourceCustom")],
                  ],
                },
                {
                  label: t("diagnose.diagnoser.filterType"),
                  value: engine,
                  set: setEngine,
                  choices: [
                    ["rule", t("diagnose.diagnoser.engineRule")],
                    ["llm", "LLM"],
                  ],
                },
              ].map(({ label, value, set, choices }) => (
                <Select
                  key={label}
                  value={value || "all"}
                  onValueChange={(v) => set(v === "all" ? "" : v)}
                >
                  <SelectTrigger size="sm" aria-label={label}>
                    {t("diagnose.diagnoser.management.filterSelection", {
                      label,
                      value:
                        choices.find(([key]) => key === value)?.[1] ??
                        t("diagnose.diagnoser.management.all"),
                    })}
                  </SelectTrigger>
                  <SelectContent
                    position="popper"
                    align="start"
                    className="p-1"
                  >
                    <SelectItem value="all">
                      {t("diagnose.diagnoser.management.all")}
                    </SelectItem>
                    {choices.map(([key, name]) => (
                      <SelectItem key={key} value={key}>
                        <span
                          className={`rounded px-2 py-0.5 text-xs font-medium ${filterColors[key] ?? "bg-muted text-muted-foreground"}`}
                        >
                          {name}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ))}
              <div className="flex items-baseline gap-2 pl-2">
                <p className="text-sm text-muted-foreground">
                  {t("diagnose.diagnoser.count", {
                    count: visibleDiagnosers.length,
                  })}
                </p>
                {hasFilters && (
                  <button
                    type="button"
                    className="inline-flex h-6 items-center rounded-md px-1.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    onClick={clearAll}
                  >
                    {t("diagnose.diagnoser.clearFilter", {
                      defaultValue: "清除筛选",
                    })}
                  </button>
                )}
              </div>
            </div>

            <DiagnoserDirectory
              key={JSON.stringify([spaceId, agentUuid])}
              visible={directoryVisible}
              root={rootFolder}
            />
            <div className="flex min-w-0 flex-col gap-4">
              {noResults ? (
                <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-[var(--color-bg-subtle)] py-20">
                  <div className="mb-4 flex size-14 items-center justify-center rounded-2xl bg-muted/60">
                    <Search className="size-7 text-muted-foreground/40" />
                  </div>
                  <p className="text-sm font-medium text-muted-foreground">
                    {t("diagnose.diagnoser.emptyNoMatch", {
                      defaultValue: "没有匹配的诊断器",
                    })}
                  </p>
                </div>
              ) : (
                <section className={CARD_GRID}>
                  {visibleDiagnosers.map((d) => {
                    const dto = diagnosersQuery.data?.items.find(
                      (value) => value.uuid === d.uuid
                    )
                    const canEdit =
                      canManageDiagnosers &&
                      dto?.space_uuid === spaceId &&
                      dto.agent_uuid === agentUuid
                    const isCopy = !!builtinRuleSource(dto?.spec ?? null)
                    const canDelete =
                      canEdit &&
                      (canManageJobs ||
                        (jobsQuery.isSuccess &&
                          !jobsQuery.data.items.some((job) =>
                            job.diagnoser_uuids.includes(d.uuid)
                          )))
                    return (
                      <DiagnoserCard
                        key={d.uuid}
                        diagnoser={d}
                        requireAvailableModel={
                          !!dto &&
                          currentSpace?.type === SpaceType.Personal &&
                          !!savedCoreVariant(dto)
                        }
                        onConfigModel={
                          canEdit &&
                          d.engine === "llm" &&
                          d.type === "builtin" &&
                          genericBuiltinModelConfigAllowed(dto?.spec)
                            ? () => openModelConfig(d.uuid)
                            : undefined
                        }
                        statusControl={
                          canEdit &&
                          dto &&
                          (dto.type === "custom" ||
                            isManagedBuiltinRule(dto) ||
                            savedCoreVariant(dto)) ? (
                            <DiagnoserStatusMenu
                              key={scope}
                              target={dto}
                              name={d.name}
                            />
                          ) : undefined
                        }
                        onCopyDraft={
                          canEdit && dto?.type === "custom" && !isCopy
                            ? () => openCopyDraft(dto)
                            : undefined
                        }
                        onEdit={
                          canEdit && d.type === "custom"
                            ? () => {
                                if (isCopy && dto)
                                  setRuleDialog({
                                    target: dto,
                                    displayName: d.name,
                                  })
                                else if (d.engine === "rule")
                                  openEditRule(d.uuid)
                                else openEditLlm(d.uuid)
                              }
                            : undefined
                        }
                        onDelete={
                          canDelete && d.type === "custom"
                            ? () => handleDelete(d)
                            : undefined
                        }
                        onOpenDetail={() => setDetailUuid(d.uuid)}
                      />
                    )
                  })}
                </section>
              )}
            </div>
          </div>
        )}
      </div>

      <Sheet
        open={specialistOpen && canTrialSpecialist}
        onOpenChange={setSpecialistOpen}
      >
        <SheetContent
          aria-describedby={undefined}
          className="flex w-[calc(100vw-24px)] max-w-[calc(100vw-24px)] flex-col gap-0 overflow-hidden p-0 data-[side=right]:!w-[calc(100vw-24px)] data-[side=right]:!max-w-[calc(100vw-24px)] lg:w-[clamp(800px,52vw,1080px)] lg:max-w-[clamp(800px,52vw,1080px)] lg:data-[side=right]:!w-[clamp(800px,52vw,1080px)] lg:data-[side=right]:!max-w-[clamp(800px,52vw,1080px)]"
        >
          <div className="shrink-0 border-b px-6 py-4 pr-14">
            <SheetTitle>{t("diagnose.specialist.open")}</SheetTitle>
          </div>
          <SpecialistConfigurationForm
            open={specialistOpen && canTrialSpecialist}
            spaceId={spaceId}
            agentUuid={agentUuid}
            modelConnections={modelConnections}
          />
        </SheetContent>
      </Sheet>

      {activeModelTarget && (
        <ModelConnectionPickerModal
          key={activeModelTarget.uuid}
          open
          target={activeModelTarget}
          spaceId={spaceId}
          agentUuid={agentUuid}
          modelConnections={modelConnections}
          availableModelsOnly={activeModelTarget.availableModelsOnly}
          onClose={() =>
            setModelConfigTarget((target) =>
              target === activeModelTarget ? null : target
            )
          }
        />
      )}

      <DiagnoserDetailDrawer
        open={!!detailUuid}
        onClose={() => setDetailUuid(null)}
        diagnoser={detailDiagnoser}
        rootCategoryLabel={
          rootFolders.find(
            (node) => node.key === (detailDiagnoser?.categoryPath?.[0] ?? "")
          )?.label
        }
        version={detailDto?.version}
        spec={detailSpec}
        directorySettings={
          canManageDetail &&
          (managedBuiltinRule || copiedRule || detailCore) ? (
            <DirectorySettings
              key={detailDto.uuid}
              target={detailDto}
              options={categoryOptions}
            />
          ) : undefined
        }
        coreVariant={detailCore}
        onConfigModel={
          canManageDetail && detailCore
            ? () => openModelConfig(detailDto.uuid)
            : undefined
        }
        onConfigure={canConfigureDetail ? openRuleDialog : undefined}
      />

      {ruleDialog &&
        ruleDialog.target.space_uuid === spaceId &&
        ruleDialog.target.agent_uuid === agentUuid &&
        canManageDiagnosers && (
          <BuiltinRuleConfigurationDialog
            key={ruleDialog.target.uuid}
            {...ruleDialog}
            onClose={() => setRuleDialog(null)}
            onSaved={onRuleSaved}
          />
        )}

      <CreateDiagnoserModal
        key={`${spaceId}:${agentUuid}:${activeEditor?.editing?.uuid ?? "new"}:${activeEditor?.editing?.copyAsDraft ? "copy" : "edit"}`}
        open={canManageDiagnosers && activeEditor !== null}
        editing={activeEditor?.editing}
        spaceId={spaceId}
        agentUuid={agentUuid}
        categoryOptions={categoryOptions}
        modelConnections={modelConnections}
        canCreateRuleDiagnoser={canManageDiagnosers}
        onClose={() =>
          setEditor((current) => (current === activeEditor ? null : current))
        }
      />

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleteMutation.isPending) setDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("diagnose.diagnoser.deleteTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription className="flex min-w-0 flex-col gap-1 wrap-anywhere">
              <span>{t("diagnose.diagnoser.deleteIrreversible")}</span>
              {deleteTarget && deleteTarget.names.length > 0 ? (
                <>
                  <span>
                    {t("diagnose.diagnoser.deleteRemoveFromJobs", {
                      count: deleteTarget.names.length,
                      name: deleteTarget.name,
                      jobs: new Intl.ListFormat(i18n.language).format(
                        deleteTarget.names
                      ),
                    })}
                  </span>
                  {deleteTarget.disabledNames.length > 0 && (
                    <span>
                      {t("diagnose.diagnoser.deleteJobsAutoDisable", {
                        jobs: new Intl.ListFormat(i18n.language).format(
                          deleteTarget.disabledNames
                        ),
                      })}
                    </span>
                  )}
                </>
              ) : (
                <span>
                  {t("diagnose.diagnoser.deleteConfirm", {
                    name: deleteTarget?.name,
                  })}
                </span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteMutation.isPending}>
              {t("common.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleteMutation.isPending || !deleteTarget}
              onClick={(event) => {
                event.preventDefault()
                if (!deleteTarget) return
                deleteMutation.mutate(deleteTarget)
              }}
            >
              {deleteMutation.isPending ? (
                <Loader2 className="mr-1 size-3 animate-spin" />
              ) : null}
              {t("diagnose.diagnoser.confirmDelete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SpaceAgentGuard>
  )
}
