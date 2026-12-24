# 技能关系图谱 · 设计方案（提案，未实施）

> 2026-11-17 · 依据 NutshellAI 技能中心参考源码吸收笔记
> (`/app/.mobius/issue_knowledge/94f74e67/skill-market-reference-absorption.md` §2、§5.2-5.4)
> 与 Mobius 现状（`skills-fs.ts` / `skill-market/*`）校对后撰写。

参考实现是 Go 后端 + 自绘 Canvas/DOM 混合画布。本方案按 Mobius 的真实数据模型重述，
给出**能直接开工的分阶段落地路径**，并标出与参考的关键差异。

---

## 0. 一句话

图谱回答一个问题：**"我的技能之间有什么关系"**——哪个技能来自哪个套件/市场源、
被装进了哪些目录（项目/用户/套件文件夹）、哪些技能在正文里被别的技能引用。
Mobius 已有全部关系数据（sidecar `.mobius-market.json` + 目录结构），缺的只是
一个**把它们连起来输出的构建器**和一个**可视化视图**。

---

## 1. 数据模型对照（参考 vs Mobius 现状）

| 维度 | NutshellAI 参考 | Mobius 现状 | 对策 |
|---|---|---|---|
| 技能身份 | sidecar UUID（重命名/移动不变） | `user:uid:目录名` / `project:uid:pid:目录名`，**改名即变** | v1 按 `id` 建节点，同目录名跨 scope 合并仅做**视觉聚合**（见 §3.1） |
| 目录树 | 物理 `本地/云端` 分区 | user / project / builtin 三作用域 | 虚拟树：根下三个 scope 分支，不搬目录 |
| 套件归属 | library 元数据 | sidecar `suites[]`（install-suite 写入）+ `suites/*.json` 记录 | **已有，直接读** |
| 市场来源 | `origin` | sidecar `slug/version/sha256/origin` | **已有，直接读** |
| 技能互引 | FOLDER.md 协调段引用解析 | FOLDER.md 仅套件安装时带（无协调段约定） | v1 **不做正文引用解析**（无数据基础），保留边类型占位 |
| 内置技能 | 无 | `skills/` 目录 ~10 个 builtin | 图含 builtin 分支 |

**结论**：Mobius 的图谱 v1 是"**来源与结构图**"（structure + sources 两种模式），
references 模式留到用户真的开始写互相引用的技能之后。

---

## 2. 图谱 JSON 契约

新增 `GET /api/skills/graph`（auth，全库一次性返回；几百技能毫秒级，无需分页）：

```jsonc
{
  "version": 1,
  "generated_at": "…",
  "nodes": [
    // 三种节点，kind 决定样式
    { "id": "scope:user",           "kind": "scope",   "name": "我的技能" },
    { "id": "scope:project:p123",   "kind": "scope",   "name": "项目名" },
    { "id": "scope:builtin",        "kind": "scope",   "name": "内置" },
    { "id": "suite:academic-talk",  "kind": "suite",   "name": "组会汇报与答辩",
      "version": "1.1.0", "members": 6 },
    { "id": "market:academic-figure-generator", "kind": "market",
      "name": "Academic Figure Generator", "version": "1.0.0" },
    { "id": "user:uid:impeccable", "kind": "skill",  "name": "impeccable",
      "scope": "user", "dir": "impeccable", "enabled": true,
      "market": "market:academic-figure-generator",   // 有市场来源时
      "suites": ["suite:academic-talk"] }             // 所属套件（可多个）
  ],
  "edges": [
    { "from": "scope:user",     "to": "user:uid:impeccable", "kind": "contains" },
    { "from": "suite:academic-talk", "to": "user:uid:…",     "kind": "member" },
    { "from": "user:uid:…",     "to": "market:…",            "kind": "origin" }
    // "references" 边类型保留，v1 不产出
  ]
}
```

设计要点：

- **skill 节点带全量属性**（enabled、scope、dir），点开节点可直接跳技能编辑（`open-installed-skill` 已有入口）。
- **一个技能多个位置**（同 dir 名在 user 和 project 各一份）：不合并节点（id 不同），
  但 `related: ["project:…:同名dir"]` 互指——Mobius 没有稳定 UUID，跨 scope 合并
  会把两个独立技能误当一个，只做弱提示。
- **suite 节点来自 `listSuiteRecords`**（市场安装记录），market 节点按 skill sidecar
  的 `slug@version` 去重——同一市场技能被多 scope 安装时 market 节点只有一个。

---

## 3. 后端构建器（新文件 `backend/services/skill-graph.ts`）

纯函数，输入 = 现有三个列表的组装，无新扫描：

```
buildSkillGraph():
  scopes   ← Skills.listAll()（内置）+ listForUser 各用户（管理端视图）/ 当前用户
  suites   ← listSuiteRecords(userId)
  skills   ← 每个技能 readSkillBundle → sidecar
```

1. 遍历技能 → 产出 skill 节点（id/kind/name/scope/dir/enabled）；
   sidecar 有 `slug+version` → 附 `market:` 引用并登记 market 节点（去重）；
   sidecar `suites[]` → 附 suite 引用。
2. suites 记录 → suite 节点（name/version/members 数）。
3. 边：scope→skill `contains`；suite→skill `member`；skill→market `origin`。
4. 过滤：`hidden` 技能、无成员的 suite 不输出（或输出但标记，待定）。

权限口径与 `/api/skills` 一致（当前用户可见的 user+project+builtin）。
管理端可加 `?all=1` 看全平台（复用 visibleSkillList）。

**不引入**参考的 FOLDER.md 协调段解析、别名匹配、A* 绕障——那是为"技能互引"
准备的，Mobius 没有这类内容。

---

## 4. 前端视图

### 4.1 技术选型：复用 `@xyflow/react` + `dagre`（已随包发布）

参考实现自绘 Canvas+DOM（约 2000 行，含视口裁剪/障碍绕行/摄像机）。
Mobius 已在 `research-graph.tsx` 用 **@xyflow/react + dagre** 画研究图谱——
关系图谱的规模（几百节点）与交互（缩放/平移/点选/聚焦）正是这套组合的舒适区。
**不自绘 Canvas**，研发量从周级降到天级，代价是超大图（>2000 节点）性能不如参考方案，
而 Mobius 单用户技能量在几十到几百，够用。

### 4.2 布局

- dagre `rankdir=LR`（左→右：scope → skill → suite/market），`ranksep/nodesep` 沿用 research-graph 的调参。
- 视觉：skill=圆角卡（名字+徽标）、suite=紫边卡（带成员数）、market=灰卡（带版本）、
  scope=分区分组容器（React Flow 的 group node 或背景分区带）。
- 边样式：`contains` 细灰、`member` 紫、`origin` 虚线灰。

### 4.3 三种模式（对齐参考，简化落地）

| 模式 | 输入 | 显示 |
|---|---|---|
| **结构** structure（默认） | 全部 | scope 分区 + contains + member 边 |
| **来源** sources | 全部 | skill → market/suite 的 origin/member 边，隐藏目录包含边 |
| **聚焦** focused | 选中节点 | 双向 BFS 1–2 跳邻居（复用参考的锚点左右分列思想，dagre 以锚点为源） |

顶部工具条：模式切换 + 搜索（label/path 包含匹配，命中后 fitView 定位）+ 刷新。
交互底线：单击选中（侧栏显示节点详情 + 跳转动作）、双击进入 focused、Escape 逐级返回。
移动端（≤768px）按弹层统一规范走底部弹层或独立全屏页，画布交互保留缩放/平移。

### 4.4 入口

1. **执行页会话工具 → 「技能图谱」**（与"记忆和技能"同组，预览当前会话实际注入的技能子图——
   以 selection-snapshot 的 skills 为聚焦锚点，这是对用户最有价值的一屏）。
2. 技能 Tab 工具栏（管理侧全库视图）。
3. 深链 `?panel=context&tab=graph`。

---

## 5. 分阶段落地

| 阶段 | 内容 | 量级 |
|---|---|---|
| **G1 只读图谱** | 后端 `/api/skills/graph` + React Flow 结构模式 + 点选详情 | 1–2 天 |
| **G2 模式与聚焦** | sources 模式、focused 双向 BFS、搜索定位、会话子图入口 | 1 天 |
| **G3 打磨** | 主题变量、空态/失败态、移动端、>200 节点虚拟化（React Flow 内建 onlyRenderVisibleElements） | 1 天 |
| **G4 可读性** | 节点显示"作用"(description) + 会话启用态 + 正文查看 + 模式可切换 | 已完成 |

合计 ~3–4 天。G1 完成即可用——图谱的核心价值（看清"我这堆技能从哪来、怎么组织"）在结构模式就已成立。

### G4 已落地（2026-11-18）

**节点可读性**
- skill 节点新增 `description` / `research_role` / `body_size` / `updated_at`，
  直接来自 SKILL.md frontmatter 与正文——图上不用点开就知道"这个技能干什么用的"。
- 节点卡片副标题 = 作用摘要，另有角色徽标与正文体量。

**会话启用态**
- `GET /api/skills/graph?session_id=<id>` 按会话的 **selection snapshot** 回标
  `session_enabled` / `session_state`（enabled / disabled / unknown）。
- 真相源与会话 Skill 面板的"已启用 N/M"、`GET /:id/selection-snapshot` 同源
  （`buildLiveSessionSelectionSnapshot`），两处显示必然一致。
- 图上：启用=绿色实心勾 + 绿色边框；未启用=灰色空心点；无关=不显示。

**正文查看**
- 详情抽屉可按需拉取并展开 SKILL.md 正文（点开才加载，不预取）。
- 权限沿用 `GET /api/skills/:id`（用户级）与 `/api/skills/catalog/:id`（项目/内置）。

**布局修正 ③：分层横向（2026-11-18，最终版）**
- 需求: 「不用严格遵循行列排列, 主要线条要流畅、整体从左到右」。
- 做法 (`layeredLayout`): 按关系**深度分层**，层号越大越靠右：
  | 层 | 内容 |
  |---|---|
  | L0 | scope（目录）+ suite（套件，是技能的前置） |
  | L1 | 技能 |
  | L2 | market（市场来源，是技能的后继） |
- 关键修正: `suite→skill`（member）原本是**逆向边**（套件在右、指向左边的技能）。
  分层时把 suite 的层号改成「成员技能层号 − 1」→ 套件挪到技能**左边**，
  箭头从左指向右。market 同理放到技能右边。
  **结果：所有边一律向右，折返边为 0。**
- 层内不再严格行列对齐：按视口高/宽双约束算出每列容量，装不下就往右并排，
  层本身也是「扁的」。
- 各层垂直居中 → 层间连线更平直。

| 技能数 | ① 竖排网格 | ② 横向网格 | ③ 分层横向 |
|---|---|---|---|
| 16 | 1124×646 (关系散) | 1106×592 | **1342×836，全部向右，缩放 0.96x** |
| 30 | — | 1332×808 | 2242×1466，向右 33/33 |
| 60 | — | 1558×1240 | 3815×2816，向右 63/63 |

**布局修正 ②：改横向（2026-11-18，已被 ③ 取代）**
- ① 的分列网格虽然压扁了高度，但**关系打散**：同一 scope 的技能被拆到不同列，
  scope→技能的边从左上方斜穿，看着乱。
- ② 改为**横向布局**（`horizontalLayout`）：
  - scope 在最左一列，**其直属技能按行向右铺开**，同一 scope 的技能在同一行；
  - 技能再往右是它的套件/市场来源 → 整张图**阅读方向始终从左到右**；
  - scope 节点纵向**对齐到所属组的第一行**，scope→技能的边是一条短横线；
  - `suite→skill`（member）是**逆向边**（套件在右、指向左边的技能），
    单独走「上→下」竖直连线，不横穿整排卡片；
  - 横向模式统一用**窄卡**（196px，描述两行），一行能放 4-5 个；
  - 每行放几个不写死：搜索让「缩放接近 1」且「宽高比最大」的组合。

| 技能数 | 旧 dagre LR | ① 竖排网格 | ② 横向布局（视口 1100×700）|
|---|---|---|---|
| 16 | 648×2036 (长柱) | 1124×646 (关系散) | **1106×592，宽高比 1.87** |
| 30 | — | — | 1332×808，宽高比 1.65 |
| 60 | — | — | 1558×1240，宽高比 1.26 |

**布局修正 ①（历史，已被 ② 取代）**
- ❌ 旧：结构/来源/会话模式都用 dagre `rankdir=LR` → 所有技能堆成一列，
  16 个内置技能 = **648×2036px**，视口 (~1100×700) 只能看到三四个节点，
  必须缩到 0.34x 才看得全，套件/市场来源根本不在屏幕里。
- ✅ 新：**分列网格**（`gridLayout`）。scope 单独占最左一列，技能/套件/市场
  按「每列 N 个」装箱，列从左往右排。`N` 不写死 —— 按视口宽高**搜索**出
  缩放比最接近 1 的组合（`for rows = 1..N` 遍历，取 zoom 最大的），
  节点少时铺得满而大，节点多时自动多排几列。
- 聚焦模式仍用 dagre（子图按 rank 展开更合理）。
- 技能数 > 24 时自动切**紧凑卡片**（去掉角色徽标/体量行），一屏能塞更多。

| 技能数 | 视口 1100×700 | 视口 1400×800 |
|---|---|---|
| 16 | 1124×646（缩放 0.98x）| 1124×646（1.24x）|
| 24 | 1124×866（0.81x）| 1440×646（0.97x）|
| 40（紧凑）| 1296×746（0.85x）| 1296×746（1.07x）|

**⚠️ 运维坑：改后端要重启 pm2（2026-11-18）**
- `mobius-system` 是 pm2 托管的常驻进程，**不会热重载后端**。
- 本次「本次会话」按钮点不动的**真正根因**就是：后端 `/api/skills/graph?session_id=`
  的改动没生效（进程已跑 26 小时），接口返回的节点**根本没有 `session_state` 字段** →
  前端 `hasSessionScope` 恒为 false → 按钮一直灰着。
- 而 `readSessionSkillIds` 里的 `catch { return null }` 把真实异常也吞了，
  排查时毫无线索。已改成 `console.warn` 打印原因。
- **改完后端务必**：`npx pm2 restart mobius-system --update-env`。
- 回归锁: `test:skill-graph-session-state` 现在断言**每个 skill 节点都带 session_state**,
  这类"参数被忽略"的 bug 以后会直接被测试拦下。

**模式按钮修复（2026-11-18）**
- ❌ 旧：「聚焦」「本次会话」两个按钮长期点不动：
  - 「聚焦」禁用条件是 `!selectedId`，而切走聚焦模式的 handler 又执行
    `setSelectedId(null)` → **切走就再也点不回来**，按钮永远灰着。
  - 「本次会话」禁用条件是 `!hasSessionScope`，而四个入口里有两个
    （技能管理页 `skills.tsx`、以及早期的新建会话页）**根本不传 sessionId** → 永远灰着。
- ✅ 新：
  - 新增 `focusAnchorId` state **记住锚点**，切模式不再清选中 → 聚焦随时可切回，
    按钮上还显示锚点名字（`聚焦 · xxx`）。
  - 没有会话作用域时**直接不显示**「本次会话」按钮，而不是留一个点不动的灰按钮；
    若正处于该模式则自动回落到「结构」（否则画布按空集合过滤 → 整张图空白）。
  - 「聚焦」不可用时 tooltip 提示"先点一个节点, 就能聚焦看它的关联"。
  - 新建会话流程 (`global-create.tsx`) 把**本次将启用的技能**传给图谱
    → 该入口的「本次会话」模式变得有意义（看的是"待创建会话会带哪些技能"）。
  - 聚焦模式下锚点保持稳定：点其它节点只切换详情，不会把视图重新锚定。

**交互修正（重要）**
- ❌ 旧：打开即聚焦——用会话注入清单的**第一项**当锚点，而内置技能总排在前面，
  于是每次打开都锁死在一个内置技能上，套件/市场来源完全看不到。
- ✅ 新：默认 **结构模式**（全量可见）；单击节点**只选中**并开详情，不再自动切聚焦；
  聚焦改为**显式动作**（双击节点 / 详情抽屉的"聚焦此技能" / 顶部模式按钮）。
- 新增「本次会话」模式：只显示本次会话启用的技能及其来源（无会话上下文时该按钮禁用）。

---

## 6. 明确不做（v1）

- **FOLDER.md 协调段引用解析**（references 边）：Mobius 无此内容约定，先立边类型占位。
- **稳定 UUID**：图谱按现有 id；若后续做回收站/跨 scope 合并再补 sidecar UUID，届时图谱构建器只需改 id 来源一处。
- **评分/评论/分享节点**：参考有社交面，Mobius 市场侧未开放。
- **图谱编辑**（拖拽改目录结构）：只读，编辑仍走技能管理。

---

## 7. 风险

| 风险 | 缓解 |
|---|---|
| 技能 id 不稳定（改名/移动） | 图谱每次请求现算，不缓存 id 映射；改名后图自然更新，无需迁移 |
| 大库性能 | React Flow 虚拟化 + dagre 布局几百节点 <100ms；真到数千再加 onlyRenderVisibleElements/分 scope 懒展开 |
| sidecar 缺失（手建技能无 market 元数据） | 无 market/suite 引用就是纯 skill 节点，不报错 |
| 权限泄漏 | 构建器输入即现有列表接口的同一数据面，不新增扫描路径 |
