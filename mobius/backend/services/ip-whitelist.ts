/**
 * ip-whitelist — 用户维度的登录 IP 白名单门禁.
 *
 * 每个用户在自己的「登录 IP 白名单」设置里配置 IP / CIDR 并启用; 启用后,
 * 只有命中该用户名单的客户端 IP 才能登录这个账号 (跨设备生效).
 *
 * 部署结构: 公网 → 另一台机器的 nginx → 本机 mobius.
 * 因此真实客户端 IP 由 nginx 写入 X-Forwarded-For; 取最右一项
 * (nginx 的 $proxy_add_x_forwarded_for 把真实客户端追加在末尾, 左侧的项可被客户端伪造).
 * 没有 XFF 时回落到 socket 地址 (直连场景).
 */
import type { Request } from 'express'
import { getUserIpWhitelist } from './admin-settings'
import {
  normalizeIp,
  parseCidrEntry,
  parseForwardedFor,
  ipMatchesCidr,
  type ParsedCidr,
} from './ip-utils'

export interface ClientAddress {
  /** 判定用的客户端 IP (XFF 最右项, 或 socket 地址) */
  clientIp: string | null
  /** 直连对端地址 (通常是 nginx 所在机器) */
  remoteAddress: string | null
}

export interface LoginIpGate extends ClientAddress {
  enabled: boolean
  allowed: boolean
}

/**
 * Resolve the client IP behind the nginx reverse proxy.
 * XFF is authoritative when present; otherwise fall back to the socket peer.
 */
export function resolveClientAddress(req: Pick<Request, 'headers' | 'socket'>): ClientAddress {
  const remoteAddress = normalizeIp(req.socket?.remoteAddress || '')
  const forwarded = parseForwardedFor(req.headers?.['x-forwarded-for'])
  if (forwarded.length > 0) {
    // 最右项 = 最近一跳代理看到的对端, 客户端无法覆盖.
    const rightmost = forwarded[forwarded.length - 1]
    return { clientIp: rightmost, remoteAddress }
  }
  // 直连 (无代理) 时只信 socket.
  return { clientIp: remoteAddress, remoteAddress }
}

function parsedEntries(entries: string[]): ParsedCidr[] {
  const out: ParsedCidr[] = []
  for (const entry of entries) {
    const parsed = parseCidrEntry(entry)
    if (parsed) out.push(parsed)
  }
  return out
}

/** Whether an IP is covered by the given whitelist entries. */
export function isIpWhitelisted(ip: string | null, entries: string[]): boolean {
  if (!ip) return false
  return parsedEntries(entries).some((cidr) => ipMatchesCidr(ip, cidr))
}

/**
 * Per-user login gate. Only enforced when the user enabled their own whitelist.
 * An empty allowlist never means "allow all" — it means nothing matches.
 */
export function checkUserLoginIpAllowed(
  userId: string,
  req: Pick<Request, 'headers' | 'socket'>,
): LoginIpGate {
  const settings = getUserIpWhitelist(userId)
  const address = resolveClientAddress(req)
  if (!settings.enabled) {
    return { enabled: false, allowed: true, ...address }
  }
  return {
    enabled: true,
    allowed: isIpWhitelisted(address.clientIp, settings.entries),
    ...address,
  }
}

/**
 * Diagnostic payload for the settings panel: what IP the server sees for this request.
 */
export function describeRequestIp(req: Pick<Request, 'headers' | 'socket'>): ClientAddress & { viaProxy: boolean } {
  const address = resolveClientAddress(req)
  return { ...address, viaProxy: address.clientIp !== address.remoteAddress }
}
