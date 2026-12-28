import { format, parseISO } from "date-fns"

export function formatOperationLogTime(item: {
  time: string
  time_iso?: string | null
}) {
  const timestamp = item.time_iso
  if (!timestamp || !/(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp)) return item.time

  const date = parseISO(timestamp)
  if (Number.isNaN(date.getTime())) return item.time
  return format(date, "yyyy-MM-dd HH:mm:ss 'UTC'xxx")
}
