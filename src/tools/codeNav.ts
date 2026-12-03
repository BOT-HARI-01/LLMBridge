/**
 * Code navigation tools backed by VS Code's language providers.
 *
 * Every provider is invoked through `vscode.commands.executeCommand` exactly
 * like the editor does, so they work for any language with a server attached
 * (TypeScript, Python, Go, Rust, …) and return nothing when no provider is
 * registered for a file.
 *
 * All tools are read-only: they resolve workspace-relative paths, convert the
 * 1-based line/character arguments into VS Code's 0-based Position, and never
 * write anything.
 */
import * as vscode from 'vscode';
import * as fs from 'fs';
import { ToolDefinition } from './types';
import { resolveWorkspacePath, workspaceRelativePath } from '../security/pathResolver';
import { isSensitivePath } from '../security/sensitivePathDetector';
import { boundAndRedact } from '../security/outputRedactor';
import { clampInt, flattenHoverContents } from './format';
import { confirmSensitiveRead } from './files';

const MAX_OUTLINE_ENTRIES = 500;
const MAX_DEFINITION_LOCATIONS = 20;
const MAX_SYMBOL_RESULTS = 200;
const MAX_REFERENCES = 500;
const MAX_HOVER_BYTES = 10 * 1024;
/** Files larger than this aren't read to echo a source line */
const SOURCE_LINE_MAX_BYTES = 1024 * 1024;
const SOURCE_LINE_MAX_CHARS = 200;

/**
 * Resolve a tool argument plus the provider position.
 * Tool arguments are 1-based; VS Code positions are 0-based.
 */
async function resolveTarget(
  inputPath: unknown,
  line: unknown,
  character: unknown
): Promise<{ uri: vscode.Uri; relative: string; position: vscode.Position; line: number; column: number }> {
  if (typeof inputPath !== 'string' || inputPath.trim() === '') {
    throw new Error('path is required');
  }
  const resolved = await resolveWorkspacePath(inputPath, { mustExist: true });
  // Same modal as read_file: outlining/hovering a sensitive file reads it
  await confirmSensitiveRead(resolved.absolute);

  const lineNum = typeof line === 'number' ? line : NaN;
  if (!Number.isFinite(lineNum) || lineNum < 1) {
    throw new Error('line is required (1-based line number)');
  }
  const columnNum = clampInt(character, 1, Number.MAX_SAFE_INTEGER, 1);

  return {
    uri: vscode.Uri.file(resolved.absolute),
    relative: resolved.relative,
    position: new vscode.Position(Math.trunc(lineNum) - 1, columnNum - 1),
    line: Math.trunc(lineNum),
    column: columnNum,
  };
}

/** Human-readable symbol kind, tolerant of mocks that pass a string */
function symbolKindLabel(kind: unknown): string {
  if (typeof kind === 'string' && kind !== '') return kind;
  if (typeof kind === 'number') {
    return String(vscode.SymbolKind[kind] ?? 'Symbol');
  }
  return 'Symbol';
}

/** 1-based line of a DocumentSymbol or a SymbolInformation */
function symbolLine(symbol: any): number {
  const range = symbol?.selectionRange ?? symbol?.range ?? symbol?.location?.range;
  const line = range?.start?.line;
  return typeof line === 'number' ? line + 1 : 1;
}

/** Flatten DocumentSymbol (children) and SymbolInformation (location) shapes */
function symbolName(symbol: any): string {
  return typeof symbol?.name === 'string' && symbol.name !== '' ? symbol.name : '(anonymous)';
}

interface NavLocation {
  uri: vscode.Uri;
  range: vscode.Range;
}

/** Accept Location, LocationLink, or arrays of either (what providers really return) */
function normalizeLocations(result: any): NavLocation[] {
  if (!result) return [];
  const items: any[] = Array.isArray(result) ? result : [result];
  const locations: NavLocation[] = [];
  for (const item of items) {
    if (!item) continue;
    if (item.uri && item.range) {
      locations.push({ uri: item.uri, range: item.range });
    } else if (item.targetUri && item.targetRange) {
      locations.push({ uri: item.targetUri, range: item.targetSelectionRange ?? item.targetRange });
    }
  }
  return locations;
}

/** The source line at a 0-based position, when the file is small enough to read */
async function readSourceLine(uri: vscode.Uri, line0: number | undefined): Promise<string> {
  if (typeof line0 !== 'number' || line0 < 0) return '';
  try {
    const stat = await fs.promises.stat(uri.fsPath);
    if (stat.size > SOURCE_LINE_MAX_BYTES) return '';
    const content = await fs.promises.readFile(uri.fsPath, 'utf8');
    const line = content.split('\n')[line0];
    return typeof line === 'string' ? line.trim().slice(0, SOURCE_LINE_MAX_CHARS) : '';
  } catch {
    return '';
  }
}

/** VS Code's language-provider command ids, for reference */
const DOCUMENT_SYMBOLS = 'vscode.executeDocumentSymbolProvider';
const WORKSPACE_SYMBOLS = 'vscode.executeWorkspaceSymbolProvider';
const DEFINITION_PROVIDER = 'vscode.executeDefinitionProvider';
const REFERENCE_PROVIDER = 'vscode.executeReferenceProvider';
const HOVER_PROVIDER = 'vscode.executeHoverProvider';

export const codeNavTools: ToolDefinition[] = [
  {
    name: 'get_file_outline',
    definition: {
      name: 'get_file_outline',
      description: 'Document symbols (functions, classes, variables, …) for a file, indented by nesting. Uses the TypeScript/language server; returns "No symbols" when the file has none.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path' },
        },
        required: ['path'],
      },
    },
    handler: async (args: any) => {
      const { uri } = await resolveTarget(args?.path, 1, 1);
      const symbols: any = await vscode.commands.executeCommand(DOCUMENT_SYMBOLS, uri);

      const lines: string[] = [];
      let truncated = false;
      const walk = (items: any[], depth: number): void => {
        if (!Array.isArray(items)) return;
        for (const symbol of items) {
          if (!symbol) continue;
          if (lines.length >= MAX_OUTLINE_ENTRIES) {
            truncated = true;
            return;
          }
          const indent = '  '.repeat(depth);
          lines.push(`${indent}${symbolKindLabel(symbol.kind)} ${symbolName(symbol)} :${symbolLine(symbol)}`);
          if (Array.isArray(symbol.children)) {
            walk(symbol.children, depth + 1);
          }
        }
      };
      walk(symbols ?? [], 0);

      if (lines.length === 0) {
        return { content: [{ type: 'text', text: 'No symbols' }] };
      }
      let text = lines.join('\n');
      if (truncated) {
        text += `\n(showing first ${MAX_OUTLINE_ENTRIES} symbols)`;
      }
      return { content: [{ type: 'text', text }] };
    },
  },
  {
    name: 'find_symbol',
    definition: {
      name: 'find_symbol',
      description: 'Workspace-wide symbol search (vscode.executeWorkspaceSymbolProvider). Output: path:line:column Kind Name, with the container name when known.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Symbol name (or substring) to search for' },
          maxResults: { type: 'integer', description: 'Max results (default 50, hard cap 200)', default: 50 },
        },
        required: ['query'],
      },
    },
    handler: async (args: any) => {
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      if (!query) throw new Error('query is required');
      const maxResults = clampInt(args?.maxResults, 1, MAX_SYMBOL_RESULTS, 50);

      const symbols: any = await vscode.commands.executeCommand(WORKSPACE_SYMBOLS, query);
      const all: any[] = Array.isArray(symbols) ? symbols : symbols ? [symbols] : [];

      const lines: string[] = [];
      /** Symbols actually inspected — filtered ones are not "cut off" */
      let considered = 0;
      for (const symbol of all) {
        if (lines.length >= maxResults) break;
        considered++;
        const uri = symbol?.location?.uri;
        const fsPath = typeof uri === 'string' ? uri : uri?.fsPath;
        if (typeof fsPath !== 'string') continue;
        const rel = workspaceRelativePath(fsPath);
        // Symbols in sensitive files are filtered out like search_file results
        if (!rel || isSensitivePath(rel)) continue;
        const range = symbol.location.range;
        const line = (range?.start?.line ?? 0) + 1;
        const column = (range?.start?.character ?? 0) + 1;
        const container = typeof symbol.containerName === 'string' && symbol.containerName !== ''
          ? ` (in ${symbol.containerName})`
          : '';
        lines.push(`${rel}:${line}:${column} ${symbolKindLabel(symbol.kind)} ${symbolName(symbol)}${container}`);
      }

      if (lines.length === 0) {
        return { content: [{ type: 'text', text: `No symbols matching \`${query}\`` }] };
      }
      let text = lines.join('\n');
      // Only note truncation when the cap really dropped results; symbols that
      // were filtered out (outside the workspace / sensitive) were never results.
      if (considered < all.length) {
        text += `\n(showing first ${lines.length} of ${all.length} matches)`;
      }
      const bounded = boundAndRedact(text, 1024 * 1024);
      return { content: [{ type: 'text', text: bounded.text }] };
    },
  },
  {
    name: 'get_definition',
    definition: {
      name: 'get_definition',
      description: 'Jump to definition at path:line:character (1-based). Output: path:line:column plus the source line when it is cheap to read.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path' },
          line: { type: 'integer', description: '1-based line number' },
          character: { type: 'integer', description: '1-based column (default 1)', default: 1 },
        },
        required: ['path', 'line'],
      },
    },
    handler: async (args: any) => {
      const target = await resolveTarget(args?.path, args?.line, args?.character);
      const result: any = await vscode.commands.executeCommand(
        DEFINITION_PROVIDER,
        target.uri,
        target.position
      );
      const locations = normalizeLocations(result).slice(0, MAX_DEFINITION_LOCATIONS);

      if (locations.length === 0) {
        return {
          content: [{
            type: 'text',
            text: `No definition found for ${target.relative}:${target.line}:${target.column}`,
          }],
        };
      }

      const lines: string[] = [];
      let filtered = 0;
      for (const location of locations) {
        const rel = workspaceRelativePath(location.uri.fsPath);
        // A provider can point at .env / secrets.json / .git/config — never echo
        // those lines, exactly like find_references does.
        if (!rel || isSensitivePath(rel)) {
          filtered++;
          continue;
        }
        const line = (location.range?.start?.line ?? 0) + 1;
        const column = (location.range?.start?.character ?? 0) + 1;
        const source = await readSourceLine(location.uri, location.range?.start?.line);
        lines.push(source ? `${rel}:${line}:${column}: ${source}` : `${rel}:${line}:${column}`);
      }

      if (lines.length === 0) {
        return {
          content: [{
            type: 'text',
            text: filtered > 0
              ? `No definition shown: ${filtered} location(s) point into sensitive paths and were filtered`
              : `No definition found for ${target.relative}:${target.line}:${target.column}`,
          }],
        };
      }

      let text = lines.join('\n');
      if (locations.length > lines.length) {
        const suffix = filtered > 0 ? `, ${filtered} filtered` : '';
        text += `\n(showing ${lines.length} of ${locations.length} locations${suffix})`;
      }
      return { content: [{ type: 'text', text }] };
    },
  },
  {
    name: 'find_references',
    definition: {
      name: 'find_references',
      description: 'Find references at path:line:character (1-based). Output: path:line:column plus the trimmed source line. Sensitive paths are filtered out.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path' },
          line: { type: 'integer', description: '1-based line number' },
          character: { type: 'integer', description: '1-based column (default 1)', default: 1 },
          includeDeclaration: { type: 'boolean', description: 'Include the declaration (default true)', default: true },
          maxResults: { type: 'integer', description: 'Max results (default 200, hard cap 500)', default: 200 },
        },
        required: ['path', 'line'],
      },
    },
    handler: async (args: any) => {
      const target = await resolveTarget(args?.path, args?.line, args?.character);
      const includeDeclaration = args?.includeDeclaration !== false;
      const maxResults = clampInt(args?.maxResults, 1, MAX_REFERENCES, 200);

      const result: any = await vscode.commands.executeCommand(
        REFERENCE_PROVIDER,
        target.uri,
        target.position,
        { includeDeclaration }
      );
      const locations = normalizeLocations(result);
      const capped = locations.slice(0, maxResults);

      const lines: string[] = [];
      for (const location of capped) {
        const rel = workspaceRelativePath(location.uri.fsPath);
        // References into sensitive files are filtered out like search_file results
        if (!rel || isSensitivePath(rel)) continue;
        const line = (location.range?.start?.line ?? 0) + 1;
        const column = (location.range?.start?.character ?? 0) + 1;
        const source = await readSourceLine(location.uri, location.range?.start?.line);
        lines.push(source ? `${rel}:${line}:${column}: ${source}` : `${rel}:${line}:${column}`);
      }

      if (lines.length === 0) {
        return {
          content: [{
            type: 'text',
            text: `No references found for ${target.relative}:${target.line}:${target.column}`,
          }],
        };
      }
      let text = lines.join('\n');
      if (capped.length > lines.length || locations.length > capped.length) {
        text += `\n(showing first ${lines.length} of ${locations.length} references)`;
      }
      const bounded = boundAndRedact(text, 1024 * 1024);
      return { content: [{ type: 'text', text: bounded.text }] };
    },
  },
  {
    name: 'get_hover',
    definition: {
      name: 'get_hover',
      description: 'Hover documentation/type at path:line:character (1-based), flattened to plain text. Returns "No hover information" when the provider has nothing.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative file path' },
          line: { type: 'integer', description: '1-based line number' },
          character: { type: 'integer', description: '1-based column (default 1)', default: 1 },
        },
        required: ['path', 'line'],
      },
    },
    handler: async (args: any) => {
      const target = await resolveTarget(args?.path, args?.line, args?.character);
      const hovers: any = await vscode.commands.executeCommand(
        HOVER_PROVIDER,
        target.uri,
        target.position
      );
      const bounded = boundAndRedact(flattenHoverContents(hovers), MAX_HOVER_BYTES);
      if (!bounded.text.trim()) {
        return { content: [{ type: 'text', text: 'No hover information' }] };
      }
      return {
        content: [{
          type: 'text',
          text: `${target.relative}:${target.line}:${target.column}\n${bounded.text}`,
        }],
      };
    },
  },
];