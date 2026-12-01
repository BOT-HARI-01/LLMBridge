import * as vscode from 'vscode';
import * as net from 'net';

export interface ToolDefinition {
  name: string;
  definition: any;
  handler: (args: any) => Promise<any>;
}

const MAX_BODY = 5 * 1024 * 1024; // 5 MiB

function isLocalhost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname.startsWith('127.');
}

export const httpTools: ToolDefinition[] = [
  {
    name: 'http_request',
    definition: {
      name: 'http_request',
      description: 'HTTP request to localhost only (prompt + size limits).',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Target URL (localhost only)' },
          method: { type: 'string', description: 'HTTP method', default: 'GET' },
        },
        required: ['url'],
        additionalProperties: false,
      },
    },
    handler: async (args: any) => {
      const { url, method = 'GET' } = args;
      if (!url) throw new Error('url is required');

      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error('Invalid URL');
      }

      if (!isLocalhost(parsed.hostname)) {
        throw new Error('http_request is restricted to localhost only');
      }

      const choice = await vscode.window.showWarningMessage(
        `Make ${method} request to ${url}?`,
        { modal: true },
        'Allow'
      );
      if (choice !== 'Allow') {
        throw new Error('HTTP request blocked by user');
      }

      try {
        const res = await fetch(url, { method });
        const text = await res.text();
        const body = text.length > MAX_BODY ? text.slice(0, MAX_BODY) + '\n... [TRUNCATED]' : text;
        return {
          content: [{ type: 'text', text: `Status: ${res.status}\n${body}` }],
        };
      } catch (err) {
        throw new Error(`HTTP request failed: ${err}`);
      }
    },
  },
];
