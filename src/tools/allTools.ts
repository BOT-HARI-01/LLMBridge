/** Aggregated MCP tool registry — imported by the MCP server */
import { ToolDefinition } from './types';
import { fileTools } from './files';
import { codeNavTools } from './codeNav';
import { editingTools } from './editing';
import { gitTools } from './git';
import { terminalTools } from './terminal';
import { processTools } from './processes';
import { diagnosticTools } from './diagnostics';
import { httpTools } from './http';
import { contextTools } from './context';
import { workspaceTools } from './workspace';
import { debugTools } from './debug';

/**
 * MCP tool annotations (spec: readOnlyHint / destructiveHint / idempotentHint /
 * openWorldHint). Clients like ChatGPT and Claude use these to decide what
 * needs human confirmation — read-only tools can run without asking, while
 * writes/deletes/exec get flagged.
 */
const TOOL_ANNOTATIONS: Record<string, Record<string, boolean>> = {
  // Files
  read_file: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  search_file: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  list_directory: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  find_files: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  read_files: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  write_file: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  create_file: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  delete_file: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  create_directory: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  delete_directory: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  // Git (read-only)
  git_status: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  git_branch: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  git_diff: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  git_log: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  git_show: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  git_staged_diff: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // Execution / processes
  run_command: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  start_process: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  read_process_output: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  send_process_input: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  stop_process: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  list_processes: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  read_terminal: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // Diagnostics / tests / runtime
  get_diagnostics: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  run_tests: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  list_local_servers: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  http_request: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  get_environment: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // Shared context
  get_project_context: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  update_project_context: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  // Workspace awareness
  get_workspace_info: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  get_active_editor: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // Debugger (VS Code Debug API + DAP)
  debug_session: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  debug_breakpoints: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  debug_inspect: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  debug_control: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  debug_evaluate: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  // Code navigation (language providers)
  get_file_outline: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  find_symbol: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  get_definition: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  find_references: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  get_hover: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  // Safe editing (mutations — every one is checkpointed)
  apply_patch: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  replace_in_file: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  move_file: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  copy_file: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  list_checkpoints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  restore_checkpoint: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
};

/** Merge annotations into each tool definition so tools/list advertises them */
function withAnnotations(tool: ToolDefinition): ToolDefinition {
  const annotations = TOOL_ANNOTATIONS[tool.name];
  if (!annotations) return tool;
  return {
    ...tool,
    definition: {
      ...tool.definition,
      annotations: { ...annotations, ...(tool.definition.annotations ?? {}) },
    },
  };
}

export const allTools: ToolDefinition[] = [
  ...fileTools,
  ...codeNavTools,
  ...editingTools,
  ...gitTools,
  ...terminalTools,
  ...processTools,
  ...diagnosticTools,
  ...httpTools,
  ...contextTools,
  ...workspaceTools,
  ...debugTools,
].map(withAnnotations);

// Throw if two tools share a name (would silently shadow in tools/call)
const seen = new Set<string>();
for (const tool of allTools) {
  if (seen.has(tool.name)) {
    throw new Error(`Duplicate tool name registered: ${tool.name}`);
  }
  seen.add(tool.name);
}