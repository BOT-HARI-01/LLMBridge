/** Shared MCP tool definition used by every tool module */
export interface ToolDefinition {
  name: string;
  /** MCP tool descriptor returned by tools/list */
  definition: {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    /** MCP tool annotations (readOnlyHint / destructiveHint / …) */
    annotations?: Record<string, boolean>;
  };
  /** Executes the tool; may require VS Code modal approval */
  handler: (args: any) => Promise<{ content: Array<{ type: string; text: string }> }>;
}