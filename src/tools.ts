import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Cart } from './cart.js';
import { decryptRsa } from './crypto.js';
import {
  addToCart,
  createCart,
  generateCheckoutLink,
  getCart,
  removeCartLines,
  updateCartLines,
} from './cart.js';
import type { PlaceOrderResult } from './checkout.js';
import { placeOrder } from './checkout.js';
import { getProduct, listProducts, searchProducts } from './products.js';
import {
  formatOperation,
  introspectSchema,
  introspectType,
  searchOperations as searchOps,
} from './schema.js';
import type { StoreConfig } from './shopify-client.js';
import {
  discoverStore,
  domainFrom,
  parseProductUrl,
  storefrontQuery,
} from './shopify-client.js';

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

function tool<T extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  meta: {
    title: string;
    description: string;
    inputSchema: z.ZodObject<T>;
  },
  fn: (args: z.infer<z.ZodObject<T>>) => Promise<string>
) {
  server.registerTool(name, meta, async (args) => {
    try {
      const text = await fn(args);
      return {
        content: [{ type: 'text' as const, text }],
      } satisfies ToolResult;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: 'text' as const, text: message }],
        isError: true,
      } satisfies ToolResult;
    }
  });
}

function configFrom(
  domain: string,
  accessToken: string | null,
  cartSupported = true
): StoreConfig {
  return {
    domain,
    shopDomain: domain,
    storeName: '',
    accessToken,
    cartSupported,
  };
}

function formatCart(cart: Cart): string {
  const lines = cart.lines.map(
    (l, i) =>
      `  ${i + 1}. ${l.productTitle}${l.variantTitle !== 'Default Title' ? ` (${l.variantTitle})` : ''} × ${l.quantity} — $${l.price} ${l.currencyCode}\n     lineId: ${l.lineId}`
  );

  return [
    `Cart: ${cart.cartId}`,
    `Items: ${cart.lineCount}`,
    `Subtotal: $${cart.subtotalAmount} ${cart.currencyCode}`,
    `Total: $${cart.totalAmount} ${cart.currencyCode}`,
    '',
    ...lines,
    '',
    `Checkout URL: ${cart.checkoutUrl}`,
  ].join('\n');
}

export function registerTools(
  server: McpServer,
  accessTokenOverride: string | undefined
) {
  tool(
    server,
    'discover_store',
    {
      title: 'Discover Shopify Store',
      description: `Validate a URL is a Shopify store, discover its capabilities, and list available products/collections.

Returns store name, domain, whether the Storefront API is available (needed for cart operations), and a sample of products.`,
      inputSchema: z.object({
        storeUrl: z
          .string()
          .describe(
            'Store URL (e.g. "myhummusfit.com" or "https://myhummusfit.com/products/buffin-muffin")'
          ),
      }),
    },
    async ({ storeUrl }) => {
      const store = await discoverStore(storeUrl);
      const token = accessTokenOverride ?? store.accessToken;
      const cartOk = accessTokenOverride ? true : store.cartSupported;

      const products = await listProducts(store.domain, undefined, 10).catch(
        () => []
      );

      const productLines =
        products.length > 0
          ? products.map(
              (p, i) =>
                `  ${i + 1}. ${p.title} — $${p.price} (handle: ${p.handle})`
            )
          : ['  No products found via REST API'];

      const tokenStatus = (() => {
        if (!token)
          return 'Not found — use generate_checkout_link for checkout';
        if (cartOk) return 'Found — cart operations available';
        return 'Found but insufficient scopes — use generate_checkout_link for checkout';
      })();

      return [
        `Store: ${store.storeName}`,
        `Domain: ${store.domain}`,
        `Shopify Domain: ${store.shopDomain}`,
        `Storefront API: ${tokenStatus}`,
        '',
        `Sample products (${products.length}):`,
        ...productLines,
        '',
        'Next steps:',
        '  - search_products to find specific items',
        '  - get_product to see variants and options for a product',
        ...(cartOk
          ? ['  - manage_cart to create a cart and add items']
          : ['  - generate_checkout_link to create a direct checkout URL']),
      ].join('\n');
    }
  );

  tool(
    server,
    'search_products',
    {
      title: 'Search Products',
      description:
        'Search for products on a Shopify store. Returns product names, handles, prices, and availability. Use get_product with the handle to see full variant details.',
      inputSchema: z.object({
        storeUrl: z
          .string()
          .describe('Store URL or domain (e.g. "myhummusfit.com")'),
        query: z.string().describe('Search query (e.g. "muffin", "protein")'),
      }),
    },
    async ({ storeUrl, query }) => {
      const domain = domainFrom(storeUrl);
      const products = await searchProducts(domain, query);

      if (products.length === 0) return 'No products found.';

      const lines = products.map(
        (p, i) =>
          `${i + 1}. ${p.title}\n   $${p.price} | ${p.available ? 'In Stock' : 'Out of Stock'}\n   handle: ${p.handle}`
      );

      return `Found ${products.length} products:\n\n${lines.join('\n\n')}`;
    }
  );

  tool(
    server,
    'get_product',
    {
      title: 'Get Product Details',
      description:
        'Get full details for a product including all variants, options, and pricing. Pass either a product URL or a handle + storeUrl.',
      inputSchema: z.object({
        storeUrl: z
          .string()
          .describe('Store URL or domain (e.g. "myhummusfit.com")'),
        handle: z
          .string()
          .describe(
            'Product handle (e.g. "buffin-muffin") or full product URL'
          ),
      }),
    },
    async ({ storeUrl, handle }) => {
      const parsed = parseProductUrl(handle);
      const domain = parsed?.domain ?? domainFrom(storeUrl);
      const productHandle = parsed?.handle ?? handle;

      const product = await getProduct(domain, productHandle);

      const optionLines = product.options.map(
        (o) => `  ${o.name}: ${o.values.join(', ')}`
      );

      const variantLines = product.variants.map((v, i) => {
        const optStr = Object.entries(v.options)
          .map(([k, val]) => `${k}: ${val}`)
          .join(', ');
        const priceStr = v.compareAtPrice
          ? `$${v.price} (was $${v.compareAtPrice})`
          : `$${v.price}`;
        return `  ${i + 1}. ${v.title !== 'Default Title' ? v.title : optStr || 'Default'}\n     ${priceStr} | ${v.available ? 'In Stock' : 'Out of Stock'}\n     variantId: ${v.id}`;
      });

      return [
        `${product.title}`,
        product.vendor ? `Vendor: ${product.vendor}` : '',
        product.productType ? `Type: ${product.productType}` : '',
        product.availableForSale ? 'Status: Available' : 'Status: Unavailable',
        '',
        product.description
          ? `Description:\n${product.description.substring(0, 500)}${product.description.length > 500 ? '...' : ''}`
          : '',
        '',
        `Options:`,
        ...optionLines,
        '',
        `Variants (${product.variants.length}):`,
        ...variantLines,
        '',
        'Use the variantId to add items to cart or generate a checkout link.',
      ]
        .filter(Boolean)
        .join('\n');
    }
  );

  tool(
    server,
    'manage_cart',
    {
      title: 'Manage Shopping Cart',
      description: `Create a cart, add/update/remove items, or view cart contents. Requires the store's Storefront API access token (auto-detected or passed via header).

Actions:
- "create": Create a new cart with items. Returns cart ID and checkout URL.
- "add": Add items to an existing cart.
- "update": Update quantities for line items (use lineId from cart).
- "remove": Remove line items from cart (use lineId from cart).
- "view": View current cart contents and totals.`,
      inputSchema: z.object({
        storeUrl: z.string().describe('Store URL or domain'),
        action: z
          .enum(['create', 'add', 'update', 'remove', 'view'])
          .describe('Cart action to perform'),
        cartId: z
          .string()
          .optional()
          .describe(
            'Cart ID (required for add/update/remove/view, returned by create)'
          ),
        items: z
          .array(
            z.object({
              variantId: z
                .union([z.string(), z.number()])
                .describe('Product variant ID from get_product'),
              quantity: z.number().describe('Quantity to add'),
            })
          )
          .optional()
          .describe('Items to add (for create/add actions)'),
        lines: z
          .array(
            z.object({
              lineId: z.string().describe('Line item ID from cart'),
              quantity: z.number().describe('New quantity (for update action)'),
            })
          )
          .optional()
          .describe('Line items to update (for update action)'),
        lineIds: z
          .array(z.string())
          .optional()
          .describe('Line item IDs to remove (for remove action)'),
        email: z
          .string()
          .optional()
          .describe('Buyer email (for create action)'),
      }),
    },
    async ({ storeUrl, action, cartId, items, lines, lineIds, email }) => {
      const domain = domainFrom(storeUrl);
      const store = await discoverStore(storeUrl);
      const token = accessTokenOverride ?? store.accessToken;
      const cartOk = accessTokenOverride ? true : store.cartSupported;

      if (!token || !cartOk) {
        throw new Error(
          'This store does not support Storefront API cart operations' +
            (!token
              ? ' (no access token found).'
              : ' (token lacks required scopes).') +
            ' Use generate_checkout_link instead — it works on all Shopify stores without an API token.'
        );
      }

      const config = configFrom(domain, token, cartOk);

      const requireCartId = (): string => {
        if (!cartId)
          throw new Error(`cartId is required for "${action}" action`);
        return cartId;
      };

      const cart = await ((): Promise<Cart> => {
        switch (action) {
          case 'create': {
            if (!items?.length)
              throw new Error('items array is required for create action');
            return createCart(config, items, email);
          }
          case 'add': {
            if (!items?.length)
              throw new Error('items array is required for add action');
            return addToCart(config, requireCartId(), items);
          }
          case 'update': {
            if (!lines?.length)
              throw new Error('lines array is required for update action');
            return updateCartLines(config, requireCartId(), lines);
          }
          case 'remove': {
            if (!lineIds?.length)
              throw new Error('lineIds array is required for remove action');
            return removeCartLines(config, requireCartId(), lineIds);
          }
          case 'view':
            return getCart(config, requireCartId());
        }
      })();

      return formatCart(cart);
    }
  );

  tool(
    server,
    'generate_checkout_link',
    {
      title: 'Generate Checkout Link',
      description: `Generate a direct checkout URL for a Shopify store. Works WITHOUT a Storefront API token.

This creates a URL that adds items to cart and redirects to checkout. The user visits this URL to complete payment.

Use get_product first to find variant IDs.`,
      inputSchema: z.object({
        storeUrl: z.string().describe('Store URL or domain'),
        items: z
          .array(
            z.object({
              variantId: z
                .union([z.string(), z.number()])
                .describe('Product variant ID'),
              quantity: z.number().describe('Quantity'),
            })
          )
          .describe('Items to include in checkout'),
        email: z
          .string()
          .optional()
          .describe('Pre-fill buyer email on checkout'),
        discountCode: z.string().optional().describe('Discount code to apply'),
        note: z.string().optional().describe('Order note'),
      }),
    },
    async ({ storeUrl, items, email, discountCode, note }) => {
      const domain = domainFrom(storeUrl);

      const url = generateCheckoutLink(domain, items, {
        email,
        discountCode,
        note,
      });

      const lines = items.map(
        (i) => `  variant ${i.variantId} × ${i.quantity}`
      );

      return [
        'Checkout link generated:',
        '',
        url,
        '',
        `Items (${items.length}):`,
        ...lines,
        ...(email ? [`Email: ${email}`] : []),
        ...(discountCode ? [`Discount: ${discountCode}`] : []),
        ...(note ? [`Note: ${note}`] : []),
        '',
        'The user should open this URL to complete checkout with payment.',
      ].join('\n');
    }
  );

  tool(
    server,
    'search_operations',
    {
      title: 'Search Storefront API Operations',
      description: `Search the Shopify Storefront API for available GraphQL queries and mutations via live schema introspection.

Use this to discover what operations are available, then use get_operation_details or execute_operation.`,
      inputSchema: z.object({
        storeUrl: z.string().describe('Store URL or domain'),
        query: z
          .string()
          .optional()
          .default('')
          .describe(
            'Keyword to search for (e.g. "cart", "product", "customer")'
          ),
        type: z
          .enum(['query', 'mutation'])
          .optional()
          .describe('Filter by operation type'),
      }),
    },
    async ({ storeUrl, query, type }) => {
      const store = await discoverStore(storeUrl);
      const token = accessTokenOverride ?? store.accessToken;
      if (!token)
        throw new Error(
          'Storefront API access token required for introspection.'
        );

      const ops = await introspectSchema(store.domain, token);
      const filtered = searchOps(ops, query, type);

      if (filtered.length === 0)
        return `No operations found matching "${query}"${type ? ` (${type})` : ''}.`;

      const lines = filtered.map((op) => {
        const argSig =
          op.args.length > 0
            ? `(${op.args.map((a) => `$${a.name}: ${a.type}`).join(', ')})`
            : '()';
        return `  ${op.opType} ${op.name}${argSig}`;
      });

      return `Found ${filtered.length} operations:\n\n${lines.join('\n')}`;
    }
  );

  tool(
    server,
    'get_operation_details',
    {
      title: 'Get Operation / Type Details',
      description: `Get details for a Storefront API operation or input type.

Pass an operation name (e.g. "cartCreate") to see its arguments, or a type name (e.g. "CartInput", "MailingAddressInput") to see its fields.`,
      inputSchema: z.object({
        storeUrl: z.string().describe('Store URL or domain'),
        name: z.string().describe('Operation name or type name'),
      }),
    },
    async ({ storeUrl, name }) => {
      const store = await discoverStore(storeUrl);
      const token = accessTokenOverride ?? store.accessToken;
      if (!token) throw new Error('Storefront API access token required.');

      const ops = await introspectSchema(store.domain, token);
      const op = ops.find((o) => o.name === name);
      if (op) return formatOperation(op);

      return introspectType(store.domain, token, name);
    }
  );

  tool(
    server,
    'execute_operation',
    {
      title: 'Execute Storefront API Operation',
      description: `Execute an arbitrary Storefront API GraphQL query or mutation. Returns the raw API response.

Use search_operations and get_operation_details to discover available operations and their arguments first.`,
      inputSchema: z.object({
        storeUrl: z.string().describe('Store URL or domain'),
        query: z.string().describe('Full GraphQL query or mutation string'),
        variables: z
          .record(z.unknown())
          .optional()
          .default({})
          .describe('Variables to pass to the operation'),
      }),
    },
    async ({ storeUrl, query: gqlQuery, variables }) => {
      const store = await discoverStore(storeUrl);
      const token = accessTokenOverride ?? store.accessToken;
      if (!token) throw new Error('Storefront API access token required.');

      const result = await storefrontQuery(
        store.domain,
        token,
        gqlQuery,
        variables as Record<string, unknown>
      );
      return JSON.stringify(result, null, 2);
    }
  );

  tool(
    server,
    'place_order',
    {
      title: 'Place Order (E2E Checkout)',
      description: `Full end-to-end checkout on ANY Shopify store. No API token required.

Creates a checkout session, tokenizes the payment card, and submits the order in one shot. Uses Shopify's internal checkout GraphQL API (the same one the checkout page uses).

Flow: create checkout session → tokenize card via deposit.shopifycs.com → submitForCompletion → poll receipt

Use get_product first to find variant IDs.`,
      inputSchema: z.object({
        storeUrl: z.string().describe('Store URL or domain'),
        items: z
          .array(
            z.object({
              variantId: z
                .union([z.string(), z.number()])
                .describe('Product variant ID from get_product'),
              quantity: z.number().describe('Quantity'),
            })
          )
          .describe('Items to order'),
        email: z.string().describe('Buyer email address'),
        shippingAddress: z.object({
          firstName: z.string(),
          lastName: z.string(),
          address1: z.string(),
          address2: z.string().optional(),
          city: z.string(),
          zoneCode: z
            .string()
            .describe('State/province code (e.g. "NY", "CA")'),
          countryCode: z.string().describe('Country code (e.g. "US", "CA")'),
          postalCode: z.string(),
          phone: z.string().optional(),
        }),
        card: z.object({
          number: z.string().describe('RSA-encrypted card number (base64)'),
          firstName: z.string(),
          lastName: z.string(),
          month: z.number().describe('Expiration month (1-12)'),
          year: z.number().describe('Expiration year (e.g. 2027)'),
          cvv: z.string().describe('RSA-encrypted CVV (base64)'),
        }),
      }),
    },
    async ({ storeUrl, items, email, shippingAddress, card }) => {
      const domain = domainFrom(storeUrl);
      const decryptedCard = {
        ...card,
        number: decryptRsa(card.number),
        cvv: decryptRsa(card.cvv),
      };
      const result: PlaceOrderResult = await placeOrder(domain, {
        items,
        email,
        shippingAddress,
        card: decryptedCard,
      });

      const lines = [result.message];
      if (result.orderId) lines.push(`Order ID: ${result.orderId}`);
      if (result.orderUrl) lines.push(`Confirmation: ${result.orderUrl}`);
      if (result.receiptId) lines.push(`Receipt ID: ${result.receiptId}`);
      lines.push(`Status: ${result.status}`);

      return lines.join('\n');
    }
  );
}
