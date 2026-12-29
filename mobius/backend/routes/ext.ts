/**
 * routes/ext.ts — 拓展系统的三入口路由集合.
 *
 *   metaRouter   → /api/extensions           列表 / 单 manifest / build-status / admin reload
 *   invokeRouter → /api/ext                  统一调用入口 (POST), worker_thread 跑 handler
 *   staticRouter → /extension/<name>/*       前端资源 + 按需 vite build + loading 页 + 共用 SDK
 *
 * 三个 router 分挂在不同前缀, 但共享 extension-registry 单例. server.js:
 *   app.use('/api/extensions', ext.metaRouter);
 *   app.use('/api/ext',        ext.invokeRouter);
 *   app.use('/extension',      ext.staticRouter);
 *
 * Permission note: none/no-record users are guests in mobius extension (guest=none) and retain low-level
 * extension permissions. The routes below only require login (auth / authOrQuery), not project membership:
 * extension list/manifest/build-status, upload, POST /api/ext handler invocation, own user-asset,
 * shared-asset, and /extension/* static pages.
 */
import express from 'express';
// @ts-ignore — multer 无 @types
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { auth, adminAuth, authOrQuery } from '../middleware/auth';
import {
  EXTENSION_HANDLER_MAX_PAYLOAD_BYTES,
  EXTENSION_INVOKE_RATE_PER_SEC,
  PUBLIC_DIR,
} from '../config';
// @ts-ignore — service 仍是 .js
import * as registry from '../services/extension-registry';
// @ts-ignore — service 仍是 .js
import { invokeHandler } from '../services/extension-invoker';
import { Sessions } from '../repositories/sessions';
import { Projects } from '../repositories/projects';
import { Users } from '../repositories/users';
import { ExtensionGuestRepo } from '../repositories/extension-guest';
import { onlyGuestModeEnabled } from '../services/only-guest-mode';
import { getGroups } from '../services/mobius-agent-history';
import { computeSessionRuntimeStatus } from '../utils/session-runtime-status';
// @ts-ignore — service 仍是 .js
import * as buildPipeline from '../services/extension-build-pipeline';
// @ts-ignore — service 仍是 .js
import { runSessionMessage } from '../services/session-message-runner';
import { MOBIUS_KIND } from '../services/mobius-kinds';
import { buildDesignerEyeLoaderInjection } from '../services/designer-eye-loader';
import { buildExtensionRsiInjection } from '../services/extension-rsi-widget';
import { buildExtensionLoginInjection } from '../services/extension-login-widget';
import { isWithin, joinWithin } from '../services/file-access';
import { createGuestAgent, ensureExtensionGuestProfile, requireExtensionAccess, stopGuestAgent } from '../services/extension-guest-agent';
import { getRsiConfig } from '../services/extension-rsi-config';
import { reportToRsi } from './extension-guest';
import { resolveGuestPaths, resolveGuestUserPaths } from '../services/extension-guest-config';
import { buildExtensionBusinessBillingContext } from '../services/business-billing';

// ===== meta router =====
const metaRouter = express.Router();
// 扩展上传单文件上限, 可由 env MOBIUS_EXT_UPLOAD_MAX_MB (单位 MB) 配置, 默认 50MB。
// 通用能力: 所有扩展的上传都受此约束, 需要大文件上传的扩展 (如宣传视频集锦) 可调高。
const EXT_UPLOAD_MAX_BYTES = (Number(process.env.MOBIUS_EXT_UPLOAD_MAX_MB) || 50) * 1024 * 1024;
const upload = multer({
  dest: path.join(os.tmpdir(), 'mobius-extension-upload'),
  limits: { fileSize: EXT_UPLOAD_MAX_BYTES, fields: 50, files: 1 },
});
// 单个用户(或匿名访客身份)在一个拓展的上传目录总配额, env MOBIUS_EXT_USER_UPLOAD_QUOTA_MB 可调, 默认 1GB。
// 没有配额时任何登录用户都能以单文件上限的速度无限堆文件, 直到写满与部署同盘的数据目录。
// Per-identity total quota for one extension's uploads dir (env MOBIUS_EXT_USER_UPLOAD_QUOTA_MB, default 1GB).
// Without it any logged-in user can pile up files at the per-file limit until the data disk is full.
const EXT_USER_UPLOAD_QUOTA_BYTES = (Number(process.env.MOBIUS_EXT_USER_UPLOAD_QUOTA_MB) || 1024) * 1024 * 1024;
// 未被拓展登记的孤儿上传文件保留时长; 拓展侧注册/入库时会移走文件, 这里只兜底清理超期残留。
// Grace period for uploads the extension never registered; extensions move files on register, this only sweeps leftovers.
const EXT_ORPHAN_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

/* 估算目录内文件总字节数 (一层子目录深度, uploads/ 下只有文件与 thumbs/ 一类子目录). */
/* Approximate total bytes under a dir (one nested level; uploads/ holds files plus thumbs/-style subdirs). */
function dirBytes(dir: string, depth = 0): number {
  let total = 0;
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (depth < 1) total += dirBytes(child, depth + 1); continue; }
    if (!entry.isFile()) continue;
    try { total += fs.statSync(child).size; } catch { /* raced away */ }
  }
  return total;
}

/* 删除 uploads/ 下超过 TTL 且不是本次写入的孤儿文件 (只动一层普通文件, 不碰 thumbs/ 等子目录). */
/* Drop orphaned files older than the TTL in an uploads dir (top-level regular files only; subdirs untouched). */
function sweepOrphanUploads(dir: string, keep: string): void {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  const cutoff = Date.now() - EXT_ORPHAN_UPLOAD_TTL_MS;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const child = path.join(dir, entry.name);
    if (child === keep) continue;
    try { if (fs.statSync(child).mtimeMs < cutoff) fs.unlinkSync(child); } catch { /* raced away */ }
  }
}

// multer/busboy 在 saveUpload 之前就会拒绝畸形 multipart (如文件名含 NUL), 异常若落到 Express 默认处理器
// 会回 HTML 500; 统一转成 JSON, 并顺手清掉已落盘的临时文件。
// multer/busboy rejects malformed multipart bodies (e.g. NUL in a filename) before saveUpload runs; the
// Express default handler would answer with an HTML 500. Answer JSON instead and drop any temp file.
// 标记上传路由, 让下面的错误处理器知道任何在 multipart 解析阶段抛出的错误都应回 JSON 400.
// Marks an upload route so the error handler below knows every multipart parse failure is a JSON 400.
const markUploadRoute: express.RequestHandler = (_req, res, next) => { res.locals.uploadRoute = true; next(); };
const uploadErrorHandler: express.ErrorRequestHandler = (err: any, _req, res, next) => {
  const temp = (err as any)?.file?.path || (res.locals as any).uploadTemp;
  if (temp) try { fs.unlinkSync(temp); } catch { /* noop */ }
  if (err instanceof multer.MulterError) {
    const tooLarge = err.code === 'LIMIT_FILE_SIZE';
    res.status(tooLarge ? 413 : 400).json({ ok: false, error: tooLarge ? '文件超过大小限制' : `上传无效: ${err.code}` });
    return;
  }
  // busboy 1.x 对畸形 part 头 (如文件名含 NUL) 抛的是普通 Error("Malformed part header"), 不带 multipart 字样;
  // 上传路由上的任何非 MulterError 都按"请求格式无效"处理, 不再漏到 Express 默认的 HTML 500.
  // busboy 1.x throws a plain Error("Malformed part header") for malformed part headers (NUL in a filename);
  // every non-MulterError on an upload route is treated as a malformed request instead of falling through
  // to Express's HTML 500.
  if ((res.locals as any).uploadRoute) {
    res.status(400).json({ ok: false, error: '上传请求格式无效' });
    return;
  }
  next(err);
};

function safeUserSegment(username: unknown): string {
  const segment = String(username || 'unknown').replace(/[^A-Za-z0-9_.@-]/g, '_').slice(0, 120) || 'unknown';
  // '.' / '..' 会让 joinWithin 把根塌缩到上一级, 必须显式拒绝.
  // '.' / '..' would collapse the root one level up in joinWithin, so reject them explicitly.
  return segment === '.' || segment === '..' ? 'unknown' : segment;
}

function safeFileName(name: unknown): string {
  // 先剥掉控制字符 (含 NUL): 带 NUL 的路径会让 fs 直接抛错, 而不是落到安全替换.
  // Strip control characters (NUL included) first: a NUL makes fs throw instead of being substituted safely.
  const cleaned = String(name || 'source.bin').replace(/[\u0000-\u001f\u007f]/g, '');
  const base = path.basename(cleaned).replace(/[^\w一-鿿 .@()+,-]/g, '_').trim();
  return (base || 'source.bin').slice(0, 180);
}

// 越界判断统一走 file-access.joinWithin (原先此处自带一份实现)
// Containment goes through file-access.joinWithin instead of a local copy
const safeResolveUnder = joinWithin;

/*
 * 读资产前的最后一道边界：root 与目标都 realpath 之后再判包含。
 *
 * joinWithin / isWithin 是纯字面量判断（file-access.ts 注释里写明"符号链接由调用方处理"），
 * 而这些资产路由的写入方包含访客 agent（它在自己的 storage 目录里可以随手 ln -s）。
 * 若只做字面量判断，访客只要放一个 x.txt -> /部署根/.env 的链接，后端就会以宿主身份
 * 跟随链接把文件读出来；MIME 白名单取的是链接自身的扩展名，因此形同虚设。
 * 目标不存在时 realpath 抛错即视为 404，调用方不需要再单独 existsSync。
 *
 * Final boundary before reading an asset: realpath both sides, then test containment.
 * joinWithin/isWithin are purely lexical (file-access.ts states symlinks are the caller's job),
 * yet these routes' writers include guest agents that can drop an `ln -s` inside their own
 * storage dir. With a lexical-only check a guest could plant `x.txt -> <deploy>/.env` and the
 * backend would follow it as the host user; the MIME allowlist reads the link's own extension,
 * so it would not stop it. A missing target makes realpath throw, which is treated as 404.
 */
function realAssetWithin(root: string, abs: string): string | null {
  let realRoot: string;
  let realAbs: string;
  try {
    realRoot = fs.realpathSync(root);
    realAbs = fs.realpathSync(abs);
  } catch {
    return null;
  }
  return isWithin(realRoot, realAbs) ? realAbs : null;
}

// 拓展列表 (公开给已登录用户; 拓展项目卡片在前端项目页就要它).
metaRouter.get('/', auth, (req: express.Request, res: express.Response) => {
  res.json({
    extensions: registry.getAll(),
    errors: registry.getLastReloadErrors(),
  });
});

// 单个拓展 manifest (前端 loading 页轮询会用)
metaRouter.get('/:name', auth, (req: express.Request, res: express.Response) => {
  const entry = registry.get(req.params.name);
  if (!entry) {
    res.status(404).json({ error: '未找到该拓展' });
    return;
  }
  res.json({
    name: entry.name,
    display_name: entry.display_name,
    description: entry.description,
    version: entry.version,
    icon_url: entry.icon_url,
    entry_url: `/extension/${entry.name}/`,
  });
});

// 编译状态 (loading 页轮询)
metaRouter.get('/:name/build-status', auth, (req: express.Request, res: express.Response) => {
  const entry = registry.get(req.params.name);
  if (!entry) {
    res.status(404).json({ error: '未找到该拓展' });
    return;
  }
  const status = buildPipeline.getStatus(entry);
  // 编译日志尾部含宿主绝对路径与 npm 输出, 只给管理员; 普通用户只需要 state.
  // The build log tail carries host absolute paths and npm output; admins only. Ordinary users just need state.
  if ((req as any).user?.role !== 'admin') {
    delete status.log_tail;
  }
  res.json(status);
});

// 访客可上传文件到自己的 uploads 目录: none/无记录用户在 mobius extension 中视为访客（guest），记住 guest=none。
// Guests (= none/no-record users) may upload to their own uploads dir; guest=none.
function extensionAccess(name: (req: express.Request) => unknown): express.RequestHandler {
  return (req, res, next) => {
    try { res.locals.extensionAccess = requireExtensionAccess(req, name(req)); next(); }
    catch (error: any) { res.status(error.status || 500).json({ ok: false, error: error.message }); }
  };
}

const saveUpload: express.RequestHandler = (req, res) => {
  const { user, profile, project, config } = res.locals.extensionAccess;
  const entry = registry.get(project.extension_name);
  const file = (req as any).file as { path: string; originalname: string; size: number; mimetype?: string } | undefined;
  if (!entry) {
    if (file) try { fs.unlinkSync(file.path); } catch { /* noop */ }
    res.status(404).json({ ok: false, error: '未找到该拓展' });
    return;
  }
  if (!file) {
    res.status(400).json({ ok: false, error: 'No file' });
    return;
  }

  const requestedStorage = String((req as any).body?.storage || req.query?.storage || '').trim();
  // storage_layout=guests 的拓展, 其 handler 与资产路由都只认 guest 存储根 (Guests/<ext>/<userKey>/profile);
  // 若上传仍按缺省落到 ext_data_dir/users/<id>/uploads, 文件就永远没人读、没人删。故这类拓展的登录用户
  // 一律写 guest 存储根, 不再依赖前端是否带 storage=guest_storage。
  // Extensions with storage_layout=guests read only the guest storage root in their handler and asset routes;
  // a upload landing under ext_data_dir/users/<id>/uploads would never be read or cleaned. Logged-in users
  // therefore always target the guest storage root, regardless of the storage=guest_storage flag.
  const useGuestStorage = !!user && entry.manifest?.storage_layout === 'guests';
  const storageProfile = project.extension_name === 'math-student' && useGuestStorage
    ? ensureExtensionGuestProfile(req, project, config) : null;
  const uploadDir = storageProfile
    ? safeResolveUnder(resolveGuestPaths(project.extension_name, storageProfile.guest_uuid, config).storageDir, 'uploads') : user
    ? (useGuestStorage
      ? safeResolveUnder(resolveGuestUserPaths(project.extension_name, user.id, config).storageDir, 'uploads')
      : safeResolveUnder(entry.data_dir, 'users', safeUserSegment(user.id), 'uploads'))
    : safeResolveUnder(resolveGuestPaths(project.extension_name, profile.guest_uuid, config).storageDir, 'uploads');
  if (!uploadDir) {
    try { fs.unlinkSync(file.path); } catch { /* noop */ }
    res.status(400).json({ ok: false, error: 'bad upload path' });
    return;
  }
  // 清掉超期孤儿 + 按总配额拒绝, 否则上传目录只增不减.
  // Sweep expired orphans, then enforce the per-identity total quota.
  try {
    fs.mkdirSync(uploadDir, { recursive: true, mode: 0o700 });
    sweepOrphanUploads(uploadDir, '');
  } catch { /* 目录不可用时留给下面的 rename 报错 */ }
  if (dirBytes(uploadDir) + Number(file.size || 0) > EXT_USER_UPLOAD_QUOTA_BYTES) {
    try { fs.unlinkSync(file.path); } catch { /* noop */ }
    res.status(413).json({ ok: false, error: '上传空间已达上限, 请先删除不再需要的文件', code: 'UPLOAD_QUOTA_EXCEEDED' });
    return;
  }
  try {
    fs.mkdirSync(uploadDir, { recursive: true, mode: 0o700 });
    // multer 把 originalname 当 latin1 解码, UTF-8 中文会变乱码字节被 safeFileName 替换成下划线。
    // 先 latin1→utf8 还原真实文件名 (纯 ASCII 不受影响), 让中文文件名正确保留。
    const rawName = Buffer.from(file.originalname, 'latin1').toString('utf8');
    const originalName = safeFileName(rawName);
    const stampedName = `${Date.now()}-${originalName}`;
    const dest = safeResolveUnder(uploadDir, stampedName);
    if (!dest) throw new Error('bad destination');
    fs.renameSync(file.path, dest);
    if (!user) {
      // 匿名访客的上传目录必须挡住同一容器里别的访客 uid; 后端自己仍以属主身份可读
      // Anonymous guest uploads must stay out of other guest uids' reach; the backend still reads them as owner
      try { fs.chmodSync(uploadDir, 0o700); fs.chmodSync(dest, 0o600); } catch { /* best-effort */ }
      const guestUid = Number((storageProfile || profile)?.container_uid || 0);
      if (guestUid) {
        try {
          // 已分配 uid 的访客: 交给自己的 uid, 否则它自己的 agent 读不到刚传的文件
          // Guests that already own a uid get the file handed over, or their own agent cannot read it
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          const { adoptGuestPaths } = require('../services/user-isolation-for-ext/guest-runtime');
          adoptGuestPaths(project.id, guestUid, [uploadDir]);
        } catch { /* 保持 0700; 下次开会话时 fixGuestPermissions 会补齐 */ }
      }
    }
    res.json({
      ok: true,
      file: {
        // 宿主绝对路径只回给登录用户; 匿名访客拿到的是宿主目录结构, 不该外泄
        // Host absolute paths only go to logged-in users; anonymous guests must not learn the host layout
        ...(user ? { path: dest } : {}),
        name: originalName,
        stored_name: stampedName,
        size: file.size,
        mime_type: file.mimetype || '',
      },
    });
  } catch (e) {
    try { fs.unlinkSync(file.path); } catch { /* noop */ }
    const err = e as Error;
    res.status(500).json({ ok: false, error: err.message || 'upload failed' });
  }
};
metaRouter.post('/:name/upload', extensionAccess(req => req.params.name), markUploadRoute, upload.single('file'), saveUpload, uploadErrorHandler);

// 登录用户读取某拓展自己的用户资产。给 <img>/<video>/<a download> 使用:
// /api/extensions/<name>/user-asset/<rel-under-ext-data/users/<user>>?token=<jwt>
// 只允许当前用户目录下的媒体文件, 并复用 Range/ETag/Cache-Control 流式发送。
// 访客可读自己名下的资产: 低级权限之一 (guest = none/无记录用户).
// Guests (= none/no-record users) have low-level permission to read their own user assets. guest=none.
metaRouter.get('/:name/user-asset/*', authOrQuery, (req: express.Request, res: express.Response) => {
  const entry = registry.get(req.params.name);
  if (!entry) {
    res.status(404).send('extension not found');
    return;
  }
  const user = (req as any).user as { id: string; [k: string]: any };
  const userSegment = safeUserSegment(user.id);
  const rel = String((req.params as any)[0] || '').replace(/^\/+/, '');
  if (!rel || rel.split('/').some((seg) => seg === '..' || seg === '')) {
    res.status(400).send('bad path');
    return;
  }
  const root = safeResolveUnder(entry.data_dir, 'users', userSegment);
  const lexical = root ? safeResolveUnder(root, rel) : null;
  const abs = root && lexical ? realAssetWithin(root, lexical) : null;
  if (!abs || !fs.statSync(abs).isFile()) {
    res.status(404).send('not found');
    return;
  }
  const ext = path.extname(abs).toLowerCase();
  const allowed = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.webm', '.mov', '.m4v', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md', '.csv', '.rtf', '.zip']);
  if (!allowed.has(ext)) {
    res.status(403).send('mime not allowed');
    return;
  }
  const mime = MIME[ext];
  if (!mime) {
    res.status(403).send('mime not allowed');
    return;
  }
  res.set('content-type', mime);
  if (ext === '.zip') {
    const filename = path.basename(abs);
    res.set('content-disposition', `attachment; filename="download.zip"; filename*=UTF-8''${encodeURIComponent(filename)}`);
  }
  streamAssetWithRange(req, res, abs, `user-asset/${rel}`, 'private, max-age=604800, immutable');
});

// 任何登录用户读取某拓展的「共享资产」(全体用户共享的公共数据, 如公共素材库).
// GET /api/extensions/:name/shared-asset/<rel-under-ext-data/shared>?token=<jwt>
// 与 user-asset 对称, 仅 root 从 users/<user> 换成 shared; 同样禁 .. 、白名单媒体扩展、Range 流式.
// 这是通用能力: 任何拓展都可以有自己的 shared/ 区, 不为单个拓展服务.
// 访客可读拓展共享资产: 低级权限之一 (guest = none/无记录用户).
// Guests (= none/no-record users) have low-level permission to read shared assets. guest=none.
metaRouter.get('/:name/shared-asset/*', authOrQuery, (req: express.Request, res: express.Response) => {
  const entry = registry.get(req.params.name);
  if (!entry) {
    res.status(404).send('extension not found');
    return;
  }
  const rel = String((req.params as any)[0] || '').replace(/^\/+/, '');
  if (!rel || rel.split('/').some((seg) => seg === '..' || seg === '')) {
    res.status(400).send('bad path');
    return;
  }
  const root = safeResolveUnder(entry.data_dir, 'shared');
  const lexical = root ? safeResolveUnder(root, rel) : null;
  const abs = root && lexical ? realAssetWithin(root, lexical) : null;
  if (!abs || !fs.statSync(abs).isFile()) {
    res.status(404).send('not found');
    return;
  }
  const ext = path.extname(abs).toLowerCase();
  const allowed = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.webm', '.mov', '.m4v', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md', '.csv', '.rtf']);
  if (!allowed.has(ext)) {
    res.status(403).send('mime not allowed');
    return;
  }
  const mime = MIME[ext];
  if (!mime) {
    res.status(403).send('mime not allowed');
    return;
  }
  res.set('content-type', mime);
  streamAssetWithRange(req, res, abs, `shared-asset/${rel}`, 'public, max-age=604800, immutable');
});

// 管理员: 列出所有"被某用户隐藏的拓展项目"对.
// 路径不与 GET /:name 冲突 (express 按注册顺序, /:name 只匹配单段;
// 但 "hidden" 万一被当成扩展名匹到 /:name 也会 404, 故为稳妥起见放在前面).
// 即:实际放置在 GET /:name 注册之前的位置, 见上方 staticRouter 之前的注册顺序补丁.
metaRouter.get('/_admin/hidden', adminAuth, (_req: express.Request, res: express.Response) => {
  // Projects 仓库按需 require, 避免顶层循环依赖. TS 下用 dynamic require.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { Projects } = require('../repositories/projects');
  res.json({ hidden: Projects.listHidden() });
});

// 管理员: 撤销某用户对某拓展项目的隐藏. 可见性走 mute, 故除清 project_user_hidden 行外也要 unmute.
// 不恢复彻底删除已清掉的数据.
metaRouter.post('/_admin/hidden/:projectId/:userId/restore', adminAuth, (req: express.Request, res: express.Response) => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { Projects } = require('../repositories/projects');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { UserProjectView } = require('../repositories/user-project-view');
  const { projectId, userId } = req.params;
  const project = Projects.findById(projectId);
  if (!project || project.kind !== 'extension') {
    res.status(404).json({ error: '未找到拓展项目' });
    return;
  }
  Projects.setHidden(projectId, userId, false);
  UserProjectView.unmute(userId, projectId);
  res.json({ ok: true });
});

// 管理员: 彻底删除某用户在某拓展项目上的全部数据 (sessions/issues/stars/whitelist), 并保持隐藏.
// 不可逆. 与"撤销隐藏"并列: 撤销隐藏=恢复卡片(留数据); 彻底删除=清数据(卡片仍隐藏).
metaRouter.post('/_admin/hidden/:projectId/:userId/purge', adminAuth, (req: express.Request, res: express.Response) => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { Projects } = require('../repositories/projects');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { UserProjectView } = require('../repositories/user-project-view');
  const { projectId, userId } = req.params;
  const project = Projects.findById(projectId);
  if (!project || project.kind !== 'extension') {
    res.status(404).json({ error: '未找到拓展项目' });
    return;
  }
  try {
    Projects.purgeUserExtensionData(projectId, userId);
    UserProjectView.mute(userId, projectId); // 可见性走 mute: purge 后仍保持隐藏
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

// 管理员: 强制重新扫描 mobius/extension/ 并 diff DB
metaRouter.post('/reload', adminAuth, (_req: express.Request, res: express.Response) => {
  const result = registry.reload();
  res.json(result);
});

// 管理员: 强制重新编译某个拓展前端 (清掉 dist 再 build)
metaRouter.post('/:name/rebuild', adminAuth, async (req: express.Request, res: express.Response) => {
  const entry = registry.get(req.params.name);
  if (!entry) {
    res.status(404).json({ error: '未找到该拓展' });
    return;
  }
  try {
    await buildPipeline.forceRebuild(entry);
    res.json({ ok: true });
  } catch (e) {
    const err = e as Error;
    res.status(500).json({ error: err.message });
  }
});

// ===== invoke router (statless POST /api/ext) =====
const invokeRouter = express.Router();
// 单独限制 payload 大小, 配合 worker 内部的返回值大小校验.
invokeRouter.use(express.json({ limit: EXTENSION_HANDLER_MAX_PAYLOAD_BYTES }));
// 访客说明: none/无记录用户在 mobius extension 中视为访客(guest), guest=none, 可调任意已注册拓展的 handler
// Guest note: none/no-record users are guests (guest=none); /api/ext only requires auth, not project membership

const POST_ACTIONS_KEY = '__mobius_post_actions';
const POST_ACTION_RESULT_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,60}$/;

// 每用户简单令牌桶速率限制 (每秒 N 次). 内存即可, 重启丢失无所谓.
const rateMap = new Map<string, { count: number; windowStartMs: number }>(); // user_id → { count, windowStartMs }
function rateAllow(userId: string): boolean {
  const now = Date.now();
  const rec = rateMap.get(userId);
  if (!rec || now - rec.windowStartMs >= 1000) {
    rateMap.set(userId, { count: 1, windowStartMs: now });
    return true;
  }
  if (rec.count >= EXTENSION_INVOKE_RATE_PER_SEC) return false;
  rec.count += 1;
  return true;
}

async function runPostActions(value: any, req: express.Request): Promise<any> {
  if (!value || typeof value !== 'object') return value;
  const actions = Array.isArray(value[POST_ACTIONS_KEY]) ? value[POST_ACTIONS_KEY] : [];
  delete value[POST_ACTIONS_KEY];
  if (!actions.length) return value;

  const results: any[] = [];
  for (const action of actions.slice(0, 5)) {
    if (!action || action.type !== 'session_message') continue;
    const requestedResultKey = typeof action.result_key === 'string' ? action.result_key.trim() : '';
    const resultKey = POST_ACTION_RESULT_KEY_RE.test(requestedResultKey)
      ? requestedResultKey
      : '';
    try {
      if (onlyGuestModeEnabled()) {
        const targetId = String(action.session_id || '');
        const target = Sessions.findById(targetId);
        const targetProject = target?.project_id ? Projects.findById(target.project_id) : null;
        const sessionKey = String((target as any)?.session_key || '');
        const extensionOwned = !!target && (
          targetProject?.kind === 'extension'
          || sessionKey.startsWith('extension:')
          || sessionKey.startsWith('extension-guest:')
        );
        if (!extensionOwned) {
          throw Object.assign(new Error('仅允许操作拓展会话'), { status: 403, category: 'permission' });
        }
      }
      const hasInputText = Object.prototype.hasOwnProperty.call(action, 'input_text');
      const started = await runSessionMessage({
        user: (req as any).user,
        sessionId: String(action.session_id || ''),
        content: String(action.content || ''),
        inputText: hasInputText ? String(action.input_text || '') : '',
        hasInputText,
        requestId: typeof action.request_id === 'string' ? action.request_id : null,
        source: typeof action.source === 'string' ? action.source : 'extension.post_action.session_message',
        kind: MOBIUS_KIND.extension,   // 扩展常拿它发新会话的第一条消息 (先建空 session 再投): 必须开轮
        logger: console,
      } as any);
      const publicResult = {
        type: action.type,
        ok: true,
        session_id: started.session_id,
        turn_number: started.turn_number,
        request_id: started.request_id,
        backend: started.backend,
      };
      results.push(publicResult);
      if (resultKey) value[resultKey] = publicResult;
      if (value.session && value.session.session_id === started.session_id) {
        value.session.started = true;
        value.session.start_result = publicResult;
      }
    } catch (e) {
      const err = e as any;
      const publicResult = {
        type: action.type,
        ok: false,
        session_id: String(action.session_id || ''),
        error: err.message || '后端启动 Session 失败',
        status: err.status || 500,
        category: err.category || 'backend',
      };
      results.push(publicResult);
      if (resultKey) value[resultKey] = publicResult;
      value.error = value.error || publicResult.error;
      if (value.session && value.session.session_id === publicResult.session_id) {
        value.session.started = false;
        value.session.start_error = publicResult.error;
      }
      if (value.project && (!action.project_id || value.project.id === action.project_id)) {
        value.project.status = 'session_failed';
        value.project.error = publicResult.error;
      }
    }
  }
  if (results.length) value.post_actions = results;
  return value;
}

invokeRouter.post(['/', '/action'], extensionAccess(req => req.body?.extension_name), async (req: express.Request, res: express.Response) => {
  const { extension_name, ext_main_payload } = (req.body || {}) as {
    extension_name?: string;
    ext_main_payload?: any;
  };
  if (typeof extension_name !== 'string') {
    res.status(400).json({ ok: false, error: 'extension_name 必填且必须是字符串' });
    return;
  }
  if (!registry.EXT_NAME_RE.test(extension_name)) {
    res.status(400).json({ ok: false, error: 'extension_name 非法' });
    return;
  }
  const entry = registry.get(extension_name);
  if (!entry) {
    res.status(404).json({ ok: false, error: '未找到该拓展或已被禁用' });
    return;
  }
  const { user, profile, project } = res.locals.extensionAccess;
  const actor = user?.id || `guest-${profile.guest_uuid}`;
  if (!rateAllow(actor)) {
    res.status(429).json({ ok: false, error: '调用频率超限, 请稍后重试' });
    return;
  }
  try {
    const math = extension_name === 'math-student';
    const action = ext_main_payload?.action;
    const mathStorageActions = new Set(['list_questions', 'create_question', 'create_paper', 'ask_followup', 'update_question', 'save_answer_artifact', 'get_answer_artifact', 'delete_question']);
    const guestProfile = math && mathStorageActions.has(action)
      ? ensureExtensionGuestProfile(req, project, res.locals.extensionAccess.config) : profile;
    const guestStorageDir = math && guestProfile
      ? resolveGuestPaths(extension_name, guestProfile.guest_uuid, res.locals.extensionAccess.config).storageDir : undefined;
    const ownedGuest = (sessionId: string) => {
      const guest = ExtensionGuestRepo.findAgentBySessionId(sessionId);
      return guest && guestProfile && guest.project_id === project.id && guest.guest_uuid === guestProfile.guest_uuid ? guest : undefined;
    };
    const businessBilling = buildExtensionBusinessBillingContext(user, extension_name);
    // ✨ 给"已登录 + 该拓展开了 RSI"的请求注入 rsiReport(text): handler 在服务端生成正文并投递, 正文不再经过浏览器
    // ✨ Inject rsiReport(text) for logged-in users on RSI-enabled extensions: the handler builds and delivers the text server-side, it never passes through the browser
    const rsiReport = user && getRsiConfig(project)?.enable
      ? async (text: string) => {
          const r = await reportToRsi({ user, project, text });
          // 预期内的失败 (额度超限 / RSI 未配置…) 以 reject 交给 handler, 与 guestOperation 的约定一致; HTTP 路由则用返回值
          // Expected failures (quota exceeded / RSI misconfigured…) reach the handler as a rejection, matching the guestOperation convention; the HTTP route uses the return value
          if (r && r.ok === false) throw Object.assign(new Error(r.error || 'RSI 投递失败'), { status: r.status, code: r.code });
          return r;
        }
      : undefined;
    const result = await invokeHandler({
      entry,
      username: actor,
      display_name: user?.display_name || profile?.display_name,
      ext_main_payload: ext_main_payload === undefined ? {} : ext_main_payload,
      guestStorageDir,
      business_billing: businessBilling,
      rsiReport,
      guestOperation: math && ['create_question', 'create_paper', 'ask_followup', 'delete_question'].includes(action)
        ? async (data: any) => {
          if (action === 'delete_question') {
            const guest = ownedGuest(data?.sessionId);
            if (!guest) return { found: false, terminated: false };
            await stopGuestAgent(guest.id, req);
            const session = Sessions.findByIdForUser(guest.session_id, guest.virtual_user_id);
            if (!session || session.project_id !== project.id) return { found: false, terminated: false };
            Sessions.permanentDelete(session.session_id);
            require('../services/mobius-agent-history').deleteSessionData(session.session_id);
            return { found: true, terminated: true };
          }
          if (typeof data?.content !== 'string' || !data.content || data.content.length > 250000) throw new Error('访客提示词无效');
          const guest = action === 'ask_followup' ? ownedGuest(data.sessionId) : undefined;
          if (action === 'ask_followup' && guest) {
            const executor = Users.findById(guest.virtual_user_id);
            const result = await runSessionMessage({ user: executor, guestBillingActor: user, sessionId: guest.session_id,
              content: data.content, inputText: data.question, hasInputText: true, requestId: data.requestId,
              source: 'extension.math-student.ask-followup', kind: MOBIUS_KIND.extension });
            return { ok: true, session_id: result.session_id };
          }
          if (action === 'ask_followup') {
            const prior = user && !ExtensionGuestRepo.findAgentBySessionId(data.sessionId)
              ? Sessions.findByIdForUser(data.sessionId, user.id) : undefined;
            if (!prior || prior.project_id !== project.id) throw new Error('该题没有可续聊的会话');
          }
          const created = await createGuestAgent({ extensionName: extension_name, req, input: data.question,
            prepared: { content: data.content, requestId: data.requestId } });
          const { id, session_id, project_id, issue_id, model } = created.agent;
          return { ok: true, id, session_id, project_id, issue_id, model };
        } : undefined,
      readSessionStatuses: math && ['list_questions', 'ask_followup'].includes(action)
        ? (items: unknown[]) => {
          const statuses = [];
          const seen = new Set<string>();
          for (const item of items.slice(0, 200)) {
            const { session_id, active } = (item || {}) as { session_id?: unknown; active?: unknown };
            if (typeof session_id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(session_id)) continue;
            if (seen.has(session_id)) continue;
            seen.add(session_id);
            const guest = ownedGuest(session_id);
            if (!guest) {
              // Legacy non-guest sessions: only read session metadata from the DB.
              // Never probe project bind_path or flag files outside the guest storage dir.
              const prior = user && !ExtensionGuestRepo.findAgentBySessionId(session_id)
                ? Sessions.findByIdForUser(session_id, user.id) : null;
              if (!prior || prior.project_id !== project.id) continue;
              statuses.push({ session_id, agent_status: prior.agent_status, last_agent_event: prior.last_agent_event, last_active: prior.last_active, runtime: null,
                ...(action === 'ask_followup' ? { round: 2 } : {}) });
              continue;
            }
            const session = Sessions.findByIdForUser(session_id, guest.virtual_user_id);
            if (!session || session.project_id !== project.id) continue;
            const { agent_status, last_agent_event, last_active } = session;
            const last = Date.parse(last_agent_event || last_active || '');
            let runtime = null;
            if (active === true || ['running', 'waiting'].includes(agent_status || '') || !last || Date.now() - last < 10 * 60 * 1000) {
              try {
                const { failed, working } = computeSessionRuntimeStatus({ session_id, model: session.model }, guestStorageDir || null);
                runtime = { failed, working };
              } catch { /* Keep the stored status when a runtime probe is unavailable. */ }
            }
            statuses.push({ session_id, agent_status, last_agent_event, last_active, runtime,
              ...(action === 'ask_followup' ? { round: getGroups(session_id).groups.length + 1 } : {}) });
          }
          return statuses;
        }
        : undefined,
    });
    if (result.__timeout) {
      res.status(504).json({ ok: false, error: 'handler timeout (>30s)' });
      return;
    }
    if (result.__oversize) {
      res.status(502).json({ ok: false, error: 'handler 返回值过大' });
      return;
    }
    if (result.__error) {
      const status = Number(result.status);
      res.status(Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500)
        .json({ ok: false, error: result.__error, code: result.code });
      return;
    }
    // 已登录且通过 requireExtensionAccess 的访客也可触发拓展自己的会话启动；
    // 会话归属、模型权限与计费在 runSessionMessage 内继续校验。
    // Logged-in guests admitted by requireExtensionAccess may start their own extension
    // sessions; ownership, model access and billing are still enforced by runSessionMessage.
    if (!user || math) {
      if (result.value && typeof result.value === 'object') delete result.value[POST_ACTIONS_KEY];
      res.json(result.value);
    } else {
      Object.assign(req, { user });
      res.json(await runPostActions(result.value, req));
    }
  } catch (e) {
    const err = e as Error & { status?: number };
    res.status(err.status || 500).json({ ok: false, error: err.message });
  }
});

invokeRouter.post('/upload', extensionAccess(req => req.query.extension_name), markUploadRoute, upload.single('file'), saveUpload, uploadErrorHandler);

// 拓展前端读取当前访客/用户的私有资产，统一挂在 /api/ext 白名单前缀下。
// GET /api/ext/asset/<name>/<rel>?token=<jwt>
// storage_layout=guests 的拓展读取 guest_storage_dir；其他拓展回退到 ext_data_dir/users/<user.id>。
// Extension frontends read their own private assets under the /api/ext allowlisted prefix.
invokeRouter.get('/asset/:name/*', extensionAccess(req => req.params.name), (req: express.Request, res: express.Response) => {
  const { user, profile, project, config } = res.locals.extensionAccess;
  const entry = registry.get(String(req.params.name || ''));
  if (!entry) {
    res.status(404).send('extension not found');
    return;
  }
  const rel = String((req.params as any)[0] || '').replace(/^\/+/, '');
  if (!rel || rel.split('/').some((seg) => seg === '..' || seg === '')) {
    res.status(400).send('bad path');
    return;
  }
  let root = '';
  if (entry.manifest?.storage_layout === 'guests') {
    try {
      root = user
        ? resolveGuestUserPaths(entry.name, user.id, config).storageDir
        : resolveGuestPaths(entry.name, profile.guest_uuid, config).storageDir;
    } catch {
      res.status(400).send('bad storage root');
      return;
    }
  } else if (user) {
    root = path.join(entry.data_dir, 'users', safeUserSegment(user.id));
  } else {
    res.status(403).send('forbidden');
    return;
  }
  const lexical = safeResolveUnder(root, rel);
  const abs = lexical ? realAssetWithin(root, lexical) : null;
  if (!abs || !fs.statSync(abs).isFile()) {
    res.status(404).send('not found');
    return;
  }
  const ext = path.extname(abs).toLowerCase();
  const allowed = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.mp4', '.webm', '.mov', '.m4v', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md', '.csv', '.rtf', '.zip']);
  if (!allowed.has(ext)) {
    res.status(403).send('mime not allowed');
    return;
  }
  const mime = MIME[ext];
  if (!mime) {
    res.status(403).send('mime not allowed');
    return;
  }
  res.set('content-type', mime);
  res.set('x-content-type-options', 'nosniff');
  // SVG 走严格 CSP, 防 svg xss（与拓展静态资源路由一致）.
  // Strict CSP for SVG to prevent SVG XSS (same policy as the extension static route).
  if (ext === '.svg') res.set('content-security-policy', SVG_CSP);
  if (ext === '.zip') {
    const filename = path.basename(abs);
    res.set('content-disposition', `attachment; filename="download.zip"; filename*=UTF-8''${encodeURIComponent(filename)}`);
  }
  streamAssetWithRange(req, res, abs, `ext-asset/${rel}`, 'private, max-age=604800, immutable');
});
invokeRouter.get('/static/:name/*', extensionAccess(req => req.params.name), (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  void serveExtension(req, res, String(req.params.name), String(req.params[0] || '')).catch(next);
});

// ===== static router (/extension/<name>/*) =====
const staticRouter = express.Router();

// 共用 SDK: /extension/_sdk/ext.js
// 拓展前端 import 'window.__EXT_NAME__' 跟调用 /api/ext 的最小封装.
const SDK_JS = [
  '// auto-generated by mobius extension system',
  'export async function extCall(payload) {',
  '  const token = localStorage.getItem("cc-token") || "";',
  '  const r = await fetch("/api/ext/action", {',
  '    method: "POST",',
  '    credentials: "include",',
  '    headers: {',
  '      "content-type": "application/json",',
  '      "authorization": token ? ("Bearer " + token) : "",',
  '    },',
  '    body: JSON.stringify({',
  '      extension_name: window.__EXT_NAME__,',
  '      ext_main_payload: payload || {},',
  '    }),',
  '  });',
  '  let data; try { data = await r.json(); } catch { data = { ok: false, error: "bad json" }; }',
  '  if (!r.ok) throw Object.assign(new Error(data.error || ("ext_call " + r.status)), { status: r.status, data });',
  '  return data;',
  '}',
  '',
  'export function extName() { return window.__EXT_NAME__; }',
  '',
  'export async function extUpload(file, extra) {',
  '  const token = localStorage.getItem("cc-token") || "";',
  '  const form = new FormData();',
  '  form.append("file", file);',
  '  if (extra && typeof extra === "object") {',
  '    for (const [k, v] of Object.entries(extra)) form.append(k, typeof v === "string" ? v : JSON.stringify(v));',
  '  }',
  '  const r = await fetch("/api/ext/upload?extension_name=" + encodeURIComponent(window.__EXT_NAME__), {',
  '    method: "POST",',
  '    credentials: "include",',
  '    headers: token ? { "authorization": "Bearer " + token } : {},',
  '    body: form,',
  '  });',
  '  let data; try { data = await r.json(); } catch { data = { ok: false, error: "bad json" }; }',
  '  if (!r.ok) throw Object.assign(new Error(data.error || ("ext_upload " + r.status)), { status: r.status, data });',
  '  return data;',
  '}',
  '',
].join('\n');

const sendExtSdk: express.RequestHandler = (_req, res) => {
  res.set('content-type', 'application/javascript; charset=utf-8');
  // SDK 随 mobius 部署变更, 非哈希文件名 → 1h 缓存, 到期重验.
  // SDK changes with Mobius deploys; non-hashed URL is cached for 1h and revalidated.
  res.set('cache-control', 'public, max-age=3600');
  res.send(SDK_JS);
};
// Guard allows /extension/_ext/*; keep /extension/_sdk/* for backwards compatibility.
// guard 白名单为 /extension/_ext/*；_sdk 路径保留兼容旧拓展。
staticRouter.get('/_sdk/ext.js', sendExtSdk);
staticRouter.get('/_ext/ext.js', sendExtSdk);

const DESKTOP_PAGE_ACTIONS_FILE = path.join(__dirname, '..', 'assets', 'desktop-page-actions.js');
const RSI_WIDGET_FILE = path.join(__dirname, '..', 'assets', 'extension-rsi-widget.js');
const LOGIN_WIDGET_FILE = path.join(__dirname, '..', 'assets', 'extension-login-widget.js');
const DESIGNER_EYE_PUBLIC_DIR = path.join(PUBLIC_DIR, 'designer-eye');

const sendDesktopPageActions: express.RequestHandler = (_req, res) => {
  res.set('content-type', 'application/javascript; charset=utf-8');
  res.set('cache-control', 'public, max-age=300');
  res.sendFile(DESKTOP_PAGE_ACTIONS_FILE);
};
staticRouter.get('/_sdk/desktop-page-actions.js', sendDesktopPageActions);
staticRouter.get('/_ext/desktop-page-actions.js', sendDesktopPageActions);

const sendRsiWidget: express.RequestHandler = (_req, res) => {
  res.set('content-type', 'application/javascript; charset=utf-8');
  res.set('cache-control', 'no-cache');
  res.sendFile(RSI_WIDGET_FILE);
};
staticRouter.get('/_sdk/rsi-widget.js', sendRsiWidget);
staticRouter.get('/_ext/rsi-widget.js', sendRsiWidget);

const sendLoginWidget: express.RequestHandler = (_req, res) => {
  res.set('content-type', 'application/javascript; charset=utf-8');
  res.set('cache-control', 'no-cache');
  res.sendFile(LOGIN_WIDGET_FILE);
};
staticRouter.get('/_sdk/login-widget.js', sendLoginWidget);
staticRouter.get('/_ext/login-widget.js', sendLoginWidget);

const designerEyeStatic = express.static(DESIGNER_EYE_PUBLIC_DIR, {
  etag: true,
  lastModified: true,
  fallthrough: false,
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  },
});
staticRouter.use('/_sdk/designer-eye', designerEyeStatic);
staticRouter.use('/_ext/designer-eye', designerEyeStatic);

// RSI 面板右侧进度图: 独立打包的 React 画布 (frontend/scripts/build-rsi-graph.mjs → public/rsi-graph/),
// 由 rsi-widget.js 用 iframe 加载. 文件名不带哈希 → no-cache 每次校验 (ETag 命中走 304);
// 路径必须在 /extension/ 下, only-guest 模式普通用户才够得着 (根路径 /assets 会被门禁 403).
// Right-hand progress graph of the RSI panel: a standalone React canvas bundle
// (frontend/scripts/build-rsi-graph.mjs → public/rsi-graph/) loaded by rsi-widget.js inside an iframe.
// Unhashed file names → no-cache revalidation (ETag hits return 304); the path must stay under
// /extension/ so only-guest mode users can reach it (root /assets paths are gated with 403).
const RSI_GRAPH_PUBLIC_DIR = path.join(PUBLIC_DIR, 'rsi-graph');
const rsiGraphStatic = express.static(RSI_GRAPH_PUBLIC_DIR, {
  index: 'index.html',
  fallthrough: false,
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  },
});
staticRouter.use('/_ext/rsi-graph', rsiGraphStatic);

// /extension/<name>/        → loading 或 index.html (注入 window.__EXT_NAME__)
// /extension/<name>/<asset> → dist/<asset> (mime 白名单)
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.mjs':  'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg':  'image/svg+xml; charset=utf-8',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif':  'image/gif',
  '.woff2':'font/woff2',
  '.wasm': 'application/wasm',
  '.ico':  'image/x-icon',
  '.map':  'application/json; charset=utf-8',
  '.mp4':  'video/mp4',
  '.webm': 'video/webm',
  '.mov':  'video/quicktime',
  '.m4v':  'video/mp4',
  '.ogg':  'video/ogg',
  '.pdf':  'application/pdf',
  '.doc':  'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls':  'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt':  'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt':  'text/plain; charset=utf-8',
  '.md':   'text/markdown; charset=utf-8',
  '.csv':  'text/csv; charset=utf-8',
  '.rtf':  'application/rtf',
  '.zip':  'application/zip',
};

/*
 * 上传/生成物里的 SVG 是"用户可控的标记语言"，与本仓库 static-share.ts 的公开分享页同一类。
 * default-src 'none' 已经封掉脚本，但 base-uri / form-action 不受 default-src 约束，
 * 补上 sandbox + 这两项，避免 SVG 在真实域名下做无脚本的界面伪造。
 * SVGs served from user data are attacker-controlled markup, same class as static-share.ts pages.
 * default-src 'none' already blocks scripts; base-uri/form-action are not covered by default-src,
 * so add sandbox plus those two to stop script-free UI spoofing under the real origin.
 */
const SVG_CSP = "default-src 'none'; sandbox; base-uri 'none'; form-action 'none'";

function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function desktopHostBarInjection(title: string): string {
  return `
<script src="/extension/_sdk/desktop-page-actions.js"></script>
<style id="mobius-desktop-hostbar-style">
  .mobius-desktop-hostbar {
    position: fixed !important;
    top: 0 !important;
    left: 0 !important;
    right: 0 !important;
    height: 48px !important;
    z-index: 2147483000 !important;
    display: flex !important;
    align-items: stretch !important;
    gap: 8px !important;
    box-sizing: border-box !important;
    padding: 0 20px !important;
    pointer-events: none !important;
    color: #e5e7eb !important;
    background: rgba(10, 14, 22, 0.82) !important;
    border-bottom: 1px solid rgba(148, 163, 184, 0.18) !important;
    box-shadow: 0 10px 32px rgba(2, 6, 23, 0.22) !important;
    backdrop-filter: blur(16px) saturate(1.12) !important;
    -webkit-backdrop-filter: blur(16px) saturate(1.12) !important;
    font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif !important;
    user-select: none !important;
  }
  body.mobius-desktop-hostbar-active {
    padding-top: 48px !important;
    box-sizing: border-box !important;
  }
  .mobius-desktop-hostbar--mac {
    padding-left: 78px !important;
  }
  .mobius-desktop-hostbar * {
    box-sizing: border-box !important;
  }
  .mobius-desktop-hostbar__button {
    all: unset !important;
    pointer-events: auto !important;
    height: 48px !important;
    min-width: 38px !important;
    display: inline-flex !important;
    align-items: center !important;
    justify-content: center !important;
    gap: 6px !important;
    border-radius: 0 !important;
    color: inherit !important;
    cursor: pointer !important;
    transition: background 0.12s ease, color 0.12s ease !important;
  }
  .mobius-desktop-hostbar__button {
    width: 38px !important;
  }
  .mobius-desktop-hostbar__button:hover {
    background: rgba(148, 163, 184, 0.15) !important;
  }
  .mobius-desktop-hostbar__button--close:hover {
    background: #e81123 !important;
    color: #fff !important;
  }
  .mobius-desktop-hostbar svg {
    width: 14px !important;
    height: 14px !important;
    flex: none !important;
  }
  .mobius-desktop-hostbar__title {
    pointer-events: none !important;
    min-width: 0 !important;
    max-width: min(360px, 42vw) !important;
    align-self: center !important;
    overflow: hidden !important;
    text-overflow: ellipsis !important;
    white-space: nowrap !important;
    color: rgba(226, 232, 240, 0.86) !important;
    font-size: 12px !important;
    font-weight: 600 !important;
    letter-spacing: 0 !important;
  }
  .mobius-desktop-hostbar__drag {
    pointer-events: auto !important;
    flex: 1 1 auto !important;
    min-width: 24px !important;
    height: 48px !important;
    cursor: grab !important;
  }
  .mobius-desktop-hostbar--mac .mobius-desktop-hostbar__drag {
    cursor: default !important;
  }
  .mobius-desktop-hostbar__controls {
    display: inline-flex !important;
    align-items: stretch !important;
    flex: none !important;
    pointer-events: auto !important;
    margin-right: -14px !important;
  }
  .mobius-desktop-hostbar mobius-desktop-page-actions {
    --mobius-page-actions-hover: rgba(148, 163, 184, 0.15);
    --mobius-page-actions-bg: #111827;
    --mobius-page-actions-border: rgba(148, 163, 184, 0.24);
    --mobius-page-actions-color: #e5e7eb;
  }
  .mobius-desktop-hostbar--mac .mobius-desktop-hostbar__controls {
    display: none !important;
  }
  .mobius-desktop-hostbar__max-restore {
    display: none !important;
  }
  .mobius-desktop-hostbar--maximized .mobius-desktop-hostbar__max {
    display: none !important;
  }
  .mobius-desktop-hostbar--maximized .mobius-desktop-hostbar__max-restore {
    display: block !important;
  }
  @media (max-width: 640px) {
    .mobius-desktop-hostbar {
      padding-left: 12px !important;
      padding-right: 12px !important;
    }
    .mobius-desktop-hostbar--mac {
      padding-left: 78px !important;
    }
    .mobius-desktop-hostbar__title {
      display: none !important;
    }
  }
</style>
<script>
(() => {
  const TITLE = ${scriptJson(title)};
  const md = window.mobiusDesktop;
  if (!md || !md.isDesktop) return;
  const isMac = /Mac/i.test(navigator.platform || '');
  const ready = (fn) => {
    if (document.body) fn();
    else document.addEventListener('DOMContentLoaded', fn, { once: true });
  };
  ready(() => {
    if (document.querySelector('.mobius-desktop-hostbar')) return;
    const bar = document.createElement('div');
    bar.className = 'mobius-desktop-hostbar' + (isMac ? ' mobius-desktop-hostbar--mac' : '');
    bar.innerHTML = [
      '<div class="mobius-desktop-hostbar__title"></div>',
      '<div class="mobius-desktop-hostbar__drag" data-action="drag" aria-hidden="true"></div>',
      '<mobius-desktop-page-actions back-fallback="/" welcome-path="/welcome" visualization-path="/u/mobius/mobius_overview_cluster"></mobius-desktop-page-actions>',
      '<div class="mobius-desktop-hostbar__controls" aria-label="窗口控制">',
      '  <button type="button" class="mobius-desktop-hostbar__button" data-action="minimize" title="最小化" aria-label="最小化"><svg viewBox="0 0 11 11" aria-hidden="true"><rect y="4.6" width="11" height="1.8" fill="currentColor"/></svg></button>',
      '  <button type="button" class="mobius-desktop-hostbar__button" data-action="maximize" title="最大化" aria-label="最大化"><svg class="mobius-desktop-hostbar__max" viewBox="0 0 11 11" aria-hidden="true"><rect x="0.7" y="0.7" width="9.6" height="9.6" fill="none" stroke="currentColor" stroke-width="1"/></svg><svg class="mobius-desktop-hostbar__max-restore" viewBox="0 0 11 11" aria-hidden="true"><rect x="1" y="3.2" width="6.4" height="6.4" fill="none" stroke="currentColor" stroke-width="1"/><path d="M3.2 3.2 V1 H9.6 V7.4 H7.4" fill="none" stroke="currentColor" stroke-width="1"/></svg></button>',
      '  <button type="button" class="mobius-desktop-hostbar__button mobius-desktop-hostbar__button--close" data-action="close" title="关闭" aria-label="关闭"><svg viewBox="0 0 11 11" aria-hidden="true"><path d="M0.5 0.5 L10.5 10.5 M10.5 0.5 L0.5 10.5" stroke="currentColor" stroke-width="1.2"/></svg></button>',
      '</div>',
    ].join('');
    const titleEl = bar.querySelector('.mobius-desktop-hostbar__title');
    if (titleEl) titleEl.textContent = TITLE || document.title || 'Mobius';
    document.body.prepend(bar);
    document.body.classList.add('mobius-desktop-hostbar-active');

    const endDrag = () => { try { void md.windowEndDrag?.(); } catch (_) {} };
    const startDrag = (event) => {
      if (isMac) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      event.preventDefault();
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch (_) {}
      try { void md.windowStartDrag?.(); } catch (_) {}
      window.addEventListener('pointerup', endDrag, { once: true });
      window.addEventListener('blur', endDrag, { once: true });
    };
    const setMaximized = (maximized) => {
      bar.classList.toggle('mobius-desktop-hostbar--maximized', !!maximized);
      const btn = bar.querySelector('[data-action="maximize"]');
      if (btn) {
        btn.setAttribute('title', maximized ? '还原' : '最大化');
        btn.setAttribute('aria-label', maximized ? '还原' : '最大化');
      }
    };

    bar.querySelector('[data-action="minimize"]')?.addEventListener('click', () => { try { void md.windowMinimize?.(); } catch (_) {} });
    bar.querySelector('[data-action="maximize"]')?.addEventListener('click', () => {
      try {
        Promise.resolve(md.windowToggleMaximize?.()).then((r) => {
          if (r && typeof r === 'object' && 'maximized' in r) setMaximized(!!r.maximized);
        }).catch(() => {});
      } catch (_) {}
    });
    bar.querySelector('[data-action="close"]')?.addEventListener('click', () => { try { void md.windowClose?.(); } catch (_) {} });
    const drag = bar.querySelector('[data-action="drag"]');
    drag?.addEventListener('pointerdown', startDrag);
    drag?.addEventListener('pointerup', endDrag);
    drag?.addEventListener('pointercancel', endDrag);
    drag?.addEventListener('dblclick', () => { if (!isMac) { try { void md.windowToggleMaximize?.(); } catch (_) {} } });
    try { Promise.resolve(md.windowIsMaximized?.()).then(setMaximized).catch(() => {}); } catch (_) {}
    try { md.onMaximizeChange?.(setMaximized); } catch (_) {}
  });
})();
</script>`;
}

// 扩展页是独立前端（不含 mobius React SPA → 不含 DesktopTabBar 组件）。
// 这里用原生 DOM 注入一个底部 tab 栏（与 mobius 页的 desktop-tab-bar 视觉/行为一致），
// 调 preload 桥 md.getTabs/switchTab/onTabsChanged/newTab/closeTab，让扩展页也能切换/新建/关闭 tab。
function desktopTabBarInjection(): string {
  return `
<style id="mobius-desktop-tabbar-style">
  .mobius-desktop-tabbar {
    position: fixed !important; bottom: 16px !important; left: 16px !important;
    z-index: 2147483000 !important; display: flex !important; align-items: center !important;
    gap: 4px !important; padding: 6px !important; border-radius: 12px !important;
    background: rgba(10, 14, 22, 0.82) !important; border: 1px solid rgba(148, 163, 184, 0.18) !important;
    box-shadow: 0 10px 32px rgba(2, 6, 23, 0.22) !important;
    backdrop-filter: blur(16px) saturate(1.12) !important; -webkit-backdrop-filter: blur(16px) saturate(1.12) !important;
    font-family: ui-sans-serif, system-ui, -apple-system, sans-serif !important;
    user-select: none !important; max-width: calc(100vw - 32px) !important;
  }
  .mobius-desktop-tabbar__tab {
    display: inline-flex !important; align-items: center !important; gap: 6px !important;
    max-width: 180px !important; padding: 6px 10px !important; border-radius: 8px !important;
    border: 1px solid transparent !important; background: transparent !important;
    color: rgba(226, 232, 240, 0.7) !important; cursor: pointer !important;
    transition: background 0.12s ease, border-color 0.12s ease !important;
  }
  .mobius-desktop-tabbar__tab:hover { background: rgba(148, 163, 184, 0.15) !important; }
  .mobius-desktop-tabbar__tab--active {
    border-color: #3b82f6 !important; background: rgba(148, 163, 184, 0.18) !important; color: #e5e7eb !important;
  }
  .mobius-desktop-tabbar__label {
    font-size: 12px !important; font-weight: 500 !important; overflow: hidden !important;
    text-overflow: ellipsis !important; white-space: nowrap !important; max-width: 140px !important;
  }
  .mobius-desktop-tabbar__close, .mobius-desktop-tabbar__new {
    all: unset !important; display: inline-flex !important; align-items: center !important;
    justify-content: center !important; border-radius: 6px !important; cursor: pointer !important; color: inherit !important;
  }
  .mobius-desktop-tabbar__close { width: 16px !important; height: 16px !important; opacity: 0.6 !important; }
  .mobius-desktop-tabbar__close:hover { background: rgba(148, 163, 184, 0.25) !important; opacity: 1 !important; }
  .mobius-desktop-tabbar__new { width: 28px !important; height: 28px !important; color: rgba(226, 232, 240, 0.7) !important; }
  .mobius-desktop-tabbar__new:hover { background: rgba(148, 163, 184, 0.15) !important; }
  .mobius-desktop-tabbar svg { width: 14px !important; height: 14px !important; flex: none !important; }
</style>
<script>
(() => {
  const md = window.mobiusDesktop;
  if (!md || !md.isDesktop || !md.getTabs || !md.switchTab) return;
  const ready = (fn) => { if (document.body) fn(); else document.addEventListener('DOMContentLoaded', fn, { once: true }); };
  const labelOf = (t) => (t.title && String(t.title).trim()) ? String(t.title) : decodeURIComponent((t.url || '').replace(/[?#].*$/, '').split('/').filter(Boolean).pop() || '页面');
  const X_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
  const PLUS_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg>';
  let state = { tabs: [], activeId: null };
  const render = () => {
    ready(() => {
      let bar = document.querySelector('.mobius-desktop-tabbar');
      if (!bar) { bar = document.createElement('div'); bar.className = 'mobius-desktop-tabbar'; document.body.appendChild(bar); }
      bar.innerHTML = '';
      state.tabs.forEach((t) => {
        const el = document.createElement('div');
        el.className = 'mobius-desktop-tabbar__tab' + (t.id === state.activeId ? ' mobius-desktop-tabbar__tab--active' : '');
        el.title = labelOf(t);
        const lbl = document.createElement('span'); lbl.className = 'mobius-desktop-tabbar__label'; lbl.textContent = labelOf(t); el.appendChild(lbl);
        const close = document.createElement('button'); close.type = 'button'; close.className = 'mobius-desktop-tabbar__close'; close.title = '关闭标签页'; close.setAttribute('aria-label', '关闭标签页'); close.innerHTML = X_SVG;
        close.addEventListener('click', (e) => { e.stopPropagation(); try { void md.closeTab?.(t.id); } catch (_) {} });
        el.appendChild(close);
        el.addEventListener('click', (e) => { if (e.target.closest('.mobius-desktop-tabbar__close')) return; try { void md.switchTab?.(t.id); } catch (_) {} });
        bar.appendChild(el);
      });
      const plus = document.createElement('button'); plus.type = 'button'; plus.className = 'mobius-desktop-tabbar__new'; plus.title = '新建标签页'; plus.setAttribute('aria-label', '新建标签页'); plus.innerHTML = PLUS_SVG;
      plus.addEventListener('click', () => { try { void md.newTab?.(); } catch (_) {} });
      bar.appendChild(plus);
    });
  };
  const update = (tabs, activeId) => { state = { tabs: tabs || [], activeId: activeId || null }; render(); };
  try { Promise.resolve(md.getTabs()).then((tabs) => Promise.resolve(md.getActiveTabId?.()).then((activeId) => update(tabs, activeId)).catch(() => update(tabs, null))).catch(() => {}); } catch (_) {}
  try { md.onTabsChanged?.((tabs, activeId) => update(tabs, activeId)); } catch (_) {}
})();
</script>`;
}

function injectDesktopHostBar(html: string, title: string, extensionName?: string): string {
  // 拓展是独立 HTML 文档，不经过 Mobius React App。设计师之眼、RSI 反馈挂件与桌面宿主栏一样
  // 必须在服务 index.html 时统一注入，才能覆盖纯静态、Vite/React 和首次编译 loading 页。
  // 使用 defer 经典加载器，确保页面自带 import map 已解析后再启动 Designer Eye 模块图。
  // designer-eye/index.js 内部另有 window 单例保护。
  const designerEyeInjection = buildDesignerEyeLoaderInjection();
  const loginInjection = extensionName ? buildExtensionLoginInjection(extensionName) : '';
  const rsiInjection = extensionName ? buildExtensionRsiInjection(extensionName) : '';
  const injection = designerEyeInjection + desktopHostBarInjection(title) + desktopTabBarInjection() + loginInjection + rsiInjection;
  if (/<head([^>]*)>/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, `<head$1>\n${injection}`);
  }
  return `${injection}\n${html}`;
}

function buildLoadingHtml(entry: any): string {
  const safeName = String(entry.name).replace(/[^a-z0-9-]/g, '');
  return injectDesktopHostBar(`<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${entry.display_name} - 加载中</title>
<style>
  html,body{height:100%;margin:0;background:#0b0f17;color:#cbd5e1;font-family:system-ui,sans-serif}
  .wrap{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px}
  .title{font-size:16px;font-weight:600;color:#e2e8f0}
  .desc{font-size:13px;color:#94a3b8;max-width:480px;text-align:center;line-height:1.6}
  .spin{width:28px;height:28px;border:3px solid #1e293b;border-top-color:#60a5fa;border-radius:50%;animation:s 0.8s linear infinite}
  @keyframes s{to{transform:rotate(360deg)}}
  .log{margin-top:12px;font-family:ui-monospace,monospace;font-size:11px;color:#64748b;max-width:560px;white-space:pre-wrap;text-align:left}
</style>
</head><body>
<div class="wrap">
  <div class="spin"></div>
  <div class="title">正在准备拓展: ${entry.display_name}</div>
  <div class="desc">首次访问需要编译前端代码, 通常需要 10-30 秒. 编译失败请联系管理员重试.</div>
  <div class="log" id="log"></div>
</div>
<script>
const NAME = ${JSON.stringify(safeName)};
let lastTail = '';
async function tick() {
  try {
    const token = localStorage.getItem('cc-token') || '';
    const r = await fetch('/api/extensions/' + NAME + '/build-status', {
      credentials: 'include',
      headers: token ? { 'authorization': 'Bearer ' + token } : {},
    });
    if (r.status === 401) { document.getElementById('log').textContent = '需要登录 (主前端登录后再访问)'; return; }
    const data = await r.json();
    if (data.state === 'ready') { location.reload(); return; }
    if (data.state === 'error') {
      document.getElementById('log').textContent = '编译失败:\\n' + (data.log_tail || '(无日志)');
      return;
    }
    if (data.log_tail && data.log_tail !== lastTail) {
      lastTail = data.log_tail;
      document.getElementById('log').textContent = data.log_tail;
    }
  } catch (e) { /* keep polling */ }
  setTimeout(tick, 1500);
}
tick();
</script>
</body></html>`, `${entry.display_name || entry.name} - 加载中`, entry.name);
}

function safeResolveAsset(distDir: string, rel: string): string | null {
  const abs = path.resolve(distDir, rel.replace(/^\/+/, ''));
  return isWithin(distDir, abs) ? abs : null;
}

// 单一 handler 处理 /extension/<name> 和 /extension/<name>/<rel>...
// 区分:
//   - 无尾斜杠的 /<name>            → 301 → /<name>/
//   - 尾斜杠的 /<name>/             → 视为 index
//   - /<name>/<rel>                  → rel 资源
//
// 必须先注册 /:name/* 路由 (匹配 /<name>/...), 否则 /:name 会先吃掉 /<name>/.
staticRouter.get('/:name/*', async (req: express.Request, res: express.Response) => {
  // /<name>/<rel> 走资源/index 分支 (rel='' 即尾斜杠 → index)
  const rel = (req.params as any)[0] || '';
  await serveExtension(req, res, String(req.params.name), rel);
});

staticRouter.get('/:name', (req: express.Request, res: express.Response) => {
  // /<name> (无尾斜杠) → 301 到 /<name>/
  res.redirect(301, `/extension/${req.params.name}/`);
});

async function serveExtension(req: express.Request, res: express.Response, name: string, rel: string): Promise<void> {
  if (!registry.EXT_NAME_RE.test(name)) {
    res.status(400).send('bad extension name');
    return;
  }
  const entry = registry.get(name);
  if (!entry) {
    res.status(404).send('extension not found');
    return;
  }

  const distDir = path.join(entry.frontend_dir, 'dist');
  const isIndex = !rel || rel === '' || rel === '/' || rel.endsWith('/');

  // dist 不存在 → 入队编译并返回 loading 页
  const distExists = fs.existsSync(path.join(distDir, 'index.html'));
  if (!distExists) {
    buildPipeline.enqueue(entry);
    if (isIndex) {
      res.set('content-type', 'text/html; charset=utf-8');
      res.send(buildLoadingHtml(entry));
      return;
    }
    res.status(503).send('extension not built yet');
    return;
  }

  // index.html: 注入 window.__EXT_NAME__
  if (isIndex) {
    const indexPath = path.join(distDir, 'index.html');
    try {
      const html = fs.readFileSync(indexPath, 'utf8');
      const withExtName = html.replace(
        /<head([^>]*)>/i,
        `<head$1>\n<script>window.__EXT_NAME__=${JSON.stringify(name)};</script>`
      );
      const injected = injectDesktopHostBar(withExtName, entry.display_name || name, name);
      res.set('content-type', 'text/html; charset=utf-8');
      // 缓存安全: 用 no-store, 避免开发期 dist 重建后浏览器拿到老 html.
      res.set('cache-control', 'no-store');
      res.send(injected);
      return;
    } catch (e) {
      const err = e as Error;
      res.status(500).send('failed to read index.html: ' + err.message);
      return;
    }
  }

  // 普通静态资源
  const lexical = safeResolveAsset(distDir, rel);
  if (!lexical) {
    res.status(400).send('bad path');
    return;
  }
  let abs = realAssetWithin(distDir, lexical);
  if (!abs) {
    // Next.js 静态导出等 SPA 框架把 page 存为 <name>.html, 链接可能不带 .html 后缀.
    // 仅对"无扩展名"路径尝试补 .html, assets (.css/.js/.png 等) 不受影响.
    if (path.extname(rel) !== '') {
      res.status(404).send('not found');
      return;
    }
    abs = realAssetWithin(distDir, `${lexical}.html`);
    if (!abs) {
      res.status(404).send('not found');
      return;
    }
  }
  if (!fs.statSync(abs).isFile()) {
    res.status(404).send('not found');
    return;
  }
  const ext = path.extname(abs).toLowerCase();
  const mime = MIME[ext];
  if (!mime) {
    res.status(403).send('mime not allowed');
    return;
  }
  res.set('content-type', mime);
  res.set('x-content-type-options', 'nosniff');
  // SVG 走严格 CSP, 防 svg xss
  if (ext === '.svg') res.set('content-security-policy', SVG_CSP);
  streamAssetWithRange(req, res, abs, rel);
}

// 拓展静态资源 Cache-Control 分级:
//   - vite/Next 内容哈希产物 (dist/assets/*, dist/_next/static/*) → 1 年 immutable, 文件名变即内容变;
//   - 其他 (媒体 mp4/webm, SDK 等) → 1 小时缓存, 到期后靠 ETag 重验 (304).
function extensionAssetCacheControl(rel: string): string {
  const r = String(rel || '').replace(/^\/+/, '');
  if (r.startsWith('assets/') || r.startsWith('_next/static/') || r.startsWith('static/')) {
    return 'public, max-age=31536000, immutable';
  }
  return 'public, max-age=3600';
}

// 静态资源带 HTTP Range 支持 — 浏览器 <video>/<audio> 必须靠 Range 分块流式播放,
// 否则会卡在缓冲(对大视频尤甚). 同时补 Content-Length / Accept-Ranges 头.
// rel (URL 相对路径) 用于判定内容哈希分级缓存.
function streamAssetWithRange(
  req: express.Request,
  res: express.Response,
  abs: string,
  rel: string = '',
  cacheControlOverride = ''
): void {
  let stat: fs.Stats;
  try { stat = fs.statSync(abs); } catch {
    res.status(404).send('not found');
    return;
  }
  if (!stat.isFile()) {
    res.status(404).send('not found');
    return;
  }
  // 响应头声明什么类型就是什么类型: 用户上传的文件内容不可信, 禁止浏览器按内容嗅探改判类型.
  // Serve exactly the declared type: uploaded bytes are untrusted, so browsers must not sniff another type.
  res.set('x-content-type-options', 'nosniff');
  const total = stat.size;

  // ── 缓存: ETag (size+mtime 弱校验) + Last-Modified + 分级 Cache-Control ──
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  res.set('etag', etag);
  res.set('last-modified', stat.mtime.toUTCString());
  res.set('cache-control', cacheControlOverride || extensionAssetCacheControl(rel));
  // 条件 GET: If-None-Match 命中 → 304, 省整个响应体. 必须在 Range 处理之前.
  // 浏览器对 video Range 请求走 If-Range (而非 If-None-Match), 故此处 304 不影响 206 分片播放.
  const inm = req.headers['if-none-match'];
  if (inm && String(inm).split(',').some((v) => { const t = v.trim(); return t === etag || t === '*'; })) {
    res.status(304).end();
    return;
  }

  res.set('accept-ranges', 'bytes');

  const rangeHdr = (req.headers.range || (req.headers as any)['range']) as string | undefined;
  if (!rangeHdr) {
    res.set('content-length', String(total));
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(abs).pipe(res);
    return;
  }
  // 解析 Range: bytes=start-end
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHdr).trim());
  if (!m) {
    res.set('content-range', `bytes */${total}`);
    res.status(416).end();
    return;
  }
  let start = m[1] === '' ? NaN : parseInt(m[1], 10);
  let end = m[2] === '' ? NaN : parseInt(m[2], 10);
  if (Number.isNaN(start) && Number.isNaN(end)) {
    res.set('content-range', `bytes */${total}`);
    res.status(416).end();
    return;
  }
  // 后缀式: bytes=-N → 最后 N 字节
  if (Number.isNaN(start)) {
    start = Math.max(0, total - (end as number));
    end = total - 1;
  }
  // 开放式: bytes=N- → 到末尾
  if (Number.isNaN(end)) end = total - 1;
  if (start > end || start < 0 || end >= total) {
    res.set('content-range', `bytes */${total}`);
    res.status(416).end();
    return;
  }
  const length = end - start + 1;
  res.status(206);
  res.set('content-range', `bytes ${start}-${end}/${total}`);
  res.set('content-length', String(length));
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(abs, { start, end }).pipe(res);
}

// SPA 框架 (如 Next.js) 静态导出的 chunk/runtime 走根路径 /_next/static/...,
// 不带 /extension/<name>/ 前缀 — webpack/runtime 直接拼绝对路径, 跟它所挂的
// HTML 路径无关. 如果只走 /extension/<name>/ 路由, 浏览器在加载
// /extension/jsoncrack/editor 时会发起 /_next/static/chunks/2591.<hash>.js
// 这种 unprefixed 请求, 当前 mobius 路由不知道, 落到 catchall 被退回
// 主前端的 index.html (text/html), 浏览器拿不到 JS, 报
// "Loading chunk 2591 failed" 这类错.
//
// 兜底: 把 /_next/* 也接进 extension 注册中心, 遍历所有 extension 的
// frontend/dist/_next/<rel>, 第一个匹配的静态文件直接返回. 多 extension
// 同名文件按 registry 顺序, 通常不会冲突; 必要的时候再用 Referer 锁定.
const unprefixedNextRouter = express.Router();
unprefixedNextRouter.get('/*', (req: express.Request, res: express.Response) => {
  const rel = (String((req.params as any)[0] || '')).replace(/^\/+/, '');
  if (!rel) {
    res.status(404).send('not found');
    return;
  }
  // 防穿越: 只允许 _next/static, _next/data 这类合法子路径
  if (rel.split('/').some((seg) => seg === '..' || seg === '')) {
    res.status(400).send('bad path');
    return;
  }
  for (const entry of registry.getAll() as any[]) {
    if (!entry?.frontend_dir) continue;
    const distDir = path.join(entry.frontend_dir, 'dist');
    const nextRoot = path.resolve(distDir, '_next');
    const lexical = path.resolve(nextRoot, rel);
    if (!isWithin(nextRoot, lexical)) continue;
    const abs = realAssetWithin(nextRoot, lexical);
    if (abs && fs.statSync(abs).isFile()) {
      const ext = path.extname(abs).toLowerCase();
      const mime = MIME[ext];
      if (!mime) {
        res.status(403).send('mime not allowed');
        return;
      }
      res.set('content-type', mime);
      res.set('x-content-type-options', 'nosniff');
      // Next.js _next/static/* 为内容哈希产物 → immutable; 其余 _next/* → 1h 重验.
      res.set('cache-control', extensionAssetCacheControl('_next/' + rel));
      fs.createReadStream(abs).pipe(res);
      return;
    }
  }
  res.status(404).send('not found');
});

export { metaRouter, invokeRouter, staticRouter, unprefixedNextRouter };
