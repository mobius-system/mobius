# 技能关系图谱 · 设计方案（提案，未实施）

> 2026-11-17 · 依据 MedBuddy 技能中心参考源码吸收笔记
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

| 维度 | MedBuddy 参考 | Mobius 现状 | 对策 |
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

合计 ~3–4 天。G1 完成即可用——图谱的核心价值（看清"我这堆技能从哪来、怎么组织"）在结构模式就已成立。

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
