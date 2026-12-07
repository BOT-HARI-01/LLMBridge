import * as vscode from 'vscode';
import * as http from 'http';
import * as crypto from 'crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { SecretStorage } from '../storage/secretStorage';
import { AuditLogger } from '../security/auditLogger';
import { ActivityStore, summarizeToolResult } from '../activity/activityStore';
import { approvalBroker } from '../security/approvalBroker';
import { ToolDefinition } from '../tools/types';
import { allTools } from '../tools/allTools';

export class McpServer {
  private httpServer: http.Server | null = null;
  private sockets: Set<import('net').Socket> = new Set();
  private startPromise: Promise<void> | null = null;
  private port: number = 0;
  private running: boolean = false;
  private readonly context: vscode.ExtensionContext;
  private readonly secretStorage: SecretStorage;
  private readonly auditLogger: AuditLogger;
  /** Local action timeline shown in the sidebar; never sent to the AI client */
  private readonly activityStore: ActivityStore;

  constructor(
    context: vscode.ExtensionContext,
    secretStorage: SecretStorage,
    auditLogger: AuditLogger,
    activityStore: ActivityStore
  ) {
    this.context = context;
    this.secretStorage = secretStorage;
    this.auditLogger = auditLogger;
    this.activityStore = activityStore;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get portNumber(): number {
    return this.port;
  }

  async start(): Promise<void> {
    // Guard against overlapping starts (double-clicked Start): both would
    // create servers and leak the orphaned listener on its random port.
    if (this.startPromise) {
      return this.startPromise;
    }
    if (this.running) {
      await this.stop();
    }
    this.startPromise = this.startInternal();
    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  private async startInternal(): Promise<void> {

    const config = vscode.workspace.getConfiguration('llmbridge');
    const configPort = config.get<number>('mcp.port', 0);

    this.httpServer = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((err) => {
        this.auditLogger.log('mcp_error', { error: String(err) });
        // Never write to a destroyed/consumed response (e.g. oversize-body path calls req.destroy())
        if (!res.headersSent && !res.destroyed && res.writable) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Internal server error' }));
        }
      });
    });

    // Track sockets so we can force-close on stop (keep-alive clients would otherwise hang close())
    this.httpServer.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });

    await new Promise<void>((resolve, reject) => {
      this.httpServer!.listen(configPort || 0, '127.0.0.1', () => {
        const addr = this.httpServer!.address() as any;
        this.port = addr.port;
        this.running = true;
        resolve();
      });
      this.httpServer!.once('error', reject);
    });

    this.auditLogger.log('server_start', { port: this.port });
    vscode.window.showInformationMessage(`LLMBridge: MCP server running on http://127.0.0.1:${this.port}/mcp`);
  }

  async stop(): Promise<void> {
    // Force-close keep-alive sockets so close() completes
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();

    if (this.httpServer) {
      await new Promise<void>((resolve) => this.httpServer!.close(() => resolve()));
      this.httpServer = null;
    }
    this.running = false;
    this.port = 0;
    this.auditLogger.log('server_stop', {});
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const urlPath = (req.url ?? '').split('?')[0];

    // Only /mcp is served
    if (urlPath !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    // Stateless streamable-HTTP transports don't support server-initiated SSE via GET.
    // Answer with 405 like the SDK's own stateless server does.
    if (req.method === 'GET') {
      res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' });
      res.end(JSON.stringify({ error: 'Method Not Allowed: use POST' }));
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' });
      res.end(JSON.stringify({ error: 'Method Not Allowed: use POST' }));
      return;
    }

    // Auth — must run before any body parsing or server construction
    const requireAuth = vscode.workspace.getConfiguration('llmbridge').get<boolean>('mcp.requireAuth', true);
    if (requireAuth) {
      const token = this.extractToken(req);
      const expected = await this.secretStorage.getMcpToken();
      if (!expected || !token || !timingSafeEqual(token, expected)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        this.auditLogger.log('mcp_unauthorized', {});
        return;
      }
    }

    // Read request body (with timeout so a stalled client can't tie up a handler)
    const chunks: Buffer[] = [];
    let total = 0;
    const MAX_BODY = 10 * 1024 * 1024;
    const BODY_TIMEOUT_MS = 30000;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Request body read timed out'));
        req.destroy();
      }, BODY_TIMEOUT_MS);
      req.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_BODY) {
          clearTimeout(timer);
          reject(new Error('Request body too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        clearTimeout(timer);
        resolve();
      });
      req.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    let parsed: any;
    const raw = Buffer.concat(chunks).toString('utf8');
    try {
      parsed = raw ? JSON.parse(raw) : undefined;
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      return;
    }

    // Auth passed — log the request path WITHOUT the query string (tokens live there)
    this.auditLogger.log('mcp_request', { path: urlPath, authenticated: true });

    // Per-request transport + server: the SDK forbids reusing a stateless transport
    // across requests, and session-based reuse leaks memory in a long-lived
    // extension host. Web/AI clients send multiple requests per session, so this
    // is the sanctioned stateless pattern.
    const server = this.createServerInstance();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, parsed);
    } finally {
      // Close per request so sockets don't linger
      try {
        await transport.close();
      } catch {
        // transport may already be closed
      }
      try {
        await server.close();
      } catch {
        // ignore
      }
    }
  }

  private createServerInstance(): Server {
    const server = new Server(
      {
        name: 'llmbridge',
        version: '0.1.0',
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    const tools: ToolDefinition[] = allTools;

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools.map((t) => t.definition),
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;
      const tool = tools.find((t) => t.name === name);
      if (!tool) {
        throw new Error(`Unknown tool: ${name}`);
      }
      // Mirror the call into the local activity feed (safe summaries only)
      const callId = newCallId();
      const startedAt = Date.now();
      this.activityStore.toolStarted(callId, name, args ?? {});
      try {
        // Its own async context, so an approval is attributed to this call
        const result = await approvalBroker.withTool(name, () => tool.handler(args ?? {}));
        this.auditLogger.log('tool_call', { tool: name, ok: true });
        this.activityStore.toolFinished(callId, true, summarizeToolResult(name, result), Date.now() - startedAt);
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.auditLogger.log('tool_call', { tool: name, ok: false, error: message });
        this.activityStore.toolFinished(callId, false, message, Date.now() - startedAt);
        throw err;
      }
    });

    return server;
  }

  private extractToken(req: http.IncomingMessage): string | null {
    // 1. Query param: ?access_token=...
    if (req.url) {
      const match = req.url.match(/[?&]access_token=([^&]+)/);
      if (match) {
        try {
          return decodeURIComponent(match[1]);
        } catch {
          return match[1];
        }
      }
    }
    // 2. Authorization: Bearer ... (auth-scheme comparison is case-insensitive per RFC 7235)
    const auth = req.headers['authorization'];
    if (auth && /^bearer /i.test(auth)) return auth.slice(7).trim();
    // 3. X-LLMBridge-Token header
    const custom = req.headers['x-llmbridge-token'];
    if (custom) return (Array.isArray(custom) ? custom[0] : custom).trim();
    return null;
  }
}

/** Unique id per tool call, so a `running` row can be updated when it finishes */
function newCallId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `call-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

/** Constant-time-ish string comparison to avoid timing leaks on the token */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}