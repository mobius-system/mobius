/**
 * business-billing.ts — MedBuddy generic business billing bridge for extensions.
 *
 * Extensions may only call /api/ext/* from their backend workers. This module mints
 * short-lived internal tokens bound to the requesting user/extension/business and
 * exposes pre/post consume calls that fetch the user's NutshellAI weekly API key
 * and forward the request to MedBuddy /api/business/*.
 */
import jwt from 'jsonwebtoken';
import { JWT_SECRET, PORT } from '../config';
import {
  configuredNutshellAIAgentConfig,
  nutshellAIOrigin,
  readNutshellAIUpstream,
  requireNutshellAIConfigGrant,
  verifiedNutshellAISubject,
} from './non-admin-model-provider';

export const EXTENSION_BILLING_BUSINESS: Record<string, string> = {
  'ai-image-assistant': 'advanced_image_generation',
};

const INTERNAL_TOKEN_TYP = 'mobius_ext_business_billing';
const TOKEN_TTL = '2h';
const KEY_CACHE_TTL_MS = 5 * 60 * 1000;
const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const BILLING_FETCH_TIMEOUT_MS = 20_000;

interface BillingClaims {
  typ: string;
  sub: string;
  ext: string;
  biz: string;
  grant: string;
}

const keyCache = new Map<string, { key: string; expiresAt: number }>();
let modelsCache: { origin: string; models: Array<{ id: string; harness: 'codex' | 'claude-code' }>; expiresAt: number } | null = null;

/* Export the business code configured for an extension, if any. */
export function businessCodeForExtension(extensionName: string): string | undefined {
  return EXTENSION_BILLING_BUSINESS[String(extensionName || '').trim()];
}

/* Resolve a NutshellAI model catalog entry, cached briefly per process. */
async function nutshellAIModels(): Promise<Array<{ id: string; harness: 'codex' | 'claude-code' }>> {
  const origin = nutshellAIOrigin();
  if (modelsCache && modelsCache.origin === origin && modelsCache.expiresAt > Date.now()) return modelsCache.models;
  const models = await configuredNutshellAIAgentConfig().getModels();
  if (!models.length) throw new Error('NutshellAI 模型目录为空');
  modelsCache = { origin, models, expiresAt: Date.now() + MODELS_CACHE_TTL_MS };
  return models;
}

/* Fetch the user's persistent NutshellAI weekly API key using the granted config. */
async function resolveUserApiKey(claims: BillingClaims, forceRefresh = false): Promise<string> {
  const cacheKey = `${claims.sub}|${claims.grant}`;
  if (!forceRefresh) {
    const cached = keyCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.key;
  }
  const client = configuredNutshellAIAgentConfig();
  const models = await nutshellAIModels();
  const model = models.find((m) => m.harness === 'claude-code') || models[0];
  const config = await client.getConfig(claims.sub, model, claims.grant);
  const upstream = readNutshellAIUpstream(config, model, nutshellAIOrigin());
  keyCache.set(cacheKey, { key: upstream.credential, expiresAt: Date.now() + KEY_CACHE_TTL_MS });
  return upstream.credential;
}

/* Call one MedBuddy business billing endpoint with the user's own API key. */
async function callMedBuddyBilling(
  claims: BillingClaims,
  endpoint: 'pre_consume_checking' | 'post_consume_checking',
  body: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
  const url = `${nutshellAIOrigin().replace(/\/+$/, '')}/api/business/${endpoint}`;
  let apiKey = await resolveUserApiKey(claims);
  for (let attempt = 0; attempt < 2; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(BILLING_FETCH_TIMEOUT_MS),
      });
    } catch (error: any) {
      throw Object.assign(new Error(`计费服务不可用：${error?.message || 'network error'}`), {
        status: 503,
        code: 'billing_service_unavailable',
      });
    }
    let data: any = null;
    try { data = await response.json(); } catch { data = null; }
    const errorCode = data?.error?.code;
    if (response.status === 401 && errorCode === 'api_key_invalid' && attempt === 0) {
      // Cached weekly key may have been rotated; refresh once and retry.
      keyCache.delete(`${claims.sub}|${claims.grant}`);
      apiKey = await resolveUserApiKey(claims, true);
      continue;
    }
    return { status: response.status, body: data };
  }
  throw Object.assign(new Error('计费服务认证失败'), { status: 401, code: 'api_key_invalid' });
}

/* Build the per-request billing context passed into extension handler workers. */
export function buildExtensionBusinessBillingContext(user: any, extensionName: string):
  | { eligible: boolean; business: string; base_url?: string; token?: string; error?: string }
  | undefined {
  const business = businessCodeForExtension(extensionName);
  if (!business) return undefined;
  const baseUrl = `http://127.0.0.1:${Number(PORT) || 45616}`;
  try {
    const subject = user ? verifiedNutshellAISubject(user) : null;
    if (!subject) return { eligible: false, business };
    const grant = requireNutshellAIConfigGrant(user);
    const token = jwt.sign({
      typ: INTERNAL_TOKEN_TYP,
      sub: subject,
      ext: extensionName,
      biz: business,
      grant,
    }, JWT_SECRET, { expiresIn: TOKEN_TTL });
    return { eligible: true, business, base_url: baseUrl, token };
  } catch (error: any) {
    if (error?.code === 'NUTSHELLAI_LOGIN_REQUIRED') {
      return { eligible: true, business, error: error.message || '请重新通过 NutshellAI 登录授权计费' };
    }
    return { eligible: false, business };
  }
}

/* Verify the internal billing token minted for an extension handler. */
export function verifyExtensionBillingToken(authorization: string | undefined): BillingClaims {
  const raw = String(authorization || '').startsWith('Bearer ')
    ? String(authorization).slice(7).trim()
    : '';
  if (!raw) throw Object.assign(new Error('缺少计费令牌'), { status: 401, code: 'billing_token_missing' });
  let payload: any;
  try {
    payload = jwt.verify(raw, JWT_SECRET);
  } catch {
    throw Object.assign(new Error('计费令牌无效或已过期'), { status: 401, code: 'billing_token_invalid' });
  }
  if (!payload || typeof payload !== 'object' || payload.typ !== INTERNAL_TOKEN_TYP ||
      typeof payload.sub !== 'string' || typeof payload.ext !== 'string' ||
      typeof payload.biz !== 'string' || typeof payload.grant !== 'string') {
    throw Object.assign(new Error('计费令牌内容无效'), { status: 401, code: 'billing_token_invalid' });
  }
  return payload as BillingClaims;
}

/* Pre-check business access for the claims' user and configured business. */
export async function preConsumeForClaims(claims: BillingClaims, business: string) {
  if (business !== claims.biz) {
    throw Object.assign(new Error('业务编码与计费令牌不匹配'), { status: 403, code: 'business_mismatch' });
  }
  return callMedBuddyBilling(claims, 'pre_consume_checking', { business });
}

/* Settle business usage for the claims' user with an idempotent request_id. */
export async function postConsumeForClaims(claims: BillingClaims, business: string, requestId: string) {
  if (business !== claims.biz) {
    throw Object.assign(new Error('业务编码与计费令牌不匹配'), { status: 403, code: 'business_mismatch' });
  }
  return callMedBuddyBilling(claims, 'post_consume_checking', { business, request_id: requestId });
}
