import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { AggregateComposer } from "./AggregateComposer"
import type { AggregateQuestion, AggregateReply } from "./aggregateTypes"
import type { AssistantTrace, TraceReceipt } from "./execution"
import { AssistantPlot } from "./AssistantPlot"
import { ExecutionLink } from "./ExecutionLink"

type Turn = {
  id: number
  question: string
  reply: AggregateReply
  unanswered?: AggregateQuestion
  receipt?: TraceReceipt
}

export type InitialTurn = Pick<Turn, "question" | "reply" | "unanswered">

export type AggregateRequest = {
  draft: string
  setDraft: (text: string) => void
  onReset: () => void
  route?: (
    question: string,
    context?: AggregateReply,
    unanswered?: AggregateQuestion
  ) => boolean
  onValidated: (question: AggregateQuestion, empty: boolean) => void
  initialQuestion?: AggregateQuestion
  startQuestion: (total: number) => AssistantTrace | undefined
}

type Props = Omit<AggregateRequest, "initialQuestion" | "onValidated"> & {
  initialTurn?: InitialTurn
  scope: "window" | "cost"
  total: number
  receipt?: TraceReceipt
  prompts?: string[]
  answer: (question: string, previous?: AggregateReply) => AggregateReply
  children: (select: (topic: string) => void) => ReactNode
}

// One conversation per validated snapshot. Amounts, model names and text
// stay in memory, outside the page journal and the model request path.
export function AggregateChat({
  scope,
  initialTurn,
  draft,
  setDraft,
  onReset,
  startQuestion,
  total,
  receipt,
  prompts,
  answer,
  route,
  children,
}: Props) {
  const { t } = useTranslation()
  const [turns, setTurns] = useState<Turn[]>(() =>
    initialTurn ? [{ id: 1, ...initialTurn, receipt }] : []
  )
  const [selected, setSelected] = useState<string>()
  const viewport = useRef<HTMLDivElement>(null)
  const latest = useRef<HTMLDivElement>(null)
  const last = turns.at(-1)
  const unanswered = last?.unanswered
  const promptsToShow =
    selected || !total || unanswered || last?.reply.choices
      ? []
      : (last?.reply.followUps ?? prompts)
  useLayoutEffect(() => {
    const element = viewport.current
    if (!element) return
    const target = latest.current
    element.scrollTop = target
      ? Math.min(
          target.offsetTop - 12,
          element.scrollHeight - element.clientHeight
        )
      : 0
  }, [last])

  function ask(raw: string, reset = false, display?: string) {
    const question = raw.trim()
    const context = reset
      ? undefined
      : selected
        ? { topic: selected, supported: true, text: "" }
        : last?.reply
    if (!question) return
    if (
      route?.(question, context, selected || reset ? undefined : unanswered)
    ) {
      setDraft("")
      setSelected(undefined)
      return
    }
    if (!total) return
    const trace = startQuestion(total)
    const reply = answer(question, context)
    trace?.next("answer.local")
    const turn = {
      id: (last?.id ?? 0) + 1,
      question: display ?? question,
      reply,
      receipt: trace?.finish(reply.supported ? "answered" : "insufficient"),
    }
    setTurns([...turns.slice(-11), turn])
    setDraft("")
    setSelected(undefined)
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="aggregate-chat">
      <div
        ref={viewport}
        className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain"
      >
        <div className="mx-auto max-w-xl space-y-3 p-4 text-sm [overflow-wrap:anywhere]">
          {children(setSelected)}
          {receipt && !initialTurn && (
            <div className="min-h-7">
              <ExecutionLink receipt={receipt} />
            </div>
          )}
          <div
            role="log"
            aria-label={t("traceAssistant.title")}
            className="space-y-5"
          >
            {turns.map(({ id, question, reply, receipt: turnReceipt }) => (
              <div
                key={id}
                ref={id === last?.id ? latest : undefined}
                data-testid="aggregate-turn"
                className="space-y-3"
              >
                <p className="ml-auto w-fit max-w-[90%] rounded-xl bg-muted px-3 py-2 whitespace-pre-wrap">
                  {question}
                </p>
                <p
                  data-testid="aggregate-answer"
                  className="leading-relaxed whitespace-pre-line"
                >
                  {reply.text}
                </p>
                {reply.chart && <AssistantPlot {...reply.chart} />}
                {turnReceipt && (
                  <div className="min-h-7">
                    <ExecutionLink receipt={turnReceipt} />
                  </div>
                )}
              </div>
            ))}
          </div>
          {!!total && !!last?.reply.choices?.length && (
            <div
              data-testid="assistant-options"
              className="flex flex-wrap gap-2"
            >
              {last.reply.choices.map(({ label, question, reset }) => (
                <button
                  type="button"
                  key={label}
                  className="max-w-full rounded-lg border px-3 py-2 text-left text-sm break-all text-primary hover:bg-muted"
                  onClick={() => ask(question, reset, label)}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {!!promptsToShow?.length && (
            <div
              className="flex flex-wrap gap-1.5"
              data-testid="aggregate-prompts"
            >
              {promptsToShow.map((prompt) => (
                <button
                  type="button"
                  key={prompt}
                  onClick={() => ask(prompt)}
                  className="max-w-full rounded-lg border px-2.5 py-1.5 text-left text-xs hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                >
                  {prompt}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      <AggregateComposer
        scope={scope}
        text={draft}
        setText={setDraft}
        disabled={!total && !(unanswered && route)}
        onSubmit={ask}
        onClear={
          last
            ? () => {
                setTurns([])
                setSelected(undefined)
                setDraft("")
                onReset()
              }
            : undefined
        }
      />
    </div>
  )
}
