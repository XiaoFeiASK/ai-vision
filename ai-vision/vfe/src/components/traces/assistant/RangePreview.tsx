import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { formatTraceTimeRangeDisplay } from "../../../agents/traces/sofaTraceTime"
import type { Bounds, Proposal } from "./questionTime"

export function RangePreview({
  proposal,
  question,
  alternative,
  onChoose,
  onCancel,
  onCurrent,
}: {
  proposal: Proposal
  question: string
  alternative?: string
  onChoose: (range: Bounds) => void
  onCancel: () => void
  onCurrent?: () => void
}) {
  const { t, i18n } = useTranslation()
  const tr = (key: string) => t("traceAssistant.clarify." + key)
  const valid = !!proposal.options.length
  return (
    <div
      data-testid="assistant-range"
      className="m-3 max-h-[50%] shrink-0 space-y-2 overflow-auto rounded-xl border bg-muted/40 p-3 text-sm"
    >
      <div role="status" className="font-medium">
        {tr(
          !valid
            ? "conflict"
            : proposal.kind === "year"
              ? "chooseYear"
              : "preview"
        )}
      </div>
      <p className="break-words">{question}</p>
      {alternative && valid && (
        <p>
          {t("traceAssistant.clarify.alternative", { percentile: alternative })}
        </p>
      )}
      {proposal.options.map((range, i) => {
        const display = formatTraceTimeRangeDisplay(range.from, range.to, {
          locale: i18n.language,
        })
        if (!display) return null
        return (
          <div
            key={range.from}
            className="space-y-1 rounded-lg border bg-background p-2"
          >
            <p className="text-xs text-muted-foreground">
              {display.timeZone} · {display.offset}
            </p>
            <p className="tabular-nums">
              {display.start} → {display.end}
            </p>
            <p className="text-xs text-muted-foreground">
              {tr("keep")}{" "}
              {Date.parse(range.to) - Date.parse(range.from) >= 86400000 &&
                tr("pause")}
            </p>
            <Button
              type="button"
              size="sm"
              variant={i ? "outline" : "default"}
              onClick={() => onChoose(range)}
            >
              {alternative
                ? tr("applyP95")
                : tr(
                    proposal.kind === "rolling" && proposal.options.length > 1
                      ? i
                        ? "anchor"
                        : "now"
                      : "apply"
                  )}
            </Button>
          </div>
        )
      })}
      <div className="flex flex-wrap gap-1">
        {valid && !alternative && onCurrent && (
          <Button type="button" variant="outline" size="sm" onClick={onCurrent}>
            {tr("current")}
          </Button>
        )}
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          {tr("cancel")}
        </Button>
      </div>
    </div>
  )
}
