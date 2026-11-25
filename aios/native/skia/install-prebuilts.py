#!/usr/bin/env python3
"""Install @shopify/react-native-skia Android prebuilt libraries and verify them.

Generic, non-regional replacement for the package's postinstall, which is
skipped by `bun install --ignore-scripts`. Written for this extract
(phase C, 2026-11-25); it is not derived from any AIOS packaging script.

- Version, release tag and expected checksums are read from the INSTALLED
  package manifest (`node_modules/@shopify/react-native-skia/package.json`,
  key "skia"). Nothing is pinned here.
- Archives come from the package's official GitHub releases:
  https://github.com/shopify/react-native-skia/releases/download/skia-<ver>/
  skia-android-<arch>-skia-<ver>.tar.gz
- Each ABI directory is verified with the SAME directory checksum algorithm
  as the upstream installer (scripts/install-skia.mjs
  `calculateDirectoryChecksum`): sha256 over, for every regular file in
  sorted path order, the relative path (UTF-8) followed by the file bytes.
- A receipt (JSON) records URLs, archive sha256/size and directory sha256.
- Proxies: the standard HTTPS_PROXY / HTTP_PROXY / NO_PROXY environment
  variables are honoured by urllib; nothing else.

Usage:
  install-prebuilts.py --package <mobile>/node_modules/@shopify/react-native-skia
                       [--abi all|armeabi-v7a,arm64-v8a,x86,x86_64]
                       [--cache DIR] [--receipt FILE] [--offline]
Exit 0 only if every requested ABI is installed and matches.
"""
import argparse
import hashlib
import json
import os
import shutil
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

REPO = "shopify/react-native-skia"
# upstream install-skia.mjs mapping (non-graphite): artifact name -> ABI subdir in the archive
ARTIFACT = {
    "armeabi-v7a": "android-arm",
    "arm64-v8a": "android-arm-64",
    "x86": "android-arm-x86",
    "x86_64": "android-arm-x64",
}


def dir_checksum(directory: Path):
    if not directory.is_dir():
        return None
    files = []
    for root, _dirs, names in os.walk(directory):
        for n in names:
            p = Path(root) / n
            if p.is_file() and not p.is_symlink():
                files.append(str(p))
    files.sort()
    h = hashlib.sha256()
    for f in files:
        h.update(os.path.relpath(f, directory).encode("utf-8"))
        h.update(Path(f).read_bytes())
    return h.hexdigest()


def sha256_file(p: Path):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def download(url: str, dest: Path, attempts: int = 5):
    part = dest.with_suffix(dest.suffix + ".part")
    last = None
    for _ in range(attempts):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "skia-prebuilt-installer"})
            with urllib.request.urlopen(req, timeout=120) as r, open(part, "wb") as out:
                shutil.copyfileobj(r, out, 1 << 20)
            part.replace(dest)
            return
        except Exception as e:  # network errors only; retried
            last = e
    raise RuntimeError(f"download failed: {url}: {last}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--package", required=True, type=Path)
    ap.add_argument("--abi", default="all")
    ap.add_argument("--cache", type=Path, default=None)
    ap.add_argument("--receipt", type=Path, default=None)
    ap.add_argument("--offline", action="store_true")
    a = ap.parse_args()

    pkg = a.package.resolve()
    manifest = json.loads((pkg / "package.json").read_text())
    cfg = manifest.get("skia") or {}
    version, checksums = cfg.get("version"), cfg.get("checksums") or {}
    if not version or not checksums:
        sys.exit("package.json has no skia.version / skia.checksums; refusing to guess")
    tag = f"skia-{version}"
    abis = list(ARTIFACT) if a.abi == "all" else [x.strip() for x in a.abi.split(",") if x.strip()]
    for abi in abis:
        if abi not in ARTIFACT:
            sys.exit(f"unknown ABI {abi}")
        if f"android-{abi}" not in checksums:
            sys.exit(f"no upstream checksum for android-{abi}")
    cache = (a.cache or pkg / ".prebuilt-downloads").resolve()
    cache.mkdir(parents=True, exist_ok=True)
    libs = pkg / "libs" / "android"
    receipt = {"package": manifest["name"], "package_version": manifest["version"], "skia": version,
               "release": f"https://github.com/{REPO}/releases/tag/{tag}",
               "checksum_algorithm": "sha256(relpath utf-8 || bytes) over sorted files, as install-skia.mjs",
               "abis": {}}
    ok = True
    for abi in abis:
        expected = checksums[f"android-{abi}"]
        target = libs / abi
        entry = {"expected_directory_sha256": expected}
        asset = f"skia-{ARTIFACT[abi]}-{tag}.tar.gz"
        url = f"https://github.com/{REPO}/releases/download/{tag}/{asset}"
        archive = cache / asset
        if dir_checksum(target) == expected:
            entry.update(status="already-installed", directory_sha256=expected, url=url)
            if archive.exists():
                entry.update(archive=asset, archive_bytes=archive.stat().st_size, archive_sha256=sha256_file(archive))
            receipt["abis"][abi] = entry
            print(f"{abi}: already installed, checksum matches")
            continue
        if not archive.exists():
            if a.offline:
                sys.exit(f"{abi}: offline and {archive} missing")
            print(f"{abi}: downloading {url}", flush=True)
            download(url, archive)
        with tempfile.TemporaryDirectory(dir=cache) as tmp:
            with tarfile.open(archive, "r:gz") as tf:
                tf.extractall(tmp, filter="data")
            src = Path(tmp) / abi
            got = dir_checksum(src)
            entry.update(url=url, archive=asset, archive_bytes=archive.stat().st_size,
                         archive_sha256=sha256_file(archive), directory_sha256=got)
            if got != expected:
                entry["status"] = "checksum-mismatch"
                ok = False
                print(f"{abi}: CHECKSUM MISMATCH expected {expected} got {got}", file=sys.stderr)
            else:
                if target.exists():
                    shutil.rmtree(target)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copytree(src, target)
                if dir_checksum(target) != expected:
                    sys.exit(f"{abi}: installed tree does not match after copy")
                entry["status"] = "installed"
                print(f"{abi}: installed, directory checksum {got} matches package.json")
        receipt["abis"][abi] = entry
    receipt["license"] = str((pkg / "LICENSE.md").relative_to(pkg)) if (pkg / "LICENSE.md").exists() else None
    out = a.receipt or (cache / "prebuilt-receipt.json")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(receipt, indent=2) + "\n")
    print(f"receipt: {out}")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
