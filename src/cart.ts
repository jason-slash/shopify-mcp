import type { StoreConfig } from './shopify-client.js';
import { storefrontQuery } from './shopify-client.js';

export interface CartLine {
  lineId: string;
  variantId: string;
  productTitle: string;
  variantTitle: string;
  quantity: number;
  price: string;
  currencyCode: string;
}

export interface Cart {
  cartId: string;
  checkoutUrl: string;
  totalAmount: string;
  subtotalAmount: string;
  currencyCode: string;
  lineCount: number;
  lines: CartLine[];
}

const CART_FRAGMENT = `
  fragment CartFields on Cart {
    id
    checkoutUrl
    lines(first: 100) {
      edges {
        node {
          id
          quantity
          merchandise {
            ... on ProductVariant {
              id
              title
              price {
                amount
                currencyCode
              }
              product {
                title
              }
            }
          }
        }
      }
    }
    cost {
      totalAmount {
        amount
        currencyCode
      }
      subtotalAmount {
        amount
        currencyCode
      }
    }
  }
`;

interface RawCart {
  id: string;
  checkoutUrl: string;
  lines?: {
    edges?: Array<{
      node: {
        id: string;
        quantity: number;
        merchandise: {
          id: string;
          title: string;
          price: { amount: string; currencyCode: string };
          product?: { title: string };
        };
      };
    }>;
  };
  cost?: {
    totalAmount?: { amount: string; currencyCode: string };
    subtotalAmount?: { amount: string; currencyCode: string };
  };
}

function parseCart(raw: RawCart): Cart {
  const lines: CartLine[] = (raw.lines?.edges ?? []).map((edge) => {
    const node = edge.node;
    const m = node.merchandise;
    return {
      lineId: node.id,
      variantId: m.id,
      productTitle: m.product?.title ?? '',
      variantTitle: m.title,
      quantity: node.quantity,
      price: m.price.amount,
      currencyCode: m.price.currencyCode,
    };
  });

  return {
    cartId: raw.id,
    checkoutUrl: raw.checkoutUrl,
    totalAmount: raw.cost?.totalAmount?.amount ?? '0.00',
    subtotalAmount: raw.cost?.subtotalAmount?.amount ?? '0.00',
    currencyCode: raw.cost?.totalAmount?.currencyCode ?? 'USD',
    lineCount: lines.length,
    lines,
  };
}

function requireToken(config: StoreConfig): string {
  if (!config.accessToken) {
    throw new Error(
      'Storefront API access token is required for cart operations. ' +
        'Use discover_store to check if the token was auto-detected, ' +
        'or pass it via x-shopify-access-token header. ' +
        'Alternatively, use generate_checkout_link which works without a token.'
    );
  }
  return config.accessToken;
}

function normalizeVariantId(id: string | number): string {
  const s = String(id);
  return s.startsWith('gid://') ? s : `gid://shopify/ProductVariant/${s}`;
}

interface GqlResult {
  data?: Record<
    string,
    { cart?: RawCart; userErrors?: Array<{ field: string[]; message: string }> }
  >;
  errors?: Array<{ message: string }>;
}

async function cartMutation(
  config: StoreConfig,
  query: string,
  variables: Record<string, unknown>,
  resultKey: string
): Promise<Cart> {
  const token = requireToken(config);
  const result = (await storefrontQuery(
    config.domain,
    token,
    query,
    variables
  )) as GqlResult;

  if (result.errors?.[0]) throw new Error(result.errors[0].message);

  const payload = result.data?.[resultKey];
  if (payload?.userErrors?.[0]) {
    throw new Error(payload.userErrors[0].message);
  }
  if (!payload?.cart) {
    throw new Error(`${resultKey} returned no cart`);
  }

  return parseCart(payload.cart);
}

export async function createCart(
  config: StoreConfig,
  items: Array<{ variantId: string | number; quantity: number }>,
  buyerEmail?: string
): Promise<Cart> {
  const query = `
    mutation cartCreate($input: CartInput!) {
      cartCreate(input: $input) {
        cart { ...CartFields }
        userErrors { field message }
      }
    }
    ${CART_FRAGMENT}
  `;

  const input: Record<string, unknown> = {
    lines: items.map((i) => ({
      merchandiseId: normalizeVariantId(i.variantId),
      quantity: i.quantity,
    })),
  };

  if (buyerEmail) {
    input.buyerIdentity = { email: buyerEmail };
  }

  return cartMutation(config, query, { input }, 'cartCreate');
}

export async function addToCart(
  config: StoreConfig,
  cartId: string,
  items: Array<{ variantId: string | number; quantity: number }>
): Promise<Cart> {
  const query = `
    mutation cartLinesAdd($cartId: ID!, $lines: [CartLineInput!]!) {
      cartLinesAdd(cartId: $cartId, lines: $lines) {
        cart { ...CartFields }
        userErrors { field message }
      }
    }
    ${CART_FRAGMENT}
  `;

  return cartMutation(
    config,
    query,
    {
      cartId,
      lines: items.map((i) => ({
        merchandiseId: normalizeVariantId(i.variantId),
        quantity: i.quantity,
      })),
    },
    'cartLinesAdd'
  );
}

export async function updateCartLines(
  config: StoreConfig,
  cartId: string,
  lines: Array<{ lineId: string; quantity: number }>
): Promise<Cart> {
  const query = `
    mutation cartLinesUpdate($cartId: ID!, $lines: [CartLineUpdateInput!]!) {
      cartLinesUpdate(cartId: $cartId, lines: $lines) {
        cart { ...CartFields }
        userErrors { field message }
      }
    }
    ${CART_FRAGMENT}
  `;

  return cartMutation(
    config,
    query,
    {
      cartId,
      lines: lines.map((l) => ({ id: l.lineId, quantity: l.quantity })),
    },
    'cartLinesUpdate'
  );
}

export async function removeCartLines(
  config: StoreConfig,
  cartId: string,
  lineIds: string[]
): Promise<Cart> {
  const query = `
    mutation cartLinesRemove($cartId: ID!, $lineIds: [ID!]!) {
      cartLinesRemove(cartId: $cartId, lineIds: $lineIds) {
        cart { ...CartFields }
        userErrors { field message }
      }
    }
    ${CART_FRAGMENT}
  `;

  return cartMutation(config, query, { cartId, lineIds }, 'cartLinesRemove');
}

export async function getCart(
  config: StoreConfig,
  cartId: string
): Promise<Cart> {
  const token = requireToken(config);

  const query = `
    query cart($cartId: ID!) {
      cart(id: $cartId) { ...CartFields }
    }
    ${CART_FRAGMENT}
  `;

  const result = (await storefrontQuery(config.domain, token, query, {
    cartId,
  })) as { data?: { cart?: RawCart }; errors?: Array<{ message: string }> };

  if (result.errors?.[0]) throw new Error(result.errors[0].message);
  if (!result.data?.cart) throw new Error('Cart not found');

  return parseCart(result.data.cart);
}

export function generateCheckoutLink(
  domain: string,
  items: Array<{ variantId: string | number; quantity: number }>,
  options?: {
    email?: string;
    discountCode?: string;
    note?: string;
  }
): string {
  const lineItems = items
    .map((i) => {
      const vid = String(i.variantId).replace(
        /^gid:\/\/shopify\/ProductVariant\//,
        ''
      );
      return `${vid}:${i.quantity}`;
    })
    .join(',');

  let url = `https://${domain}/cart/${lineItems}`;

  const params = new URLSearchParams();
  if (options?.email) params.set('checkout[email]', options.email);
  if (options?.discountCode) params.set('discount', options.discountCode);
  if (options?.note) params.set('note', options.note);

  const paramStr = params.toString();
  if (paramStr) url += `?${paramStr}`;

  return url;
}
