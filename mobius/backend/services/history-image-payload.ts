import * as crypto from 'crypto';

const DATA_IMAGE_MIME_PATTERN = /^image\/[a-z0-9.+-]+$/i;
const DATA_IMAGE_GLOBAL_PATTERN = /data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)/gi;
const INVALID_BASE64_BODY_PATTERN = /[^A-Za-z0-9+/]/;
const UNUSED_BASE64_PLACEHOLDER = '[base64 omitted]';

export type HistoryImagePayload = { mime: string; base64: string };

/*
 * Strip whitespace only when present so multi-megabyte base64 payloads do not allocate an extra copy.
 */
function normalizeBase64(value: string): string {
  // 无空白直接返回原串，避免为几 MB 的 base64 额外复制一份大字符串
  // Return unchanged when clean so multi-MB base64 strings avoid an extra heap copy
  return /\s/.test(value) ? value.replace(/\s/g, '') : value;
}

/*
 * Validate standard base64 using a non-backtracking negated character class scan so multi-megabyte
 * images run at native speed without overflowing V8's Irregexp stack.
 */
function isValidBase64(value: string): boolean {
  const len = value.length;
  if (len === 0 || len % 4 !== 0) return false;
  let pad = 0;
  if (value.charCodeAt(len - 1) === 61 /* '=' */) {
    pad = value.charCodeAt(len - 2) === 61 ? 2 : 1;
  }
  const body = pad > 0 ? value.slice(0, len - pad) : value;
  return !INVALID_BASE64_BODY_PATTERN.test(body);
}

/*
 * Parse a standalone data:image/...;base64,... URL without backtracking regexes over huge strings.
 */
function imageFromDataUrl(value: string): HistoryImagePayload | null {
  const trimmed = value.trim();
  if (trimmed.length < 20 || trimmed.slice(0, 11).toLowerCase() !== 'data:image/') return null;
  const headerProbe = trimmed.slice(0, 80).toLowerCase();
  const markerIdx = headerProbe.indexOf(';base64,');
  if (markerIdx < 11) return null;
  const mime = trimmed.slice(5, markerIdx);
  if (!DATA_IMAGE_MIME_PATTERN.test(mime)) return null;
  const base64 = normalizeBase64(trimmed.slice(markerIdx + 8));
  if (!isValidBase64(base64)) return null;
  return { mime, base64 };
}

/*
 * Resolve a mime type from MCP/Anthropic image block metadata with image/png fallback.
 */
function imageMimeOf(value: any): string {
  if (typeof value?.mimeType === 'string' && value.mimeType.startsWith('image/')) return value.mimeType;
  if (typeof value?.media_type === 'string' && value.media_type.startsWith('image/')) return value.media_type;
  return 'image/png';
}

/*
 * Build a compact hash key for deduplicating images without retaining multi-MB concatenated keys.
 */
function imageKey(image: HistoryImagePayload): string {
  const normalized = normalizeBase64(image.base64);
  const digest = crypto.createHash('sha256').update(normalized).digest('hex');
  return `${image.mime}\u0000${normalized.length}\u0000${digest}`;
}

/*
 * Register one unique image payload and return its stable index within the entry.
 */
function registerImage(
  image: HistoryImagePayload,
  images: HistoryImagePayload[],
  indexes: Map<string, number>,
): number {
  const normalized = normalizeBase64(image.base64);
  const key = imageKey({ mime: image.mime, base64: normalized });
  const existing = indexes.get(key);
  if (existing !== undefined) return existing;
  const idx = images.length;
  indexes.set(key, idx);
  images.push({ mime: image.mime, base64: normalized });
  return idx;
}

function imageUrl(sessionId: string, entryUuid: string, index: number): string {
  const query = new URLSearchParams({
    session_id: sessionId,
    entry_uuid: entryUuid,
    image_index: String(index),
  });
  return `/access_base64_image?${query.toString()}`;
}

interface ImageWalkContext {
  sessionId: string;
  entryUuid: string;
  images: HistoryImagePayload[];
  indexes: Map<string, number>;
  seen: WeakSet<object>;
  project: boolean;
}

/*
 * Single-pass image collector and projector so both projectHistoryEntryImages and
 * historyEntryImageAt assign identical image indexes without parsing or hashing multi-MB base64
 * payloads twice.
 */
function walkImages(value: any, ctx: ImageWalkContext): any {
  if (typeof value === 'string') {
    // 廉价预过滤: 不含 image/base64 字样的普通文本无需 JSON.parse 或正则扫描
    // Cheap prefilter: plain text without image/base64 markers skips JSON.parse and regex scans
    if (!/image|base64/i.test(value)) return value;
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        const projected = walkImages(parsed, ctx);
        if (!ctx.project) return value;
        return projected === parsed ? value : JSON.stringify(projected);
      } catch {}
    }
    const image = imageFromDataUrl(value);
    if (image) {
      const idx = registerImage(image, ctx.images, ctx.indexes);
      return ctx.project ? imageUrl(ctx.sessionId, ctx.entryUuid, idx) : value;
    }
    if (/^data:image\//i.test(trimmed)) {
      return ctx.project ? UNUSED_BASE64_PLACEHOLDER : value;
    }
    if (!/data:image\//i.test(value)) return value;
    DATA_IMAGE_GLOBAL_PATTERN.lastIndex = 0;
    let matchedAny = false;
    const projectedText = value.replace(DATA_IMAGE_GLOBAL_PATTERN, (_match, mime: string, base64: string) => {
      matchedAny = true;
      const idx = registerImage({ mime, base64 }, ctx.images, ctx.indexes);
      return ctx.project ? imageUrl(ctx.sessionId, ctx.entryUuid, idx) : _match;
    });
    DATA_IMAGE_GLOBAL_PATTERN.lastIndex = 0;
    if (!ctx.project) return value;
    return matchedAny ? projectedText : UNUSED_BASE64_PLACEHOLDER;
  }

  if (Array.isArray(value)) {
    let out: any[] | null = null;
    for (let i = 0; i < value.length; i += 1) {
      const child = value[i];
      const next = walkImages(child, ctx);
      if (ctx.project && next !== child) {
        if (!out) out = value.slice(0, i);
      }
      if (out) out.push(next);
    }
    return out || value;
  }

  if (!value || typeof value !== 'object' || ctx.seen.has(value)) return value;
  ctx.seen.add(value);

  // Anthropic 原生 image block: { type: 'image', source: { type: 'base64', media_type, data } }
  // Anthropic native image block: { type: 'image', source: { type: 'base64', media_type, data } }
  if (
    (value.type === 'image' || value.type === 'input_image')
    && value.source?.type === 'base64'
    && typeof value.source.data === 'string'
  ) {
    const normalized = normalizeBase64(value.source.data);
    const idx = isValidBase64(normalized)
      ? registerImage({ mime: imageMimeOf(value.source), base64: normalized }, ctx.images, ctx.indexes)
      : -1;
    if (!ctx.project) return value;
    const { data: _data, ...source } = value.source;
    return {
      ...value,
      source: {
        ...source,
        type: 'url',
        url: idx < 0 ? '' : imageUrl(ctx.sessionId, ctx.entryUuid, idx),
      },
    };
  }

  // MCP 标准 ImageContent: { type: 'image', data: '<base64>', mimeType: 'image/...' }
  // Standard MCP ImageContent: { type: 'image', data: '<base64>', mimeType: 'image/...' }
  if (
    (value.type === 'image' || value.type === 'input_image')
    && !value.source
    && typeof value.data === 'string'
  ) {
    const normalized = normalizeBase64(value.data);
    if (isValidBase64(normalized)) {
      const idx = registerImage({ mime: imageMimeOf(value), base64: normalized }, ctx.images, ctx.indexes);
      if (!ctx.project) return value;
      const { data: _data, ...rest } = value;
      return {
        ...rest,
        url: imageUrl(ctx.sessionId, ctx.entryUuid, idx),
      };
    }
    return ctx.project ? { ...value, data: UNUSED_BASE64_PLACEHOLDER } : value;
  }

  if (value.type === 'base64' && typeof value.data === 'string') {
    const normalized = normalizeBase64(value.data);
    if (isValidBase64(normalized)) {
      registerImage({ mime: imageMimeOf(value), base64: normalized }, ctx.images, ctx.indexes);
    }
    return ctx.project ? { ...value, data: UNUSED_BASE64_PLACEHOLDER } : value;
  }

  let out: Record<string, any> | null = null;
  const entries = Object.entries(value);
  for (let i = 0; i < entries.length; i += 1) {
    const [key, child] = entries[i];
    const next = key === 'base64' && typeof child === 'string'
      ? (ctx.project ? UNUSED_BASE64_PLACEHOLDER : child)
      : walkImages(child, ctx);
    if (ctx.project && next !== child) {
      if (!out) {
        out = {};
        for (let j = 0; j < i; j += 1) out[entries[j][0]] = entries[j][1];
      }
    }
    if (out) out[key] = next;
  }
  return out || value;
}

/*
 * Replace image payloads in a history entry with stable same-origin resource URLs.
 */
export function projectHistoryEntryImages(sessionId: string, entry: any, entryUuid?: string): any {
  const ctx: ImageWalkContext = {
    sessionId,
    entryUuid: String(entryUuid || entry?.uuid || ''),
    images: [],
    indexes: new Map<string, number>(),
    seen: new WeakSet<object>(),
    project: true,
  };
  return walkImages(entry, ctx);
}

/*
 * Return one unique image payload from a stored history entry.
 */
export function historyEntryImageAt(entry: any, index: number): HistoryImagePayload | null {
  if (!Number.isInteger(index) || index < 0) return null;
  const ctx: ImageWalkContext = {
    sessionId: '',
    entryUuid: '',
    images: [],
    indexes: new Map<string, number>(),
    seen: new WeakSet<object>(),
    project: false,
  };
  walkImages(entry, ctx);
  return ctx.images[index] || null;
}
