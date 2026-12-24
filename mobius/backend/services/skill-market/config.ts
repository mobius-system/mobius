/**
 * skill-market/config.ts — NutshellAI 技能市场接入配置.
 *
 * 应用密钥只允许存在服务端:
 *   1. 环境变量 NUTSHELLAI_MARKET_CLIENT_SECRET (优先)
 *   2. /data/protected_data/skill-market.json (chmod 600)
 *
 * 该文件由部署方写入, 不随代码分发; 前端只能读取 getPublicMarketConfig().
 */
import fs from 'fs';
import path from 'path';

const CONFIG_FILE = path.join('/data', 'protected_data', 'skill-market.json');
const DEFAULT_API_BASE = 'https://live.nutshellai.cn/open/v1';
const DEFAULT_CLIENT_ID = 'mobius';

/** 生产验签公钥 (随接入包交付, keyId → base64 raw 32 bytes). */
const DEFAULT_SIGNING_KEYS: SigningKey[] = [
  { keyId: 'ed25519-5585cc73746fecc1', publicKey: '1Lrxg9Wdn9RZiw4tbr1EZ1FT6I45NUsDYyrApOXlNFo=' },
];

export type SigningKey = { keyId: string; publicKey: string };

export type MarketConfig = {
  configured: boolean;
  apiBase: string;
  clientId: string;
  clientSecret: string;
  signingKeys: SigningKey[];
  maxDownloadBytes: number;
};

type FileConfig = {
  api_base?: string;
  client_id?: string;
  client_secret?: string;
  signing_keys?: SigningKey[];
  max_download_bytes?: number;
};

let cache: { stamp: string; value: MarketConfig } | null = null;

function readFileConfig(): { data: FileConfig; stamp: string } {
  try {
    const stat = fs.statSync(CONFIG_FILE);
    return {
      data: JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) as FileConfig,
      stamp: `${stat.mtimeMs}:${stat.size}`,
    };
  } catch {
    return { data: {}, stamp: 'missing' };
  }
}

function parseEnvSigningKeys(): SigningKey[] | null {
  const raw = (process.env.NUTSHELLAI_MARKET_SIGNING_KEYS || '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed
      .map((item: any) => ({
        keyId: String(item?.keyId || item?.key_id || ''),
        publicKey: String(item?.publicKey || item?.public_key || ''),
      }))
      .filter(item => item.keyId && item.publicKey);
  } catch {
    return null;
  }
}

export function getMarketConfig(): MarketConfig {
  const envSecret = (process.env.NUTSHELLAI_MARKET_CLIENT_SECRET || '').trim();
  const { data, stamp } = readFileConfig();
  const envKey = [
    process.env.NUTSHELLAI_MARKET_API_BASE || '',
    process.env.NUTSHELLAI_MARKET_CLIENT_ID || '',
    envSecret ? 'secret' : '',
    process.env.NUTSHELLAI_MARKET_SIGNING_KEYS || '',
  ].join('|');
  const cacheKey = `${stamp}|${envKey}`;
  if (cache && cache.stamp === cacheKey) return cache.value;

  const fileSigningKeys = Array.isArray(data.signing_keys)
    ? data.signing_keys
      .map(item => ({ keyId: String(item?.keyId || ''), publicKey: String(item?.publicKey || '') }))
      .filter(item => item.keyId && item.publicKey)
    : [];
  const signingKeys = parseEnvSigningKeys()
    || (fileSigningKeys.length > 0 ? fileSigningKeys : DEFAULT_SIGNING_KEYS);
  const clientSecret = envSecret || String(data.client_secret || '').trim();
  const value: MarketConfig = {
    configured: !!clientSecret,
    apiBase: (process.env.NUTSHELLAI_MARKET_API_BASE || data.api_base || DEFAULT_API_BASE).replace(/\/+$/, ''),
    clientId: (process.env.NUTSHELLAI_MARKET_CLIENT_ID || data.client_id || DEFAULT_CLIENT_ID).trim(),
    clientSecret,
    signingKeys,
    maxDownloadBytes: Math.max(1, Number(data.max_download_bytes) || 200 * 1024 * 1024),
  };
  cache = { stamp: cacheKey, value };
  return value;
}

/** 前端可见信息 — 永远不包含 clientSecret / 公钥以外的凭据. */
export function getPublicMarketConfig() {
  const cfg = getMarketConfig();
  return {
    configured: cfg.configured,
    provider: 'nutshellai',
    display_name: 'NutshellAI 技能市场',
    api_base: cfg.apiBase,
    client_id: cfg.clientId,
    market_url: 'https://live.nutshellai.cn/',
  };
}

export function findSigningKey(keyId: string): SigningKey | null {
  return getMarketConfig().signingKeys.find(key => key.keyId === keyId) || null;
}

/** 测试用: 清空配置缓存 (环境变量/文件变化时也由 stamp 自动失效). */
export function resetMarketConfigCache(): void {
  cache = null;
}
