import https from 'node:https';
import http from 'node:http';

const CHROME_CIPHERS = [
  'TLS_AES_128_GCM_SHA256',
  'TLS_AES_256_GCM_SHA384',
  'TLS_CHACHA20_POLY1305_SHA256',
  'ECDHE-ECDSA-AES128-GCM-SHA256',
  'ECDHE-RSA-AES128-GCM-SHA256',
  'ECDHE-ECDSA-AES256-GCM-SHA384',
  'ECDHE-RSA-AES256-GCM-SHA384',
  'ECDHE-ECDSA-CHACHA20-POLY1305',
  'ECDHE-RSA-CHACHA20-POLY1305',
  'ECDHE-RSA-AES128-SHA',
  'ECDHE-RSA-AES256-SHA',
  'AES128-GCM-SHA256',
  'AES256-GCM-SHA384',
  'AES128-SHA',
  'AES256-SHA',
].join(':');

const CHROME_SIGALGS = [
  'ecdsa_secp256r1_sha256',
  'rsa_pss_rsae_sha256',
  'rsa_pkcs1_sha256',
  'ecdsa_secp384r1_sha384',
  'rsa_pss_rsae_sha384',
  'rsa_pkcs1_sha384',
  'rsa_pss_rsae_sha512',
  'rsa_pkcs1_sha512',
].join(':');

let proxyUrl: string | undefined;

function parseProxyUrl(raw: string): string {
  if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
  const parts = raw.split(':');
  if (parts.length === 4) {
    const [host, port, user, pass] = parts;
    return `http://${user}:${pass}@${host}:${port}`;
  }
  if (parts.length === 2) return `http://${parts[0]}:${parts[1]}`;
  return `http://${raw}`;
}

let proxyPool: string[] = [];
let poolIndex = 0;

export function loadProxies(raw: string | undefined): void {
  if (!raw) return;
  proxyPool = raw
    .split(/[,\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map(parseProxyUrl);
}

export function hasProxies(): boolean {
  return proxyPool.length > 0;
}

function nextProxy(): string | undefined {
  if (proxyPool.length === 0) return undefined;
  const url = proxyPool[poolIndex % proxyPool.length];
  poolIndex++;
  return url;
}

/**
 * Fetch with Chrome-like TLS fingerprint.
 * Uses Node's https module with custom cipher suites and sigalgs
 * to match Chrome's JA3 fingerprint, avoiding Shopify's TLS-based bot detection.
 * Supports optional HTTP proxy via CONNECT tunnel.
 */
export async function proxiedFetch(
  url: string,
  init: RequestInit = {}
): Promise<Response> {
  const parsed = new URL(url);
  const proxy = nextProxy();

  const headers: Record<string, string> = {};
  if (init.headers) {
    const h = init.headers as Record<string, string>;
    for (const [k, v] of Object.entries(h)) {
      headers[k] = v;
    }
  }

  const body = init.body ? String(init.body) : undefined;
  const method = init.method ?? (body ? 'POST' : 'GET');

  const tlsOptions = {
    ciphers: CHROME_CIPHERS,
    sigalgs: CHROME_SIGALGS,
    minVersion: 'TLSv1.2' as const,
    maxVersion: 'TLSv1.3' as const,
  };

  const socket = proxy
    ? await connectThroughProxy(proxy, parsed.hostname, Number(parsed.port) || 443)
    : undefined;

  return new Promise<Response>((resolve, reject) => {
    const req = https.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port) || 443,
        path: parsed.pathname + parsed.search,
        method,
        headers,
        ...tlsOptions,
        ...(socket ? { socket, agent: false } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('end', () => {
          const responseBody = Buffer.concat(chunks).toString();
          const responseHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v) {
              const vals = Array.isArray(v) ? v : [v];
              for (const val of vals) responseHeaders.append(k, val);
            }
          }

          const setCookies: string[] = [];
          const rawSetCookie = res.headers['set-cookie'];
          if (rawSetCookie) {
            for (const c of rawSetCookie) setCookies.push(c);
          }

          const response = new Response(responseBody, {
            status: res.statusCode ?? 200,
            headers: responseHeaders,
          });

          Object.defineProperty(response.headers, 'getSetCookie', {
            value: () => setCookies,
          });

          resolve(response);
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function connectThroughProxy(
  proxyUrlStr: string,
  targetHost: string,
  targetPort: number
): Promise<import('node:net').Socket> {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrlStr);
    const authHeader = proxy.username
      ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
      : '';

    const req = http.request({
      hostname: proxy.hostname,
      port: Number(proxy.port),
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: authHeader
        ? { 'Proxy-Authorization': `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}` }
        : {},
    });

    req.on('connect', (_res, socket) => {
      resolve(socket);
    });
    req.on('error', reject);
    req.end();
  });
}
