import * as vscode from 'vscode';
import { ToolDefinition } from './types';
import { boundAndRedact } from '../security/outputRedactor';

const MAX_BODY = 5 * 1024 * 1024; // 5 MiB

function isLocalhost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) || h.endsWith('.localhost');
}

export const httpTools: ToolDefinition[] = [
  {
    name: 'http_request',
    definition: {
      name: 'http_request',
      description: 'HTTP request to localhost only (approval prompt + size limits). Redirects are not followed.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Target URL (localhost only)' },
          method: { type: 'string', description: 'HTTP method (GET, POST, etc.)', default: 'GET' },
        },
        required: ['url'],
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
        `LLMBridge wants to make a ${method} request to ${url}. Allow?`,
        { modal: true },
        'Allow'
      );
      if (choice !== 'Allow') {
        throw new Error('HTTP request blocked by user');
      }

      let res: Response;
      try {
        // redirect: 'manual' — we must not follow redirects to non-localhost hosts
        res = await fetch(url, {
          method,
          redirect: 'manual',
          signal: AbortSignal.timeout(30000),
        });
      } catch (err) {
        throw new Error(`HTTP request failed: ${err}`);
      }

      // If a redirect was returned, validate the target stays on localhost
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (location) {
          const target = new URL(location, url);
          if (!isLocalhost(target.hostname)) {
            throw new Error(`Redirect to non-localhost host blocked: ${target.hostname}`);
          }
        }
      }

      const text = await res.text();
      const bounded = boundAndRedact(text, MAX_BODY);

      const headers = [...res.headers.entries()]
        .filter(([k]) => k !== 'set-cookie')
        .map(([k, v]) => `${k}: ${v}`)
        .join('\n');

      return {
        content: [{
          type: 'text',
          text: `Status: ${res.status} ${res.statusText}\n${headers}\n\n${bounded.text}`,
        }],
      };
    },
  },
];