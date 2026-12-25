import { useState } from "react"
import { CircleHelp } from "lucide-react"
import { useTranslation } from "react-i18next"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { formatVerdictProbability } from "../diagnosisEvidence"

export function VerdictProbability({
  value,
  compact = false,
}: {
  value: number | null
  compact?: boolean
}) {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)
  if (value === null) return null

  const label = t("diagnose.diagnoser.llmExecution.logprobs")
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
      {!compact && <span className="mr-1">{label}</span>}
      <span className="text-foreground tabular-nums">
        {formatVerdictProbability(value, i18n.resolvedLanguage)}
      </span>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={label}
            className="inline-flex size-5 items-center justify-center rounded-sm hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2"
            onClick={(event) => {
              // Open on touch as well as hover and focus, including inside clickable rows.
              event.preventDefault()
              event.stopPropagation()
              setOpen(true)
            }}
          >
            <CircleHelp className="size-3.5" aria-hidden />
          </button>
        </TooltipTrigger>
        <TooltipContent
          sideOffset={6}
          collisionPadding={12}
          className="max-w-[min(20rem,calc(100vw-2rem))] text-left leading-5"
        >
          {t("diagnose.detail.probabilityHelp")}
        </TooltipContent>
      </Tooltip>
    </span>
  )
}
