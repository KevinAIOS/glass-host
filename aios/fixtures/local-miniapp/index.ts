import {registerMiniapp} from "../../../mobile/modules/miniapp/src/background/index"
import type {Rpc} from "../../../mobile/modules/miniapp/src/modules/ui"

registerMiniapp<{counter: Rpc<null, {launches: number; localIdentity: boolean}>}>(
  (session) => {
    session.ui.handle("counter", async () => ({
      launches: Number((await session.storage.get("launches")) ?? "0"),
      localIdentity: session.userId.startsWith("aios-local-"),
    }))
    session.on("ready", () => {
      void (async () => {
        const previous = Number((await session.storage.get("launches")) ?? "0")
        await session.storage.set("launches", String(previous + 1))
        const restored = await session.storage.get("launches")
        if (restored !== String(previous + 1)) throw new Error("Storage round-trip failed")
        console.log(
          "AIOS_MINIAPP_FIXTURE " +
            JSON.stringify({launches: Number(restored), localIdentity: session.userId.startsWith("aios-local-")}),
        )
      })().catch(console.error)
    })
  },
  {packageName: "local.aios.platform.fixture"},
)
