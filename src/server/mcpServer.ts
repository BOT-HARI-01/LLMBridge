import * as vscode from 'vscode';
import * as http from 'http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { SecretStorage } from '../storage/secretStorage';
import { AuditLogger } from '../security/auditLogger';
import { fileTools } from '../tools/files';
import { gitTools } from '../tools/git';
import { terminalTools } from '../tools/terminal';
import { processTools } from '../tools/processes';
import { diagnosticTools } from '../tools/diagnostics';
import { httpTools } from '../tools/http';
import { contextTools } from '../tools/context';
import { workspaceTools } from '../tools/workspace';

export class McpServer {
  private mcpServer: Server | null = null;
  private httpServer: http.Server | null = null;
  private transport: StreamableHTTPServerTransport | null = null;
  private port: number = 0;
  private running: boolean = false;
  private readonly context: vscode.ExtensionContext;
  private readonly secretStorage: SecretStorage;
  private readonly auditLogger: AuditLogger;

  constructor(context: vscode.ExtensionContext, secretStorage: SecretStorage, auditLogger: AuditLogger) {
    this.context = context;
    this.secretStorage = secretStorage;
    this.auditLogger = auditLogger;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get portNumber(): number {
    return this.port;
  }

  async start(): Promise<void> {
    if (this.running) {
      await this.stop();
    }

    const config = vscode.workspace.getConfiguration('llmbridge');
    const configPort = config.get<number>('mcp.port', 0);

    this.mcpServer = new Server(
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

    this.setupToolHandlers();

    // Single stateless transport instance handling all requests
    this.transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await this.mcpServer.connect(this.transport);

    this.httpServer = http.createServer(async (req, res) => {
      if (req.method === 'GET' && (req.url === '/mcp' || req.url?.startsWith('/mcp?'))) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write(': llmbridge connected\n\n');
        res.end();
        return;
      }

      if (req.method === 'POST' && (req.url === '/mcp' || req.url?.startsWith('/mcp?'))) {
        // Auth check
        const requireAuth = config.get<boolean>('mcp.requireAuth', true);
        if (requireAuth) {
          const token = this.extractToken(req);
          const expected = await this.secretStorage.getMcpToken();
          if (!expected || token !== expected) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Unauthorized' }));
            this.auditLogger.log('mcp_unauthorized', { path: req.url });
            return;
          }
        }

        // Read body then hand to MCP transport
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', async () => {
          try {
            const body = Buffer.concat(chunks).toString('utf8');
            const parsed = body ? JSON.parse(body) : undefined;
            await this.transport!.handleRequest(req, res, parsed);
            this.auditLogger.log('mcp_request', { path: req.url, method: req.method });
          } catch (err) {
            this.auditLogger.log('mcp_error', { path: req.url, error: String(err) });
            if (!res.headersSent) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: String(err) }));
            }
          }
        });
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve, reject) => {
      this.httpServer!.listen(configPort || 0, '127.0.0.1', () => {
        const addr = this.httpServer!.address() as any;
        this.port = addr.port;
        this.running = true;
        resolve();
      });
      this.httpServer!.on('error', reject);
    });

    vscode.window.showInformationMessage(`LLMBridge: MCP server running on http://127.0.0.1:${this.port}/mcp`);
    this.auditLogger.log('server_start', { port: this.port });
  }

  async stop(): Promise<void> {
    if (this.httpServer) {
      await new Promise<void>((resolve) => this.httpServer!.close(() => resolve()));
      this.httpServer = null;
    }
    if (this.transport) {
      try {
        await this.transport.close();
      } catch {
        // ignore close errors
      }
      this.transport = null;
    }
    this.mcpServer = null;
    this.running = false;
    this.auditLogger.log('server_stop', {});
  }

  private extractToken(req: http.IncomingMessage): string | null {
    // 1. Query param: ?access_token=...
    if (req.url) {
      const match = req.url.match(/[?&]access_token=([^&]+)/);
      if (match) return match[1];
    }
    // 2. Authorization: Bearer ...
    const auth = req.headers['authorization'];
    if (auth && auth.startsWith('Bearer ')) return auth.slice(7);
    // 3. X-LLMBridge-Token header
    const custom = req.headers['x-llmbridge-token'];
    if (custom) return Array.isArray(custom) ? custom[0] : custom;
    return null;
  }

  getEndpointUrl(withToken: boolean): string {
    const base = `http://127.0.0.1:${this.port}/mcp`;
    if (!withToken) return base;
    return base + '?access_token=<paste-your-token>';
  }

  private setupToolHandlers(): void {
    if (!this.mcpServer) return;

    const allTools = [
      ...fileTools,
      ...gitTools,
      ...terminalTools,
      ...processTools,
      ...diagnosticTools,
      ...httpTools,
      ...contextTools,
      ...workspaceTools,
    ];

    this.mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: allTools.map((t) => t.definition),
    }));

    this.mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;
      const tool = allTools.find((t) => t.name === name);
      if (!tool) {
        throw new Error(`Unknown tool: ${name}`);
      }
      try {
        const result = await tool.handler(args ?? {});
        this.auditLogger.log('tool_call', { tool: name, ok: true });
        return result;
      } catch (err) {
        this.auditLogger.log('tool_call', { tool: name, ok: false, error: String(err) });
        throw err;
      }
    });
  }
}