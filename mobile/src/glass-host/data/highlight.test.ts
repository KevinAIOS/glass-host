import {describe, expect, it} from "bun:test"
import {highlightSegments} from "./highlight"

describe("搜索高亮", () => {
  it("marks every hit, case-insensitively, and keeps the rest", () => {
    expect(highlightSegments("深度学习 Notes，notes 第二次", "notes")).toEqual([
      {text: "深度学习 ", hit: false},
      {text: "Notes", hit: true},
      {text: "，", hit: false},
      {text: "notes", hit: true},
      {text: " 第二次", hit: false},
    ])
  })
  it("marks each word of a multi-word query and merges overlaps", () => {
    const parts = highlightSegments("这瓶洗发水便宜 12 元", "洗发水 12")
    expect(parts.filter((p) => p.hit).map((p) => p.text)).toEqual(["洗发水", "12"])
    expect(parts.map((p) => p.text).join("")).toBe("这瓶洗发水便宜 12 元")
    expect(highlightSegments("aaa", "aa a").filter((p) => p.hit).map((p) => p.text).join("")).toBe("aaa")
  })
  it("is whole text when nothing matches, and empty for empty text", () => {
    expect(highlightSegments("没有命中", "xyz")).toEqual([{text: "没有命中", hit: false}])
    expect(highlightSegments("", "xyz")).toEqual([])
    expect(highlightSegments("文字", "   ")).toEqual([{text: "文字", hit: false}])
  })
})
