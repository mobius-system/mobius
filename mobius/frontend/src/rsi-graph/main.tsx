/*
 * rsi-graph/main.tsx — standalone entry of the extension RSI progress graph.
 *
 * Loaded by backend/assets/extension-rsi-widget.js inside an iframe at
 * /extension/_ext/rsi-graph/index.html?extension_name=<name>. Polls
 * /api/ext/get_self_improve_agent_progress every 60s while the RSI panel is open and renders the
 * result through the shared Research Graph canvas (components/research-graph-canvas.tsx).
 * Bundled by scripts/build-rsi-graph.mjs; must not import the app store or global CSS.
 */
import { useMemo } from 'react'
import { createRoot } from 'react-dom/client'
import remarkGfm from 'remark-gfm'
// CSS 顺序 = 主应用顺序: Tailwind(含 preflight) → @xyflow 样式 (随画布模块引入) → 深色控件覆盖
// CSS order mirrors the main app: Tailwind (with preflight) → @xyflow styles (pulled by the canvas module) → dark overrides
import './rsi-graph.css'
import ResearchGraphCanvas, { type GraphPayload, type GraphSource } from '../components/research-graph-canvas'
import './rsi-graph-overrides.css'

const POLL_MS = 60_000
export const REFRESH_MESSAGE = 'mobius-rsi-graph-refresh'

function extensionNameFromLocation(): string {
  try {
    return new URLSearchParams(window.location.search).get('extension_name')?.trim() || ''
  } catch {
    return ''
  }
}

// 与 rsi-widget.js 同口径: localStorage 的 cc-token 走 Bearer, cookie 照常带上
// Same auth as rsi-widget.js: cc-token from localStorage as Bearer plus cookies
function authHeaders(): Record<string, string> {
  let token = ''
  try { token = localStorage.getItem('cc-token') || '' } catch { /* storage unavailable */ }
  return token ? { Authorization: `Bearer ${token}` } : {}
}

export async function fetchProgress(extensionName: string): Promise<GraphPayload> {
  const res = await fetch(`/api/ext/get_self_improve_agent_progress?extension_name=${encodeURIComponent(extensionName)}`, {
    credentials: 'include',
    headers: authHeaders(),
  })
  const data: any = await res.json().catch(() => ({}))
  if (!res.ok || !data || data.ok === false) {
    const raw = data?.error
    const message = raw && typeof raw === 'object' ? (raw.message || raw.code) : raw
    throw new Error(message || `加载失败 (HTTP ${res.status})`)
  }
  return {
    exists: !!data.exists,
    nodes: Array.isArray(data.nodes) ? data.nodes : [],
    edges: Array.isArray(data.edges) ? data.edges : [],
    updated_at: data.updated_at ?? null,
  }
}

function RsiProgressApp() {
  const extensionName = useMemo(extensionNameFromLocation, [])
  const source = useMemo<GraphSource>(() => ({
    storageKey: `rsi:${extensionName}`,
    fetch: () => (extensionName
      ? fetchProgress(extensionName)
      : Promise.reject(new Error('缺少拓展标识 (extension_name)，无法加载处理进度'))),
    // 进度文件所在目录是全体访客数据目录的父级, 不开放附图读取
    // The progress file's directory is the parent of every guest data dir, so attached images are not served
    markdown: { remarkPlugins: [remarkGfm] },
    loadingTitle: '正在加载处理进度…',
    emptyTitle: 'Progress.yaml 中暂无有效节点',
    missingTitle: '管理员 Agent 尚未生成 Progress.yaml',
    missingHint: '提交反馈后，管理员 Agent 的处理进度会显示在这里（每 60 秒自动刷新）',
    pollMs: POLL_MS,
    refreshMessage: REFRESH_MESSAGE,
    minimap: false,
  }), [extensionName])
  return <ResearchGraphCanvas source={source} />
}

const root = document.getElementById('root')
if (root) createRoot(root).render(<RsiProgressApp />)
