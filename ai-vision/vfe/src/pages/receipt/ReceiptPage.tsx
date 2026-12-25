/**
 * /receipt — Token usage receipt page.
 *
 * Renders one combined "small-paper" receipt that aggregates token usage
 * across the user's Claude-family and Codex-family agents in the current
 * space, for the global time range. Page-local state lives in the URL so
 * a link reproduces the exact view.
 *
 * Page is mounted as a child of AppShell (so it inherits AuthGuard +
 * SpaceProvider + AgentProvider + TimeFilterProvider), but no sidebar
 * entry. It is reached through the Help menu or a direct URL.
 */

import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslation } from "react-i18next"
import { useSearchParams } from "react-router-dom"
import { toast } from "sonner"

import { useAgent } from "@/contexts/AgentContext"
import { useUser } from "@/contexts/UserContext"
import { useTimeFilter } from "@/contexts/TimeFilterContext"

import { ReceiptToolbar } from "./Toolbar"
import { Receipt } from "./Receipt"
import {
  buildReceiptAgents,
  useReceiptData,
  type ReceiptAgentDescriptor,
} from "./hooks/useReceiptData"
import { formatDateOnly } from "./utils/format"
import { getReceiptMonth } from "./utils/timeRange"

const URL_PARAM_AGENTS = "agents"

function parseUrlAgents(value: string | null): string[] {
  if (!value) return []
  const products = value
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
  return [...new Set(products)]
}

export default function ReceiptPage() {
  const { t } = useTranslation()
  const { agents, agentTypes, loading: agentsLoading } = useAgent()
  const { user } = useUser()
  const { setCustomTime } = useTimeFilter()
  const [searchParams, setSearchParams] = useSearchParams()
  const timeInitialized = useRef(false)

  useEffect(() => {
    // Router updates can recreate setCustomTime. Default only on page entry.
    if (timeInitialized.current) return
    timeInitialized.current = true

    if (
      searchParams.get("range") ||
      (searchParams.get("from") && searchParams.get("to"))
    ) {
      return
    }

    const { from, to } = getReceiptMonth()
    setCustomTime(from, to)
  }, [searchParams, setCustomTime])

  const receiptUser = useMemo(
    () =>
      user
        ? {
            name: user.name,
            userUuid: user.user_uuid,
          }
        : null,
    [user]
  )

  const availableAgents: ReceiptAgentDescriptor[] = useMemo(
    () => buildReceiptAgents(agents, agentTypes),
    [agents, agentTypes]
  )

  const agentsByProduct = useMemo(
    () => new Map(availableAgents.map((agent) => [agent.agentProduct, agent])),
    [availableAgents]
  )

  // null awaits initialization. An empty string means the user cleared the selection.
  const [requestedFilter, setRequestedFilter] = useState<string | null>(null)
  const agentParam = searchParams.get(URL_PARAM_AGENTS) ?? ""

  useEffect(() => {
    if (requestedFilter !== null || agentsLoading) return
    const products = parseUrlAgents(agentParam)
    if (products.length) {
      const allAvailable = products.every((product) =>
        agentsByProduct.has(product)
      )
      const initial = allAvailable ? products.join(",") : agentParam
      startTransition(() => setRequestedFilter(initial))
    } else if (availableAgents.length) {
      const defaults = availableAgents
        .slice(0, 4)
        .map((agent) => agent.agentProduct)
      startTransition(() => setRequestedFilter(defaults.join(",")))
    }
  }, [
    requestedFilter,
    agentsLoading,
    agentParam,
    availableAgents,
    agentsByProduct,
  ])

  useEffect(() => {
    if (requestedFilter === null || requestedFilter === agentParam) return
    const next = new URLSearchParams(searchParams)
    if (requestedFilter) {
      next.set(URL_PARAM_AGENTS, requestedFilter)
    } else {
      next.delete(URL_PARAM_AGENTS)
    }
    setSearchParams(next, { replace: true })
  }, [requestedFilter, agentParam, searchParams, setSearchParams])

  const { selectedDescriptors, unavailableProducts } = useMemo(() => {
    const selectedDescriptors: ReceiptAgentDescriptor[] = []
    const unavailableProducts: string[] = []
    for (const product of parseUrlAgents(requestedFilter)) {
      const agent = agentsByProduct.get(product)
      if (agent) selectedDescriptors.push(agent)
      else if (!agentsLoading) unavailableProducts.push(product)
    }
    return { selectedDescriptors, unavailableProducts }
  }, [requestedFilter, agentsByProduct, agentsLoading])
  const selectedProducts =
    requestedFilter === null
      ? null
      : selectedDescriptors.map((agent) => agent.agentProduct)

  const { shares, totals, loading, errors, timeRange } = useReceiptData({
    selectedAgents: selectedDescriptors,
  })

  const handleSelectionChange = (next: string[]) => {
    setRequestedFilter(next.join(","))
  }

  const rangeStart = useMemo(
    () =>
      timeRange.type === "absolute" ? new Date(timeRange.from) : new Date(),
    [timeRange]
  )
  const rangeEnd = useMemo(
    () => (timeRange.type === "absolute" ? new Date(timeRange.to) : new Date()),
    [timeRange]
  )

  const errorCount = Object.keys(errors).length
  const effectiveSelected = selectedProducts ?? []
  const hasData = effectiveSelected.length > 0 && shares.length > 0

  // Image export — wraps Receipt in a padded snapshot target so the layered
  // box-shadow has room to render in the PNG instead of being clipped.
  const captureRef = useRef<HTMLDivElement>(null)
  const [saving, setSaving] = useState(false)

  const handleSave = useCallback(async () => {
    const node = captureRef.current
    if (!node || saving) return
    setSaving(true)
    try {
      const { toPng } = await import("html-to-image")
      const dataUrl = await toPng(node, {
        pixelRatio: 2,
        cacheBust: true,
        backgroundColor: "transparent",
      })
      const stamp = formatDateOnly(rangeEnd).replace(/-/g, "")
      const link = document.createElement("a")
      link.download = `ai-vision-receipt-${stamp}.png`
      link.href = dataUrl
      link.click()
      toast.success(t("receipt.saved"))
    } catch (err) {
      const message =
        err instanceof Error ? err.message : t("receipt.saveFailed")
      toast.error(t("receipt.saveFailedWithReason", { message }))
    } finally {
      setSaving(false)
    }
  }, [rangeEnd, saving, t])

  return (
    <div className="min-h-full bg-zinc-50 px-4 py-6 sm:px-6 sm:py-8 dark:bg-zinc-900/40">
      <div className="mx-auto flex max-w-5xl flex-col items-center gap-6 lg:flex-row-reverse lg:items-start lg:justify-center lg:gap-6">
        <ReceiptToolbar
          availableAgents={availableAgents}
          selectedProducts={effectiveSelected}
          unavailableProducts={unavailableProducts}
          onChange={handleSelectionChange}
          loading={loading}
          onSave={handleSave}
          saving={saving}
          canSave={hasData && !loading}
        />

        <div className="min-w-0 flex-1 lg:flex lg:justify-center">
          {availableAgents.length > 0 && effectiveSelected.length === 0 ? (
            <div className="flex w-full max-w-[420px] items-center justify-center rounded-2xl border border-dashed border-zinc-300 bg-white px-6 py-20 text-sm text-zinc-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-400">
              {t("receipt.selectOne")}
            </div>
          ) : (
            <div ref={captureRef} className="px-4 pb-6">
              <Receipt
                totals={totals}
                shares={shares}
                rangeStart={rangeStart}
                rangeEnd={rangeEnd}
                user={receiptUser}
                loading={loading}
                hasError={errorCount > 0}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
