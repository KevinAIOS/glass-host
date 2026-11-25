import {expect, test} from "bun:test"
import {ECHO_RECENT_MS, ECHO_SIMILARITY, ECHO_TAIL_MS, EchoTracker, echoSimilarity} from "./echo-filter"

const clock = () => {
  const state = {now: 1_000_000}
  return {state, tracker: new EchoTracker(() => state.now)}
}

// Hub conversation 2026-10-07 05:55–05:56 (kola Experience): each echo started a new round.
test("the 10-07 echo loop is recognized while the assistant speaks", () => {
  const {state, tracker} = clock()
  tracker.spoke("我先继续盯着，有看到药会直接告诉你是干嘛的。")
  state.now += 1200
  expect(tracker.judge("救主我先继续盯着").echo).toBe(true)
  tracker.ended()
  state.now += 2000
  tracker.spoke("我先继续盯着。")
  state.now += 300
  expect(tracker.judge("我先继续盯着").echo).toBe(true)
  // One character misheard by ASR (接 for 继续's 继) is still the assistant's voice.
  expect(tracker.judge("我先接着盯着").echo).toBe(true)
  tracker.ended()
  tracker.spoke("好，我看一下。")
  expect(tracker.judge("我看一下").echo).toBe(true)
})

test("similarity of the evidence utterances clears the threshold; unrelated speech does not", () => {
  const said = "我先继续盯着，有看到药会直接告诉你是干嘛的。"
  expect(echoSimilarity("救主我先继续盯着", said)).toBeGreaterThanOrEqual(ECHO_SIMILARITY)
  expect(echoSimilarity("这个药是治什么的", said)).toBeLessThan(ECHO_SIMILARITY)
  expect(echoSimilarity("，。", said)).toBe(0)
})

test("a genuine barge-in with different words goes through during playback", () => {
  const {tracker} = clock()
  tracker.spoke("我先继续盯着，有看到药会直接告诉你是干嘛的。")
  for (const text of ["这个药是治什么的", "停一下，帮我拍张照", "明天北京天气怎么样"]) {
    const verdict = tracker.judge(text)
    expect(verdict.inWindow).toBe(true)
    expect(verdict.echo).toBe(false)
  }
})

test("the tail window closes ECHO_TAIL_MS after playback ends", () => {
  const {state, tracker} = clock()
  tracker.spoke("我先继续盯着。")
  state.now += 500
  tracker.ended()
  state.now += ECHO_TAIL_MS
  expect(tracker.judge("我先继续盯着").echo).toBe(true)
  state.now += 1
  const late = tracker.judge("我先继续盯着")
  expect(late.inWindow).toBe(false)
  expect(late.echo).toBe(false)
  // An utterance that began inside the window is still judged when its final arrives later.
  expect(tracker.judge("我先继续盯着", true).echo).toBe(true)
})

test("outside any playback nothing is dropped, even repeated words", () => {
  const {tracker} = clock()
  expect(tracker.judge("我先继续盯着").echo).toBe(false)
  expect(tracker.judge("我先继续盯着").inWindow).toBe(false)
})

test("sentences older than ECHO_RECENT_MS are forgotten; a long answer keeps its sentences while it plays", () => {
  const {state, tracker} = clock()
  tracker.spoke("第一句是关于天气的说明。")
  state.now += ECHO_RECENT_MS + 5000
  tracker.spoke("第二句讲别的。")
  // Still playing: the first sentence is kept even though it was queued long ago.
  expect(tracker.judge("关于天气的说明").echo).toBe(true)
  tracker.ended()
  state.now += ECHO_RECENT_MS + 1
  tracker.spoke("新的回答开始了。")
  expect(tracker.judge("关于天气的说明").echo).toBe(false)
})
