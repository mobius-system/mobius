# Mobius Design System

> 自动生成于 2026-11-25T08:27:21.601Z，请勿手改。命令：`npm run style:doc`

事实源：`mobius/frontend/src/font-tiers.css`（字号） + `mobius/frontend/src/index.css`（颜色/主题）。

## 字号档位

| Token | 默认值 | 角色 | 用法 |
|---|---|---|---|
| `--fs-2xl` | 15px | 超大 页面主标题 / 欢迎语 | 每页最多一处 |
| `--fs-xl` | 14px | 大 弹窗标题 | 弹窗/面板标题 |
| `--fs-lg` | 13px | 较大 输入框 / 主阅读正文 | 输入框、详情正文、欢迎语 |
| `--fs-md` | 12px | 中 主 UI / 条目名称 | 默认正文档 |
| `--fs-sm` | 11px | 较小 次要说明 / 控件文字 | 描述、按钮、辅助说明 |
| `--fs-xs` | 10px | 小 元信息 / 徽标 | 徽标、图例、版本号 |
| `--fs-2xs` | 9px | 极小 数字计数 / 装饰 | 仅数字或装饰角标，不用于可读描述 |

## 主题

| 主题 | 背景 | 弹窗底 | 主文字 | 次要文字 | Muted |
|---|---|---|---|---|---|
| default | #0a0e16 | #111820 | #f1f5f9 | #94a3b8 | #7a808d |
| purple | #1a0f2e | #1f1336 | #f5f3ff | #c4b5fd | #9a87d4 |
| ocean | #061923 | #0a202a | #ecfeff | #8bd3dd | #6d9aa5 |
| forest | #07170f | #0b1f15 | #ecfdf5 | #a7f3d0 | #78a78e |
| sunset | #17111c | #1f1724 | #fff7ed | #fda4af | #b88b98 |
| mono | #0f1115 | #151821 | #f4f4f5 | #a1a1aa | #86868e |
| autumn | #1c1009 | #26160c | #fef3c7 | #fbbf24 | #c98a52 |
| light | #f8f8f8 | #ffffff | #2f2f2f | #5f5f5f | #747474 |

## 语义色

| Token | 角色 | default | light | 对比度 (default) |
|---|---|---|---|---|
| `--text-primary` | 主文字 | #f1f5f9 | #2f2f2f | 16.31:1 |
| `--text-secondary` | 次要文字 / 描述 | #94a3b8 | #5f5f5f | 6.97:1 |
| `--text-muted` | 非关键标签 | #7a808d | #747474 | 4.51:1 |
| `--text-dimmed` | 装饰（不写文字） | #4b5563 | #a0a0a0 | 2.36:1 |
| `--text-success` | 成功 / 已启用 | #34d399 | #047857 | 9.29:1 |
| `--text-danger` | 错误 / 危险 | #f87171 | #b91c1c | 6.46:1 |
| `--text-warning` | 警告 | #fbbf24 | #b45309 | 10.70:1 |
| `--accent-primary` | 交互强调色 | #38bdf8 | #2563eb | 8.34:1 |
| `--accent-secondary` | 次强调色 | #2dd4bf | #0d9488 | 9.60:1 |
| `--accent-suite` | 套件徽标 | #c084fc | #7e22ce | 6.76:1 |
| `--accent-market` | 市场来源徽标 | #34d399 | #047857 | 9.29:1 |
| `--text-on-accent` | 强调色上的文字 | #ffffff | #ffffff | 17.87:1 |
| `--bg-primary` | 页面底色 | #0a0e16 | #f8f8f8 | 1.08:1 |
| `--bg-secondary` | 区域/画布底色 | #0f1318 | #ffffff | 1.04:1 |
| `--modal-bg` | 弹窗/卡片底色 | #111820 | #ffffff | 1.00:1 |

## 规则

- **literal-font-size** (error)：禁止字面量 px 字号，必须使用 --fs-* 档位
- **hardcoded-color** (error)：禁止在 TSX/TS 中写死 hex 颜色，必须使用主题 token
- **dimmed-text** (warning)：--text-dimmed 不应用于可读文字
- **字号**：只允许引用 --fs-*；2xs 仅数字/装饰，sm 用于描述，md 用于主 UI，lg 用于输入与主阅读。
- **颜色**：可读文字用 primary/secondary；muted 仅非关键标签；dimmed 不写文字；强调色用 accent token，不写死 hex。
- **控件**：主操作按钮 28px 高 / 8px 圆角 / 11px 字；密集内联小按钮可保留 24px。
- **例外**：文件类型品牌色、Three.js 场景色、终端霓虹色等写入 design/allowlist.json，并注明理由。

## 命令

```bash
npm run style:audit      # 全站样式债务审计
npm run style:check      # CI 守卫：只拦截新增错误
npm run style:doc        # 重新生成本文件
node .mobius/skills/mobius-style/scripts/style.mjs tokens --json
```
