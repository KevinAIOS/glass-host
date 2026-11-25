import {describe, expect, it} from "bun:test"
import {accountView, callNameAcceptable, callNameInitial, cleanCallName, CALL_NAME_MAX, maskAccountPhone} from "./call-name"

describe("称呼", () => {
  it("is kept the way the backend keeps it", () => {
    expect(cleanCallName("  凯文 ")).toBe("凯文")
    expect(cleanCallName("old   chen\n")).toBe("old chen")
    expect(cleanCallName("   ")).toBe("")
  })
  it("保存 only for a name that will be accepted", () => {
    expect(callNameAcceptable("")).toBe(false)
    expect(callNameAcceptable("   ")).toBe(false)
    expect(callNameAcceptable("凯文")).toBe(true)
    expect(callNameAcceptable("字".repeat(CALL_NAME_MAX))).toBe(true)
    expect(callNameAcceptable("字".repeat(CALL_NAME_MAX + 1))).toBe(false)
  })
  it("the avatar shows the first character, nothing when there is no 称呼", () => {
    expect(callNameInitial("凯文")).toBe("凯")
    expect(callNameInitial(" kevin")).toBe("K")
    expect(callNameInitial("😀笑")).toBe("😀")
    expect(callNameInitial(null)).toBeNull()
    expect(callNameInitial("  ")).toBeNull()
  })
  it("shows the phone number masked, whichever way it was stored", () => {
    expect(maskAccountPhone("+8613812345678")).toBe("138 **** 5678")
    expect(maskAccountPhone("13812345678")).toBe("138 **** 5678")
  })
  it("reads the account from /auth/me; an unset 称呼 stays unset", () => {
    expect(accountView({signed_in: false})).toBeNull()
    expect(accountView({signed_in: true, user: {user_id: "u", phone: "+8613812345678"}})).toEqual({callName: null, phone: "+8613812345678"})
    expect(accountView({signed_in: true, user: {user_id: "u", phone: "+8613812345678", call_name: "凯文"}})?.callName).toBe("凯文")
    expect(accountView({signed_in: true, user: {user_id: "u", phone: "+8613812345678", call_name: null}})?.callName).toBeNull()
  })
})
