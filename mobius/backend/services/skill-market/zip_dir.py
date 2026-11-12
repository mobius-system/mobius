"""把技能目录打包为市场 ZIP（根目录含 manifest.json + SKILL.md）.

跳过符号链接、__pycache__、以及调用方指定的相对路径（如 .mobius-market.json）。

用法: python3 zip_dir.py <source-dir> <out-zip> [exclude-json]
"""
import json
import os
import sys
import zipfile

source, output = sys.argv[1], sys.argv[2]
exclude = set(json.loads(sys.argv[3])) if len(sys.argv) > 3 else set()
base = os.path.realpath(source)
file_count = 0

with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED) as archive:
    for root, dirs, files in os.walk(base):
        dirs[:] = sorted(d for d in dirs if d != '__pycache__')
        for name in sorted(files):
            full = os.path.join(root, name)
            relative = os.path.relpath(full, base).replace(os.sep, '/')
            if relative in exclude:
                continue
            if os.path.islink(full):
                continue
            archive.write(full, relative)
            file_count += 1

print(file_count)
