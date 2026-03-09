import { fetchStoreJson } from './shopify-client.js';

export interface ProductSummary {
  id: number;
  title: string;
  handle: string;
  vendor: string;
  productType: string;
  price: string;
  available: boolean;
  url: string;
  image: string;
}

export interface ProductVariant {
  id: number;
  title: string;
  price: string;
  compareAtPrice: string | null;
  available: boolean;
  sku: string;
  options: Record<string, string>;
}

export interface ProductDetail {
  id: number;
  title: string;
  handle: string;
  vendor: string;
  productType: string;
  description: string;
  availableForSale: boolean;
  options: Array<{ name: string; position: number; values: string[] }>;
  variants: ProductVariant[];
  images: string[];
  tags: string[];
}

interface SuggestProduct {
  id: number;
  title: string;
  handle: string;
  vendor: string;
  type: string;
  price: string;
  price_min: string;
  price_max: string;
  available: boolean;
  url: string;
  image: string;
}

export async function searchProducts(
  domain: string,
  query: string
): Promise<ProductSummary[]> {
  const params = new URLSearchParams({
    q: query,
    'resources[type]': 'product',
    'resources[limit]': '20',
    'resources[options][unavailable_products]': 'last',
  });

  const data = (await fetchStoreJson(
    domain,
    `/search/suggest.json?${params}`
  )) as {
    resources?: {
      results?: {
        products?: SuggestProduct[];
      };
    };
  };

  return (data.resources?.results?.products ?? []).map((p) => ({
    id: p.id,
    title: p.title,
    handle: p.handle,
    vendor: p.vendor,
    productType: p.type,
    price: p.price,
    available: p.available,
    url: p.url,
    image: p.image ? `https:${p.image}` : '',
  }));
}

interface JsVariant {
  id: number;
  title: string;
  price: number;
  compare_at_price: number | null;
  available: boolean;
  sku: string;
  option1: string | null;
  option2: string | null;
  option3: string | null;
}

interface JsProduct {
  id: number;
  title: string;
  handle: string;
  vendor: string;
  type: string;
  description: string;
  available: boolean;
  tags: string[];
  variants: JsVariant[];
  options: Array<{ name: string; position: number; values: string[] }>;
  images: string[];
}

function centsToPrice(cents: number | null): string | null {
  if (cents == null) return null;
  return (cents / 100).toFixed(2);
}

function stripHtml(s: string): string {
  return s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function getProduct(
  domain: string,
  handle: string
): Promise<ProductDetail> {
  const p = (await fetchStoreJson(
    domain,
    `/products/${handle}.js`
  )) as JsProduct;

  return {
    id: p.id,
    title: p.title,
    handle: p.handle,
    vendor: p.vendor,
    productType: p.type,
    description: stripHtml(p.description ?? ''),
    availableForSale: p.available,
    options: p.options,
    variants: p.variants.map((v) => ({
      id: v.id,
      title: v.title,
      price: centsToPrice(v.price) ?? '0.00',
      compareAtPrice: centsToPrice(v.compare_at_price),
      available: v.available,
      sku: v.sku ?? '',
      options: buildOptionMap(p.options, v),
    })),
    images: p.images.map((img) =>
      img.startsWith('//') ? `https:${img}` : img
    ),
    tags: p.tags ?? [],
  };
}

export async function listProducts(
  domain: string,
  collection?: string,
  limit = 20
): Promise<ProductSummary[]> {
  const path = collection
    ? `/collections/${collection}/products.json?limit=${limit}`
    : `/products.json?limit=${limit}`;

  interface ListProduct {
    id: number;
    title: string;
    handle: string;
    vendor: string;
    product_type: string;
    variants: Array<{ price: string; available?: boolean }>;
    images: Array<{ src: string }>;
  }

  const data = (await fetchStoreJson(domain, path)) as {
    products: ListProduct[];
  };

  return data.products.map((p) => ({
    id: p.id,
    title: p.title,
    handle: p.handle,
    vendor: p.vendor,
    productType: p.product_type,
    price: p.variants[0]?.price ?? '0.00',
    available: p.variants.some((v) => v.available !== false),
    url: `/products/${p.handle}`,
    image: p.images[0]?.src ?? '',
  }));
}

function buildOptionMap(
  options: Array<{ name: string; position: number }>,
  variant: JsVariant
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const opt of options) {
    const key =
      opt.position === 1
        ? 'option1'
        : opt.position === 2
          ? 'option2'
          : 'option3';
    const val = variant[key as keyof JsVariant] as string | null;
    if (val) map[opt.name] = val;
  }
  return map;
}
