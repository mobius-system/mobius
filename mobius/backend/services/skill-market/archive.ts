/** 市场 ZIP 的安全解包 / 技能根定位 / 集合清单读取. */
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { MarketError } from './errors';

const PYTHON = process.env.MOBIUS_PYTHON_BIN || process.env.PYTHON_BIN || 'python3';
const UNZIP_SCRIPT = path.join(__dirname, 'unzip_utf8.py');

export const MAX_EXTRACTED_FILES = 50000;
export const MAX_EXTRACTED_BYTES = 1024 * 1024 * 1024;

/** 用 Python zipfile 解压 (正确处理 UTF-8 文件名), 内含路径穿越/符号链接校验. */
export function extractZipSecure(
  zipPath: string,
  destDir: string,
  limits: { maxFiles?: number; maxBytes?: number } = {},
): { fileCount: number; totalBytes: number } {
  fs.mkdirSync(destDir, { recursive: true });
  const result = spawnSync(
    PYTHON,
    [
      UNZIP_SCRIPT,
      zipPath,
      destDir,
      String(limits.maxFiles || MAX_EXTRACTED_FILES),
      String(limits.maxBytes || MAX_EXTRACTED_BYTES),
    ],
    { encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 120_000 },
  );
  if (result.error) {
    throw new MarketError(500, 'unzip_failed', `解压失败: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new MarketError(422, 'invalid_package', String(result.stderr || '压缩包解压失败').slice(0, 500));
  }
  const [fileCount, totalBytes] = String(result.stdout || '').trim().split('\t').map(Number);
  return { fileCount: fileCount || 0, totalBytes: totalBytes || 0 };
}

/** 只读 ZIP 内的 COLLECTION.json (套件验签需要, 避免先解压未验签内容). */
export function readCollectionFromZip(zipPath: string): any {
  const code = [
    'import sys, zipfile',
    'with zipfile.ZipFile(sys.argv[1]) as z:',
    '    sys.stdout.buffer.write(z.read("COLLECTION.json"))',
  ].join('\n');
  const result = spawnSync(PYTHON, ['-c', code, zipPath], { encoding: 'buffer', maxBuffer: 20 * 1024 * 1024 });
  if (result.status !== 0) {
    throw new MarketError(422, 'invalid_package', '套件包缺少 COLLECTION.json');
  }
  try {
    return JSON.parse(Buffer.from(result.stdout).toString('utf8'));
  } catch {
    throw new MarketError(422, 'invalid_package', 'COLLECTION.json 不是合法 JSON');
  }
}

/** 拒绝符号链接/特殊文件, 并限制文件总数与总大小. */
export function assertSafeTree(root: string): { fileCount: number; totalBytes: number } {
  let fileCount = 0;
  let totalBytes = 0;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new MarketError(422, 'invalid_package', `技能包含符号链接: ${path.relative(root, full)}`);
      }
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const stat = fs.statSync(full);
      fileCount += 1;
      totalBytes += stat.size;
      if (fileCount > MAX_EXTRACTED_FILES || totalBytes > MAX_EXTRACTED_BYTES) {
        throw new MarketError(422, 'payload_too_large', '技能包解压后超过大小限制');
      }
    }
  };
  walk(root);
  return { fileCount, totalBytes };
}

/**
 * 定位技能根目录: 市场技能 ZIP 的 SKILL.md 在根目录;
 * 兼容单层包裹目录, 以及「父目录下恰好一个技能」的包.
 */
export function findSkillRoot(dir: string): string {
  if (fs.existsSync(path.join(dir, 'SKILL.md'))) return dir;

  const children = fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory());
  if (children.length === 1) {
    const nested = path.join(dir, children[0].name);
    if (fs.existsSync(path.join(nested, 'SKILL.md'))) return nested;
  }

  const found: string[] = [];
  const search = (current: string, depth: number) => {
    if (depth > 3) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    if (entries.some(entry => entry.isFile() && entry.name === 'SKILL.md')) {
      found.push(current);
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) search(path.join(current, entry.name), depth + 1);
    }
  };
  search(dir, 0);

  if (found.length === 1) return found[0];
  if (found.length > 1) {
    throw new MarketError(422, 'multiple_skills', '压缩包内包含多个技能，暂不支持批量导入');
  }
  throw new MarketError(422, 'invalid_package', '技能包缺少 SKILL.md');
}
