/** Aggregated MCP tool registry — imported by the MCP server */
import { ToolDefinition } from './types';
import { fileTools } from './files';
import { gitTools } from './git';
import { terminalTools } from './terminal';
import { processTools } from './processes';
import { diagnosticTools } from './diagnostics';
import { httpTools } from './http';
import { contextTools } from './context';
import { workspaceTools } from './workspace';

export const allTools: ToolDefinition[] = [
  ...fileTools,
  ...gitTools,
  ...terminalTools,
  ...processTools,
  ...diagnosticTools,
  ...httpTools,
  ...contextTools,
  ...workspaceTools,
];

/** Throw if two tools share a name (would silently shadow in tools/call) */
const seen = new Set<string>();
for (const tool of allTools) {
  if (seen.has(tool.name)) {
    throw new Error(`Duplicate tool name registered: ${tool.name}`);
  }
  seen.add(tool.name);
}