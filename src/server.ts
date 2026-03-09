import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express from 'express';
import { PROXIES } from './constants.js';
import { hasProxies, loadProxies } from './proxy.js';
import { registerTools } from './tools.js';

loadProxies(process.env.PROXIES ?? PROXIES);

const app = express();
app.use(express.json());

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

app.all('/mcp', async (req, res) => {
  const accessTokenOverride = (() => {
    const h = req.headers['x-shopify-access-token'];
    if (typeof h === 'string' && h) return h;
    const q = req.query.accessToken;
    if (typeof q === 'string' && q) return q;
    return undefined;
  })();

  const server = new McpServer({
    name: 'shopify',
    version: '1.0.0',
  });
  registerTools(server, accessTokenOverride);

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});

const PORT = parseInt(process.env.PORT ?? '3200', 10);
const HOST = process.env.HOST ?? '0.0.0.0';

app.listen(PORT, HOST, () => {
  // biome-ignore lint/suspicious/noConsole: startup log
  console.log(
    `Shopify MCP server running on http://${HOST}:${PORT}/mcp` +
      (hasProxies() ? ' (proxies loaded)' : '')
  );
});

export default app;
