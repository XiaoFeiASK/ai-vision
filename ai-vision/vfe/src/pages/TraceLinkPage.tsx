import { useTranslation } from "react-i18next"
import { useMemo } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { useQuery } from "@tanstack/react-query"

import { Skeleton } from "@/components/ui/skeleton"
import { TraceDetailPanel } from "@/components/traces-lf"
import { NativeTraceDetail } from "@/components/traces-otel/NativeTraceDetail"
import { SignedLinkMessage } from "@/components/traces/shared/SignedLinkMessage"
import {
  getSignedLink,
  isInvalidSignedLinkError,
} from "@/components/traces/shared/signedLink"
import { TraceLinkShell } from "@/components/traces/shared/TraceLinkShell"
import type { LangfuseTraceDetail } from "@/agents/types/langfuse"
import type { NativeTraceDetailResponse } from "@/components/traces-otel/types"
import type { DisplayExchangeRates } from "@/features/model-pricing/currency"

type ApiResponse<T> =
  | { code: 0; message?: string; data: T }
  | { code: number; message?: string; data?: unknown }

type TraceLinkDetailResponse = {
  trace: LangfuseTraceDetail | NativeTraceDetailResponse
  langfuse_config?: {
    show_langfuse_link?: boolean
    project_url?: string
  } | null
  agent_product?: string
  space_id: string
  exchange_rates?: DisplayExchangeRates | null
}

function isSuccess<T>(
  response: ApiResponse<T> | undefined
): response is { code: 0; message?: string; data: T } {
  return !!response && response.code === 0
}

function isNativeTraceDetail(
  trace: LangfuseTraceDetail | NativeTraceDetailResponse | null
): trace is NativeTraceDetailResponse {
  // Trace-link detail follows the space datasource routing. Langfuse detail
  // returns `id`/`observations`; SigNoz returns `traceId`/`spans`.
  return (
    !!trace &&
    typeof (trace as { traceId?: unknown }).traceId === "string" &&
    Array.isArray((trace as { spans?: unknown }).spans)
  )
}

function TraceLinkLoading({ embedded }: { embedded: boolean }) {
  return (
    <TraceLinkShell showBrand={!embedded}>
      <div className="flex h-full flex-col">
        <div className="flex shrink-0 items-center justify-between border-b p-4">
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className="h-7 w-56 max-w-[70%]" />
            <Skeleton className="h-4 w-48 max-w-[60%]" />
          </div>
        </div>
        <div className="flex flex-1 overflow-hidden">
          <div className="w-80 shrink-0 border-r p-3">
            {Array.from({ length: 6 }).map((_, index) => (
              <Skeleton key={index} className="mb-3 h-12 w-full rounded-lg" />
            ))}
          </div>
          <div className="flex-1 p-4">
            <Skeleton className="h-64 w-full" />
          </div>
        </div>
      </div>
    </TraceLinkShell>
  )
}

export default function TraceLinkPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const payload = searchParams.get("payload") || ""
  const sig = searchParams.get("sig") || ""
  const embedded = searchParams.get("embed") === "1"

  const queryString = useMemo(() => {
    const params = new URLSearchParams()
    if (payload) params.set("payload", payload)
    if (sig) params.set("sig", sig)
    return params.toString()
  }, [payload, sig])

  const { data, error, isLoading, refetch } = useQuery({
    queryKey: ["traceLinkDetail", payload, sig],
    queryFn: ({ signal }) =>
      getSignedLink<ApiResponse<TraceLinkDetailResponse>>(
        `/trace-link/detail?${queryString}`,
        signal
      ),
    enabled: !!payload && !!sig,
    retry: false,
    networkMode: "always",
  })

  const detail = isSuccess<TraceLinkDetailResponse>(data) ? data.data : null
  const trace = detail?.trace ?? null
  const langfuseConfig = detail?.langfuse_config ?? null
  const agentProduct = detail?.agent_product || ""
  const spaceId = detail?.space_id || ""
  const isNativeTrace = isNativeTraceDetail(trace)

  const handleClose = () => {
    if (window.history.length > 1) {
      navigate(-1)
      return
    }
    window.close()
  }

  if (!payload || !sig) {
    return (
      <SignedLinkMessage
        title={t("linkPage.invalidTitle")}
        message={t("linkPage.missingSignature")}
      />
    )
  }

  if (isLoading) {
    return <TraceLinkLoading embedded={embedded} />
  }

  if (!detail || !trace) {
    const invalid = isInvalidSignedLinkError(error)
    return (
      <SignedLinkMessage
        title={t("linkPage.failedTitle")}
        message={t(
          invalid ? "linkPage.invalidDescription" : "linkPage.retryDescription"
        )}
        onRetry={invalid ? undefined : () => void refetch()}
        onClose={handleClose}
      />
    )
  }

  return (
    <TraceLinkShell
      showBrand={!embedded}
      exchangeRates={detail.exchange_rates ?? null}
    >
      {isNativeTrace ? (
        <NativeTraceDetail
          spaceId={spaceId}
          traceId={trace.traceId}
          agentProduct={agentProduct}
          onClose={handleClose}
          traceData={trace}
          labsApi={false}
          showHeaderActions={false}
        />
      ) : (
        <TraceDetailPanel
          traceId={trace.id}
          traceData={trace}
          spaceId={spaceId}
          agentProduct={agentProduct}
          langfuseProjectUrl={embedded ? "" : langfuseConfig?.project_url || ""}
          showLangfuseLink={
            embedded ? false : (langfuseConfig?.show_langfuse_link ?? false)
          }
          desensitized={false}
          isFullscreen={false}
          onToggleFullscreen={() => {}}
          onClose={handleClose}
          observationPathBuilder={(observationId) =>
            `/trace-link/observations/${observationId}?${queryString}`
          }
          showHeaderActions={false}
        />
      )}
    </TraceLinkShell>
  )
}
