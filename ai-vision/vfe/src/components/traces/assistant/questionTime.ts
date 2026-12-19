import { getDateTimeLocalInputOptions } from "../../../agents/traces/sofaTraceTime.ts"
import { protectIds } from "./questionParts.ts"

export type Bounds = { from: string; to: string }
export type Proposal = {
  question: string
  options: Bounds[]
  kind: "rolling" | "year" | "calendar"
}
const months = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
]
const monthName =
  /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may(?!\s+(?:i|you|we)\b)|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b\.?(?:\s+(\d{4})\b)?/gi
const numberedMonth =
  /(?:(\d{4})\s*年\s*)?(\d{1,2}|[一二三四五六七八九十]{1,3})\s*月份?/g
const relativeMonth =
  /上个?月|本月|这个月|先月|今月|\b(?:last|previous|this) month\b/gi
const day = /昨天|昨日|今天|今日|\b(?:yesterday|today)\b/gi
const week = /上周|本周|这周|先週|今週|\b(?:last|previous|this) week\b/gi
const rolling =
  /(?:过去|最近|近|直近|過去|\b(?:past|last)\s+)\s*(\d+|[一二两三四五六七八九十]+)\s*(分钟|分|小时|時間|天|日|周|週|(?:minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w)\b)/gi

const rangePrefixes = new Set([
  "",
  "那",
  "那么",
  "换成",
  "换到",
  "切换到",
  "改成",
  "改为",
  "and",
  "what about",
  "how about",
  "switch to",
  "では",
  "じゃあ",
])
const rangeSuffixes = new Set(["", "呢", "的", "は", "の", "はどうですか"])
function rangeOnly(before: string, after: string) {
  const prefix = before
    .toLowerCase()
    .replace(/[、，,]$/, "")
    .trim()
  const suffix = after.replace(/[?？。!！.]+$/, "").trim()
  return rangePrefixes.has(prefix) && rangeSuffixes.has(suffix)
}

function quantity(text: string) {
  if (/^\d+$/.test(text)) return Number(text)
  const digit = (s: string) =>
    "零一二三四五六七八九".indexOf(s.replace("两", "二"))
  const [tens, ones, ...rest] = text.split("十")
  if (rest.length) return NaN
  return ones === undefined
    ? digit(tens)
    : (tens ? digit(tens) : 1) * 10 + (ones ? digit(ones) : 0)
}

// Calendar arithmetic takes place on wall-clock dates. Resolve each boundary
// separately so spring/fall offsets can differ.
export function questionTime(
  raw: string,
  range: Bounds,
  now = Date.now(),
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
): Proposal | null {
  const text = protectIds(raw)
  const matches = [
    monthName,
    numberedMonth,
    relativeMonth,
    day,
    week,
    rolling,
  ].flatMap((pattern) =>
    Array.from(text.matchAll(pattern), (m) => ({ pattern, m }))
  )
  if (!matches.length) return null
  const invalid: Proposal = { options: [], question: raw, kind: "calendar" }
  if (matches.length !== 1) return invalid
  const { pattern, m } = matches[0]
  const rest = text.slice(m.index + m[0].length)
  if (
    (pattern === monthName || pattern === numberedMonth) &&
    /^\s*\d/.test(rest)
  )
    return invalid
  const before = raw.slice(0, m.index).trim()
  const after = raw.slice(m.index + m[0].length).trim()
  // Only discard conversational framing when nothing else qualifies the date.
  // Keep explicit metrics and model IDs intact for the destination parser.
  const question = rangeOnly(before, after)
    ? ""
    : [before, after].join(" ").trim()
  if (pattern === rolling) {
    const n = quantity(m[1])
    const unit = m[2]
    const duration =
      n *
      60000 *
      (/^(分钟|分|m)/i.test(unit)
        ? 1
        : /^(小时|時間|h)/i.test(unit)
          ? 60
          : /^(天|日|d)/i.test(unit)
            ? 1440
            : 10080)
    const end = Number(range.to) || Date.parse(range.to)
    if (
      !(duration > 0) ||
      !Number.isFinite(new Date(now - duration).getTime()) ||
      !Number.isFinite(new Date(end - duration).getTime())
    )
      return invalid
    const options = [now, ...(Math.abs(now - end) > 60000 ? [end] : [])].map(
      (to) => ({
        from: new Date(to - duration).toISOString(),
        to: new Date(to).toISOString(),
      })
    )
    return { question, options, kind: "rolling" }
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    timeZone,
  }).formatToParts(now)
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value)
  const year = get("year"),
    month = get("month") - 1,
    today = get("day")
  const last = /上|昨|先|previous|last|yesterday/i.test(m[0])
  function boundary(date: Date) {
    const options = getDateTimeLocalInputOptions(
      date.toISOString().slice(0, 10) + "T00:00",
      { timeZone }
    )
    return options.length === 1 ? options[0].value : null
  }
  function calendar(y: number, mo: number, d: number, count: number) {
    const from = boundary(new Date(Date.UTC(y, mo, d)))
    const to = boundary(
      new Date(count ? Date.UTC(y, mo, d + count) : Date.UTC(y, mo + 1, 1))
    )
    return from && to ? [{ from, to }] : []
  }
  if (pattern === day || pattern === week) {
    const monday = (new Date(Date.UTC(year, month, today)).getUTCDay() + 6) % 7
    const count = pattern === day ? 1 : 7
    return {
      question,
      kind: "calendar",
      options: calendar(
        year,
        month,
        today - (pattern === week ? monday : 0) - (last ? count : 0),
        count
      ),
    }
  }
  if (pattern === relativeMonth)
    return {
      question,
      kind: "calendar",
      options: calendar(year, month - (last ? 1 : 0), 1, 0),
    }
  const target =
    pattern === monthName
      ? months.indexOf(m[1].slice(0, 3).toLowerCase())
      : quantity(m[2]) - 1
  const explicit = pattern === monthName ? m[2] : m[1]
  if (!(target >= 0 && target < 12) || (explicit && Number(explicit) < 1000))
    return invalid
  const years = explicit
    ? [Number(explicit)]
    : target > month
      ? [year - 1, year]
      : [year]
  return {
    question,
    kind: years.length > 1 ? "year" : "calendar",
    options: years.flatMap((y) => calendar(y, target, 1, 0)),
  }
}
