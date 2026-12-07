/** Endpoints of endpoints.json that are not MCP endpoints: the bridge's discovery lists no tool of them
 * (specs/academy-mcp/direct-reads.md R11, R16). `direct_probe` and `pc_render` are non-MCP endpoints. */
export const NON_MCP_ENDPOINTS:ReadonlySet<string>=new Set(['direct_probe','pc_render']);
