# Generic non-regional debug build recipe (internal draft)

This is a **developer debug** path for the HAL/Host extract. It is **not**
the excluded China packaging path (`aios/build-china-host.sh`,
`aios/locks/china/**`, `aios/toolchain.json`), and it is **not** a
production-signed or store build (EAS production profiles, Fastlane,
Doppler, keystores, TestFlight, Play).

Every step below uses only files in this tree plus official public
downloads (npm via bun, Maven Central / Google Maven, GitHub releases of
upstream packages, Google's Android SDK). No AIOS packaging script outside
this tree is needed (phase C, 2026-11-25). Proxies: only the standard
`HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` variables.

## 0. Toolchain

JDK 17; Android SDK with platforms 36 (and 33 for `lc3Lib`), build-tools
36.0.0, CMake 3.22.1, **NDK 27.1.12297006** (the only NDK needed: the Host
root and `lc3Lib` both use it); bun ≥ 1.4; Node ≥ 20; git. Official versions used to validate this recipe: Temurin JDK 17, Android
NDK 27.1.12297006, CMake 3.22.1, build-tools 36.0.0, Gradle 9.0.0. In-tree
pins include QuickJS `aios/native/quickjs/upstream.json` and the Sherpa-ONNX
1.13.2 sha256 in `modules/bluetooth-sdk/android/build.gradle`.

## 1. JavaScript side

From `mobile/`:

    export EXPO_PUBLIC_AIOS_GLASS_HOST=1 EXPO_NO_TELEMETRY=1 CI=1
    bun install --ignore-scripts --linker hoisted
    (cd modules/bluetooth-sdk && bun run build && bun run build:plugin)
    (cd modules/crust && bun run build)
    (cd modules/acs-meeting && bun run build)
    (cd modules/miniapp && bun run build:host)    # must exit 0

`build:host` is a real full-package `tsc` compile of `@mentra/miniapp`
(`tsconfig.host.json`). It maps `@mentra/cloud-protocol/languages` to the
one cloud-v2 file that ships in this tree
(`cloud-v2/packages/protocol/src/languages.ts`), exactly as
`mobile/tsconfig.json` and `metro.config.js` do. It fails on any type error
and writes `dist/`, which the package `exports` (incl. `./hardware`) point at.
The upstream `bun run build` of miniapp still fails (2 errors: it cannot see
that file) and is **not** part of this recipe.

`@mentra/engine` needs **no** build for the Host: Metro resolves it through
its `react-native` export condition to `src/`. Its standalone
`expo-module build` fails (37 errors) because engine sources import types
from excluded `@mentra/cloud-client` / `@mentra/cloud-protocol` /
`@mentra/cloud-runtime`. In Host mode Metro
substitutes the cloud-bound engine services with Host modules and throws on
any value import of `@mentra/cloud-client` / `cloud-runtime`.

Optional check / JS-only export:

    npx expo config --type public        # name AIOS, id local.aios.glass
    npx expo export --platform android --output-dir ../export-android --no-minify

## 2. Native prerequisites (in-tree scripts)

    # Skia prebuilts (skipped postinstall). Checksums come from Skia's package.json.
    python3 ../aios/native/skia/install-prebuilts.py \
      --package node_modules/@shopify/react-native-skia --abi all

    # Patched quickjs-kt AAR required by modules/crust (Gradle exclusiveContent).
    python3 ../aios/native/quickjs/build-aar.py \
      --ndk "$ANDROID_HOME/ndk/27.1.12297006" \
      --cmake "$ANDROID_HOME/cmake/3.22.1/bin/cmake"

Both write receipts (URLs, sha256 of archives / AARs / native libraries).
`build-aar.py` refuses an upstream AAR whose sha256 is not
`3484b8ce70e082c4e959cc91502ba858fefc603f071606bf915c7d15dcceea43`
(`aios/native/quickjs/upstream.json`) and checks that `classes.jar` is
unchanged. Sherpa-ONNX 1.13.2 is downloaded by
`modules/bluetooth-sdk/android/build.gradle` itself and rejected unless its
sha256 is `aa5505c0…d245` (the value in upstream's official `checksum.txt`).

**Meta provider: off by default.** `mobile/package.json` excludes
`@aios/meta-glasses` from Android autolinking. The Host loads it with
`requireOptionalNativeModule("AIOSMetaGlasses")`; without it the Host
reports "This Host build has no Meta adapter". **There is no working opt-in
from this tree.** Removing the exclude makes Gradle configure
`modules/meta-glasses/android`, which needs (a) `aios/prepare-media-transport.py`
and the `local.aios.vendor:rtmpdroid` repack it writes — not in this tree;
(b) project `:aios-media-transport` (`aios/native/media-transport`), which
compiles `asg_client/StreamPackLite` sources — `asg_client` is out of scope;
(c) `com.meta.wearable:mwdat-core` / `mwdat-camera` 1.0.0 under Meta's
Wearables Developer Terms (`modules/meta-glasses/META-SDK-LICENSE`,
`META-SDK-NOTICE`) and, for release, Meta-issued application id / client
token. (a)/(b) are a source-scope gap; (c) is the builder's own licence
acceptance. Nothing of Meta's is vendored here.

## 3. Debug APK

    npx expo prebuild --platform android --no-install
    (cd android && ./gradlew assembleDebug)
    # optional: -PreactNativeArchitectures=arm64-v8a   (single ABI = restricted variant)

The output is a debug APK signed only with the public Android template debug
key (`CN=Android Debug`), for local install. Do not point Gradle at a
production keystore, a China lock manifest, `eas.json`, Doppler, or Fastlane.

Memory note (validation box, 15 GB RAM, not a recipe default): the default
Gradle settings were OOM-killed during the parallel C++ builds; adding
`-Dorg.gradle.jvmargs=-Xmx4g -Dorg.gradle.workers.max=2
-Pkotlin.compiler.execution.strategy=in-process` worked.

## 4. iOS debug (not run: needs macOS + Xcode)

Requires macOS, Xcode, and CocoaPods. Same Host env vars, then
`npx expo prebuild --platform ios --clean` and an Xcode debug run.
No Apple team id is set (`withAiosIdentity()` clears it). The Skia and
QuickJS scripts above are Android-only.

## 5. What this does not prove

- Not device or end-to-end verification.
- Not a store or production-signed artifact.
- `runtime-client` talks to a runtime endpoint the user supplies; none
  is baked in. Cloud accounts, market, and memory stay out of this extract.
- The full upstream `build` scripts of miniapp and engine still fail on the
  excluded cloud packages (this extract does not include those packages).
- Not legal clearance of licenses or trademarks.
