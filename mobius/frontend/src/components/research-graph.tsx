/*
 * research-graph.tsx — Research 页的 Research Graph 入口.
 * 渲染逻辑全部在 research-graph-canvas.tsx (与拓展 RSI 面板共用), 这里只描述数据来源:
 * /api/research-graph/:id + blackboard 内的节点附图 + 全站 markdown 栈.
 */
import { useMemo } from 'react'
import { MARKDOWN_REMARK_PLUGINS, MARKDOWN_REHYPE_PLUGINS } from '../services/markdown'
import { MarkdownPre } from './markdown-components'
import { api, HIDDEN_FOLDER_NAME } from '../store'
import ResearchGraphCanvas, { type GraphPayload } from './research-graph-canvas'

function imageUrl(researchId: string, absPath: string) {
  const token = localStorage.getItem('cc-token') || ''
  return `/api/research-graph/${researchId}/image?path=${encodeURIComponent(absPath)}&token=${encodeURIComponent(token)}`
}

export default function ResearchGraph({ researchId }: { researchId: string }) {
  const source = useMemo(() => ({
    storageKey: researchId,
    fetch: () => api(`/api/research-graph/${researchId}`) as Promise<GraphPayload>,
    imageUrl: (absPath: string) => imageUrl(researchId, absPath),
    markdown: {
      remarkPlugins: MARKDOWN_REMARK_PLUGINS,
      rehypePlugins: MARKDOWN_REHYPE_PLUGINS,
      components: { pre: MarkdownPre as any },
    },
    missingHint: <>文件位置: <code>{HIDDEN_FOLDER_NAME}/blackboard/{researchId}/research-graph.yml</code></>,
  }), [researchId])
  return <ResearchGraphCanvas source={source} />
}
