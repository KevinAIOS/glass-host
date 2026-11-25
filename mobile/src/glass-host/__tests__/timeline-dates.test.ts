import {describe, expect, it} from "bun:test"
import {spawnSync} from "node:child_process"
import * as format from "../data/format"

type TimelineItem = {at: number; title: string; text?: string; cites?: string[]}
type TimelineRow = {item: TimelineItem; index: number; day?: string}
// Namespace import also permits running these acceptance cases before the new helpers exist.
const display = format as unknown as {
  timelineRows: (items: TimelineItem[]) => TimelineRow[]
  timelineSpan: (items: TimelineItem[]) => string
}

const formatUrl = new URL("../data/format.ts", import.meta.url).href
function inTimezone<T>(timezone: string, body: string): T {
  const source = `import * as format from ${JSON.stringify(formatUrl)};
const result = (() => {${body}})();
process.stdout.write(JSON.stringify(result));`
  const result = spawnSync(process.execPath, ["-e", source], {
    env: {...process.env, TZ: timezone},
    encoding: "utf8",
  })
  if (result.status !== 0) throw new Error(result.stderr || `Date check exited ${result.status}`)
  return JSON.parse(result.stdout) as T
}

describe("Timeline dates keep the source records intact", () => {
  it("handles no records without inventing a date or span", () => {
    expect(display.timelineRows([])).toEqual([])
    expect(display.timelineSpan([])).toBe("")
  })

  it("groups Shanghai-local days and retains each original item, index and cites", () => {
    const result = inTimezone<{
      days: (string | null)[]
      indexes: number[]
      sourceIdentity: boolean[]
      citesIdentity: boolean[]
      unchanged: boolean
    }>("Asia/Shanghai", `
      const items = [
        {at: Date.parse("2026-10-11T15:59:00Z"), title: "昨天最后一条", cites: ["ent_a"]},
        {at: Date.parse("2026-10-11T16:01:00Z"), title: "今天第一条", text: "原始详情", cites: ["ent_b"]},
        {at: Date.parse("2026-10-12T02:30:00Z"), title: "今天第二条", cites: ["ent_c", "ent_d"]},
      ];
      const before = JSON.stringify(items);
      for (const item of items) {Object.freeze(item.cites); Object.freeze(item);}
      Object.freeze(items);
      const rows = format.timelineRows(items);
      return {
        days: rows.map(row => row.day ?? null),
        indexes: rows.map(row => row.index),
        sourceIdentity: rows.map((row, index) => row.item === items[index]),
        citesIdentity: rows.map((row, index) => row.item.cites === items[index].cites),
        unchanged: before === JSON.stringify(items),
      };
    `)
    expect(result.days).toEqual(["2026年10月11日", "2026年10月12日", null])
    expect(result.indexes).toEqual([0, 1, 2])
    expect(result.sourceIdentity).toEqual([true, true, true])
    expect(result.citesIdentity).toEqual([true, true, true])
    expect(result.unchanged).toBe(true)
  })

  it("preserves supplied order rather than sorting or merging non-adjacent days", () => {
    const result = inTimezone<{days: (string | null)[]; titles: string[]}>("Asia/Shanghai", `
      const items = [
        {at: Date.parse("2026-10-12T10:00:00+08:00"), title: "第一条"},
        {at: Date.parse("2026-10-11T10:00:00+08:00"), title: "第二条"},
        {at: Date.parse("2026-10-12T11:00:00+08:00"), title: "第三条"},
      ];
      const rows = format.timelineRows(items);
      return {days: rows.map(row => row.day ?? null), titles: rows.map(row => row.item.title)};
    `)
    expect(result.days).toEqual(["2026年10月12日", "2026年10月11日", "2026年10月12日"])
    expect(result.titles).toEqual(["第一条", "第二条", "第三条"])
  })

  it("separates month and year boundaries, including the same month/day in different years", () => {
    const result = inTimezone<string[]>("Asia/Shanghai", `
      return format.timelineRows([
        {at: Date.parse("2025-12-31T23:59:00+08:00"), title: "年末"},
        {at: Date.parse("2026-01-01T00:01:00+08:00"), title: "新年"},
        {at: Date.parse("2026-02-01T00:01:00+08:00"), title: "新月"},
        {at: Date.parse("2027-02-01T00:01:00+08:00"), title: "次年同月日"},
      ]).map(row => row.day);
    `)
    expect(result).toEqual(["2025年12月31日", "2026年1月1日", "2026年2月1日", "2027年2月1日"])
  })

  it("keeps the existing time-only span within a local calendar day", () => {
    const result = inTimezone<string>("Asia/Shanghai", `
      return format.timelineSpan([
        {at: Date.parse("2026-10-12T09:05:00+08:00"), title: "早"},
        {at: Date.parse("2026-10-12T18:07:00+08:00"), title: "晚"},
      ]);
    `)
    expect(result).toBe("09:05–18:07")
  })

  it("includes both complete dates in a midnight-crossing span", () => {
    const result = inTimezone<string>("Asia/Shanghai", `
      return format.timelineSpan([
        {at: Date.parse("2026-12-31T15:59:00Z"), title: "年前"},
        {at: Date.parse("2026-12-31T16:01:00Z"), title: "年后"},
      ]);
    `)
    expect(result).toBe("2026年12月31日 23:59–2027年1月1日 00:01")
  })

  it("keeps complete dates when a different middle day is between same-day endpoints", () => {
    const result = inTimezone<string>("Asia/Shanghai", `
      return format.timelineSpan([
        {at: Date.parse("2026-10-12T10:00:00+08:00"), title: "第一条"},
        {at: Date.parse("2026-10-11T10:00:00+08:00"), title: "第二条"},
        {at: Date.parse("2026-10-12T11:00:00+08:00"), title: "第三条"},
      ]);
    `)
    expect(result).toBe("2026年10月12日 10:00–2026年10月12日 11:00")
  })

  it("treats different UTC dates within one local date as one day", () => {
    const result = inTimezone<{days: (string | null)[]; span: string}>("Asia/Shanghai", `
      const items = [
        {at: Date.parse("2026-10-11T16:01:00Z"), title: "凌晨"},
        {at: Date.parse("2026-10-12T15:59:00Z"), title: "夜晚"},
      ];
      return {days: format.timelineRows(items).map(row => row.day ?? null), span: format.timelineSpan(items)};
    `)
    expect(result.days).toEqual(["2026年10月12日", null])
    expect(result.span).toBe("00:01–23:59")
  })
})

describe("relative dates use local calendar boundaries", () => {
  it("keeps current-day timestamps on today and recognizes yesterday across a month boundary", () => {
    const result = inTimezone<string[]>("Asia/Shanghai", `
      const now = Date.parse("2026-11-01T12:00:00+08:00");
      const today = Date.parse("2026-11-01T00:01:00+08:00");
      const yesterday = Date.parse("2026-10-31T23:59:00+08:00");
      return [format.dayLabel(today, now), format.ago(today, now), format.dayLabel(yesterday, now), format.ago(yesterday, now)];
    `)
    expect(result).toEqual(["今天", "11 小时前", "昨天", "昨天"])
  })

  it("keeps yesterday across the year boundary", () => {
    const result = inTimezone<string[]>("Asia/Shanghai", `
      const now = Date.parse("2027-01-01T12:00:00+08:00");
      const at = Date.parse("2026-12-31T12:00:00+08:00");
      return [format.dayLabel(at, now), format.ago(at, now)];
    `)
    expect(result).toEqual(["昨天", "昨天"])
  })

  it("adds the year for older dates outside the current year", () => {
    const result = inTimezone<string[]>("Asia/Shanghai", `
      const now = Date.parse("2027-01-03T12:00:00+08:00");
      const at = Date.parse("2026-12-31T12:00:00+08:00");
      return [format.dayLabel(at, now), format.ago(at, now)];
    `)
    expect(result).toEqual(["2026 年 12 月 31 日", "2026 年 12 月 31 日"])
  })

  it("retains the existing month/day wording for older dates in the same year", () => {
    const result = inTimezone<string[]>("Asia/Shanghai", `
      const now = Date.parse("2026-10-12T12:00:00+08:00");
      const at = Date.parse("2026-10-09T12:00:00+08:00");
      return [format.dayLabel(at, now), format.ago(at, now)];
    `)
    expect(result).toEqual(["10 月 9 日", "10 月 9 日"])
  })

  it("does not include two-days-ago in yesterday after a 23-hour DST day", () => {
    const result = inTimezone<string[]>("America/New_York", `
      const now = Date.parse("2026-03-09T12:00:00-04:00");
      const twoDaysAgo = Date.parse("2026-03-07T23:30:00-05:00");
      return [format.dayLabel(twoDaysAgo, now), format.ago(twoDaysAgo, now)];
    `)
    expect(result).toEqual(["3 月 7 日", "3 月 7 日"])
  })

  it("includes the whole yesterday after a 25-hour DST day", () => {
    const result = inTimezone<string[]>("America/New_York", `
      const now = Date.parse("2026-11-02T12:00:00-05:00");
      const yesterday = Date.parse("2026-11-01T00:30:00-04:00");
      return [format.dayLabel(yesterday, now), format.ago(yesterday, now)];
    `)
    expect(result).toEqual(["昨天", "昨天"])
  })

  it("keeps both repeated fall-back hours within the same calendar day", () => {
    const result = inTimezone<{days: (string | null)[]; span: string}>("America/New_York", `
      const items = [
        {at: Date.parse("2026-11-01T01:30:00-04:00"), title: "第一次01:30"},
        {at: Date.parse("2026-11-01T01:30:00-05:00"), title: "第二次01:30"},
      ];
      return {days: format.timelineRows(items).map(row => row.day ?? null), span: format.timelineSpan(items)};
    `)
    expect(result.days).toEqual(["2026年11月1日", null])
    expect(result.span).toBe("01:30–01:30")
  })
})
