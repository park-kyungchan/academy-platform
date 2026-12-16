import { test, expect } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

// Every `edu-ops <cmd> [sub] --flag` that a hint, a refusal or a skill names must be a flag of that command's usage
// text: a hint naming a flag that does not exist (`pdf paper --paper-no`, 2026-12-16) costs a reader a refused call
// and a search for the real path.
const TOOL = resolve(import.meta.dir, '..');
const REPO = resolve(TOOL, '../../../..');
const COMMON = new Set(['json', 'format', 'store-dir', 'fresh', 'cache-only', 'dry-run', 'help']);

function usageFlags(): Map<string, Set<string>> {
  const cli = readFileSync(join(TOOL, 'src/cli.ts'), 'utf8');
  const usage = new Map<string, Set<string>>();
  for (const m of cli.matchAll(/'([a-z-]+(?: [a-z-]+)?)': \`(Usage:[\s\S]*?)\`/g)) {
    usage.set(m[1]!, new Set([...m[2]!.matchAll(/--([a-z][a-z0-9-]*)/g)].map(f => f[1]!)));
  }
  return usage;
}

export function unknownHintFlags(text: string, usage: Map<string, Set<string>>): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/edu-ops ([a-z-]+)(?: ([a-z-]+))?((?: (?:--[a-z0-9-]+|<[^>]*>|[^ \`'"\n]+))*)/g)) {
    const key = m[2] && usage.has(`${m[1]} ${m[2]}`) ? `${m[1]} ${m[2]}` : m[1]!;
    const known = usage.get(key);
    if (!known) continue;
    for (const f of m[3]!.matchAll(/--([a-z][a-z0-9-]*)/g)) {
      if (!known.has(f[1]!) && !COMMON.has(f[1]!)) out.push(`edu-ops ${key} --${f[1]}`);
    }
  }
  return out;
}

function walk(dir: string, ext: RegExp): string[] {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    if (name === 'node_modules') return [];
    return statSync(p).isDirectory() ? walk(p, ext) : ext.test(name) ? [p] : [];
  });
}

test('hints, refusals and skills name only flags that edu-ops commands accept', () => {
  const usage = usageFlags();
  expect(usage.size).toBeGreaterThan(30);
  // The check itself catches the 2026-12-16 hint.
  expect(unknownHintFlags('Print it first: edu-ops pdf paper --paper-no 1 --print-case student_paper', usage)).toEqual([
    'edu-ops pdf paper --paper-no',
    'edu-ops pdf paper --print-case',
  ]);
  const files = [
    ...walk(join(TOOL, 'src'), /\.ts$/),
    ...walk(join(TOOL, 'scripts'), /\.ts$/),
    ...walk(join(REPO, 'content/skills'), /\.md$/),
  ];
  const stale = files.flatMap(f => unknownHintFlags(readFileSync(f, 'utf8'), usage).map(h => `${relative(REPO, f)}: ${h}`));
  expect(stale).toEqual([]);
});
