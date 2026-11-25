#!/usr/bin/env python3
"""Build the patched quickjs-kt Android AAR that modules/crust requires.

Generic, non-regional builder written for this extract (phase C,
2026-11-25). It is not derived from any AIOS packaging script.

Inputs (all in this directory):
  upstream.json         repository, commit, version, classifier, original_aar_sha256
  multi-context.patch   the only source change (quickjs/native/jni/quickjs_jni.c)
  LICENSE.upstream      quickjs-kt (Apache-2.0)
  LICENSE.quickjs       QuickJS (MIT-style)
  LICENSE.c-vector      c-vector (MIT)

Steps:
  1. Obtain the official upstream AAR + POM from Maven Central (or --upstream-aar)
     and refuse anything whose sha256 != upstream.json original_aar_sha256.
  2. Clone the upstream repository at tag v<version>, require HEAD == upstream.json
     commit, `git apply` the patch, init submodules (recorded in the receipt).
  3. For each ABI, configure and build quickjs/native/CMakeLists.txt with the
     Android NDK toolchain, using upstream quickjs-kt's own Android release
     arguments (quickjs/build.gradle.kts: ANDROID_TOOLCHAIN=clang,
     TARGET_PLATFORM=android, LIBRARY_TYPE=shared, CMAKE_BUILD_TYPE=MinSizeRel,
     cflags -fstrict-aliasing -g0 -Os -fomit-frame-pointer -DNDEBUG
     -fvisibility=hidden; minSdk 21 from gradle/libs.versions.toml), plus
     16 KB ELF page alignment (-Wl,-z,max-page-size=16384) for Android 15+.
  4. Repack: every upstream entry is copied unchanged except
     jni/<abi>/libquickjs.so; the three license texts and a build receipt are
     added under META-INF/. classes.jar must stay byte-identical (checked).
  5. Write a Maven layout that crust's Gradle `exclusiveContent` resolves:
     <out>/io/github/dokar3/quickjs-kt-android/<version>/
        quickjs-kt-android-<version>-<classifier>.aar, quickjs-kt-android-<version>.pom
     Default <out> = <repo-root>/aios/.work/quickjs-maven (crust/android/build.gradle).

Usage:
  build-aar.py --ndk $ANDROID_HOME/ndk/<ver> [--cmake PATH] [--repo-root DIR]
               [--work DIR] [--abi all|arm64-v8a,...] [--upstream-aar F --upstream-pom F]
Proxies: standard HTTPS_PROXY / HTTP_PROXY only.
"""
import argparse
import hashlib
import json
import shutil
import subprocess
import sys
import urllib.request
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ABIS = ["arm64-v8a", "armeabi-v7a", "x86", "x86_64"]
MAVEN = "https://repo1.maven.org/maven2/io/github/dokar3/quickjs-kt-android"
ANDROID_MIN_SDK = 21  # upstream quickjs-kt gradle/libs.versions.toml android-minSdk at the pinned commit
CFLAGS = "-fstrict-aliasing -g0 -Os -fomit-frame-pointer -DNDEBUG -fvisibility=hidden"
LICENSES = ["LICENSE.upstream", "LICENSE.quickjs", "LICENSE.c-vector"]


def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for c in iter(lambda: f.read(1 << 20), b""):
            h.update(c)
    return h.hexdigest()


def run(args, cwd=None, log=None):
    args = [str(a) for a in args]
    if log is None:
        return subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True).stdout
    with open(log, "ab") as out:
        out.write(("$ " + " ".join(args) + "\n").encode())
        out.flush()
        subprocess.run(args, cwd=cwd, check=True, stdout=out, stderr=subprocess.STDOUT)


def fetch(url: str, dest: Path):
    if dest.exists():
        return
    part = dest.with_suffix(dest.suffix + ".part")
    last = None
    for _ in range(5):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "quickjs-aar-builder"})
            with urllib.request.urlopen(req, timeout=120) as r, open(part, "wb") as o:
                shutil.copyfileobj(r, o, 1 << 20)
            part.replace(dest)
            return
        except Exception as e:
            last = e
    raise RuntimeError(f"download failed {url}: {last}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ndk", required=True, type=Path)
    ap.add_argument("--cmake", type=Path, default=None, help="cmake binary (default: next to ninja in PATH or SDK cmake)")
    ap.add_argument("--repo-root", type=Path, default=HERE.parent.parent.parent)
    ap.add_argument("--work", type=Path, default=None)
    ap.add_argument("--out", type=Path, default=None)
    ap.add_argument("--abi", default="all")
    ap.add_argument("--upstream-aar", type=Path, default=None)
    ap.add_argument("--upstream-pom", type=Path, default=None)
    a = ap.parse_args()

    info = json.loads((HERE / "upstream.json").read_text())
    ver, cls, want = info["version"], info["classifier"], info["original_aar_sha256"]
    root = a.repo_root.resolve()
    work = (a.work or root / "aios/.work/quickjs-build").resolve()
    out = (a.out or root / "aios/.work/quickjs-maven").resolve()
    work.mkdir(parents=True, exist_ok=True)
    log = work / "build.log"
    log.write_text("")
    abis = ABIS if a.abi == "all" else [x for x in a.abi.split(",") if x]
    ndk = a.ndk.resolve()
    toolchain = ndk / "build/cmake/android.toolchain.cmake"
    if not toolchain.is_file():
        sys.exit(f"not an NDK: {ndk}")
    ndk_rev = next((l.split("=", 1)[1].strip() for l in (ndk / "source.properties").read_text().splitlines()
                    if l.startswith("Pkg.Revision")), "?")
    cmake = a.cmake or shutil.which("cmake")
    if not cmake:
        sys.exit("cmake not found; pass --cmake (e.g. $ANDROID_HOME/cmake/3.22.1/bin/cmake)")
    cmake = Path(cmake).resolve()
    ninja = cmake.with_name("ninja") if cmake.with_name("ninja").exists() else shutil.which("ninja")
    if not ninja:
        sys.exit("ninja not found")

    # 1. upstream AAR + POM
    aar = a.upstream_aar or work / f"quickjs-kt-android-{ver}.aar"
    pom = a.upstream_pom or work / f"quickjs-kt-android-{ver}.pom"
    if not a.upstream_aar:
        fetch(f"{MAVEN}/{ver}/quickjs-kt-android-{ver}.aar", aar)
    if not a.upstream_pom:
        fetch(f"{MAVEN}/{ver}/quickjs-kt-android-{ver}.pom", pom)
    got = sha256(aar)
    if got != want:
        sys.exit(f"upstream AAR sha256 {got} != pinned {want}; refusing")

    # 2. source at the pinned commit + patch
    src = work / "source"
    if not src.exists():
        run(["git", "clone", "--depth", "1", "--branch", "v" + ver, info["repository"], src], log=log)
        run(["git", "-C", src, "remote", "set-url", "--push", "origin", "DISABLED"], log=log)
    head = run(["git", "-C", src, "rev-parse", "HEAD"]).strip()
    if head != info["commit"]:
        sys.exit(f"source HEAD {head} != pinned {info['commit']}")
    patch = HERE / "multi-context.patch"
    dirty = run(["git", "-C", src, "diff"])
    if not dirty:
        run(["git", "-C", src, "apply", "--check", patch], log=log)
        run(["git", "-C", src, "apply", patch], log=log)
    elif dirty.encode() != patch.read_bytes():
        sys.exit("source tree has changes other than multi-context.patch")
    run(["git", "-C", src, "submodule", "update", "--init", "--depth", "1"], log=log)
    submodules = run(["git", "-C", src, "submodule", "status"]).strip()

    # 3. native builds
    libs = {}
    for abi in abis:
        b = work / "native" / abi
        if b.exists():
            shutil.rmtree(b)
        b.mkdir(parents=True)
        run([cmake, "-S", src / "quickjs/native", "-B", b, "-G", "Ninja", f"-DCMAKE_MAKE_PROGRAM={ninja}",
             f"-DCMAKE_TOOLCHAIN_FILE={toolchain}", f"-DANDROID_ABI={abi}",
             f"-DANDROID_PLATFORM=android-{ANDROID_MIN_SDK}", "-DANDROID_TOOLCHAIN=clang",
             "-DTARGET_PLATFORM=android", "-DLIBRARY_TYPE=shared", "-DCMAKE_BUILD_TYPE=MinSizeRel",
             f"-DCMAKE_C_FLAGS={CFLAGS}", "-DCMAKE_SHARED_LINKER_FLAGS=-Wl,-z,max-page-size=16384"], log=log)
        run([cmake, "--build", b, "--parallel", "2"], log=log)
        so = next(b.rglob("libquickjs.so"), None)
        if not so:
            sys.exit(f"{abi}: libquickjs.so not produced")
        libs[abi] = so
        print(f"built {abi}: {so.stat().st_size} bytes", flush=True)

    # 4. repack
    dest = out / "io/github/dokar3/quickjs-kt-android" / ver
    dest.mkdir(parents=True, exist_ok=True)
    target = dest / f"quickjs-kt-android-{ver}-{cls}.aar"
    receipt = {
        "builder": "aios/native/quickjs/build-aar.py",
        "repository": info["repository"], "commit": head, "version": ver, "classifier": cls,
        "upstream_aar": f"{MAVEN}/{ver}/quickjs-kt-android-{ver}.aar", "upstream_aar_sha256": got,
        "upstream_pom_sha256": sha256(pom),
        "patch": "multi-context.patch", "patch_sha256": sha256(patch),
        "submodules": submodules, "ndk": str(ndk_rev), "cmake": run([cmake, "--version"]).splitlines()[0],
        "android_platform": ANDROID_MIN_SDK, "cflags": CFLAGS,
        "native_sha256": {abi: sha256(p) for abi, p in libs.items()},
        "abis_rebuilt": abis,
    }
    tmp = target.with_suffix(".tmp")
    with zipfile.ZipFile(aar) as up, zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as z:
        names = up.namelist()
        for e in up.infolist():
            if e.filename.startswith("jni/") and e.filename.endswith("/libquickjs.so"):
                abi = e.filename.split("/")[1]
                if abi in libs:
                    continue
            z.writestr(e, up.read(e.filename))
        for abi, p in libs.items():
            if f"jni/{abi}/libquickjs.so" not in names:
                sys.exit(f"upstream AAR has no jni/{abi}/libquickjs.so")
            z.write(p, f"jni/{abi}/libquickjs.so")
        for lic in LICENSES:
            z.write(HERE / lic, f"META-INF/quickjs-kt-patched/{lic}")
        z.writestr("META-INF/quickjs-kt-patched/build-receipt.json", json.dumps(receipt, indent=2) + "\n")
    tmp.replace(target)
    with zipfile.ZipFile(aar) as up, zipfile.ZipFile(target) as new:
        if up.read("classes.jar") != new.read("classes.jar"):
            sys.exit("classes.jar changed; refusing")
        receipt["classes_jar_sha256"] = hashlib.sha256(new.read("classes.jar")).hexdigest()
        receipt["classes_jar_identical"] = True
    shutil.copyfile(pom, dest / f"quickjs-kt-android-{ver}.pom")
    receipt["output_aar"] = str(target.relative_to(root)) if target.is_relative_to(root) else str(target)
    receipt["output_aar_sha256"] = sha256(target)
    (dest / "build-receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")
    print(f"patched AAR: {target}\nsha256 {receipt['output_aar_sha256']}\nclasses.jar identical: True")


if __name__ == "__main__":
    main()
