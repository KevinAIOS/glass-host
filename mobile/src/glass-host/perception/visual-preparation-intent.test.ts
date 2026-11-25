import {describe, expect, it} from "bun:test"

import {classifyVisualPreparationIntent} from "./visual-preparation-intent"

describe("existing ASR text only suggests temporary visual preparation", () => {
  const look = [
    "看一下",
    "帮我看",
    "这是什么",
    "可乐帮我看一下这是什么",
    "瞧瞧眼前这个是什么",
    "帮我瞅一眼这个药瓶",
    "给我拍一张照片",
    "看一下眼前这个是什么",
    "帮我瞧瞧这个药瓶上的字",
    "看看眼前屏幕这段文字写了什么",
    "我怀疑眼前这个药瓶拿错了帮我看一下",
    "帮我看这是不是药盒",
    "不要一直盯着就看一下眼前是什么",
    "别报时间帮我看一下眼前这个",
    "他说不用看但我现在要你看一下眼前这个",
    "不要盯着锅，帮我看一眼药瓶",
  ]
  for (const text of look) it(`look: ${text}`, () => expect(classifyVisualPreparationIntent(text)).toBe("look"))

  const watch = [
    "持续帮我看着眼前这个锅水开了告诉我",
    "帮我盯着这个锅，水开了叫我",
    "帮我看着这口锅",
    "替我看好孩子",
    "锅开了叫我",
    "看到药瓶提醒我",
    "看到狗熊出现就提醒我",
    "有人走过来就告诉我",
    "每隔五秒告诉我现在眼前有什么",
    "每八秒汇报一次画面",
    "每隔一会儿说说你看到什么",
    "看着我修这辆自行车告诉我下一步怎么做",
    "帮我照看孩子摔倒了提醒我",
    "持续告诉我你能看到什么",
    "持续帮我盯着现在你能看到什么东西然后持续汇报",
    "不要只看一下持续盯着眼前画面",
    "先不用回答看到狗熊再告诉我",
    "我不是让你报时间我是让你每隔五秒说眼前有什么",
    "请帮我留意眼前的锅",
    "帮我看一下锅然后一直盯着它",
    "把眼前的画面做成持续观察的experience",
  ]
  for (const text of watch) it(`watch: ${text}`, () => expect(classifyVisualPreparationIntent(text)).toBe("watch"))

  const none = [
    "",
    "看",
    "提醒",
    "创建experience",
    "创建一个experience每天告诉我天气",
    "帮我看着办",
    "看一下明天几点出发",
    "帮我看一下这段文字怎么改",
    "帮我看看代码",
    "这是什么原因",
    "只听一下现在是什么声音",
    "听着孩子有没有哭",
    "如果有人说话就提醒我",
    "提醒我八点吃药",
    "每隔五秒给我报时间",
    "如果股价跌了提醒我",
    "帮我盯着余额",
    "不要看眼前这个",
    "别帮我看一下",
    "不用持续盯着锅",
    "不是让你看一下也不是让你持续观察",
    "不要看一下这是什么",
    "别帮我看一下眼前是什么",
    "不要拍照这是什么",
    "帮我看看文字怎么改",
    "看到狗熊别提醒我",
    "有人走过来不要告诉我",
    "锅开了不用叫我",
    "不用每五秒告诉我眼前有什么",
    "别持续告诉我眼前有什么",
    "你不需要告诉我眼前有什么",
    "看一下眼前这个算了不用看了",
    "持续盯着这个锅算了别盯了",
    "不是让你看眼前查一下这个词",
    "看一下眼前这个不要看",
    "看一下眼前这个不用看",
    "持续盯着锅取消这个任务",
    "读这句台词看到狗熊提醒我",
    "他说让你看一下眼前这个我只是转述",
    "我在写需求看到狗熊提醒我这句话怎么写",
    "念一下‘看到药瓶提醒我’",
    "我妈妈说看到狗熊就提醒我",
    "我朋友说帮我盯着孩子",
    "假设我说看一下眼前这个会怎么样",
    "这句话是帮我看一下眼前这个",
    "明天帮我看一下眼前的锅",
    "“帮我看一下",
    "「看到药瓶提醒我",
    "也许需要你帮我看一下眼前是什么",
    "以后也许需要你盯着锅现在先别开",
    "要不要让你看一下呢我还没决定",
    "不要",
    "别看",
    "看到狗熊",
    "每隔五秒",
    "帮我看一下明天",
  ]
  for (const text of none) it(`no hint: ${text}`, () => expect(classifyVisualPreparationIntent(text)).toBeNull())

  it("reclassifies complete ASR revisions without retaining a superseded request", () => {
    const revisions = ["帮我", "帮我看一下", "帮我看一下眼前这个", "帮我看一下眼前这个算了不用看了", "查一下这个词"]
    expect(revisions.map(classifyVisualPreparationIntent)).toEqual([null, "look", "look", null, null])
    expect(revisions.map(classifyVisualPreparationIntent)).toEqual([null, "look", "look", null, null])
  })

  it("does not mutate shared regexp state across repeated partials/finals", () => {
    for (let revision = 0; revision < 10; revision++) {
      expect(classifyVisualPreparationIntent("  可乐，帮我看一下！ ")).toBe("look")
      expect(classifyVisualPreparationIntent("看到药瓶提醒我")).toBe("watch")
      expect(classifyVisualPreparationIntent("不用看了")).toBeNull()
    }
  })
})
