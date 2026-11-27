/**
 * ip-utils — 纯函数 IP / CIDR 解析工具 (无外部依赖, 便于 admin-settings 与登录门禁共用).
 *
 * 支持:
 *   - IPv4 / IPv6 单地址, IPv6 支持 :: 压缩、内嵌 IPv4、%zone 后缀
 *   - CIDR 网段 (例如 223.104.40.57/24)
 *   - 反向代理场景下的 X-Forwarded-For 解析
 */
import * as net from 'net'

export type IpFamily = 4 | 6

export interface ParsedCidr {
  family: IpFamily
  network: bigint
  prefix: number
  /** 原始输入 (去除首尾空白), 回显用 */
  source: string
}

const FULL_PREFIX: Record<IpFamily, number> = { 4: 32, 6: 128 }

/**
 * Normalize one IP string: strip port / brackets / zone, unwrap IPv4-mapped IPv6.
 * Returns null when the value is not a valid IP literal.
 */
export function normalizeIp(raw: unknown): string | null {
  let s = String(raw ?? '').trim()
  if (!s) return null
  // [::1] 或 [::1]:443
  if (s.startsWith('[')) {
    const end = s.indexOf(']')
    if (end < 0) return null
    s = s.slice(1, end)
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(s)) {
    // 1.2.3.4:443
    s = s.slice(0, s.lastIndexOf(':'))
  }
  // IPv6 zone id: fe80::1%eth0
  const zone = s.indexOf('%')
  if (zone >= 0) s = s.slice(0, zone)
  // IPv4-mapped IPv6 (Node 的 remoteAddress 常见形态)
  const lower = s.toLowerCase()
  if (lower.startsWith('::ffff:')) {
    const rest = s.slice(7)
    const v4 = normalizeIp(rest)
    if (v4 && !v4.includes(':')) return v4
  }
  const family = net.isIP(s) as IpFamily
  return family === 4 || family === 6 ? s : null
}

export function ipFamily(ip: string): IpFamily | null {
  const family = net.isIP(ip) as number
  return family === 4 ? 4 : family === 6 ? 6 : null
}

function ipv4ToBigInt(ip: string): bigint | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let value = 0n
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n > 255) return null
    value = (value << 8n) | BigInt(n)
  }
  return value
}

function ipv6Groups(ip: string): number[] | null {
  const halves = ip.split('::')
  if (halves.length > 2) return null
  const parseHalf = (half: string): number[] | null => {
    if (!half) return []
    const out: number[] = []
    const groups = half.split(':')
    for (let i = 0; i < groups.length; i += 1) {
      const g = groups[i]
      if (!g) return null
      if (g.includes('.')) {
        // 内嵌 IPv4 只能出现在最后一段
        if (i !== groups.length - 1) return null
        const v4 = ipv4ToBigInt(g)
        if (v4 === null) return null
        out.push(Number(v4 >> 16n), Number(v4 & 0xffffn))
        continue
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null
      out.push(parseInt(g, 16))
    }
    return out
  }
  const head = parseHalf(halves[0])
  const tail = halves.length === 2 ? parseHalf(halves[1]) : []
  if (!head || !tail) return null
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length
    if (missing < 1) return null
    return [...head, ...new Array(missing).fill(0), ...tail]
  }
  return head.length === 8 ? head : null
}

export function ipToBigInt(ip: string): { family: IpFamily; value: bigint } | null {
  const normalized = normalizeIp(ip)
  if (!normalized) return null
  const family = ipFamily(normalized)
  if (family === 4) {
    const value = ipv4ToBigInt(normalized)
    return value === null ? null : { family, value }
  }
  if (family === 6) {
    const groups = ipv6Groups(normalized)
    if (!groups) return null
    let value = 0n
    for (const g of groups) value = (value << 16n) | BigInt(g)
    return { family, value }
  }
  return null
}

function prefixMask(family: IpFamily, prefix: number): bigint {
  const bits = FULL_PREFIX[family]
  if (prefix <= 0) return 0n
  if (prefix >= bits) return (1n << BigInt(bits)) - 1n
  return ((1n << BigInt(prefix)) - 1n) << BigInt(bits - prefix)
}

/**
 * Parse a whitelist entry: a bare IP or a CIDR block.
 * Returns null when malformed (callers decide whether to reject or skip).
 */
export function parseCidrEntry(raw: unknown): ParsedCidr | null {
  const source = String(raw ?? '').trim()
  if (!source) return null
  if (source.length > 64) return null
  const slash = source.lastIndexOf('/')
  const ipPart = slash >= 0 ? source.slice(0, slash) : source
  const ip = normalizeIp(ipPart)
  if (!ip) return null
  const family = ipFamily(ip)
  if (!family) return null
  const parsed = ipToBigInt(ip)
  if (!parsed) return null
  let prefix = FULL_PREFIX[family]
  if (slash >= 0) {
    const rawPrefix = source.slice(slash + 1).trim()
    if (!/^\d{1,3}$/.test(rawPrefix)) return null
    prefix = Number(rawPrefix)
    if (prefix < 0 || prefix > FULL_PREFIX[family]) return null
  }
  const mask = prefixMask(family, prefix)
  return { family, network: parsed.value & mask, prefix, source }
}

/** True when the IP falls inside the parsed CIDR block (family mismatch → false). */
export function ipMatchesCidr(ip: string, cidr: ParsedCidr): boolean {
  const parsed = ipToBigInt(ip)
  if (!parsed || parsed.family !== cidr.family) return false
  const mask = prefixMask(cidr.family, cidr.prefix)
  return (parsed.value & mask) === cidr.network
}

/** Split a raw X-Forwarded-For header into normalized, valid IPs (left → right). */
export function parseForwardedFor(value: unknown): string[] {
  const raw = Array.isArray(value) ? value.join(',') : String(value ?? '')
  const out: string[] = []
  for (const part of raw.split(',')) {
    const ip = normalizeIp(part)
    if (ip) out.push(ip)
  }
  return out
}
