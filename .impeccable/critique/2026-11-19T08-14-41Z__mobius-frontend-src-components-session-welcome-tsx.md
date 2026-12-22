---
target: 记忆与技能弹窗（欢迎页/执行页/工具区三入口）
total_score: 21
max_score: 40
na_heuristics: 
p0_count: 0
p1_count: 3
target_identity: "file:/app/mobius/frontend/src/components/session-welcome.tsx"
target_fingerprint: "sha256:54c4c8a9cccd31e552d09214e10a70b1cd3dee59a15e1563a191ca63b9151868"
target_path: /app/mobius/frontend/src/components/session-welcome.tsx
timestamp: 2026-11-19T08-14-41Z
slug: mobius-frontend-src-components-session-welcome-tsx
---
# 记忆与技能弹窗 Critique（三处入口）

Method: dual-agent (A: a91794d2d569d1671 · B: a6f22bb1e586c2ae4)

目标面：欢迎页 `SkillMemoryPicker`（global-create.tsx）、执行页 `SessionSkillMemoryModal`（session-welcome.tsx，modalStyle）、执行页/常规布局 `SessionSkillMemoryEditor` 内联侧栏（chat.tsx + session-welcome.tsx）。

## Design Health Score

| # | Heuristic | Score | Key Issue |
|---|---|---|---|
| 1 | Visibility of System Status | 2 | 启用数只在欢迎/执行弹窗的 Tab 标签里；常规侧栏无计数，入口按钮也不显示计数 |
| 2 | Match System / Real World | 2 | 「强调 / 追加」把状态词当命令；「未发布」无解释 |
| 3 | User Control and Freedom | 2 | 两个弹窗 Esc 均不关闭；无焦点陷阱；完成/遮罩/X 可关 |
| 4 | Consistency and Standards | 2 | 同一数据三套 UI：搜索/全选/刷新/计数/默认 Tab/空态文案/技能市场位置都不一致 |
| 5 | Error Prevention | 2 | 全不选一键清空 25 项；整套件追加无确认；欢迎页暂存、执行页即时生效，同一「完成」语义不同 |
| 6 | Recognition Rather Than Recall | 2 | 行内注入态靠按钮文案翻转推断；常规侧栏 15 个纯图标需记忆 |
| 7 | Flexibility and Efficiency | 3 | 欢迎页搜索+批量、执行页搜索+套件批量+刷新；常规侧栏全无 |
| 8 | Aesthetic and Minimalist Design | 3 | 配色与套件分组克制清晰；扣分在 9–10px 次级文字与图标墙 |
| 9 | Error Recovery | 1 | 失败用 `window.alert`；套件注入成功写入 `error` 状态，列表被红色文案整体替换 2.5s |
| 10 | Help and Documentation | 2 | 有 tooltip 与执行页那句很好的说明；但无「强调 vs 追加」「未发布」的释义 |
| **Total** | | **21/40** | **Acceptable（需较大改进）** |

## Design Specificity Verdict

LLM 评估：信息模型是产品化的——套件分组 + 三态勾选、用户级/项目级/内置/任务级 scope 徽标、未发布标记、技能图谱/技能市场就地入口、追加/强调映射到实时会话上下文，不是通用列表能替代。但交互骨架是通用「搜索 + 勾选/行操作」，且已经漂移成三套实现，缺乏统一组件契约。

Deterministic scan：6 个文件扫描，1 条 warning —— `side-tab`（chat.tsx:1543，思考引用块的 2px/20% 左边线）。规则描述针对卡片侧边条，与引用块不匹配，判为低置信/误报。检测器明确提示 `.tsx` 仅走正则，元素级规则（tiny-text / low-contrast 等）未运行，结果只能算下界。

Visual overlays：未做页面内注入，因此无用户可见 overlay；以浏览器实测数据代替。

## Overall Impression

视觉底子不差：深色主题、套件分组、执行页的上下文说明都professional。最大的机会不是再美化，而是**把三套「记忆与技能」收敛成一套可访问、信息完整的组件**，并修掉「成功看起来像失败」这个情绪断点。

## What's Working

1. 套件模型落地到位：欢迎页套件头同时给出三态勾选、折叠、`套件` 徽标和 `6/6` 选中数，契合技能真实打包方式。
2. 执行页把「快照边界」讲清楚了：会话创建时启用 vs 创建后新增未自动注入，并给出「点追加/强调加入」的动作指引。
3. 决策点就地给出下游入口：技能图谱/技能市场与预览（眼睛）都在选择位置，不用跳页。

## Priority Issues

### [P1] 欢迎页弹窗不是真正的 dialog（可访问性容器缺失）
- What：`global-create.tsx` 面板根节点无 `role="dialog"`、`aria-modal`、可访问名称；无 Esc；无焦点陷阱；搜索框 `focus:outline-none` 且无替代焦点环。实测 32 次 Tab 后焦点离开面板进入背后页面。
- Why：键盘与读屏用户无法感知模态边界，会 Tab 到被遮住的页面；这是三处里唯一的严重无障碍缺陷。
- Fix：复用 `SessionSkillMemoryModal` 外壳，补齐 `role/aria-modal/aria-labelledby`、Esc 关闭、打开聚焦搜索并关闭后归还触发器焦点、可⻅ `:focus-visible` 焦点环。
- 建议命令：/impeccable audit

### [P1] 常规布局侧栏是「阉割版」，移动端直接消失
- What：`chat.tsx:4941` 的内联编辑器未传 `modalStyle`，因此缺少计数、搜索、刷新、说明行、技能市场与图谱入口；Tab 为纯图标（367px 侧栏里共 15 个未标注按钮）。390×844 下 `.mobius-chat-input-side` 计算为 0×0、`display:none`，常规模式移动端完全没有技能/记忆入口。
- Why：切换布局会悄悄改变能力集合；移动端常规用户无法管理上下文。
- Fix：让内联侧栏成为完整 canonical surface（`Skill 13/25` / `Memory 2/4` 头、搜索、技能市场）；窄屏改为 sheet/drawer；三处共享同一 header 组件。
- 建议命令：/impeccable adapt

### [P1] 「强调/追加」混淆状态与动作，成功被渲染成错误
- What：`session-welcome.tsx:1106` 用 `enabled ? '强调' : '追加'`；`handleEmphasizeSuite` 在 1045 行把成功消息 `已注入套件 N 个技能` 写进 `setError`，而 `renderList` 在 1177 行遇到 error 就整体替换列表为红字 2.5s；失败使用阻塞式 `window.alert`（1019/1061）。
- Why：用户分不清按钮是状态还是命令；一次成功的批量注入看起来像出错，并把正在操作的列表暂时抹掉。
- Fix：行内显式状态 chip（已注入/未注入）+ 单一动作（注入/再次注入）；成功走 toast，绝不复用加载错误态；错误改为内联提示 + 重试。
- 建议命令：/impeccable clarify

### [P2] 次级信息字号与对比度不达标
- What：`font-tiers.css` 中 `--fs-2xs: 9px`、`--fs-xs: 10px`、`--fs-sm: 11px`；`--text-muted #6b7280` 在 `--modal-bg #111820` 上约 3.7:1；未勾选行对整块文字加 `opacity: .5`。实测副标题/描述均 3.70:1，用户级 scope 徽标 3.84:1（1440 与 390 相同）。
- Why：恰恰是做出选择最需要的描述、scope、发布状态最不可读；中文 9–10px 尤其伤眼，WCAG AA 未达。
- Fix：`--text-muted` 在 modal 底上提到约 `#94a3b8`；描述 ≥12px、徽标 ≥11px；未选中态降低勾选框/边框权重，不要给正文加 50% 透明度。
- 建议命令：/impeccable typeset

### [P2] 入口、计数、默认 Tab 与「完成」语义跨三处不一致
- What：欢迎入口计数只在 `aria-label`（27/27）；执行入口 `aria-label` 无计数；常规侧栏无可见标签直到激活。默认 Tab：欢迎/执行开 Skill，常规开 Memory。空态：`暂无用户级或内置 Skill` vs `暂无 Skill`。技能市场：欢迎页只在 Skill Tab 挂，执行页常驻。弹窗 `完成` 在欢迎页只是关闭（暂存），在执行页追加已即时提交。工具菜单（easy-session-tool-menu.tsx:262）刻意不放「记忆和技能」，却放了「技能图谱」。
- Why：同一 GUI 教会两种保存模型；用户在 🔧 里找 skills 只能找到图谱，找不到选择器，违背心智模型。
- Fix：所有触发器显示 `13/25` 计数；统一 `完成` 语义（全暂存+应用，或全即时）；统一默认 Tab、空态文案、技能市场位置；工具菜单补「记忆和技能」或把图谱移回图谱所在层级。
- 建议命令：/impeccable layout

## Persona Red Flags

- **Sam（无障碍）**：欢迎弹窗不被宣告为 dialog；Esc 无效；焦点可逃逸到背景（32 次 Tab）；搜索焦点不可见。复选框的可访问名称把名称+徽标+描述全串在一起；`全选/全不选` 无 `aria-label`。执行页行内的装饰点 `aria-hidden`，读屏拿不到「已注入」状态。
- **Casey（移动）**：执行入口折叠成 28×28 纯图标、无可见标签与计数；行操作 24×24、`完成` 高 32px，低于 44px 触控建议。常规模式 390px 下侧栏 0×0，无任何技能/记忆控件。
- **Alex（效率用户）**：常规侧栏 15 个图标、0 搜索/过滤；同样的任务在极简模式有搜索+计数+刷新。`强调/追加` 需记住标签约定；切布局会静默丢掉技能市场路径。

## Minor Observations

- 文案漂移：`记忆和技能` / `记忆与技能` 混用；中文界面里 `Skill` / `Memory` 未翻译。
- 技能图谱三处形态不同：标题行 pill（欢迎）、Tab 行按钮（执行）、无标签图标（常规）。
- 欢迎页没有单条正文预览（执行页有眼睛按钮），只能看一行描述。
- `SkillMemoryPicker` 无加载/错误态，请求中会短暂显示空态文案。
- `全选/全不选` 静默作用于过滤后的子集，不提示作用范围。
- 执行弹窗打开不聚焦搜索，欢迎页聚焦——同一任务相反行为。
- 执行页套件头只给成员数 `6`，不给已选 `6/6`，部分选中态只能从批量按钮反推。

## Questions to Consider

1. 27/27 预选时，欢迎弹窗到底是决策还是确认仪式？默认值能否建立在「理由」而不是「全部」上？
2. 同一份数据为何一处是勾选框、一处是「追加/强调」按钮？能否用一行同时表达「将被注入」与「现在注入」？
3. 若「完成」不保存，为什么它是唯一的底部主操作？底部是否应改成「将注入 27 技能 + 2 记忆」的确认摘要？
4. 技能图谱在工具菜单里、记忆和技能却不在——这是否在执行一条与用户心智相反的「单入口」规则？
5. 是否应把常规侧栏做成完整 canonical 形态，而把弹窗当作它的移动端适配，而不是反过来？
