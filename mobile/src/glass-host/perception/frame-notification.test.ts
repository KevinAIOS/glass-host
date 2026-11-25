import {expect,test} from "bun:test"
import {FrameNotificationGate} from "./frame-notification"
test("notification gates old device, session, duplicate and pre-boundary events without remapping capture time",()=>{
 const gate=new FrameNotificationGate();gate.reset(100)
 const e={deviceId:"meta",generation:2,sequence:1,emittedAtMs:101}
 expect(gate.accept(e,"x3")).toBeNull()
 expect(gate.accept({...e,emittedAtMs:99},"meta")).toBeNull()
 expect(gate.accept(e,"meta")).toBe("meta:2:1")
 expect(gate.accept(e,"meta")).toBeNull()
 expect(gate.accept({...e,generation:1,sequence:99},"meta")).toBeNull()
 expect(gate.accept({...e,generation:3},"meta")).toBe("meta:3:1")
 expect(gate.accept({...e,generation:2,sequence:100},"meta")).toBeNull()
 gate.reset(200);expect(gate.accept(e,"meta")).toBeNull()
})
