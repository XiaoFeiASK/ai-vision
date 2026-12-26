import { useState } from "react"
import { useTranslation } from "react-i18next"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Bookmark, BookmarkCheck, ChevronRight, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { formatDurationMs } from "@/components/traces-otel/format"
import { api, ApiBusinessError, throwOnApiError } from "@/lib/api"
import { useQuestionRuns, type QuestionRun } from "./runs"

type SavedRun = {
  scope: QuestionRun["scope"]
  mode: "model" | "local"
  state: "answered" | "insufficient"
  question: string
  answer: string
  total_rows: number
  citation_count: number
  elapsed_ms: number
  uuid: string
  created_at: string
}
type Favorites = { items: SavedRun[]; limit: number }
type Response<T> = { code: number; message: string; data: T }

function useCollection() {
  const { savedPath, owner, markSaved, unmarkSaved } = useQuestionRuns()
  const client = useQueryClient()
  const key = ["trace-assistant-saved", owner, savedPath]
  return { savedPath, markSaved, unmarkSaved, key, client }
}

export function SaveRun({ run }: { run: QuestionRun }) {
  const { t } = useTranslation()
  const { savedPath, markSaved, client, key } = useCollection()
  const [confirm, setConfirm] = useState(false)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<string>()
  if (
    !savedPath ||
    !run.question ||
    !run.text ||
    (run.state !== "answered" && run.state !== "insufficient")
  )
    return null
  if (run.savedId)
    return (
      <span
        className="inline-flex items-center gap-1 text-xs text-chart-1"
        role="status"
      >
        <BookmarkCheck className="size-3.5" />
        {t("traceAssistant.saved.done")}
      </span>
    )
  async function save() {
    if (pending || !savedPath) return
    setPending(true)
    setFailure(undefined)
    try {
      const response = await api.post<Response<SavedRun>>(savedPath, {
        scope: run.scope,
        mode: run.model ? "model" : "local",
        state: run.state,
        question: run.question,
        answer: run.text,
        total_rows: run.count,
        elapsed_ms: Math.round(run.elapsed),
        citation_count: run.refs.length,
        attached: false,
      })
      markSaved(run, throwOnApiError(response).data.uuid)
      void client.invalidateQueries({ queryKey: key })
    } catch (error) {
      const code =
        error instanceof ApiBusinessError ? error.statusCode : undefined
      setFailure(code === 409 ? "full" : code === 422 ? "invalid" : "failed")
    } finally {
      setPending(false)
    }
  }
  return confirm ? (
    <div className="w-full space-y-2 rounded-lg border p-3 text-xs">
      <p className="leading-relaxed">{t("traceAssistant.saved.consent")}</p>
      <p
        data-testid="save-preview"
        className="max-h-40 overflow-y-auto rounded-md bg-muted/50 p-2 leading-relaxed wrap-anywhere whitespace-pre-wrap"
      >
        {run.text}
      </p>
      {failure && (
        <p role="alert" className="text-destructive">
          {t("traceAssistant.saved." + failure)}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="xs"
          disabled={pending}
          data-testid="confirm-save-run"
          onClick={() => void save()}
        >
          {t("traceAssistant.saved.confirm")}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={pending}
          onClick={() => {
            setConfirm(false)
            setFailure(undefined)
          }}
        >
          {t("common.cancel")}
        </Button>
      </div>
    </div>
  ) : (
    <Button
      size="xs"
      variant="outline"
      data-testid="save-run"
      onClick={() => setConfirm(true)}
    >
      <Bookmark />
      {t("traceAssistant.saved.save")}
    </Button>
  )
}

export function SavedRuns({
  path,
  onReuse,
}: {
  path: string
  onReuse: (question: string) => void
}) {
  const { t, i18n } = useTranslation()
  const { key, client, unmarkSaved } = useCollection()
  const [search, setSearch] = useState("")
  const [confirm, setConfirm] = useState<string>()
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const query = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) =>
      throwOnApiError(await api.get<Response<Favorites>>(path, { signal }))
        .data,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  })
  if (query.isError)
    return (
      <div role="alert" className="space-y-2 text-sm">
        <p>{t("traceAssistant.saved.failed")}</p>
        <Button
          size="sm"
          variant="outline"
          onClick={() => void query.refetch()}
        >
          {t("common.retry")}
        </Button>
      </div>
    )
  if (!query.data)
    return (
      <p role="status" className="text-sm">
        {t("common.loading")}
      </p>
    )
  const { items, limit } = query.data
  const needle = search.trim().toLowerCase()
  const filtered = items.filter((item) =>
    [item.question, item.answer, t("traceAssistant.scope." + item.scope)]
      .join(" ")
      .toLowerCase()
      .includes(needle)
  )
  async function remove(id: string) {
    if (pending) return
    setPending(true)
    setFailed(false)
    const url = path + "/" + encodeURIComponent(id)
    try {
      throwOnApiError(await api.delete<Response<object>>(url))
      unmarkSaved(id)
      setConfirm(undefined)
      client.setQueryData<Favorites>(
        key,
        (old) =>
          old && {
            ...old,
            items: old.items.filter((item) => item.uuid !== id),
          }
      )
    } catch {
      setFailed(true)
      void client.invalidateQueries({ queryKey: key })
    } finally {
      setPending(false)
    }
  }
  return (
    <>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t("traceAssistant.saved.retention", { size: items.length, limit })}
      </p>
      {items.length > 0 && (
        <input
          className="h-9 w-full min-w-0 rounded-md border px-2 text-xs"
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t("traceAssistant.journal.search")}
          aria-label={t("traceAssistant.journal.search")}
        />
      )}
      {failed && (
        <p role="alert" className="text-xs text-destructive">
          {t("traceAssistant.saved.failed")}
        </p>
      )}
      {!filtered.length && (
        <p className="py-12 text-center text-sm text-muted-foreground">
          {t(
            items.length
              ? "traceAssistant.journal.noMatch"
              : "traceAssistant.saved.empty"
          )}
        </p>
      )}
      <div className="divide-y">
        {filtered.map((item) => (
          <details
            key={item.uuid}
            className="group text-sm [overflow-wrap:anywhere]"
            data-testid="saved-run"
          >
            <summary className="flex cursor-pointer list-none items-start gap-2 py-3 [&::-webkit-details-marker]:hidden">
              <BookmarkCheck className="mt-0.5 size-4 shrink-0 text-chart-1" />
              <div className="min-w-0 flex-1 space-y-1.5">
                <p className="line-clamp-2 leading-snug font-medium group-open:line-clamp-none">
                  {item.question}
                </p>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <span>{t("traceAssistant.scope." + item.scope)}</span>
                  <span>
                    {t(
                      item.mode === "model" && item.state === "insufficient"
                        ? "traceAssistant.tokenSummary.modelInsufficient"
                        : "traceAssistant.journal." + item.state
                    )}
                  </span>
                  <time dateTime={item.created_at}>
                    {new Date(item.created_at).toLocaleString(i18n.language, {
                      dateStyle: "short",
                      timeStyle: "short",
                    })}
                  </time>
                </div>
              </div>
              <ChevronRight className="mt-1 size-4 shrink-0 text-muted-foreground group-open:rotate-90" />
            </summary>
            <div className="space-y-3 pb-4 pl-6">
              <div className="flex flex-wrap gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <span>
                  {t(
                    item.mode === "local"
                      ? "traceAssistant.local"
                      : "traceAssistant.saved.model"
                  )}
                </span>
                <span>
                  {t("traceAssistant." + item.scope, {
                    count: item.total_rows,
                  })}
                </span>
                <span>{formatDurationMs(item.elapsed_ms)}</span>
              </div>
              <p className="rounded-lg bg-muted/50 p-3 leading-relaxed whitespace-pre-wrap">
                {item.answer}
              </p>
              {item.citation_count > 0 && (
                <p className="text-xs text-muted-foreground">
                  {t("traceAssistant.saved.citations", {
                    size: item.citation_count,
                  })}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                {confirm === item.uuid ? (
                  <>
                    <Button
                      variant="destructive"
                      size="xs"
                      disabled={pending}
                      data-testid="confirm-delete-run"
                      onClick={() => void remove(item.uuid)}
                    >
                      {t("traceAssistant.saved.remove")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="xs"
                      disabled={pending}
                      onClick={() => setConfirm(undefined)}
                    >
                      {t("common.cancel")}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => onReuse(item.question)}
                    >
                      {t("traceAssistant.journal.reuse")}
                    </Button>
                    <Button
                      className="ml-auto"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={t("common.delete")}
                      disabled={pending}
                      data-testid="delete-run"
                      onClick={() => setConfirm(item.uuid)}
                    >
                      <Trash2 />
                    </Button>
                  </>
                )}
              </div>
            </div>
          </details>
        ))}
      </div>
    </>
  )
}
