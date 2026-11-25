/**
 * Writes every FakePhoneApi response to $HUB_DUMP_DIR as <Type>__<name>.json so
 * lanes/e-tools/validate_fake.py can check them against the contract's JSON
 * Schemas. Without HUB_DUMP_DIR it only checks the responses are produced.
 */
import fs from "fs"
import path from "path"
import {FakePhoneApi, type Scenario} from "../data/fake"

const NOW = new Date(2026, 8, 21, 15, 20).getTime()
const dir = process.env.HUB_DUMP_DIR
const save = (type: string, name: string, value: unknown) => {
  if (dir) fs.writeFileSync(path.join(dir, `${type}__${name}.json`), JSON.stringify(value, null, 1))
}

it("produces a response for every read route in every scenario", async () => {
  if (dir) fs.mkdirSync(dir, {recursive: true})
  const scenarios: Scenario[] = ["full", "nearby", "no-glasses", "empty", "lite-glasses"]
  for (const scenario of scenarios) {
    const api = new FakePhoneApi({now: () => NOW, scenario})
    save("Home", scenario, await api.home())
    save("MyExperiences", scenario, await api.experiences())
    save("MarketPage", scenario, await api.market())
    for (const category of ["办公", "生活", "无障碍", "学习", "社交"]) save("MarketPage", `${scenario}-${category}`, await api.market({category}))
    save("MarketPage", `${scenario}-q`, await api.market({q: "翻译"}))
    for (const dev of ["dev_aios", "dev_lumenlabs", "dev_wenzhou_lab"]) save("DeveloperPage", `${scenario}-${dev}`, await api.developer(dev))
    save("AssetsPage", scenario, await api.assets())
    const mine = await api.experiences()
    for (const row of [...mine.realtime, ...mine.guardian]) {
      save("ExperienceDetail", `${scenario}-${row.slug}`, await api.experience(row.slug))
      save("PermissionRow[]", `${scenario}-${row.slug}`, await api.permissions(row.slug))
      save("PermissionUsage[]", `${scenario}-${row.slug}`, await api.permissionUsage(row.slug))
      save("Consent[]", `${scenario}-${row.slug}`, await api.consents(row.slug))
    }
  }
  const api = new FakePhoneApi({now: () => NOW})
  save("Story", "fake", await api.story((await api.market()).featured!.story_id))
  for (const item of (await api.assets()).items) save("ReaderView", item.output_id, await api.asset(item.output_id))
  for (const item of await api.inbox()) save("inbox:InboxItem", item.item_id, item)
  save("interrupt:UserSettings", "fake", await api.interruptSettings())
  save("interrupt:HeldOutput[]", "fake", await api.held())
  save("ActionResult", "feedback", await api.feedback({schema_version: "v1alpha", output_ref: "utt_trans01", action: "mute_today", at: NOW}))
  save("interrupt:UserSettings", "after-mute", await api.interruptSettings())
  for (const [name, result] of Object.entries({
    stop: await api.stop("meeting-notes"),
    swap: await api.setEnabled("flight-helper", true),
    revoke: await api.setPermission("meeting-notes", "aios.permission.microphone", "not_allowed"),
    del: await api.deleteAsset("out_rev0001"),
    ok: await api.setEnabled("live-translate", false),
  }))
    save("ActionResult", name, result)
  expect(true).toBe(true)
})
