interface JobSchedule {
  minutes: number[]
  hours: number[]
  weekdaysOnly: boolean
  label: string
}

function parseTimeField(field: string, limit: number): number[] {
  if (field === "*") return Array.from({ length: limit }, (_, i) => i)
  const stepped = field.match(/^(\*|\d{1,2})\/(\d{1,2})$/)
  if (stepped) {
    const start = stepped[1] === "*" ? 0 : Number(stepped[1])
    const step = Number(stepped[2])
    // croniter expands steps starting at the last value across the field.
    // Fall back to the saved expression rather than predicting a single time.
    if (start >= limit - 1 || step === 0 || step >= limit) return []
    return Array.from(
      { length: Math.ceil((limit - start) / step) },
      (_, i) => start + i * step
    )
  }
  if (!/^\d{1,2}(,\d{1,2})*$/.test(field)) return []
  const values = field.split(",").map(Number)
  if (values.some((value) => value >= limit)) return []
  return [...new Set(values)].sort((a, b) => a - b)
}

function repeats(values: number[], limit: number, step: number): boolean {
  return (
    values.length === limit / step &&
    values.every((value, i) => value === values[0] + i * step)
  )
}

// Only preview schedules whose complete constraints the list can describe.
export function parseJobSchedule(
  cron: string | null | undefined,
  t: (key: string) => string
): JobSchedule | null {
  const fields = cron?.trim().split(/\s+/)
  if (fields?.length !== 5) return null
  const [minute, hour, day, month, weekday] = fields
  if (day !== "*" || month !== "*" || (weekday !== "*" && weekday !== "1-5"))
    return null

  const minutes = parseTimeField(minute, 60)
  const hours = parseTimeField(hour, 24)
  const weekdaysOnly = weekday === "1-5"
  if (minutes.length === 1 && hours.length === 1) {
    const label = weekdaysOnly
      ? t("diagnose.job.cronLabel.weekdays")
      : t("diagnose.job.cronLabel.daily")
    return { minutes, hours, weekdaysOnly, label }
  }
  if (weekdaysOnly) return null

  const label = recurringLabel(minutes, hours, t)
  return label ? { minutes, hours, weekdaysOnly, label } : null
}

function recurringLabel(
  minutes: number[],
  hours: number[],
  t: (key: string) => string
): string | null {
  if (hours.length === 24) {
    if (minutes.length === 1) return t("diagnose.job.cronLabel.everyHour")
    if (minutes.length === 60) return t("diagnose.job.cronLabel.every1Min")
    if (repeats(minutes, 60, 2)) return t("diagnose.job.cronLabel.every2Min")
    if (repeats(minutes, 60, 3)) return t("diagnose.job.cronLabel.every3Min")
    if (repeats(minutes, 60, 5)) return t("diagnose.job.cronLabel.every5Min")
    return null
  }
  if (minutes.length !== 1) return null
  if (repeats(hours, 24, 3)) return t("diagnose.job.cronLabel.every3Hours")
  if (repeats(hours, 24, 6)) return t("diagnose.job.cronLabel.every6Hours")
  if (repeats(hours, 24, 12)) return t("diagnose.job.cronLabel.every12Hours")
  return null
}

export function getNextScheduledTime(
  { minutes, hours, weekdaysOnly }: JobSchedule,
  now = new Date()
): Date | null {
  // Friday after the scheduled time can be three calendar days from Monday.
  for (let offset = 0; offset <= 3; offset++) {
    const day = new Date(now)
    day.setDate(now.getDate() + offset)
    if (weekdaysOnly && (day.getDay() === 0 || day.getDay() === 6)) continue
    for (const hour of hours) {
      for (const minute of minutes) {
        const candidate = new Date(day)
        candidate.setHours(hour, minute, 0, 0)
        if (candidate >= now) return candidate
      }
    }
  }
  return null
}
