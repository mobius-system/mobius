'use strict'

// 登录 IP 白名单 (per-user) 的纯逻辑测试: CIDR 匹配 + 用户设置读写 + 请求取 IP.
// 用临时 MOBIUS_DATA_PATH, 不碰真实 admin-settings.json.
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const tempDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'mobius-ip-whitelist-'))
process.env.MOBIUS_DATA_PATH = tempDataPath

const adminSettings = require('../backend/services/admin-settings.ts').default
const ipUtils = require('../backend/services/ip-utils.ts')
const { checkUserLoginIpAllowed } = require('../backend/services/ip-whitelist.ts')

function fakeReq(remoteAddress, forwardedFor) {
  const headers = {}
  if (forwardedFor !== undefined) headers['x-forwarded-for'] = forwardedFor
  return { headers, socket: { remoteAddress } }
}

try {
  // ---- CIDR 匹配 ----
  const cidr = ipUtils.parseCidrEntry('223.104.40.57/24')
  assert.ok(cidr, 'CIDR 应能解析')
  assert.strictEqual(cidr.prefix, 24)
  assert.strictEqual(ipUtils.ipMatchesCidr('223.104.40.1', cidr), true)
  assert.strictEqual(ipUtils.ipMatchesCidr('223.104.40.255', cidr), true)
  assert.strictEqual(ipUtils.ipMatchesCidr('223.104.41.1', cidr), false)
  assert.strictEqual(ipUtils.ipMatchesCidr('10.0.0.1', cidr), false)

  // 单个 IP (无前缀) 等价于 /32
  const single = ipUtils.parseCidrEntry('120.207.24.69')
  assert.strictEqual(single.prefix, 32)
  assert.strictEqual(ipUtils.ipMatchesCidr('120.207.24.69', single), true)
  assert.strictEqual(ipUtils.ipMatchesCidr('120.207.24.70', single), false)

  // IPv4-mapped IPv6 与端口后缀
  assert.strictEqual(ipUtils.normalizeIp('::ffff:1.2.3.4'), '1.2.3.4')
  assert.strictEqual(ipUtils.normalizeIp('1.2.3.4:5555'), '1.2.3.4')
  assert.strictEqual(ipUtils.normalizeIp('[::1]:80'), '::1')

  // IPv6 /128 与 /64
  const v6 = ipUtils.parseCidrEntry('2001:db8::/64')
  assert.strictEqual(ipUtils.ipMatchesCidr('2001:db8::1', v6), true)
  assert.strictEqual(ipUtils.ipMatchesCidr('2001:db8:1::1', v6), false)
  const loop = ipUtils.parseCidrEntry('::1/128')
  assert.strictEqual(ipUtils.ipMatchesCidr('::1', loop), true)

  // 非法条目
  assert.strictEqual(ipUtils.parseCidrEntry('999.1.1.1'), null)
  assert.strictEqual(ipUtils.parseCidrEntry('1.2.3.4/33'), null)
  assert.strictEqual(ipUtils.parseCidrEntry('not-an-ip'), null)
  assert.strictEqual(ipUtils.parseCidrEntry('1.2.3.4/abc'), null)

  // ---- 用户设置读写 ----
  assert.deepStrictEqual(
    adminSettings.getUserIpWhitelist('alice'),
    { enabled: false, entries: [] },
    '默认不启用',
  )

  assert.throws(
    () => adminSettings.setUserIpWhitelist('alice', { enabled: true, entries: [] }),
    /至少填写一条/,
    '启用但空名单应被拒绝',
  )

  const saved = adminSettings.setUserIpWhitelist('alice', {
    enabled: true,
    entries: ['223.104.40.57/24', '223.104.40.9/24', '1.2.3.4'],
  })
  assert.deepStrictEqual(saved, {
    enabled: true,
    entries: ['223.104.40.57/24', '1.2.3.4'],
    // 等价网段去重: 223.104.40.57/24 与 223.104.40.9/24 归一为同一网段
  })

  assert.throws(
    () => adminSettings.setUserIpWhitelist('alice', { entries: ['bad-ip'] }),
    /第 1 条/,
  )

  // 部分更新: 只改 enabled, 名单保留
  const disabled = adminSettings.setUserIpWhitelist('alice', { enabled: false })
  assert.deepStrictEqual(disabled, { enabled: false, entries: ['223.104.40.57/24', '1.2.3.4'] })

  // 用户之间隔离
  assert.deepStrictEqual(adminSettings.getUserIpWhitelist('bob'), { enabled: false, entries: [] })

  // ---- 登录门禁 ----
  // 未启用: 任何 IP 都放行
  assert.strictEqual(checkUserLoginIpAllowed('bob', fakeReq('8.8.8.8')).allowed, true)

  // 关闭状态 (alice 仍有名单) 也应放行
  assert.strictEqual(checkUserLoginIpAllowed('alice', fakeReq('8.8.8.8')).allowed, true)

  // 启用后: 命中 /24 放行, 不命中拒绝
  adminSettings.setUserIpWhitelist('alice', { enabled: true, entries: ['223.104.40.0/24'] })
  assert.strictEqual(checkUserLoginIpAllowed('alice', fakeReq('223.104.40.200')).allowed, true)
  assert.strictEqual(checkUserLoginIpAllowed('alice', fakeReq('8.8.8.8')).allowed, false)

  // 反向代理: 取 X-Forwarded-For 最右项 (客户端伪造的左侧项无效)
  const proxied = fakeReq('192.168.6.254', '6.6.6.6, 223.104.40.7')
  const gate = checkUserLoginIpAllowed('alice', proxied)
  assert.strictEqual(gate.clientIp, '223.104.40.7')
  assert.strictEqual(gate.allowed, true)

  const spoofed = fakeReq('192.168.6.254', '223.104.40.7, 8.8.8.8')
  assert.strictEqual(checkUserLoginIpAllowed('alice', spoofed).allowed, false)

  console.log('ip whitelist tests passed')
} finally {
  fs.rmSync(tempDataPath, { recursive: true, force: true })
}
