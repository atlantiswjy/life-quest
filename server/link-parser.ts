import { promises as dnsPromises } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import type { ParsedWishLinkResponse } from '../shared/types.js';
import { HttpError } from './errors.js';

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/i;

export interface WishLinkFetchInit {
  signal: AbortSignal;
  redirect: 'manual';
  maxBodyBytes: number;
  resolvedAddress?: string;
  resolvedFamily?: 4 | 6;
}

export interface WishLinkFetchResponse {
  status: number;
  headers: Record<string, string> | { get(name: string): string | null };
  body: string;
}

export type WishLinkFetcher = (
  url: string,
  init: WishLinkFetchInit,
) => Promise<WishLinkFetchResponse>;

export type WishLinkLookup = (hostname: string) => Promise<string[]>;

export interface LinkParserOptions {
  fetcher?: WishLinkFetcher;
  lookup?: WishLinkLookup;
  timeoutMs?: number;
  maxBodyBytes?: number;
  maxRedirects?: number;
}

const defaultLookup: WishLinkLookup = async (hostname) => {
  const results = await dnsPromises.lookup(hostname, { all: true });
  return results.map((entry) => entry.address);
};

function getHeader(headers: WishLinkFetchResponse['headers'], name: string): string | null {
  const maybeHeaders = headers as { get?: (key: string) => string | null };
  if (typeof maybeHeaders.get === 'function') {
    return maybeHeaders.get(name) ?? null;
  }
  const record = headers as Record<string, string>;
  const target = name.toLowerCase();
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() === target) return record[key];
  }
  return null;
}

async function defaultFetcher(
  urlStr: string,
  init: WishLinkFetchInit,
): Promise<WishLinkFetchResponse> {
  const parsed = new URL(urlStr);
  const isHttps = parsed.protocol === 'https:';
  const transport = isHttps ? https : http;
  const pinnedAddress = init.resolvedAddress;
  const pinnedFamily = init.resolvedFamily;

  return new Promise<WishLinkFetchResponse>((resolve, reject) => {
    let settled = false;
    const finishError = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const finishOk = (resp: WishLinkFetchResponse) => {
      if (settled) return;
      settled = true;
      resolve(resp);
    };

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
        port: parsed.port ? Number.parseInt(parsed.port, 10) : isHttps ? 443 : 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: {
          host: parsed.host,
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'user-agent': 'LifeQuestLinkPreview/1.0',
          'accept-encoding': 'identity',
        },
        ...(isHttps ? { servername: parsed.hostname.replace(/^\[|\]$/g, '') } : {}),
        ...(pinnedAddress && pinnedFamily
          ? {
              lookup: (
                _hostname: string,
                optionsOrCb: unknown,
                maybeCb?: unknown,
              ) => {
                const cb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as (
                  err: NodeJS.ErrnoException | null,
                  address: string | Array<{ address: string; family: number }>,
                  family?: number,
                ) => void;
                const opts = typeof optionsOrCb === 'object' && optionsOrCb !== null ? (optionsOrCb as { all?: boolean }) : {};
                if (opts.all) {
                  cb(null, [{ address: pinnedAddress, family: pinnedFamily }]);
                } else {
                  cb(null, pinnedAddress, pinnedFamily);
                }
              },
            }
          : {}),
      },
      (res) => {
        const peerAddress = res.socket?.remoteAddress;
        if (peerAddress && !isPublicIpAddress(peerAddress)) {
          req.destroy();
          finishError(new HttpError(400, 'UNSAFE_URL', '链接指向受限地址'));
          return;
        }
        const headers: Record<string, string> = {};
        for (const [key, val] of Object.entries(res.headers)) {
          if (typeof val === 'string') headers[key.toLowerCase()] = val;
          else if (Array.isArray(val)) headers[key.toLowerCase()] = val.join(', ');
        }
        const contentLength = headers['content-length'];
        if (contentLength && Number.parseInt(contentLength, 10) > init.maxBodyBytes) {
          res.destroy();
          finishError(new HttpError(400, 'LINK_TOO_LARGE', '链接页面内容过大'));
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > init.maxBodyBytes) {
            res.destroy();
            finishError(new HttpError(400, 'LINK_TOO_LARGE', '链接页面内容过大'));
            return;
          }
          chunks.push(Buffer.from(chunk));
        });
        res.on('end', () => {
          finishOk({
            status: res.statusCode ?? 0,
            headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (err) => finishError(err));
      },
    );

    const onAbort = () => {
      req.destroy(new HttpError(400, 'LINK_TIMEOUT', '链接请求超时'));
    };
    if (init.signal.aborted) {
      onAbort();
      return;
    }
    init.signal.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => init.signal.removeEventListener('abort', onAbort));
    req.on('error', (err) => finishError(err));
    req.end();
  });
}

export function extractFirstHttpUrl(input: string): string | null {
  const match = URL_PATTERN.exec(input ?? '');
  if (!match) return null;
  let candidate = match[0].replace(/[.,;:!?，。；：！？、]+$/g, '');
  while (candidate.length > 0) {
    const last = candidate[candidate.length - 1];
    if (last === ')' && countChar(candidate, ')') > countChar(candidate, '(')) {
      candidate = candidate.slice(0, -1);
      continue;
    }
    if (last === ']' && countChar(candidate, ']') > countChar(candidate, '[')) {
      candidate = candidate.slice(0, -1);
      continue;
    }
    if (last === '}' && countChar(candidate, '}') > countChar(candidate, '{')) {
      candidate = candidate.slice(0, -1);
      continue;
    }
    break;
  }
  return candidate || null;
}

function countChar(value: string, char: string): number {
  let count = 0;
  for (const item of value) {
    if (item === char) count += 1;
  }
  return count;
}

function parseIPv6(address: string): number[] | null {
  let addr = address.trim().toLowerCase();
  const zoneIndex = addr.indexOf('%');
  if (zoneIndex >= 0) addr = addr.slice(0, zoneIndex);
  if (addr.startsWith('[') && addr.endsWith(']')) addr = addr.slice(1, -1);
  if (!addr.includes(':')) return null;

  const lastColon = addr.lastIndexOf(':');
  const tailCandidate = addr.slice(lastColon + 1);
  if (tailCandidate.includes('.')) {
    const octets = tailCandidate.split('.').map(Number);
    if (
      octets.length !== 4 ||
      octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
    ) {
      return null;
    }
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;
  let head: string[];
  let tail: string[];
  if (halves.length === 2) {
    head = halves[0] ? halves[0].split(':') : [];
    tail = halves[1] ? halves[1].split(':') : [];
  } else {
    head = addr.split(':');
    tail = [];
  }
  const missing = 8 - (head.length + tail.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const groups = [...head, ...Array.from({ length: missing }, () => '0'), ...tail];
  if (groups.length !== 8) return null;

  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const value = Number.parseInt(group, 16);
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }
  return bytes;
}

function isPublicIPv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return false;
  }
  const [a, b, c] = parts;
  if (a === 0) return false;
  if (a === 10) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && c === 0) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a >= 224) return false;
  return true;
}

function bytesToIPv4(bytes: number[]): string {
  return bytes.join('.');
}

function isPublicIPv6(bytes: number[]): boolean {
  if (bytes.length !== 16) return false;
  const allZero = bytes.every((byte) => byte === 0);
  if (allZero) return false;

  const loopback = bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1;
  if (loopback) return false;

  const firstTenZero = bytes.slice(0, 10).every((byte) => byte === 0);
  if (firstTenZero && bytes[10] === 0xff && bytes[11] === 0xff) {
    return isPublicIPv4(bytesToIPv4(bytes.slice(12, 16)));
  }
  if (bytes.slice(0, 12).every((byte) => byte === 0)) {
    return isPublicIPv4(bytesToIPv4(bytes.slice(12, 16)));
  }

  const first = bytes[0];
  const second = bytes[1];
  if (first === 0xfe && (second & 0xc0) === 0x80) return false;
  if (first === 0xfe && (second & 0xc0) === 0xc0) return false;
  if ((first & 0xfe) === 0xfc) return false;
  if (first === 0xff) return false;

  if (first === 0x20 && second === 0x02) {
    return isPublicIPv4(bytesToIPv4(bytes.slice(2, 6)));
  }
  if (
    bytes.slice(0, 4).join(',') === '0,100,255,155' &&
    bytes.slice(4, 12).every((byte) => byte === 0)
  ) {
    return isPublicIPv4(bytesToIPv4(bytes.slice(12, 16)));
  }
  return true;
}

export function isPublicIpAddress(address: string): boolean {
  const trimmed = address.trim();
  const version = isIP(trimmed);
  if (version === 4) return isPublicIPv4(trimmed);
  if (version === 6) {
    const bytes = parseIPv6(trimmed);
    return bytes ? isPublicIPv6(bytes) : false;
  }
  const bracketless = trimmed.replace(/^\[|\]$/g, '');
  const innerVersion = isIP(bracketless);
  if (innerVersion === 4) return isPublicIPv4(bracketless);
  if (innerVersion === 6) {
    const bytes = parseIPv6(bracketless);
    return bytes ? isPublicIPv6(bytes) : false;
  }
  return false;
}

const RESTRICTED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa'];
const SENSITIVE_URL_PARAM_RE =
  /(?:^|[_-])(access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|api[_-]?key|apikey|secret|password|passwd|pwd|auth|authorization|jwt|session|session[_-]?id|sid|sig|signature|credential|credentials|private[_-]?key|client[_-]?secret|x-amz-security-token|x-amz-signature|x-goog-signature|key)$/i;

function hasSensitiveParams(rawPairs: string): boolean {
  if (!rawPairs) return false;
  const cleaned = rawPairs.replace(/^[?#]+/, '');
  const candidates = [cleaned];
  try {
    const decoded = decodeURIComponent(cleaned);
    if (decoded !== cleaned) candidates.push(decoded);
  } catch {
    // Keep raw candidate if percent-encoding is malformed.
  }
  for (const candidate of candidates) {
    for (const part of candidate.split(/[?&;]/)) {
      if (!part) continue;
      const eqIdx = part.indexOf('=');
      const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
      let key = rawKey.trim();
      try {
        key = decodeURIComponent(key.replace(/\+/g, ' ')).trim();
      } catch {
        // Keep raw key if malformed.
      }
      if (key && SENSITIVE_URL_PARAM_RE.test(key)) return true;
    }
  }
  return false;
}

function hasUrlCredentials(parsed: URL): boolean {
  if (parsed.username || parsed.password) return true;
  if (parsed.search && hasSensitiveParams(parsed.search)) return true;
  if (parsed.hash && parsed.hash.includes('=') && hasSensitiveParams(parsed.hash)) return true;
  return false;
}

export function sanitizeSafePublicHttpUrl(rawUrl: string | null | undefined): string {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (hasUrlCredentials(parsed)) return '';
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname) return '';
  if (
    hostname === 'localhost' ||
    RESTRICTED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    return '';
  }
  if (isIP(hostname) && !isPublicIpAddress(hostname)) {
    return '';
  }
  return trimmed;
}

interface ResolvedSafeUrl {
  url: URL;
  address: string;
  family: 4 | 6;
}

async function assertSafeUrl(rawUrl: string, lookup: WishLinkLookup): Promise<ResolvedSafeUrl> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HttpError(400, 'INVALID_URL', '链接格式不正确');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(400, 'INVALID_URL', '仅支持 http:// 或 https:// 链接');
  }
  if (url.username || url.password) {
    throw new HttpError(400, 'UNSAFE_URL', '链接不允许包含凭据');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname) throw new HttpError(400, 'INVALID_URL', '链接缺少主机名');
  if (
    hostname === 'localhost' ||
    RESTRICTED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    throw new HttpError(400, 'UNSAFE_URL', '链接指向受限地址');
  }

  let addresses: string[];
  if (isIP(hostname)) {
    addresses = [hostname];
  } else {
    try {
      addresses = await lookup(hostname);
    } catch {
      throw new HttpError(400, 'LINK_FETCH_FAILED', '无法解析链接域名');
    }
  }
  if (!addresses || addresses.length === 0) {
    throw new HttpError(400, 'LINK_FETCH_FAILED', '无法解析链接域名');
  }
  for (const address of addresses) {
    if (!isPublicIpAddress(address)) {
      throw new HttpError(400, 'UNSAFE_URL', '链接指向受限地址');
    }
  }
  const primary = addresses[0].trim().replace(/^\[|\]$/g, '');
  const family: 4 | 6 = isIP(primary) === 6 ? 6 : 4;
  return { url, address: primary, family };
}

function decodeHtmlEntities(input: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    yen: '¥',
    euro: '€',
    pound: '£',
  };
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, code: string) => {
    if (code.startsWith('#')) {
      const isHex = code[1] === 'x' || code[1] === 'X';
      const numeric = Number.parseInt(code.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (Number.isFinite(numeric) && numeric > 0 && numeric <= 0x10ffff) {
        try {
          return String.fromCodePoint(numeric);
        } catch {
          return whole;
        }
      }
      return whole;
    }
    const value = named[code.toLowerCase()];
    return value ?? whole;
  });
}

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(tag)) !== null) {
    const name = match[1].toLowerCase();
    const raw = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[name] = decodeHtmlEntities(raw).trim();
  }
  return attrs;
}

function parsePriceValue(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[¥￥$€£,\s]/g, '').replace(/(?:元|CNY|RMB|USD)/gi, '');
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const value = Number.parseFloat(cleaned);
  if (!Number.isFinite(value) || value < 0) return null;
  const rounded = Math.round(value);
  if (rounded > 100_000_000) return null;
  return rounded;
}

function extractPrice(html: string, metaPrice: string | null): number | null {
  const fromMeta = parsePriceValue(metaPrice);
  if (fromMeta !== null) return fromMeta;

  const text = decodeHtmlEntities(
    html
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  );
  const currencyMatch = /[¥￥]\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/.exec(text);
  if (currencyMatch) {
    const parsed = parsePriceValue(currencyMatch[1]);
    if (parsed !== null) return parsed;
  }
  const yuanMatch = /([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(?:元|CNY|RMB)/i.exec(text);
  if (yuanMatch) {
    const parsed = parsePriceValue(yuanMatch[1]);
    if (parsed !== null) return parsed;
  }
  return null;
}

function resolveHttpUrl(candidate: string, base: URL): string {
  if (!candidate) return '';
  try {
    const resolved = new URL(candidate, base);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return '';
    return resolved.toString();
  } catch {
    return '';
  }
}

function extractMetadata(html: string, finalUrl: URL): ParsedWishLinkResponse {
  let ogTitle = '';
  let ogImage = '';
  let metaPrice: string | null = null;

  const metaTags = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of metaTags) {
    const attrs = parseAttributes(tag);
    const key = (attrs.property ?? attrs.name ?? '').toLowerCase();
    const content = attrs.content ?? '';
    if (!content) continue;
    if (!ogTitle && (key === 'og:title' || key === 'twitter:title')) {
      ogTitle = content;
    }
    if (
      !ogImage &&
      (key === 'og:image' ||
        key === 'og:image:url' ||
        key === 'twitter:image' ||
        key === 'twitter:image:src')
    ) {
      ogImage = content;
    }
    if (
      metaPrice === null &&
      (key === 'og:price:amount' ||
        key === 'product:price:amount' ||
        key === 'price' ||
        key === 'twitter:data1')
    ) {
      metaPrice = content;
    }
  }

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const titleTag = titleMatch
    ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim())
    : '';
  const title = (ogTitle || titleTag || finalUrl.hostname || finalUrl.toString()).slice(0, 200);

  return {
    title,
    price: extractPrice(html, metaPrice),
    imageUrl: resolveHttpUrl(ogImage, finalUrl),
    productUrl: finalUrl.toString(),
  };
}

export async function parseWishLink(
  textOrUrl: string,
  options: LinkParserOptions = {},
): Promise<ParsedWishLinkResponse> {
  const raw = (textOrUrl ?? '').trim();
  if (!raw) throw new HttpError(400, 'INVALID_URL', '请输入链接或包含链接的文本');
  const extracted = extractFirstHttpUrl(raw);
  if (!extracted) {
    throw new HttpError(400, 'INVALID_URL', '未找到 http:// 或 https:// 链接');
  }

  const lookup = options.lookup ?? defaultLookup;
  const fetcher: WishLinkFetcher =
    options.fetcher ?? ((url, init) => defaultFetcher(url, init));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  const deadline = Date.now() + timeoutMs;

  let resolved = await assertSafeUrl(extracted, lookup);
  let redirects = 0;

  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new HttpError(400, 'LINK_TIMEOUT', '链接请求超时');
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let response: WishLinkFetchResponse;
    try {
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new HttpError(400, 'LINK_TIMEOUT', '链接请求超时'));
        }, remaining);
      });
      response = await Promise.race([
        fetcher(resolved.url.toString(), {
          signal: controller.signal,
          redirect: 'manual',
          maxBodyBytes,
          resolvedAddress: resolved.address,
          resolvedFamily: resolved.family,
        }),
        timeoutPromise,
      ]);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (controller.signal.aborted) {
        throw new HttpError(400, 'LINK_TIMEOUT', '链接请求超时');
      }
      throw new HttpError(400, 'LINK_FETCH_FAILED', '无法获取链接页面');
    } finally {
      if (timer) clearTimeout(timer);
    }

    const body = typeof response.body === 'string' ? response.body : '';
    if (Buffer.byteLength(body, 'utf8') > maxBodyBytes) {
      throw new HttpError(400, 'LINK_TOO_LARGE', '链接页面内容过大');
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = getHeader(response.headers, 'location');
      if (location) {
        redirects += 1;
        if (redirects > maxRedirects) {
          throw new HttpError(400, 'TOO_MANY_REDIRECTS', '链接重定向次数过多');
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, resolved.url);
        } catch {
          throw new HttpError(400, 'INVALID_URL', '重定向地址无效');
        }
        resolved = await assertSafeUrl(nextUrl.toString(), lookup);
        continue;
      }
    }

    if (response.status < 200 || response.status >= 300) {
      throw new HttpError(400, 'LINK_FETCH_FAILED', `链接页面返回状态 ${response.status}`);
    }

    const meta = extractMetadata(body, resolved.url);
    if (meta.imageUrl) {
      try {
        await assertSafeUrl(meta.imageUrl, lookup);
      } catch {
        meta.imageUrl = '';
      }
    }
    return meta;
  }
}
