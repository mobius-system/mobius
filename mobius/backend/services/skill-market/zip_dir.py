"""把技能目录打包为市场 ZIP（根目录含 manifest.json + SKILL.md）.

跳过符号链接、__pycache__、以及调用方指定的相对路径（如 .mobius-market.json）。

用法: python3 zip_dir.py <source-dir> <out-zip> [exclude-json]
"""
import json
import os
import sys
import time
import zipfile

source, output = sys.argv[1], sys.argv[2]
exclude = set(json.loads(sys.argv[3])) if len(sys.argv) > 3 else set()
base = os.path.realpath(source)
file_count = 0

# 确定性打包: ZipInfo 默认取磁盘 mtime, 而 stage 目录是投稿时刚 cpSync 出来的
# (mtime=now), 同一技能每次投稿的 ZIP 字节都不同 → sha256 不同 → 市场按
# "同 slug+version 只绑一份内容" 规则拒绝 version_conflict, 哪怕内容一字未改.
# 统一固定到 1980-01-01 (zip 能表示的最早时间), 内容相同则摘要恒相同.
FIXED_DATE = (1980, 1, 1, 0, 0, 0)

def fixed_info(path, relative):
    st = os.stat(path)
    info = zipfile.ZipInfo(relative, date_time=FIXED_DATE)
    info.external_attr = (0o755 if (st.st_mode & 0o111) else 0o644) << 16
    info.compress_type = zipfile.ZIP_DEFLATED
    return info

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
            with open(full, 'rb') as handle:
                archive.writestr(fixed_info(full, relative), handle.read())
            file_count += 1

print(file_count)
