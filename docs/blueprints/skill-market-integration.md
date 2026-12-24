# 极简模式接入 NutshellAI 技能市场 — 实现方案（v2 · 对齐正式接口）

> 日期：2026-11-12 ｜ 范围：Mobius 技能体系（极简模式 + 常规模式 + 后端 skills 路由）
> 接口：NutshellAI 技能市场开放接口 v0.2（生产 `https://live.nutshellai.cn/open/v1`）
> 状态：方案评审稿（未改代码）
>
> 目标：在**不改动 Mobius 内部技能编辑方式**的前提下，把 NutshellAI 技能市场接入
> Mobius 的技能新建 / 技能库整理 / 会话注入链路。

---

## 1. 结论先行

| 问题 | 方案 |
|---|---|
| 技能市场入口放哪 | **极简模式左栏底部「记忆与技能」升级为「技能与记忆」中心**，内部三 Tab：`技能` / `记忆` / `技能市场`。不新增一级导航。常规模式 `SkillsManager` 同步加市场 Tab，两套模式复用同一组件。 |
| 技能新建怎么接市场 | `SkillsManager → 添加` 与所有「新建 Skill」弹窗增加 **「从技能市场导入」**；导入时下载市场签名 ZIP，**验签 + 校验 SHA-256 通过后**才解包落成本地标准 `SKILL.md` 目录，之后走原有编辑/查看/删除/复制链路。 |
| 技能库怎么整理 + 发布 | 在原技能列表上补：搜索/来源标记/市场状态/「发布到技能市场」。发布 = 本地技能目录打包成市场 ZIP → `POST /skills/submissions` → 轮询投稿状态。 |
| 会话页 Skill / Memory 怎么明确 | 欢迎页把单入口「记忆和技能」拆成 **两个独立按钮 `Skill n/n`、`Memory n/n`**；执行页在输入区常驻同款两个按钮（工具菜单里的「注入 Skill / 注入 Memory」保留为别名），点击复用现有 `SessionSkillMemoryModal`。 |
| 内部编辑是否改动 | **不改**：`SkillBodyViewer`、名称/描述编辑、文件系统存储、会话注入机制全部保持原样。市场只是本地技能目录的「进货口」和「出货口」。 |

---

## 2. 产品认知：技能市场的五个基本操作

| 市场侧操作 | 产品含义 | NutshellAI 开放接口能力 | 对应 Mobius 落点 |
|---|---|---|---|
| **技能市场** | 浏览、搜索、看详情、下载 | `GET /skills`、`GET /suites`、`GET /{kind}/{slug}/versions/{version}`、`/download` | 新增应用内市场面板（列表 + 搜索 + 详情 + 导入） |
| **个人技能库** | 用户拥有/安装的技能集合 | 市场**不提供**个人库列表，只提供投稿状态查询 | 仍以 Mobius 本地技能库为唯一事实来源；本地记录投稿 ID |
| **技能使用** | 把技能注入一次会话/任务 | 无（Mobius 内部机制） | 导入后即普通本地技能，走现有勾选/注入 |
| **技能编辑** | 查看/修改 SKILL.md | 无 | **完全不动** |
| **技能新建** | 手写 / 上传 / 从市场导入 | 目录 + 下载 | 现有 4 种方式之外增加「从技能市场导入」 |

**核心判断**：NutshellAI 开放接口是 **只读目录 + 投稿审核** 模型，不是远程技能库。
Mobius 内部仍以文件系统的 `SKILL.md` 目录为唯一事实来源：
- **导入** = 市场 ZIP → 验签 → 解包 → 落本地。
- **导出** = 本地目录 → 打包 → 投稿 → 审核通过后进市场目录。

---

## 3. 现状盘点（代码定位）

### 3.1 前端

| 位置 | 现状 |
|---|---|
| `mobius/frontend/src/components/skill-market-link.tsx` | 唯一「Skill 市场」入口，硬编码外链 `https://skillsmp.com/` |
| `components/skills.tsx` | `SkillsManager`：用户级/项目级技能列表；新增方式 = 直接编辑 / GitHub 包 / 本地绝对路径 / 上传文件 / 复制；内嵌市场外链 |
| `pages/EasyModePage.tsx` | 极简模式；`?panel=context` 直接渲染 `SkillsManager` + `MemoriesManager` |
| `components/easy-session-config-bar.tsx` | 欢迎页配置条用 `SkillMemoryPicker singleTrigger`，只有一个「记忆和技能 n/n」按钮 |
| `components/easy-session-tool-menu.tsx` | 执行页工具菜单，已独立提供「注入 Skill」「注入 Memory」 |
| `components/session-welcome.tsx` | `SessionSkillMemoryModal` / `SessionSkillMemoryEditor`：会话级勾选与新建 |
| `components/global-create.tsx` | `SkillMemoryPicker` 已实现「单入口」与「Skill + Memory 双入口」两种形态 |
| `components/panels.tsx` | 常规模式「新建 Skill」弹窗（只填名称） |

### 3.2 后端

| 位置 | 现状 |
|---|---|
| `backend/routes/skills.ts` | 列表 / 安装（`npx skills add`）/ 上传导入 / 本地路径导入 / 正文更新 / 删除 / 复制 / 移动；项目级同构 |
| `backend/services/skills-fs.ts` | 文件系统存储：`CORE_DATA_PATH/skills/user=<uid>/{default_project\|project=<pid>}/.claude/skills/<dir>/SKILL.md`；ID 编码 `user:<uid>:<dir>` / `project:<uid>:<pid>:<dir>` |
| `backend/services/skill-loader.ts` | 只解析 frontmatter 的 `name` / `description`，正文原样注入 |
| `backend/services/context-import-utils.ts` | 已有 zip/tar 解压、路径越界校验、大小/文件数上限（系统 `unzip`/`tar`） |
| 运行时 | Node v18（原生支持 Ed25519 / SHA-256） |

**结论**：不需要改存储与会话注入；在 `skills-fs` 外增加 `skill-market` 服务层与路由即可。

---

## 4. 入口设计（问题 1）

### 4.1 推荐方案（主线）

```
极简模式左栏底部
└─ 「记忆与技能」按钮（GraduationCap，现有）
   └─ 打开 ?panel=context，升级为「技能与记忆」中心
      ├─ Tab 1  技能        ← 现有 SkillsManager（我的技能 + 项目技能）
      ├─ Tab 2  记忆        ← 现有 MemoriesManager
      └─ Tab 3  技能市场    ← 新增 SkillMarketPanel（技能 / 套件、搜索、详情、导入、发布状态）
```

理由：

1. **不新增一级导航**：左栏已有 4 项，技能市场属于「个人能力管理」，归底部个人区。
2. **复用已有路径**：技能管理已在「记忆与技能」，市场是同一件事的进货渠道。
3. **作用域正确**：市场是用户级资源；导入默认落到「我的技能」。
4. **可深链**：沿用 `?panel=` 机制，新增 `?panel=context&tab=market`，
   欢迎页/执行页/新建技能弹窗都能直达。

### 4.2 场景入口

| 场景 | 入口 | 行为 |
|---|---|---|
| 欢迎页 / 执行页「新建 Skill」 | 添加方式增加「从技能市场导入」 | 打开市场面板的选择模式 |
| `SkillsManager` 头部 | 「技能市场」按钮（替换现有外链按钮位置） | 切到市场 Tab |
| 会话 Skill 弹窗 | 右上角「去技能市场」 | 跳到 `?panel=context&tab=market`，保留会话 |
| 常规模式 | `SkillsManager` 市场 Tab；`panels.tsx` 新建 Skill 弹窗同步 | 与极简模式共用组件 |
| 外链兜底 | 市场面板内「在浏览器打开」 | 打开 NutshellAI 市场站点 |

> 不建议新增第 5 个一级导航，也不建议独立 `/skill-market` 路由：前者挤压导航，
> 后者会让用户离开当前会话，违背极简模式「不打断」原则。

### 4.3 市场面板形态

- 桌面：占满极简模式内容区，与「项目与拓展」「跨设备」同构。
- 移动端：底部弹层（86dvh、上滑进场、`closeMobileSheet`）。
- 顶部：搜索框（300ms 防抖）+ 发布者筛选 + `技能 / 套件` 分段控件。
- 列表：游标分页 + 无限滚动；卡片字段 `名称 · 摘要 · 版本 · 许可证 · 发布者 · 大小 · 状态`。
- 详情：右侧抽屉/居中模态，展示完整元数据、`导入`、`在浏览器打开`。
- 状态：`未导入` / `已导入 vX` / `可更新` / `版本已撤销（410）`。

---

## 5. 总体架构

```
┌──────────────────────────── Mobius 前端 ────────────────────────────┐
│  EasyModePage (?panel=context&tab=market)                           │
│  └─ SkillMarketPanel                                                │
│      ├─ 目录/搜索/详情  → GET  /api/skill-market/items              │
│      ├─ 导入            → POST /api/skill-market/import             │
│      ├─ 发布            → POST /api/skill-market/publish            │
│      └─ 投稿状态        → GET  /api/skill-market/submissions/:id    │
│  SkillsManager（编辑逻辑不动） ← 导入后刷新                          │
└──────────────────────────────┬───────────────────────────────────────┘
                               │ Mobius 内部鉴权（cc-token）
┌──────────────────────────────▼───────────────────────────────────────┐
│ Mobius 后端                                                          │
│  routes/skill-market.ts                                              │
│  services/skill-market/                                              │
│    ├─ auth.ts        OAuth client_credentials + token 缓存           │
│    ├─ catalog.ts     游标翻页 / 精确版本 / 搜索                       │
│    ├─ download.ts    下载 → SHA-256 → Ed25519 验签 → 暂存             │
│    ├─ archive.ts     解包 / manifest 校验 / 定位 SKILL.md             │
│    ├─ install.ts     写入 skills-fs + 来源旁路文件                    │
│    ├─ publish.ts     本地目录 → 市场 ZIP → 投稿 → 状态                │
│    └─ store.ts       投稿记录 / 幂等键 / 状态持久化                   │
└──────────────────────────────┬───────────────────────────────────────┘
                               │ HTTPS + Bearer（服务端持有密钥）
                     https://live.nutshellai.cn/open/v1
```

### 5.1 数据映射

| 本地（Mobius） | 市场（NutshellAI） |
|---|---|
| `SKILL.md` + 技能目录资源文件 | 技能 ZIP（`manifest.json` + `SKILL.md` + 附带文件） |
| 技能目录名 | market `slug`（记录在旁路文件） |
| 本地无版本概念 | SemVer `version`（导入记录 / 发布时填写） |
| 用户级 / 项目级作用域 | 市场不区分项目 |
| `user:<uid>:<dir>` / `project:<uid>:<pid>:<dir>` | 投稿 ID 由 Mobius 本地保存 |

**来源旁路文件**：技能目录下 `.mobius-market.json`（`skill-loader` 不读取，不影响正文）：

```json
{
  "provider": "nutshellai",
  "api_base": "https://live.nutshellai.cn/open/v1",
  "slug": "mobius-literature-outline",
  "version": "1.0.0",
  "sha256": "…",
  "publisher": { "alias": "mobius", "channel": "mobius" },
  "license": "MIT",
  "size_bytes": 12345,
  "downloaded_at": "2026-11-12T…",
  "verified_at": "2026-11-12T…",
  "origin": "skill",            // skill | suite
  "suite": null,
  "submission_id": null,        // 本地发布时有值
  "submission_status": null     // pending_review | published | rejected
}
```

---

## 6. 正式接口落地设计

### 6.1 鉴权与令牌

- 端点：`POST https://live.nutshellai.cn/open/v1/oauth/token`
- HTTP Basic：用户名固定 `mobius`，密码为市场交付的应用密钥。
- 表单：`grant_type=client_credentials`；scope 建议显式传
  `catalog:read package:download submission:write submission:read`
  （省略时发全部四项，显式传便于排障）。
- 响应：`access_token`、`token_type=Bearer`、`expires_in=3600`、`scope`。
- 实现：
  - 内存缓存 token，`expires_at - 120s` 前刷新；
  - 并发请求用 single-flight Promise，避免令牌风暴；
  - 业务请求 401 时清缓存并**只重试一次**。
- 配置：
  - `NUTSHELLAI_MARKET_API_BASE`（默认 `https://live.nutshellai.cn/open/v1`）
  - `NUTSHELLAI_MARKET_CLIENT_ID`（默认 `mobius`）
  - `NUTSHELLAI_MARKET_CLIENT_SECRET`（**密钥，单独交付**）
  - `NUTSHELLAI_MARKET_SIGNING_KEYS`（JSON，默认内置随附公钥）
  - 也可落在 `/data/protected_data/skill-market.json`（chmod 600），环境变量优先。
- **密钥只存在服务端**；前端只能拿到「是否已配置」；日志脱敏。

### 6.2 目录与搜索

- `GET /skills?limit=20&cursor=…&q=…&publisher=…`
- `GET /suites?limit=20&cursor=…&q=…&publisher=…`
- `GET /skills/{slug}/versions/{version}`
- `GET /suites/{slug}/versions/{version}`
- 规则：
  - 目录返回每个 slug 的**最新可分发版**；`nextCursor=null` 结束。
  - 游标绑定筛选条件，**筛选变化必须丢弃游标**。
  - 客户端按 `kind + slug + version` 去重；安装前用精确版本接口复核。
  - 列表项 `Artifact`：`kind/slug/version/name/summary/license/publisher/sha256/sizeBytes/downloadPath`。
- 缓存：服务端对列表做 60s 内存缓存（按 query+cursor+publisher 键），降低市场压力。

### 6.3 下载与验签（导入的前置）

按接入说明严格执行，**验签通过前不得解包启用**：

1. `GET {downloadPath}`（Bearer），流式写入临时文件；按 `Content-Length`/上限拦截超大包。
2. 计算**原始 ZIP 字节**的 SHA-256，必须同时等于：
   - 响应头 `X-Content-SHA256`
   - 详情中的 `artifact.sha256`
3. 校验签名头：
   - `X-Nutshell-Key-ID` 必须在可信密钥表内（生产初始 `ed25519-5585cc73746fecc1`）；
   - `X-Nutshell-Signature-Schema` 必须是 `nutshell.skill-signature.v1` 或
     `nutshell.skill-collection-signature.v1`；
   - `X-Nutshell-Signature` 为标准 Base64。
4. 构造签名输入（UTF-8、无空格无换行、字段顺序固定）：
   - **技能**：
     `{"schema":"nutshell.skill-signature.v1","slug":"…","version":"…","sha256":"…"}`
   - **套件**：前四个字段相同，schema 为
     `nutshell.skill-collection-signature.v1`，末尾追加 `members`：
     取 ZIP 内 `COLLECTION.json` 中 `kind=skill` 的条目，按 `path` 的 UTF-8 字节升序，
     每项字段顺序 `path, slug, version, sha256`。
   - 字段均为 ASCII，`JSON.stringify` 即为 Go `encoding/json` 等价输出；
     若出现非 ASCII（不应出现）再按 Go 规则转义。
5. Ed25519 验签：
   - 公钥为 base64 原始 32 字节；Node 侧加 SPKI DER 前缀
     `302a300506032b6570032100` 后 `crypto.createPublicKey({ key, format:'der', type:'spki' })`；
   - `crypto.verify(null, Buffer.from(payload, 'utf8'), publicKey, signature)`。
6. 验签通过后才解压到暂存目录（复用 `extractArchiveFile` 的路径越界/大小/文件数校验）。
7. 套件额外复核：详情 `entries` 与包中成员固定值（path/slug/version/sha256）一致；
   成员 ZIP 分别下载、分别验签；任一撤销/摘要不符/未知密钥 → 中止并提示受影响版本。

### 6.4 导入落盘

- 新服务函数 `skillsFs.installFromMarket({ userId, scope, projectId, stagingDir, meta, conflict })`：
  1. 在暂存目录定位技能根（含 `SKILL.md`；兼容根目录或单层目录）。
  2. 校验 frontmatter `name`（复用 `loadSkillFromText`）。
  3. 目标目录 `.claude/skills/<dir>`；`dir` 取 slug/name 安全化，重名按策略处理：
     - `skip`（默认）：提示已存在；
     - `overwrite`：仅覆盖同来源（`.mobius-market.json` 的 slug 相同）的技能，**不覆盖本地手写内容**；
     - `rename`：追加 `-2` 等后缀。
  4. 复制文件（禁止符号链接），写 `.mobius-market.json`。
  5. 返回创建的 skill 行，前端刷新列表并高亮。
- 项目级导入：复用 `canContributeProjectContext` 校验。
- 解包中间产物与 ZIP 可放 `/data/protected_data/skill-market/cache/<sha256>.zip`
  （便于复核与「重新导入」），按 LRU/上限清理。

### 6.5 发布到市场

**打包**（需市场技能 ZIP 的 `manifest.json` 规范，见 §10 待确认）：

1. 默认 `slug = safeSlug(skill.name)`，`version` 用户填写（默认 `1.0.0`）；
   `license` 用户填写（必填）；`name/summary` 取技能元数据（为空时要求补全）。
   **`categories` 必填 1-16 个**（市场合法词表：research / medicine / writing /
   presentations / literature / grants / citations / review / chemistry / databases）；
   从市场导入的技能默认 slug 加 `-mobius` 后缀，避免与其他发布者的全局 slug 冲突。
2. 目录结构：ZIP 根目录 `manifest.json` + `SKILL.md` + 附带文件。
   `manifest.json.publisher = "mobius"`，`slug/version` 与 metadata 一致。
3. 计算**最终 ZIP 原始字节**的小写十六进制 SHA-256。
4. `POST /skills/submissions`：
   - `Idempotency-Key`：每次逻辑投稿生成并**先持久化**，重试沿用；
   - `multipart/form-data`：`metadata`（`{slug, version, sha256}`，`application/json`）+
     `package`（ZIP，`application/zip`）。
5. 响应：
   - `202` + `Location` + `submissionId` → `pending_review`；
   - `200` + 原投稿状态（同键同内容重试）。
6. 状态查询：`GET /submissions/{submissionId}`，展示
   `pending_review / published / rejected`；`published` 带 `artifact`，`rejected` 带 `rejection.code/message`。
7. 本地记录：把投稿 ID、幂等键、请求摘要（ZIP sha256）、状态写进 `.mobius-market.json`；
   技能列表显示「待审核 / 已发布 / 已驳回」并可查看原因。
8. 错误处理：
   - `409 slug_conflict` → 提示换 slug；
   - `409 version_conflict` → 提示升版本；
   - `409 idempotency_conflict` → 内容变化后用新键重新提交；
   - `422` → 展示 `error.code/message`（invalid_package / manifest_mismatch / digest_mismatch /
     publisher_mismatch / invalid_presentation）。

> 套件发布（`POST /suites/submissions`）属于 M2+；MVP 先做技能。

### 6.6 Mobius 内部新增路由（草案）

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/skill-market/config` | 是否已配置、市场名、外链地址（不含密钥） |
| `GET` | `/api/skill-market/items?kind=skill\|suite&q=&publisher=&cursor=&limit=` | 目录翻页 |
| `GET` | `/api/skill-market/items/:kind/:slug/versions/:version` | 精确版本详情 |
| `POST` | `/api/skill-market/import` | `{ kind, slug, version, scope, project_id?, conflict }` |
| `GET` | `/api/skill-market/installed` | 本地技能的市场来源/状态映射（读 `.mobius-market.json`） |
| `POST` | `/api/skill-market/publish` | `{ skill_id, slug, version, license, summary? }` |
| `GET` | `/api/skill-market/submissions/:id` | 投稿状态（可透传或缓存） |

所有路由走现有 `auth`；错误统一 `{ error: { code, message } }`。

---

## 7. 功能设计（对应四条基本功能）

### 7.1 不改内部技能编辑方式

- `SkillBodyViewer`、`PATCH /api/skills/:id/body`、名称/描述编辑、目录结构全部不动。
- 市场导入的结果是**普通本地技能**：可编辑、可复制、可移动、可删除。
- 发布只读取本地目录，不回写、不接管编辑。

### 7.2 新建技能支持从技能市场导入

- `SkillsManager → 添加` 增加「技能市场」Tab；市场面板支持浏览/选择两种模式。
- 导入目标：默认「我的技能」；项目级入口提供「导入到当前项目」。
- 重名三策略：跳过 / 覆盖同来源 / 重命名。
- 导入流程可视化：`下载 → 验签 → 解包 → 入库` 四步状态。
- 完成后刷新列表并提示「可在会话 Skill 中选择」。

### 7.3 整理技能库 + 发布到市场

- 列表增强：搜索（已有）、来源筛选（本地 / GitHub / 市场）、作用域切换、市场状态徽标。
- 行操作新增「发布到技能市场」；项目级技能先提示复制到「我的」再发布。
- 发布弹窗字段：slug、version、license、summary；提交后展示审核状态。
- 「检查更新」：用目录最新版对比本地 `version`，只提示，不自动覆盖。

### 7.4 会话中明确 Skill 与 Memory

**欢迎页**（`easy-session-config-bar.tsx`）：

- `SkillMemoryPicker` 由 `singleTrigger` 改为双按钮形态：
  `Skill n/n`（蓝 `#60a5fa`）、`Memory n/n`（紫 `#a855f7`）。
- Skill 弹窗内加「去技能市场」入口。

**执行页**（`chat.tsx` + `easy-session-chat-input.tsx`）：

- 输入区工具条增加常驻 `Skill` / `Memory` 两个按钮，打开现有 `SessionSkillMemoryModal`。
- 工具菜单中的「注入 Skill / 注入 Memory」保留为别名。

---

## 8. 权限、安全与数据

| 项 | 方案 |
|---|---|
| 应用密钥 | 仅服务端；环境变量或 `/data/protected_data/skill-market.json`（600）；日志脱敏 |
| 用户隔离 | 导入只能写自己的用户级目录；项目级需 `canContributeProjectContext` |
| 发布权限 | 仅技能 `can_manage` 的本人；项目级先复制到用户级 |
| 验签强制 | 下载后必须 SHA-256 + Ed25519 双校验通过才解包；未知 keyId / 撤销版本直接拒绝 |
| 覆盖保护 | 默认跳过；覆盖仅限同市场来源；不覆盖本地手写内容 |
| 资源安全 | 复用 `extractArchiveFile` 的路径越界、大小、文件数限制；禁止符号链接 |
| 审计 | 导入/发布记录写入现有 `integration_audit_logs` 或独立 JSON 日志 |
| 降级 | 市场不可达时市场 Tab 显示「暂不可用」，本地技能管理不受影响 |

---

## 9. 分阶段实施

### M1 — 市场浏览 + 导入（MVP）

- 后端：token 管理、目录/详情、下载+验签、解包、`installFromMarket`、5 个路由、配置读取。
- 前端：`SkillMarketPanel`（技能/套件分段、搜索、游标翻页、详情、导入四步）、
  极简模式 `?panel=context&tab=market`、`SkillsManager` 市场入口。
- 验收：
  - 搜索 → 详情 → 导入 → 出现在我的技能 → 新会话可勾选；
  - 验签失败/摘要不符/未知 keyId 被拒绝且不落盘；
  - 重名冲突三策略正确；
  - 市场不可达不影响本地技能管理。

### M2 — 技能库整理 + 发布

- 前端：来源徽标、市场状态、发布弹窗、投稿状态查看、检查更新。
- 后端：ZIP 打包（manifest）、投稿、幂等键持久化、状态查询、`.mobius-market.json`。
- 验收：投稿 → 待审核 → 通过后目录出现；驳回原因可见；同键重试不产生重复投稿；
  版本冲突提示清晰。

### M3 — 会话入口显性化 + 套件 + 一致性

- 欢迎页双按钮；执行页常驻 Skill/Memory 按钮；常规模式与极简模式统一；移动端弹层。
- 套件浏览/安装（`COLLECTION.json` + 成员 ZIP 验签 + 文件夹落盘）。
- 验收：两端都能一眼看到 Skill 和 Memory；套件成员不可用时明确提示并停止安装。

### 自动化测试

- 签名单测：本地生成 Ed25519 密钥对，覆盖技能/套件两种签名输入与字段顺序；
  篡改 sha256/成员顺序应失败。
- 下载单测：SHA-256 不符、签名不符、未知 keyId、410 撤销。
- 导入单测：zip 越界路径、超大包、缺 SKILL.md、重名策略。
- 投稿单测：幂等键复用、409 三类冲突、422 错误透传。
- 前端契约测试：入口可达、Tab 切换、搜索防抖、导入请求体、欢迎页双按钮。
- 更新 `docs/tutorial/easy-mode-test-plan.md` 与 `tests/easy-*`。

---

## 10. 待确认 / 阻塞项

1. **应用密钥未随消息交付**（接入说明写明「单独凭据渠道领取」）。
   需要把它写入服务器（不要贴进聊天记录）：建议
   `/data/protected_data/skill-market.json`（chmod 600）或环境变量
   `NUTSHELLAI_MARKET_CLIENT_SECRET`。拿到后才能联调目录/下载/投稿。
2. **技能 ZIP 的 `manifest.json` 完整规范未给出**（接入说明只写「按市场现行 ZIP 规则」）。
   需要以下任一：
   - 一份示例技能 ZIP 或 `manifest.json` 字段说明；
   - 或提供密钥后，由 Mobius 拉一个公开技能 ZIP 自行解析（**推荐**，可同时验证验签链路）。
   这直接影响「发布」功能的打包正确性；导入功能不受阻塞。
3. **套件安装语义**：`COLLECTION.json` + `FOLDER.md` + 成员 ZIP 的落盘布局需要一份示例套件包，
   放在 M3。
4. **是否有测试/预发环境**：目前只有生产。建议投稿联调用一个专门的测试 slug，
   避免污染正式目录；或由市场方提供测试租户。
5. **市场站点链接格式**：如需「在浏览器打开」，需要知道详情页 URL 规则（`https://live.nutshellai.cn/...`）。

---

## 11. 实现状态（2026-11-12）

| 阶段 | 状态 | 说明 |
|---|---|---|
| M1 浏览 + 导入 | ✅ 已实现并上线 | 目录/搜索/游标翻页/详情；下载 → SHA-256 + Ed25519 验签 → 安全解包 → 写入技能库；极简模式「技能市场」Tab、技能管理入口、新建 Skill 弹窗入口 |
| M2 整理 + 发布 | ✅ 已实现（mock 验证） | 本地目录生成 `nutshell.skill-manifest.v2` → ZIP → SHA-256 → `POST /skills/submissions`（幂等键）→ 投稿状态回写；发布弹窗与状态徽标 |
| M3 会话入口 + 套件 | ✅ 已实现并上线 | 欢迎页 Skill/Memory 双入口、执行页常驻入口；套件逐个成员验签、平铺安装、幂等复用、原子回滚、已安装套件卸载 |

**已实测**：

- 生产 OAuth 取令牌、目录翻页、精确版本。
- 生产技能 ZIP 验签（Ed25519）；套件 ZIP 验签 + 成员固定值复核。
- 导入：降级/重命名冲突、来源旁路文件、技能库落盘。
- 投稿：mock 市场完整校验 multipart（metadata + package）、幂等键、ZIP 内 `manifest.json`、最终 SHA-256、状态刷新。
- Playwright：市场列表/搜索/详情/导入、移动端底部弹层、欢迎页双入口、执行页 Skill/Memory 入口、发布弹窗，零 page error。
- 套件：真实公开套件 `academic-talk@1.1.0`（6 成员）完整安装 → 6 个「来自套件」徽标 → 幂等重装 → 卸载清零；套件 ZIP 与每个成员 ZIP 均验签通过。

**仍需市场侧配合**：

1. 用一个专用测试 slug 做一次真实投稿，确认 `manifest.json` 必填字段/枚举与审核流程（当前 manifest 以公开样例 `academic-figure-generator` 为基准）。
2. 确认套件安装的落盘布局（`COLLECTION.json` / `FOLDER.md` / 成员 ZIP），再实现 M3 套件。

---

## 11.5 套件导入实现方案（M3）

市场套件不是「一个包含全部技能的 ZIP」：套件 ZIP 只含 `COLLECTION.json` 与各目录的
`FOLDER.md`，成员技能要按 `entries[].path/slug/version/sha256` 逐个从技能下载接口获取。

**后端 `importSuite` 流程**：

1. `downloadVerifiedArtifact({kind:'suite'})`：下载套件 ZIP，校验 SHA-256，按
   `nutshell.skill-collection-signature.v1` 验签，并复核详情 `entries` 与包内
   `COLLECTION.json` 的成员固定值一致（`download.ts` 已实现）。
2. 解析 `entries`：`available === false` 时**中止安装**并列出受影响成员（市场规则要求停止）。
3. 解压套件 ZIP（`unzip_utf8.py` 已支持中文目录），读取 `COLLECTION.json` 和每级
   `FOLDER.md`，作为套件展示元数据保存，不写入技能正文。
4. 依次对每个 `kind=skill` 成员：
   - `downloadVerifiedArtifact({kind:'skill', slug, version})` → 独立验签 + 摘要校验；
   - 解压并定位 `SKILL.md`；
   - 安装到目标 scope（用户级/项目级）。
5. **落盘布局（推荐）**：成员技能平铺安装为普通技能，目录名用
   `<suite-slug>__<folder-path>__<member-slug>` 避免冲突；每个成员的
   `.mobius-market.json` 增加 `suite: {slug, version, path, folder_md}`。
   这样现有技能发现、会话注入、编辑链路完全不需要改。
6. **原子性**：所有成员先下载/验签到暂存目录，全部成功后再统一移动到技能库；
   任一失败则清理暂存并回滚，避免「装了一半的套件」。
7. **去重**：同一成员技能被多个套件引用时，按 `slug+version+sha256` 复用已有安装，
   在 sidecar 的 `suites` 数组里追加成员关系。
8. **本地套件记录**：`/data/protected_data/skill-market/suites/user=<uid>/<slug>.json`
   保存版本、成员清单、安装后的 skillId、FOLDER.md 内容，供「已安装套件」展示与卸载。

**接口**：

- `POST /api/skill-market/import-suite`
  body `{ slug, version, scope: 'user'|'project', project_id?, conflict }`
  → `{ suite, installed: [...], skipped: [...], members: [...] }`
- `GET /api/skill-market/suites/installed` → 当前用户的套件记录
- `DELETE /api/skill-market/suites/:slug`（可选）→ 卸载该套件安装的成员（需确认）

**前端**：

- 套件详情弹窗：目录树 + 成员可用性 + 「安装套件」；进度按成员显示 `3/6`。
- 导入完成后：成员技能带「来自套件 · <套件名>」徽标；技能列表把套件作为一级折叠分组，成员缩进显示所属目录。
- 已导入/已安装同版本：详情底部按钮显示 `已导入 vX` / `已安装 vX（N 个技能）` 并禁用；新版本显示「重新导入 / 更新套件」。
- 卸载：已安装套件列表与套件详情都提供「卸载套件」；确认弹窗列出全部成员与数量，确认后删除该套件安装的技能。仍被其他套件引用的成员只移除本套件关系、保留技能。
- 搜索：结果卡片名称/摘要用 `<mark>` 高亮命中关键词（不区分大小写、空格分词）。

**验证**：

- 用真实公开套件 `academic-talk@1.1.0`（6 个成员）做一次测试用户导入：
  套件验签、每个成员验签、中文目录解压、成员 `available=false` 中止、冲突/回滚。
- 新增 `tests/easy-suite-import.test.mjs` 契约测试；在测试文档补 S1-S6 用例。

**风险**：

- 成员数量多时逐个下载耗时；需要顺序下载 + 进度提示，避免并发打爆市场。
- 套件目录语义在 Mobius 中没有对应概念，MVP 用平铺 + 元数据，不新增技能树层级。

---

## 12. 涉及文件清单（供评审）

**前端（新增）**
- `mobius/frontend/src/components/skill-market-panel.tsx`
- `mobius/frontend/src/components/skill-market-detail.tsx`
- `mobius/frontend/src/components/skill-publish-dialog.tsx`
- `mobius/frontend/src/services/skill-market.ts`

**前端（修改）**
- `pages/EasyModePage.tsx`（context 三 Tab、深链）
- `components/skills.tsx`（市场入口、来源/状态徽标、发布入口；**编辑逻辑不动**）
- `components/easy-session-config-bar.tsx`（欢迎页双按钮）
- `components/easy-session-chat-input.tsx` / `components/chat.tsx`（执行页常驻入口）
- `components/skill-market-link.tsx`（改为可配置市场入口，保留外链兜底）

**后端（新增）**
- `backend/routes/skill-market.ts`
- `backend/services/skill-market/auth.ts`
- `backend/services/skill-market/catalog.ts`
- `backend/services/skill-market/download.ts`
- `backend/services/skill-market/verify.ts`
- `backend/services/skill-market/archive.ts`
- `backend/services/skill-market/install.ts`
- `backend/services/skill-market/publish.ts`
- `backend/services/skill-market/config.ts`
- `backend/services/skill-market/store.ts`

**后端（修改）**
- `server.js`（挂载路由）
- `backend/services/skills-fs.ts`（`installFromMarket` / `readSkillBundle`）
- `.env.example` / 管理中心配置项
