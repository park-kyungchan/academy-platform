export const PUBLIC_PROJECTION_MAX_BYTES = 507904;
export const STAGE1_ENVELOPE_MAX_BYTES = 8 * 1024 * 1024;

function withoutPcRenderJob(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (!Object.hasOwn(record, '_pcRenderJob')) return value;
  const { _pcRenderJob: _omitted, ...rest } = record;
  return rest;
}

/** Existing MCP dual representation, measured as the actual serialized CallToolResult.
 * `_pcRenderJob` stays on `structuredContent` only and is omitted from `content[0].text`. */
export function toolResult(value: unknown) {
  const structuredContent = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  const text = JSON.stringify(withoutPcRenderJob(structuredContent));
  return { content: [{ type: 'text' as const, text }], structuredContent };
}
export const toolResultBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(toolResult(value)), 'utf8');
export const publicProjectionBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(toolResult(withoutPcRenderJob(value))), 'utf8');
export const stage1EnvelopeBytes = (value: unknown, metaReserve = 4096) => Buffer.byteLength(JSON.stringify(toolResult(value)), 'utf8') + metaReserve;
/** A record appears once as an object and once inside JSON-escaped content.text. */
export function recordTransportBytes(value: unknown) {
  const json = JSON.stringify(value);
  return Buffer.byteLength(json, 'utf8') + Buffer.byteLength(JSON.stringify(json), 'utf8') - 2;
}
/** Metadata must not push a source-owned bounded reply over its existing byte cap. Audit stays in owner receipts.
 * `_pcRenderJob` is excluded from the public byte measurement while preserved on the returned object. */
export function withToolMeta<T extends { _meta?: Record<string, unknown>; structuredContent?: unknown }>(
  result: T,
  metadata: Record<string, unknown>,
  maxBytes = 512 * 1024,
): T {
  const audited = { ...result, _meta: { ...result._meta, ...metadata } };
  const measured =
    audited.structuredContent && typeof audited.structuredContent === 'object' && !Array.isArray(audited.structuredContent) && Object.hasOwn(audited.structuredContent, '_pcRenderJob')
      ? { ...audited, structuredContent: withoutPcRenderJob(audited.structuredContent) }
      : audited;
  return Buffer.byteLength(JSON.stringify(measured), 'utf8') <= maxBytes ? audited : result;
}
