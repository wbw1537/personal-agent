// Shared by fixture automation and Pi without loading the QuickJS runtime.
export const extensionIdPattern = /^[a-z][a-z0-9_-]{0,63}$/;
export const exactToolNamePattern = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/;
export const toolPatternRegex = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}\*?$/;

export function isToolAllowed(toolName: string, allowlist: readonly string[]): boolean {
  for (const pattern of allowlist) {
    if (pattern.endsWith('*')) {
      if (toolName.startsWith(pattern.slice(0, -1))) return true;
    } else if (pattern === toolName) {
      return true;
    }
  }
  return false;
}

export function intersectAllowedTools(
  outer?: readonly string[],
  inner?: readonly string[],
): string[] | undefined {
  if (!outer && !inner) return undefined;
  if (!outer) return [...new Set(inner)];
  if (!inner) return [...new Set(outer)];
  return [...new Set(inner.filter(tool => {
    if (tool.endsWith('*')) {
      const prefix = tool.slice(0, -1);
      return outer.some(o => o.endsWith('*') && prefix.startsWith(o.slice(0, -1)));
    }
    return isToolAllowed(tool, outer);
  }))];
}
