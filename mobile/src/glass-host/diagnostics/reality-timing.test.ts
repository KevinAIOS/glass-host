import {describe, expect, test} from "bun:test"
import {RealityTiming} from "./reality-timing"
const input = {lease:"lease",session:"client",source:"meta",id:"frame",at:100}
const ack = {timing:{schema:"aios.reality-timing/v1",clock_id:"node1",node_received_ms:5000,hub_clock_id:"hub1",hub_received_ms:4000,frame_id:"frame",source:"meta"}}
const delivery = {schema:"aios.reality-delivery/v0",event_id:"call",experience:"receiver",subscription:{id:"sub",version:1},
  timing:{...ack.timing, node_dispatch_ms:5200,hub_dispatch_ms:4200,source_scope:{lease_id:"lease",client_session:"client"}}}
function fixture() {const t=new RealityTiming(()=>1000);t.input("account",input,150);return t}
describe("Reality universal timing",()=>{
  test("same request roundtrip bounds dispatch without subtracting remote clocks",()=>{
    const t=fixture();t.acknowledged("account",input,ack,250);t.received("account",delivery,"lease",500)
    const r=t.snapshot("account")[0]
    expect(r.inputToReceiptMs).toBe(400);expect(r.nodeProcessingMs).toBe(200)
    expect(r.inputToDispatchMs).toBeCloseTo(300);expect(r.dispatchUncertaintyMs).toBeCloseTo(51.04)
    expect(r.missing).toEqual([])
  })
  test("receipt before report ack is recalculated when ack arrives",()=>{
    const t=fixture();t.received("account",delivery,"lease",500)
    expect(t.snapshot("account")[0].inputToDispatchMs).toBeNull()
    t.acknowledged("account",input,ack,250)
    expect(t.snapshot("account")[0].inputToDispatchMs).toBeCloseTo(300)
  })
  test("node restart, wrong client, lease or source cannot cross clocks",()=>{
    for(const patch of [{hub_clock_id:"hub2"},{source:"x3"},{source_scope:{lease_id:"old",client_session:"client"}},
      {source_scope:{lease_id:"lease",client_session:"old"}}]) {
      const t=fixture();t.acknowledged("account",input,ack,250)
      t.received("account",{...delivery,timing:{...delivery.timing,...patch}},"lease",500)
      expect(t.snapshot("account")[0].inputToDispatchMs).toBeNull()
    }
  })
  test("duplicates and supplements keep first receipt",()=>{
    const t=fixture();t.acknowledged("account",input,ack,250)
    t.received("account",delivery,"lease",500);t.received("account",delivery,"lease",900)
    t.received("account",{...delivery,phase:"supplement",event_id:"other"},"lease",900)
    expect(t.snapshot("account")).toHaveLength(1);expect(t.snapshot("account")[0].inputToReceiptMs).toBe(400)
  })
  test("old server metadata stays missing rather than claiming a zero",()=>{
    const t=fixture();t.received("account",{...delivery,timing:undefined},"lease",500)
    expect(t.snapshot("account")[0].inputToReceiptMs).toBeNull()
  })
  test("account change and frame eviction cannot resurrect another input",()=>{
    const t=fixture();t.received("account",delivery,"lease",500)
    expect(t.snapshot("other")).toEqual([]);expect(t.snapshot("account")).toEqual([])
    t.acknowledged("account",input,ack,250)
    t.received("account",delivery,"lease",500)
    expect(t.snapshot("account")[0].inputToReceiptMs).toBeNull()
  })
  test("bounded metadata only: no JPEG, prompts, credentials in snapshots",()=>{
    const t=fixture()
    for(let i=0;i<150;i++)t.received("account",{...delivery,event_id:`call${i}`,context:{jpeg:"secret"},prompt:"secret"},"lease",500)
    expect(t.snapshot("account")).toHaveLength(100)
    expect(JSON.stringify(t.snapshot("account"))).not.toContain("secret")
  })
  test("failed input is retained without pretending a call happened",()=>{
    const t=fixture();t.failed("account",input)
    expect(t.snapshot("account")[0].status).toBe("failed")
    expect(t.snapshot("account")[0].inputToReceiptMs).toBeNull()
  })
  test("inconsistent causal timing refuses dispatch estimate",()=>{
    const t=fixture();t.acknowledged("account",input,ack,250);t.received("account",delivery,"lease",200)
    expect(t.snapshot("account")[0].inputToDispatchMs).toBeNull()
  })
})

test("dispatch notification is not phone Experience receipt, later call keeps dispatch evidence",()=>{
  const t=fixture();t.acknowledged("account",input,ack,250)
  t.received("account",delivery,"lease",400,true)
  const first=t.snapshot("account")[0]
  expect(first.status).toBe("dispatched");expect(first.inputToReceiptMs).toBeNull()
  t.received("account",delivery,"lease",700)
  const last=t.snapshot("account")[0]
  expect(last.status).toBe("received");expect(last.inputToReceiptMs).toBe(600)
  expect(last.inputToDispatchMs).toBe(first.inputToDispatchMs)
})

test("late acknowledgement and receipt upgrade cannot reuse expired input",()=>{
 let now=1000;const t=new RealityTiming(()=>now)
 t.input("account",input,150);t.received("account",delivery,"lease",500,true)
 now=130000;t.acknowledged("account",input,ack,600)
 t.received("account",delivery,"lease",130001)
 const r=t.snapshot("account")[0]
 expect(r.inputToReceiptMs).toBeNull();expect(r.inputToDispatchMs).toBeNull()
 expect(r.missing).toContain("input_not_correlated_in_this_process")
})


test("explicit segment lifecycle distinguishes wakes and events, legacy metadata stays unknown",()=>{
 const t=fixture()
 t.received("account",{...delivery,wake:true,segment_id:"seg1",segment_event_type:"segment.opened"},"lease",500,true)
 t.received("account",{...delivery,event_id:"inside",wake:false,segment_id:"seg1",segment_event_type:"segment.event"},"lease",600,true)
 t.received("account",{...delivery,event_id:"old"},"lease",700,true)
 t.received("account",{...delivery,event_id:"invalid",wake:"true",segment_id:{secret:"bad"}},"lease",800,true)
 const rows=t.snapshot("account")
 expect(rows.map(r=>r.eventKind)).toEqual(["unknown","unknown","segment_event","wake"])
 expect(rows[2].segmentId).toBe("seg1");expect(rows[3].segmentEventType).toBe("segment.opened")
 expect(JSON.stringify(rows)).not.toContain("secret")
})

test("receipt may supply missing classification without restarting clock; conflicts remain unknown",()=>{
 const t=fixture();t.received("account",delivery,"lease",400,true)
 t.received("account",{...delivery,wake:true,segment_id:"seg1",segment_event_type:"segment.opened"},"lease",500)
 expect(t.snapshot("account")[0].eventKind).toBe("wake")
 expect(t.snapshot("account")[0].inputToReceiptMs).toBe(400)
 t.received("account",{...delivery,wake:false,segment_id:"seg1",segment_event_type:"segment.event"},"lease",600)
 t.received("account",{...delivery,wake:true,segment_id:"seg1"},"lease",700)
 expect(t.snapshot("account")[0].eventKind).toBe("unknown")
 expect(t.snapshot("account")[0].inputToReceiptMs).toBe(400)
})

test("audio timing anchors to the exact chunk end and cannot borrow a video clock",()=>{
 const t=new RealityTiming(()=>1000), sample={...input,inputKind:"audio" as const,audioStartMs:0,audioEndMs:100}
 const timing={...ack.timing,frame_id:undefined,input_kind:"audio",audio_chunk_id:"frame",audio_start_ms:0,audio_end_ms:100,anchor_kind:"observation_window_end"}
 const call={...delivery,wake:true,segment_id:"segment",timing:{...delivery.timing,...timing}}
 t.input("account",sample,150);t.acknowledged("account",sample,{timing},250);t.received("account",call,"lease",500)
 let row=t.snapshot("account")[0];expect(row.inputKind).toBe("audio");expect(row.inputToReceiptMs).toBe(400);expect(row.inputToDispatchMs).toBeCloseTo(300);expect(row.anchorKind).toBe("observation_window_end")
 const v=new RealityTiming(()=>1000);v.input("account",input,150);v.acknowledged("account",input,ack,250);v.received("account",call,"lease",500)
 expect(v.snapshot("account")[0].inputToReceiptMs).toBeNull()
 const bad=new RealityTiming(()=>1000);bad.input("account",sample,150);bad.acknowledged("account",sample,{timing:{...timing,audio_start_ms:1}},250);bad.received("account",call,"lease",500)
 expect(bad.snapshot("account")[0].inputToDispatchMs).toBeNull()
 t.received("account",{...call,event_id:"changed-anchor",timing:{...call.timing,audio_end_ms:101}},"lease",500)
 row=t.snapshot("account")[0];expect(row.inputToReceiptMs).toBeNull();expect(row.missing).toContain("input_not_correlated_in_this_process")
})

function sampledAudio(bounds: Record<string, unknown>) {
 const t=new RealityTiming(()=>1000), sample={...input,inputKind:"audio" as const,audioStartMs:0,audioEndMs:100,...bounds}
 const timing={...ack.timing,frame_id:undefined,input_kind:"audio",audio_chunk_id:"frame",audio_start_ms:0,audio_end_ms:100,anchor_kind:"observation_window_end"}
 t.input("account",sample,150);t.acknowledged("account",sample,{timing},250)
 t.received("account",{...delivery,timing:{...delivery.timing,...timing}},"lease",500)
 return t.snapshot("account")[0]
}
test("sample clock interval contributes to both dispatch and receipt uncertainty",()=>{
 const row=sampledAudio({anchorBasis:"audio_record_sample_position",anchorLowerMs:100,anchorUpperMs:120})
 expect(row.inputToDispatchMs).toBeCloseTo(290);expect(row.dispatchUncertaintyMs).toBeCloseTo(61.04)
 expect(row.inputToReceiptMs).toBe(390);expect(row.receiptUncertaintyMs).toBe(10)
 expect(row.anchorBasis).toBe("audio_record_sample_position");expect(row.missing).toEqual([])
 expect(sampledAudio({}).anchorBasis).toBe("phone_receive_estimate")
})
test("partial, inverted, wrong-basis and excessive sample bounds never display precise timing",()=>{
 for(const bounds of [
  {anchorBasis:"audio_record_sample_position",anchorLowerMs:100},
  {anchorBasis:"audio_record_sample_position",anchorLowerMs:100,anchorUpperMs:99},
  {anchorBasis:"audio_record_sample_position",anchorLowerMs:101,anchorUpperMs:120},
  {anchorBasis:"audio_record_sample_position",anchorLowerMs:100,anchorUpperMs:1200},
  {anchorLowerMs:100,anchorUpperMs:120},
 ]) {
  const row=sampledAudio(bounds);expect(row.inputToDispatchMs).toBeNull();expect(row.inputToReceiptMs).toBeNull()
  expect(row.missing).toContain("audio_anchor_bounds_invalid")
 }
})

test("measured native drift may bound both sides of nominal wire end without hiding its error",()=>{
 const row=sampledAudio({anchorBasis:"audio_record_sample_position",anchorLowerMs:90,anchorUpperMs:120})
 expect(row.inputToDispatchMs).toBeCloseTo(295);expect(row.dispatchUncertaintyMs).toBeCloseTo(66.04)
 expect(row.inputToReceiptMs).toBe(395);expect(row.receiptUncertaintyMs).toBe(15)
 expect(row.audioEndMs).toBe(100);expect(row.anchorLowerMs).toBe(90);expect(row.anchorUpperMs).toBe(120)
 expect(row.missing).toEqual([])
})
