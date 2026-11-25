#!/usr/bin/env python3
import pathlib
import subprocess
import zipfile

root = pathlib.Path(__file__).resolve().parents[1]
source = root / 'aios/fixtures/local-miniapp'
output = root / 'aios/out/local-miniapp-background.js'
subprocess.run(['bun', 'build', str(source / 'index.ts'), '--target=browser', '--format=iife', '--outfile=' + str(output)], cwd=root, check=True)
target = root / 'mobile/assets/aios/local-miniapp-fixture.zip'
target.parent.mkdir(parents=True, exist_ok=True)
with zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as archive:
    for name, path in [('miniapp.json', source / 'miniapp.json'), ('background.js', output), ('index.html', source / 'index.html')]:
        entry = zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0))
        entry.compress_type = zipfile.ZIP_DEFLATED
        archive.writestr(entry, path.read_bytes())
