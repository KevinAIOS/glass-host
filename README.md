# AIOS Glass Host and HAL

Phone Host application and hardware abstraction (HAL) for AIOS glasses.

This repository is published under the Apache License, Version 2.0 (see `LICENSE`).
AIOS-authored work: Copyright 2026 Kevin AIOS（陈子恒）.
It includes software derived from MentraOS, Copyright 2026 Mentra Labs, Inc.,
also under Apache-2.0, from baseline commit `5ae6d6bf777ef7343c4c7d16d6145404d619e2de`.
Mentra and third-party notices are retained; modified MentraOS files are listed
in `MENTRA-CHANGES.md`. See `NOTICE`.

## What is here

- `aios/platform/` — the HAL interface (`PlatformPort`) the Host drives.
- `aios/adapters/{mentra,meta,x3}/` — device adapters implementing `PlatformPort`
  over the published device contract (`glass-contract`). The Meta *adapter
  source* is included; Meta SDK binaries are not (see below).
- `mobile/src/glass-host/` — the phone Host app (React Native / Expo, Android first).
  Entry: `mobile/index.js` → `glass-host-entry` → `src/glass-host/entry.tsx` when
  `EXPO_PUBLIC_AIOS_GLASS_HOST=1`.
- `mobile/modules/*` — native device and runtime modules (BLE drivers, device
  engine, QuickJS mini-app host, Meta adapter module, phone-signal modules).
- `aios/packages/runtime-client/` — the Host side of the already-published
  Host↔runtime contract (`host-runtime-contract`). No runtime URL or token is
  baked in.
- `aios/packages/{glass-contract/src,native-sdk,glass/overrides/ui/data.ts}` —
  copies of already-published pieces at identical bytes, so relative imports
  resolve.

A Host-only `mobile/app.config.ts` and `BUILD-DEBUG.md` describe a **developer
debug** path. They do not make this tree a production-signed or store build.

## Meta glasses

This tree **keeps** our Meta adapter source (`aios/adapters/meta/`,
`mobile/modules/meta-glasses/`, and Host wiring). It does **not** redistribute
the Meta Wearables Device Access Toolkit binaries (`mwdat-core`, `mwdat-camera`).

The default debug recipe excludes `@aios/meta-glasses` from Android autolinking.
The Host loads the native module with `requireOptionalNativeModule("AIOSMetaGlasses")`.
**There is no working opt-in from this tree**: enabling the module still needs
build glue and sources that are not in this repository, and a builder would have
to obtain the Meta SDK under Meta's own terms (`META-SDK-LICENSE`,
`META-SDK-NOTICE`). See `BUILD-DEBUG.md`.

## What is not here

Production signing and store distribution; regional (China) packaging scripts;
cloud services (gateway, accounts, market, memory); telemetry packages;
production credentials; and the Meta DAT SDK binaries.

## License note (acs-meeting)

`mobile/modules/acs-meeting` is published with a module `LICENSE` (Apache-2.0)
and a `package.json` `"license": "Apache-2.0"` field. That field previously
said `MIT`. The change is an **inference** (the sources have no MIT or SPDX
header; the module NOTICE points at Apache-2.0 RealWear-derived code) and
**has not been confirmed with upstream Mentra**. It is disclosed in
`mobile/modules/acs-meeting/NOTICE`. This is not a claim that the licensing
question is settled, and it is not a legal clearance of the repository.

## Known limits (documented, not publication blockers)

- Automated tests in this extract are not all passing. Recorded figures (not
  re-run at publication): per-file bun 1084 pass / 14 fail / 12 errors; Jest
  221/2; contract 149/1; tsc 48 errors. A first combined bun run was 904/111/23
  and remains 非跑通 (not a clean pass).
- No on-device verification. No iOS IPA (the extract work was done on Linux).
- The full upstream `build` of `miniapp` and `engine` still fails on excluded
  cloud packages; the Host path uses `miniapp`'s `build:host` (see
  `BUILD-DEBUG.md`).
- A debug APK can be produced from this tree with the default (Meta-off)
  recipe; it is not a store artifact.

## Checks you can run

    cd mobile && bun install --ignore-scripts --linker hoisted
    bun run --cwd modules/miniapp build:host
    EXPO_PUBLIC_AIOS_GLASS_HOST=1 EXPO_NO_TELEMETRY=1 npx expo export --platform android --no-minify

These are unit tests, a typecheck, and (if run) a Host-mode JavaScript bundle
or debug APK. They are not device, end-to-end, or production-signed
verification. See `BUILD-DEBUG.md` for the native debug path.
