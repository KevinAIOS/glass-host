/** 安装测试版: parsing the link or code, the deep link and the Chinese errors (HTTP: install-link-http.test.ts). */
import {ApiError} from "../data/api"
import {FakePhoneApi} from "../data/fake"
import {
  EXPIRED_OR_USED,
  InstallLinkError,
  channelLabel,
  describeRedeemError,
  errorCodeOf,
  initialPhase,
  inputProblem,
  installDeepLinkToken,
  installErrorMessage,
  parseInstallInput,
  tokenHint,
} from "../data/install-link"
import {hubNavigate, initialHubNav} from "../screens/routes"

// secrets.token_urlsafe(18): 24 URL-safe characters.
const TOKEN = "aB3_x-9QwErTyUiOpAsDfGhJ"

describe("安装测试版: what the user pasted or scanned", () => {
  it("takes the full link, the bare code, or text around the link", () => {
    expect(parseInstallInput(`aios://install/${TOKEN}`)).toEqual({kind: "token", token: TOKEN})
    expect(parseInstallInput(`  ${TOKEN}\n`)).toEqual({kind: "token", token: TOKEN})
    expect(parseInstallInput(`链接：aios://install/${TOKEN} 10 分钟内有效`)).toEqual({kind: "token", token: TOKEN})
    expect(parseInstallInput(`安装码：${TOKEN}`)).toEqual({kind: "token", token: TOKEN})
  })
  it("tells the short 安装码 from Console apart from a usable code", () => {
    expect(parseInstallInput("AB3_-X-9Q")).toEqual({kind: "hint"})
    expect(parseInstallInput("ABCD-EFGH")).toEqual({kind: "hint"})
    expect(inputProblem({kind: "hint"})).toContain("完整链接")
  })
  it("refuses empty input, other schemes and junk", () => {
    expect(parseInstallInput("   ")).toEqual({kind: "empty"})
    expect(parseInstallInput(undefined)).toEqual({kind: "empty"})
    expect(parseInstallInput(`aios://sideload/${"a".repeat(64)}`)).toEqual({kind: "invalid"})
    expect(parseInstallInput("aios://install/short")).toEqual({kind: "invalid"})
    expect(parseInstallInput("https://example.com/whatever")).toEqual({kind: "invalid"})
    expect(parseInstallInput("你好")).toEqual({kind: "invalid"})
    expect(inputProblem({kind: "invalid"})).toContain("aios://install/")
    expect(inputProblem({kind: "token", token: TOKEN})).toBeUndefined()
  })
  it("shows the same hint Console prints", () => {
    expect(tokenHint(TOKEN)).toBe("AB3_-X-9Q")
    expect(channelLabel("cohort")).toBe("测试批次")
    expect(channelLabel("self")).toBe("只给自己")
  })
})

describe("安装测试版: deep link", () => {
  it("accepts only aios://install/<code>", () => {
    expect(installDeepLinkToken(`aios://install/${TOKEN}`)).toBe(TOKEN)
    expect(installDeepLinkToken(`aios://install/${TOKEN}/`)).toBe(TOKEN)
    expect(installDeepLinkToken(`aios://install/${TOKEN}?x=1`)).toBeNull()
    expect(installDeepLinkToken(`aios://install/${TOKEN}/../a`)).toBeNull()
    expect(installDeepLinkToken(`aios://sideload/${"a".repeat(64)}`)).toBeNull()
    expect(installDeepLinkToken("aios://install/abc")).toBeNull()
    expect(installDeepLinkToken(null)).toBeNull()
  })
  it("opens the page on 确认 when it carries a code, on the input otherwise", () => {
    let s = initialHubNav()
    s = hubNavigate(s, {type: "push", route: {name: "install-link", token: TOKEN}})
    expect(s.stacks.experiences.at(-1)).toEqual({name: "install-link", token: TOKEN})
    expect(initialPhase(TOKEN)).toEqual({kind: "confirm", token: TOKEN})
    expect(initialPhase()).toEqual({kind: "input"})
    expect(initialPhase("bad")).toEqual({kind: "input"})
  })
})

describe("安装测试版: errors in plain Chinese", () => {
  it("maps the known codes", () => {
    expect(installErrorMessage("INSTALL_LINK_EXPIRED")).toBe(EXPIRED_OR_USED)
    expect(installErrorMessage("INSTALL_LINK_USED")).toBe("链接已过期或已被使用，回 Console 再生成一个")
    expect(installErrorMessage("RELEASE_SNAPSHOT_MISSING")).toBe("这一版的安装包有问题，开发者需要重新发布")
    expect(installErrorMessage("CHANNEL_EMPTY")).toContain("还没有发过版本")
    expect(installErrorMessage("DISTRIBUTION_STOPPED")).toContain("停止分发")
    expect(installErrorMessage("CHANNEL_SELF_ONLY")).toContain("发布它的账号")
    expect(installErrorMessage("NOT_IN_COHORT")).toContain("测试批次")
  })
  it("never shows a server message or a stack for unknown failures", () => {
    expect(installErrorMessage("HTTP_500", 500)).toBe("没装上（500），稍后再试")
    expect(installErrorMessage("HTTP_401", 401)).toContain("登录")
    expect(describeRedeemError(new Error("Traceback (most recent call last): …"))).toEqual({
      message: "没装上，稍后再试",
      retry: true,
    })
    expect(describeRedeemError(new ApiError("连不上网", "offline"))).toEqual({
      message: "连不上后端，检查网络后再试",
      retry: true,
    })
  })
  it("offers 再试一次 only when the link is still good", () => {
    expect(describeRedeemError(new InstallLinkError("INSTALL_LINK_USED", 409)).retry).toBe(false)
    expect(describeRedeemError(new InstallLinkError("RELEASE_SNAPSHOT_MISSING", 409)).retry).toBe(false)
    expect(describeRedeemError(new InstallLinkError("INSTALL_RECORD_FAILED", 409)).retry).toBe(true)
  })
  it("reads FastAPI's detail.code and nothing else", () => {
    expect(errorCodeOf({detail: {code: "INSTALL_LINK_EXPIRED", message: "安装码过期了"}})).toBe("INSTALL_LINK_EXPIRED")
    expect(errorCodeOf({detail: [{loc: ["body"], msg: "field required"}]})).toBeUndefined()
    expect(errorCodeOf({detail: {code: "<script>"}})).toBeUndefined()
    expect(errorCodeOf(null)).toBeUndefined()
  })
})

describe("安装测试版: fake backend", () => {
  it("installs one and walks the error codes", async () => {
    const api = new FakePhoneApi()
    const ok = await api.redeemInstallLink(TOKEN)
    expect(ok.installed.channel).toBe("cohort")
    expect((await api.experience(ok.installed.slug)).slug).toBe(ok.installed.slug)
    const used = await api.redeemInstallLink(`used-${TOKEN}`).catch((e) => e)
    expect(used.code).toBe("INSTALL_LINK_USED")
    const snapshot = await api.redeemInstallLink(`snapshot-${TOKEN}`).catch((e) => e)
    expect(snapshot.message).toBe("这一版的安装包有问题，开发者需要重新发布")
  })
})
