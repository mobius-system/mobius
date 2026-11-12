"""安全解压市场 ZIP (UTF-8 文件名).

Info-ZIP 的 unzip 在部分构建下会把 UTF-8 文件名按 CP437 解出乱码; Python zipfile
会按 ZIP 的 UTF-8 flag 正确解码. 解压前做路径穿越与符号链接校验.

用法: python3 unzip_utf8.py <zip> <dest> [max_files] [max_bytes]
输出: "<文件数>\t<总字节数>"
"""
import os
import shutil
import sys
import zipfile

src, dest = sys.argv[1], sys.argv[2]
max_files = int(sys.argv[3]) if len(sys.argv) > 3 else 50000
max_bytes = int(sys.argv[4]) if len(sys.argv) > 4 else 1 << 30

os.makedirs(dest, exist_ok=True)
base = os.path.realpath(dest)
file_count = 0
total_bytes = 0


def fail(message):
    raise SystemExit(message)


with zipfile.ZipFile(src) as archive:
    for info in archive.infolist():
        name = info.filename.replace('\\', '/')
        if name.startswith('/') or any(part == '..' for part in name.split('/')):
            fail('unsafe path: %s' % info.filename)
        target = os.path.realpath(os.path.join(base, name))
        if target != base and not target.startswith(base + os.sep):
            fail('unsafe path: %s' % info.filename)
        if info.is_dir():
            os.makedirs(target, exist_ok=True)
            continue
        mode = (info.external_attr >> 16) & 0xFFFF
        if mode and (mode & 0o170000) == 0o120000:
            fail('symlink not allowed: %s' % info.filename)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with archive.open(info) as source, open(target, 'wb') as output:
            shutil.copyfileobj(source, output, 1024 * 1024)
        file_count += 1
        total_bytes += info.file_size
        if file_count > max_files:
            fail('archive has too many files')
        if total_bytes > max_bytes:
            fail('archive exceeds extracted size limit')

print('%d\t%d' % (file_count, total_bytes))
