import { randomUUID } from 'node:crypto';
import { hasProxies, proxiedFetch } from './proxy.js';

const CARD_VAULT_URL = 'https://deposit.shopifycs.com/sessions';
const POLL_INTERVAL_MS = 2000;
const POLL_MAX = 25;

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

export interface ShippingAddress {
  firstName: string;
  lastName: string;
  address1: string;
  address2?: string;
  city: string;
  zoneCode: string;
  countryCode: string;
  postalCode: string;
  phone?: string;
}

export interface CardDetails {
  number: string;
  firstName: string;
  lastName: string;
  month: number;
  year: number;
  cvv: string;
}

export interface PlaceOrderResult {
  status: 'success' | 'processing' | 'failed' | 'action_required';
  orderId?: string;
  orderUrl?: string;
  receiptId?: string;
  message: string;
}

interface MerchandiseLine {
  stableId: string;
  merchandiseId: string;
  variantId: string;
  quantity: number;
  amount: string;
  currencyCode: string;
}

interface CheckoutSession {
  domain: string;
  checkoutUrl: string;
  sessionToken: string;
  queueToken: string;
  merchandiseLines: MerchandiseLine[];
  paymentMethodId: string;
  cookies: string;
}

export async function createCheckoutSession(
  domain: string,
  items: Array<{ variantId: string | number; quantity: number }>
): Promise<CheckoutSession> {
  const cartPath = items
    .map(
      (i) =>
        `${String(i.variantId).replace(/^gid:\/\/shopify\/ProductVariant\//, '')}:${i.quantity}`
    )
    .join(',');

  const allCookies: string[] = [];
  const collectCookies = (resp: Response) => {
    const raw = resp.headers.getSetCookie?.() ?? [];
    for (const c of raw) {
      const nameVal = c.split(';')[0].trim();
      if (nameVal) allCookies.push(nameVal);
    }
  };

  let currentUrl = `https://${domain}/cart/${cartPath}`;
  let lastResponse!: Response;
  for (let redir = 0; redir < 10; redir++) {
    lastResponse = await proxiedFetch(currentUrl, {
      headers: {
        'User-Agent': UA,
        ...(allCookies.length > 0 ? { Cookie: allCookies.join('; ') } : {}),
      },
      redirect: 'manual',
    });
    collectCookies(lastResponse);

    const loc = lastResponse.headers.get('location');
    if (lastResponse.status >= 300 && lastResponse.status < 400 && loc) {
      currentUrl = loc.startsWith('http') ? loc : `https://${domain}${loc}`;
      continue;
    }
    break;
  }

  const html = await lastResponse.text();
  const checkoutUrl = currentUrl;

  const sessionToken = extractMeta(html, 'sessionToken');
  if (!sessionToken) {
    const title =
      html.match(/<title>([^<]*)<\/title>/i)?.[1] ?? 'no title';
    const status = lastResponse.status;
    const snippet = html
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .substring(0, 300);
    throw new Error(
      `Failed to create checkout session — sessionToken not found. ` +
        `HTTP ${status}, title="${title}", url=${checkoutUrl}, ` +
        `page_size=${html.length}, proxied=${hasProxies()}, snippet="${snippet}"`
    );
  }

  const cookies = allCookies.join('; ');

  const cache = extractSerializedGraphQL(html);
  const negotiateBlock = cache?.negotiate as
    | { result?: Record<string, unknown> }
    | undefined;
  const negotiate = negotiateBlock?.result;
  if (!negotiate) {
    throw new Error('Failed to parse checkout negotiate state from page.');
  }

  const buyer = (negotiate.buyerProposal ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const seller = (negotiate.sellerProposal ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const merchandise = buyer.merchandise ?? {};
  const merchLines: MerchandiseLine[] = (
    (merchandise.merchandiseLines ?? []) as Array<Record<string, unknown>>
  ).map((ml: Record<string, unknown>) => {
    const merch = ml.merchandise as Record<string, unknown>;
    const total = (
      ml.totalAmount as { value: { amount: string; currencyCode: string } }
    )?.value;
    const qty = ml.quantity as { items?: { value?: number } } | undefined;
    return {
      stableId: ml.stableId as string,
      merchandiseId: (merch?.id as string) ?? '',
      variantId: (merch?.variantId as string) ?? '',
      quantity: qty?.items?.value ?? 1,
      amount: total?.amount ?? '0',
      currencyCode: total?.currencyCode ?? 'USD',
    };
  });

  const payment = seller.payment ?? {};
  let payMethodId = '';
  for (const pl of (payment.availablePaymentLines ?? []) as Array<{
    paymentMethod?: { name?: string; paymentMethodIdentifier?: string };
  }>) {
    if (pl.paymentMethod?.name === 'shopify_payments') {
      payMethodId = pl.paymentMethod.paymentMethodIdentifier ?? '';
      break;
    }
  }

  return {
    domain,
    checkoutUrl,
    sessionToken,
    queueToken: (negotiate.queueToken as string) ?? '',
    merchandiseLines: merchLines,
    paymentMethodId: payMethodId,
    cookies,
  };
}

function extractMeta(html: string, key: string): string | null {
  const re = new RegExp(
    `<meta\\s+name="serialized-${key}"\\s+content="([^"]*)"`,
    'i'
  );
  const m = html.match(re);
  if (!m) return null;
  return decodeEntities(m[1]).replace(/^"|"$/g, '');
}

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'");
}

function extractSerializedGraphQL(
  html: string
): Record<string, unknown> | null {
  const m = html.match(
    /<meta\s+name="serialized-graphql"\s+content="([^"]*?)"/
  );
  if (!m) return null;
  try {
    const decoded = decodeEntities(m[1]);
    const cache = JSON.parse(decoded) as Record<
      string,
      Record<string, unknown>
    >;
    for (const val of Object.values(cache)) {
      if (val && typeof val === 'object' && 'session' in val) {
        return val.session as Record<string, unknown>;
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function checkoutGql(
  session: CheckoutSession,
  query: string,
  variables: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const response = await proxiedFetch(
    `https://${session.domain}/checkouts/unstable/graphql`,
    {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Origin: `https://${session.domain}`,
        Referer: session.checkoutUrl,
        'x-checkout-one-session-token': session.sessionToken,
        Cookie: session.cookies,
      },
      body: JSON.stringify({ query, variables }),
    }
  );

  const data = (await response.json()) as {
    data?: Record<string, unknown>;
    errors?: Array<{ message: string }>;
  };

  if (data.errors?.[0]) {
    throw new Error(`Checkout API: ${data.errors[0].message}`);
  }
  return data.data ?? {};
}

export async function tokenizeCard(card: CardDetails): Promise<string> {
  const response = await proxiedFetch(CARD_VAULT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      credit_card: {
        number: card.number,
        name: `${card.firstName} ${card.lastName}`,
        month: card.month,
        year: card.year,
        verification_value: card.cvv,
      },
    }),
  });

  if (!response.ok) {
    throw new Error(
      `Card vault error (${response.status}): ${await response.text()}`
    );
  }

  const data = (await response.json()) as { id?: string };
  if (!data.id) throw new Error('Card tokenization failed — no session ID');
  return data.id;
}

const SUBMIT_MUTATION = `
mutation s($input: NegotiationInput!, $attemptToken: String!) {
  submitForCompletion(input: $input, attemptToken: $attemptToken) {
    __typename
    ... on SubmitSuccess { receipt { __typename ... on ProcessedReceipt { id orderIdentity { id } orderStatusPageUrl } ... on ProcessingReceipt { id pollDelay } ... on WaitingReceipt { id pollDelay } ... on FailedReceipt { id } } }
    ... on SubmittedForCompletion { receipt { __typename ... on ProcessingReceipt { id pollDelay } ... on WaitingReceipt { id pollDelay } } }
    ... on SubmitAlreadyAccepted { receipt { __typename } }
    ... on SubmitFailed { reason }
    ... on SubmitRejected { errors { code } }
    ... on Throttled { pollAfter queueToken }
    ... on CheckpointDenied { redirectUrl }
    ... on TooManyRequests { retryAfter }
  }
}`;

const RECEIPT_QUERY = `
query r($receiptId: ID) {
  receipt(receiptId: $receiptId) {
    __typename
    ... on ProcessedReceipt { id orderIdentity { id } orderStatusPageUrl }
    ... on ProcessingReceipt { id pollDelay }
    ... on FailedReceipt { id }
    ... on WaitingReceipt { id pollDelay }
  }
}`;

export async function placeOrder(
  domain: string,
  opts: {
    items: Array<{ variantId: string | number; quantity: number }>;
    email: string;
    shippingAddress: ShippingAddress;
    card: CardDetails;
  }
): Promise<PlaceOrderResult> {
  const session = await createCheckoutSession(domain, opts.items);

  const cardSessionId = await tokenizeCard(opts.card);

  const addr = opts.shippingAddress;
  const billingAddr = {
    firstName: addr.firstName,
    lastName: addr.lastName,
    address1: addr.address1,
    city: addr.city,
    zoneCode: addr.zoneCode,
    countryCode: addr.countryCode,
    postalCode: addr.postalCode,
  };

  const input: Record<string, unknown> = {
    sessionInput: { sessionToken: session.sessionToken },
    queueToken: session.queueToken,
    merchandise: {
      merchandiseLines: session.merchandiseLines.map((ml) => ({
        stableId: ml.stableId,
        merchandise: {
          productVariantReference: {
            id: ml.merchandiseId,
            variantId: ml.variantId,
            properties: [],
            sellingPlanId: null,
          },
        },
        quantity: { items: { value: ml.quantity } },
        expectedTotalPrice: {
          value: { amount: ml.amount, currencyCode: ml.currencyCode },
        },
      })),
    },
    buyerIdentity: {
      email: opts.email,
      customer: {
        presentmentCurrency: session.merchandiseLines[0]?.currencyCode ?? 'USD',
        countryCode: addr.countryCode,
      },
      phoneCountryCode: addr.countryCode,
      marketingConsent: [],
      rememberMe: false,
    },
    delivery: {
      deliveryLines: [
        {
          selectedDeliveryStrategy: {
            deliveryStrategyMatchingConditions: {
              shipments: { any: true },
              estimatedTimeInTransit: { any: true },
            },
          },
          destination: {
            streetAddress: {
              firstName: addr.firstName,
              lastName: addr.lastName,
              address1: addr.address1,
              address2: addr.address2 ?? '',
              city: addr.city,
              zoneCode: addr.zoneCode,
              countryCode: addr.countryCode,
              postalCode: addr.postalCode,
              phone: addr.phone ?? '',
            },
          },
          targetMerchandiseLines: { any: true },
          expectedTotalPrice: { any: true },
          deliveryMethodTypes: ['SHIPPING'],
        },
      ],
      noDeliveryRequired: [],
    },
    payment: {
      paymentLines: [
        {
          paymentMethod: {
            directPaymentMethod: {
              sessionId: cardSessionId,
              billingAddress: { streetAddress: billingAddr },
              paymentMethodIdentifier: session.paymentMethodId,
            },
          },
          amount: { any: true },
        },
      ],
      totalAmount: { any: true },
    },
    discounts: { lines: [], acceptUnexpectedDiscounts: true },
    taxes: { proposedTotalAmount: { any: true } },
    tip: { tipLines: [] },
    note: { message: '', customAttributes: [] },
    localizationExtension: { fields: [] },
    optionalDuties: { buyerRefusesDuties: false },
    cartMetafields: [],
  };

  const result = await checkoutGql(session, SUBMIT_MUTATION, {
    attemptToken: randomUUID(),
    input,
  });

  const sfc = result.submitForCompletion as Record<string, unknown>;
  if (!sfc) throw new Error('submitForCompletion returned no data');

  const typeName = sfc.__typename as string;

  if (typeName === 'SubmitFailed') {
    throw new Error(`Checkout failed: ${sfc.reason}`);
  }
  if (typeName === 'SubmitRejected') {
    const errors = (sfc.errors as Array<{ code: string }>) ?? [];
    throw new Error(
      `Checkout rejected: ${errors.map((e) => e.code).join(', ')}`
    );
  }
  if (typeName === 'Throttled') {
    throw new Error('Checkout throttled — try again shortly');
  }
  if (typeName === 'CheckpointDenied') {
    throw new Error(`Captcha/checkpoint required: ${sfc.redirectUrl}`);
  }

  const receipt = (sfc as { receipt?: Record<string, unknown> }).receipt;

  if (!receipt) {
    throw new Error(`Unexpected checkout result: ${typeName}`);
  }

  const receiptType = receipt.__typename as string;

  if (receiptType === 'ProcessedReceipt') {
    const oi = receipt.orderIdentity as { id: string } | undefined;
    return {
      status: 'success',
      orderId: oi?.id ?? '',
      orderUrl: (receipt.orderStatusPageUrl as string) ?? '',
      message: 'Order placed successfully!',
    };
  }

  if (receiptType === 'FailedReceipt') {
    return {
      status: 'failed',
      receiptId: receipt.id as string,
      message: 'Payment processing failed. The card may have been declined.',
    };
  }

  if (receiptType === 'ProcessingReceipt' || receiptType === 'WaitingReceipt') {
    const receiptId = receipt.id as string;
    return await pollForReceipt(session, receiptId);
  }

  throw new Error(`Unknown receipt type: ${receiptType}`);
}

async function pollForReceipt(
  session: CheckoutSession,
  receiptId: string
): Promise<PlaceOrderResult> {
  for (let i = 0; i < POLL_MAX; i++) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));

    const data = await checkoutGql(session, RECEIPT_QUERY, { receiptId });
    const receipt = data.receipt as Record<string, unknown>;
    if (!receipt) continue;

    const t = receipt.__typename as string;

    if (t === 'ProcessedReceipt') {
      const oi = receipt.orderIdentity as { id: string } | undefined;
      return {
        status: 'success',
        orderId: oi?.id ?? '',
        orderUrl: (receipt.orderStatusPageUrl as string) ?? '',
        receiptId,
        message: 'Order placed successfully!',
      };
    }

    if (t === 'FailedReceipt') {
      return {
        status: 'failed',
        receiptId,
        message: 'Payment processing failed. The card may have been declined.',
      };
    }
  }

  return {
    status: 'processing',
    receiptId,
    message: `Order is still processing. Poll receipt ID ${receiptId} for updates.`,
  };
}
