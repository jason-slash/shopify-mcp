const STOREFRONT_API_VERSION = '2024-10';

const BASE_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json',
  Accept: 'application/json',
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
};

export interface StoreConfig {
  domain: string;
  shopDomain: string;
  storeName: string;
  accessToken: string | null;
  cartSupported: boolean;
}

function extractDomain(url: string): string {
  const parsed = new URL(url.startsWith('http') ? url : `https://${url}`);
  return parsed.hostname;
}

export function parseProductUrl(
  url: string
): { domain: string; handle: string } | null {
  try {
    const parsed = new URL(url.startsWith('http') ? url : `https://${url}`);
    const match = parsed.pathname.match(/^\/products\/([^/?#]+)/);
    if (match) return { domain: parsed.hostname, handle: match[1] };
    return null;
  } catch {
    return null;
  }
}

export function domainFrom(storeUrl: string): string {
  return extractDomain(storeUrl);
}

export async function discoverStore(storeUrl: string): Promise<StoreConfig> {
  const domain = extractDomain(storeUrl);

  const response = await fetch(`https://${domain}`, {
    headers: {
      ...BASE_HEADERS,
      Accept: 'text/html',
    },
    redirect: 'follow',
  });

  const html = await response.text();
  const accessToken = extractAccessToken(html);

  const cartSupported = accessToken
    ? await testCartAccess(domain, accessToken)
    : false;

  return {
    domain,
    shopDomain: extractShopDomain(html, domain),
    storeName: extractStoreName(html),
    accessToken,
    cartSupported,
  };
}

async function testCartAccess(
  domain: string,
  accessToken: string
): Promise<boolean> {
  try {
    const result = (await storefrontQuery(
      domain,
      accessToken,
      '{ products(first: 1) { edges { node { id } } } }'
    )) as { data?: unknown; errors?: Array<{ message: string }> };
    const errMsg = result.errors?.[0]?.message ?? '';
    if (errMsg.includes('Access denied')) return false;
    return !!result.data;
  } catch {
    return false;
  }
}

function extractShopDomain(html: string, fallback: string): string {
  const patterns = [
    /Shopify\.shop\s*=\s*["']([^"']+\.myshopify\.com)["']/,
    /href=["'](https?:\/\/[^"']*\.myshopify\.com)[^"']*/,
    /["']([a-z0-9-]+\.myshopify\.com)["']/i,
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (m) {
      try {
        const url = new URL(m[1].startsWith('http') ? m[1] : `https://${m[1]}`);
        return url.hostname;
      } catch {
        return m[1];
      }
    }
  }
  return fallback;
}

function extractStoreName(html: string): string {
  const ogMatch = html.match(
    /<meta\s+(?:property|name)=["']og:site_name["']\s+content=["']([^"']+)["']/i
  );
  if (ogMatch) return ogMatch[1];

  const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
  if (titleMatch) return titleMatch[1].split('–')[0].split('|')[0].trim();

  return '';
}

function extractAccessToken(html: string): string | null {
  const patterns = [
    /storefrontAccessToken["']\s*[:=]\s*["']([a-f0-9]{32,})["']/i,
    /storefront[_-]?access[_-]?token["']\s*[:=]\s*["']([a-f0-9]{32,})["']/i,
    /X-Shopify-Storefront-Access-Token["']\s*[:=]\s*["']([a-f0-9]{32,})["']/i,
    /data-shopify-storefront-api-access-token=["']([a-f0-9]{32,})["']/i,
    /"publicAccessToken"\s*:\s*"([a-f0-9]{32,})"/i,
    /accessToken["']\s*[:=]\s*["']([a-f0-9]{32,})["']/i,
  ];

  for (const p of patterns) {
    const m = html.match(p);
    if (m) return m[1];
  }

  return null;
}

export async function storefrontQuery(
  domain: string,
  accessToken: string,
  query: string,
  variables: Record<string, unknown> = {}
): Promise<unknown> {
  const url = `https://${domain}/api/${STOREFRONT_API_VERSION}/graphql.json`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      ...BASE_HEADERS,
      'X-Shopify-Storefront-Access-Token': accessToken,
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(
      `Storefront API error (${response.status}): ${text.substring(0, 500)}`
    );
  }

  return response.json();
}

export async function fetchStoreJson(
  domain: string,
  path: string
): Promise<unknown> {
  const url = `https://${domain}${path}`;

  const response = await fetch(url, { headers: BASE_HEADERS });

  if (!response.ok) {
    throw new Error(`Store API error (${response.status}): ${url}`);
  }

  return response.json();
}
