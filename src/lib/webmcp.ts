// Browser AI Agent integration via WebMCP (navigator.modelContext)
// Falls back safely as a no-op in browsers without WebMCP enabled.

export interface WebMCPToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
  execute: (input: Record<string, any>) => Promise<any> | any;
}

interface ModelContextAPI {
  registerTool?: (tool: WebMCPToolDefinition) => void;
  unregisterTool?: (name: string) => void;
}

function getModelContext(): ModelContextAPI | null {
  if (typeof navigator === "undefined") return null;
  const nav = navigator as Navigator & { modelContext?: ModelContextAPI };
  if (nav.modelContext && typeof nav.modelContext.registerTool === "function") {
    return nav.modelContext;
  }
  return null;
}

export function isWebMCPSupported(): boolean {
  return getModelContext() !== null;
}

export function registerMemeForgeWebMCPTools(tools: WebMCPToolDefinition[]): () => void {
  const ctx = getModelContext();
  if (!ctx?.registerTool) {
    return () => {};
  }

  const registeredNames: string[] = [];
  for (const tool of tools) {
    try {
      ctx.registerTool(tool);
      registeredNames.push(tool.name);
    } catch (err) {
      console.warn(`WebMCP registerTool failed for "${tool.name}":`, err);
    }
  }

  return () => {
    for (const name of registeredNames) {
      try {
        ctx.unregisterTool?.(name);
      } catch {
        // Ignore cleanup failures
      }
    }
  };
}
