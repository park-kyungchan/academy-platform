import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../src/cli.ts';
import { EXIT_OK, EXIT_REFUSED } from '../src/types.ts';

// All values are invented.
const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'edu-ops-exam-curate-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function candidates(count: number, start: number) {
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push({
      key: String(start + i),
      type: 'obj',
      unitName: `Unit ${(i % 3) + 1}`,
      patNo: String(500 + (i % 3)),
      difficulty: String((i % 4) + 1),
      sourceFields: { obj_option: 'Y' },
    });
  }
  return out;
}

/** Counts every request that reaches the global fetch; the tests expect none. */
async function withRequestCount<T>(fn: () => Promise<T>): Promise<{ result: T; requests: number }> {
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () => {
    requests++;
    throw new Error('network is not available in tests');
  }) as unknown as typeof fetch;
  try {
    return { result: await fn(), requests };
  } finally {
    globalThis.fetch = original;
  }
}

describe('monthly_exam_r1_validates_fa_testgubun_and_forbids_public_scope', () => {
  // spec: specs/edu-ops/monthly-exam-and-pdf.md#R1
  test('accepts every pinned testgubun and refuses unknown or public scope with 0 requests', async () => {
    const dir = tmp();
    const cand = join(dir, 'c.json');
    writeFileSync(cand, JSON.stringify({ candidates: candidates(6, 700001) }));
    const base = ['exam', 'draft', '--test-name', 'Synthetic Exam', '--target-count', '4', '--candidates', cand];

    const { requests } = await withRequestCount(async () => {
      for (const g of ['1161', '1260', '1180', '1261', '1162', '1163', '1550', '1190', '2030']) {
        const ok = await runCli([...base, '--test-gubun', g]);
        expect(ok.exitCode).toBe(EXIT_OK);
        expect(JSON.parse(ok.stdout).data.blueprint.testgubunNo).toBe(Number(g));
      }
      for (const g of ['9999', '1', '11610', 'abc']) {
        const bad = await runCli([...base, '--test-gubun', g]);
        expect(bad.exitCode).toBe(EXIT_REFUSED);
        expect(JSON.parse(bad.stdout).reasonCode).toBe('invalid_test_gubun');
      }
      for (const p of ['0', '2', '3', 'public']) {
        const pub = await runCli([...base, '--test-gubun', '1161', '--private-chk', p]);
        expect(pub.exitCode).toBe(EXIT_REFUSED);
        expect(JSON.parse(pub.stdout).reasonCode).toBe('public_scope_forbidden');
      }
      const priv = await runCli([...base, '--test-gubun', '1161', '--private-chk', '1']);
      expect(priv.exitCode).toBe(EXIT_OK);
    });
    expect(requests).toBe(0);
  });
});

describe('monthly_exam_r2_interactive_curate_zero_writes', () => {
  // spec: specs/edu-ops/monthly-exam-and-pdf.md#R2
  test('add, remove, swap and reorder are deterministic, attach preview URLs and make 0 requests', async () => {
    const dir = tmp();
    const cand = join(dir, 'c.json');
    const draft = join(dir, 'd.json');
    writeFileSync(cand, JSON.stringify({ candidates: candidates(8, 710001) }));

    const { requests } = await withRequestCount(async () => {
      const d = await runCli([
        'exam', 'draft', '--test-name', 'Synthetic Exam', '--test-gubun', '1161',
        '--target-count', '4', '--candidates', cand, '--out', draft,
      ]);
      expect(d.exitCode).toBe(EXIT_OK);
      const bp = JSON.parse(readFileSync(draft, 'utf8'));
      const keys = bp.items.map((i: { key: string }) => i.key) as string[];
      expect(keys).toHaveLength(4);
      for (const item of bp.items) {
        expect(item.previewUrls[0].url).toContain('storage.studyq.net/data/contents/exam/');
        expect(item.previewUrls[0].url).toContain('-examcard-');
      }
      const pool = candidates(8, 710001);
      const outside = pool.find((c) => !keys.includes(c.key))!;
      const outside2 = pool.filter((c) => !keys.includes(c.key))[1]!;

      const run = async (ops: unknown[], out: string) => {
        const opsPath = join(dir, `ops-${out}.json`);
        writeFileSync(opsPath, JSON.stringify(ops));
        const r = await runCli(['exam', 'curate', '--draft', draft, '--ops', opsPath, '--out', join(dir, out)]);
        expect(r.exitCode).toBe(EXIT_OK);
        const j = JSON.parse(r.stdout).data;
        expect(j.writesAttempted).toBe(0);
        return j;
      };
      const itemKeys = (j: { blueprint: { items: { key: string }[] } }) => j.blueprint.items.map((i) => i.key);

      const added = await run([{ op: 'add', item: outside }], 'a.json');
      expect(itemKeys(added)).toContain(outside.key);
      expect(itemKeys(added)).toHaveLength(5);

      const removed = await run([{ op: 'remove', key: keys[0] }], 'r.json');
      expect(itemKeys(removed)).not.toContain(keys[0]);
      expect(itemKeys(removed)).toHaveLength(3);

      const swapped = await run([{ op: 'swap', replaceKey: keys[1], withItem: outside2 }], 's.json');
      expect(itemKeys(swapped)).toContain(outside2.key);
      expect(itemKeys(swapped)).not.toContain(keys[1]);

      const reversed = [...keys].reverse();
      const reordered = await run([{ op: 'reorder', order: reversed }], 'o.json');
      expect(itemKeys(reordered)).toEqual(reversed);

      const again = await run([{ op: 'reorder', order: reversed }], 'o2.json');
      expect(again.blueprintSha256).toBe(reordered.blueprintSha256);
    });
    expect(requests).toBe(0);
  });
});
