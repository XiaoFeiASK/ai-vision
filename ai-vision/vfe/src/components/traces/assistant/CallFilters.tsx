import { useTranslation } from "react-i18next"
import type { CallFilters } from "./analysis"
import type { EvidenceRow } from "./evidence"

const control =
  "min-h-8 min-w-0 truncate rounded-md border bg-background px-2 text-xs focus-visible:outline-2 focus-visible:outline-ring"

export function CallFilterBar({
  rows,
  filters,
  onChange,
}: {
  rows: EvidenceRow[]
  filters: CallFilters
  onChange?: (filters: CallFilters) => void
}) {
  const { t } = useTranslation()
  const { type, tool, media, outcome, order } = filters
  const kinds = ["image", "audio", "video", "document"] as const
  const mediaLabel = media?.length
    ? media.map((k) => t("traceAssistant.kinds." + k)).join(" / ")
    : media
      ? t("traceAssistant.anyMedia")
      : t("traceAssistant.filters.allMedia")
  const toolLabel = tool ?? t("traceAssistant.filters." + (type ?? "calls"))
  const statusLabel = outcome
    ? t("traceAssistant.status." + outcome)
    : t("traceAssistant.filters.allOutcomes")
  const orderLabel = t("traceAssistant.filters." + (order ?? "sequence"))
  if (!onChange)
    return (
      <p className="text-xs text-muted-foreground">
        {[toolLabel, statusLabel, mediaLabel, orderLabel].join(" · ")}
      </p>
    )
  const tools = new Set(
    rows.flatMap((row) =>
      row.callType === "tool" && row.tool ? [row.tool] : []
    )
  )
  return (
    <div className="grid grid-cols-2 gap-1.5" data-testid="call-filters">
      <select
        className={control}
        aria-label={t("traceAssistant.filters.callType")}
        title={toolLabel}
        value={tool ? "tool:" + tool : (type ?? "")}
        onChange={(event) => {
          const choice = event.target.value
          const name = choice.startsWith("tool:") ? choice.slice(5) : undefined
          onChange({
            ...filters,
            type: name ? "tool" : (choice as CallFilters["type"]) || null,
            tool: name,
          })
        }}
      >
        <option value="">{t("traceAssistant.filters.calls")}</option>
        {(["tool", "model", "both"] as const).map((k) => (
          <option key={k} value={k}>
            {t("traceAssistant.filters." + k)}
          </option>
        ))}
        {tools.size > 0 && (
          <optgroup label={t("traceAssistant.filters.tool")}>
            {[...tools].map((name) => (
              <option key={name} value={"tool:" + name}>
                {name}
              </option>
            ))}
          </optgroup>
        )}
      </select>
      <select
        className={control}
        aria-label={t("traceAssistant.insights.field.status")}
        title={statusLabel}
        value={outcome ?? ""}
        onChange={(event) =>
          onChange({
            ...filters,
            outcome:
              (event.target.value as CallFilters["outcome"]) || undefined,
          })
        }
      >
        <option value="">{t("traceAssistant.filters.allOutcomes")}</option>
        {(["ok", "error", "unknown"] as const).map((k) => (
          <option key={k} value={k}>
            {t("traceAssistant.status." + k)}
          </option>
        ))}
      </select>
      <select
        className={control}
        aria-label={t("traceAssistant.insights.kind.media")}
        title={mediaLabel}
        value={media ? media.join(",") || "any" : ""}
        onChange={(event) => {
          const choice = event.target.value
          onChange({
            ...filters,
            media: !choice
              ? undefined
              : choice === "any"
                ? []
                : kinds.filter((k) => k === choice),
          })
        }}
      >
        <option value="">{t("traceAssistant.filters.allMedia")}</option>
        <option value="any">{t("traceAssistant.anyMedia")}</option>
        {media && media.length > 1 && (
          <option value={media.join(",")}>{mediaLabel}</option>
        )}
        {kinds.map((k) => (
          <option key={k} value={k}>
            {t("traceAssistant.kinds." + k)}
          </option>
        ))}
      </select>
      <select
        className={control}
        aria-label={t("traceAssistant.filters.sort")}
        title={orderLabel}
        value={order ?? ""}
        onChange={(event) =>
          onChange({
            ...filters,
            order: (event.target.value as CallFilters["order"]) || undefined,
          })
        }
      >
        <option value="">{t("traceAssistant.filters.sequence")}</option>
        <option value="durationMs">
          {t("traceAssistant.filters.durationMs")}
        </option>
        <option value="tokens">{t("traceAssistant.filters.tokens")}</option>
      </select>
    </div>
  )
}
