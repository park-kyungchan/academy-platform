import type { CliResult, OutputFormat } from './types.ts';

function cellString(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.replace(/[\r\n|]+/g, ' ').slice(0, 120);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value).replace(/[\r\n|]+/g, ' ').slice(0, 120);
}

function renderMarkdownTable(rows: readonly Record<string, unknown>[]): string {
  if (rows.length === 0) return '(no rows)\n';
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))].slice(0, 10);
  if (cols.length === 0) return '(empty)\n';
  const header = `| ${cols.join(' | ')} |`;
  const sep = `| ${cols.map(() => '---').join(' | ')} |`;
  const body = rows.map((r) => `| ${cols.map((c) => cellString(r[c])).join(' | ')} |`);
  return [header, sep, ...body].join('\n') + '\n';
}

function findPrimaryRows(data: Record<string, unknown>): Record<string, unknown>[] | null {
  const detail = data.attemptDetail;
  if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
    const detailItems = (detail as Record<string, unknown>).items;
    if (
      Array.isArray(detailItems) &&
      detailItems.every((x) => x !== null && typeof x === 'object' && !Array.isArray(x))
    ) {
      return detailItems as Record<string, unknown>[];
    }
  }
  const candidates = [
    'items',
    'questions',
    'categories',
    'types',
    'labels',
    'students',
    'results',
    'rows',
    'records',
    'entries',
    'sections',
    'examList',
    'answers',
    'watermarks',
    'studentPrestudy',
  ];
  for (const key of candidates) {
    const val = data[key];
    if (Array.isArray(val) && val.every((x) => x !== null && typeof x === 'object' && !Array.isArray(x))) {
      return val as Record<string, unknown>[];
    }
  }
  return null;
}

export function formatCliOutput(result: CliResult, format: OutputFormat): string {
  if (format === 'json' || !result.ok) {
    return JSON.stringify(result, null, 2) + '\n';
  }
  const lines: string[] = [];
  const cacheTag = result.cache
    ? ` [tier=${result.cache.tier} source=${result.cache.source} lmsCalls=${result.cache.lmsCalls} ${result.cache.latencyMs}ms]`
    : '';
  lines.push(`# edu-ops ${result.command}${cacheTag}\n`);
  const rows = findPrimaryRows(result.data);
  if (rows) {
    lines.push(renderMarkdownTable(rows));
    // Keys a command could not answer are part of the answer: a table never drops them.
    // One row per key, so no key or reason is cut.
    for (const key of ['missingKeys', 'failures'] as const) {
      const value = (result.data as Record<string, unknown>)[key];
      if (!Array.isArray(value) || value.length === 0) continue;
      const keyRows = value.map((v) =>
        v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : { key: v },
      );
      lines.push(`\n${key}:\n`, renderMarkdownTable(keyRows));
    }
    // A note on rows the read left incomplete (assessments itemDetail, spec R3c) is part of the answer too.
    const itemDetail = (result.data as Record<string, unknown>).itemDetail;
    if (itemDetail !== null && typeof itemDetail === 'object' && !Array.isArray(itemDetail)) {
      const detailRows = Object.entries(itemDetail as Record<string, unknown>).map(([field, value]) => ({ field, value: cellString(value) }));
      lines.push('\nitemDetail:\n', renderMarkdownTable(detailRows));
    }
  } else {
    const kvRows = Object.entries(result.data).map(([key, value]) => ({
      field: key,
      value: cellString(value),
    }));
    lines.push(renderMarkdownTable(kvRows));
  }
  return lines.join('\n');
}
