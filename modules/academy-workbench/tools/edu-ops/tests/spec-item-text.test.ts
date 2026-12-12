import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runCli } from '../src/cli.ts';
import { delegateToIsolatedWorker, ITEM_TEXT_LOCK_PATH } from '../src/delegate.ts';
import { answerCutRow, decodePng, encodePngRows } from '../src/card-crop.ts';
import { consumeVisionFromEnv, createVertexVisionExtractor, parseItemTranscript, type VisionExtractor } from '../src/item-text.ts';
import { EXIT_OK, EXIT_REFUSED } from '../src/types.ts';

// All keys, texts and answers below are invented.
const ANSWER = 'INVENTED-ANSWER-7731';
const EXPLAIN = 'INVENTED-EXPLANATION-5520';
const uid = process.getuid?.() ?? 0;

/** A synthetic card: black stem and choice lines, then two blue lines (정답, 해설) and a blue explanation. */
function syntheticCard(blue = true, faintFirstAnswerLine: boolean | number = false): Uint8Array {
  const width = 64, height = 120;
  const data = new Uint8Array(width * height * 3).fill(255);
  const paint = (top: number, bottom: number, rgb: [number, number, number]) => {
    for (let y = top; y <= bottom; y++) for (let x = 4; x < 40; x++) data.set(rgb, (y * width + x) * 3);
  };
  paint(5, 15, [0, 0, 0]);
  paint(25, 35, [0, 0, 0]);
  const answerColor: [number, number, number] = blue ? [40, 60, 220] : [0, 0, 0];
  paint(60, 70, faintFirstAnswerLine ? [0, 0, 0] : answerColor);
  const faintPixels = faintFirstAnswerLine === true ? 4 : Number(faintFirstAnswerLine);
  for (let x = 40; x < 40 + faintPixels; x++) data.set(faintFirstAnswerLine === 1 ? [200, 200, 240] : [40, 60, 220], (65 * width + x) * 3);
  paint(80, 90, answerColor);
  paint(100, 110, answerColor);
  return encodePngRows({ width, height, data }, height);
}

function fakes() {
  const calls = { fetch: [] as string[], transcribe: 0, answer: 0, heights: [] as number[] };
  const itemCardFetch = async (url: string) => {
    calls.fetch.push(url);
    return syntheticCard();
  };
  const visionExtractor = (): VisionExtractor => ({
    model: 'fake-vision',
    async transcribeItem(png) {
      calls.transcribe++;
      calls.heights.push(decodePng(png).height);
      return { stem: '합성 문제: 사과 8개의 1/4은 몇 개입니까?', choices: ['1개', '2개'], figure: null };
    },
    async transcribeAnswer() {
      calls.answer++;
      return { answer: ANSWER, explanation: EXPLAIN };
    },
  });
  return { calls, itemCardFetch, visionExtractor };
}

function storeBytes(dir: string): string {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => readFileSync(join(e.parentPath ?? (e as unknown as { path: string }).path, e.name)).toString('latin1'))
    .join('');
}

describe('edu_ops_item_bank_text', () => {
  test('a miss transcribes once into the Tier 0 cache; the next read is a local hit; answers never reach the cache or the default answer', async () => {
    const storeDir = mkdtempSync(join(tmpdir(), 'edu-ops-item-text-'));
    const f = fakes();
    const first = await runCli(['item-bank', 'text', '9100001', '9100002', '9100001'], { storeDir, env: {}, itemCardFetch: f.itemCardFetch, visionExtractor: f.visionExtractor });
    expect(first.exitCode).toBe(EXIT_OK);
    const a = JSON.parse(first.stdout);
    expect(a.data.items).toHaveLength(2);
    expect(a.data.items[0].stem).toContain('1/4');
    expect(a.data.items[0].choices).toEqual(['1개', '2개']);
    expect(a.data.answersIncluded).toBe(false);
    expect(a.cache.lmsCalls).toBe(0);
    expect(first.stdout).not.toContain(ANSWER);
    expect(first.stdout).not.toContain(EXPLAIN);
    expect(f.calls.transcribe).toBe(2);
    // The model saw only the question part: the card cut above its first blue line (row 60).
    expect(Math.max(...f.calls.heights)).toBeLessThan(60);
    expect(f.calls.answer).toBe(0);
    expect(f.calls.fetch[0]).toBe('https://storage.studyq.net/data/contents/exam/d6-009/d4-10/d2-00/ek-9100001/9100001-examcard-obj.png');

    const second = await runCli(['item-bank', 'text', '9100001', '9100002', '--cache-only'], { storeDir, env: {}, itemCardFetch: f.itemCardFetch, visionExtractor: f.visionExtractor });
    const b = JSON.parse(second.stdout);
    expect(b.cache.hit).toBe(true);
    expect(b.cache.source).toBe('local_cache');
    expect(b.data.items).toHaveLength(2);
    expect(f.calls.transcribe).toBe(2);

    const withAnswer = await runCli(['item-bank', 'text', '9100001', '--with-answer'], { storeDir, env: {}, itemCardFetch: f.itemCardFetch, visionExtractor: f.visionExtractor });
    const c = JSON.parse(withAnswer.stdout);
    expect(c.data.answersIncluded).toBe(true);
    expect(c.data.items[0].answer).toBe(ANSWER);
    expect(c.data.items[0].explanation).toBe(EXPLAIN);
    expect(f.calls.answer).toBe(1);

    // Nothing on disk holds the answer or the explanation, before or after --with-answer.
    const bytes = storeBytes(storeDir);
    expect(bytes).not.toContain(ANSWER);
    expect(bytes).not.toContain(EXPLAIN);
  });

  test('--cache-only names the misses and sends nothing; --with-answer with --cache-only refuses', async () => {
    const storeDir = mkdtempSync(join(tmpdir(), 'edu-ops-item-text-'));
    const f = fakes();
    const out = await runCli(['item-bank', 'text', '9100003', '--cache-only'], { storeDir, env: {}, itemCardFetch: f.itemCardFetch, visionExtractor: f.visionExtractor });
    expect(out.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(out.stdout).data.missingKeys).toEqual(['9100003']);
    expect(f.calls.fetch).toHaveLength(0);
    const both = await runCli(['item-bank', 'text', '9100003', '--cache-only', '--with-answer'], { storeDir, env: {} });
    expect(both.exitCode).toBe(EXIT_REFUSED);
    expect(both.stdout).toContain('with_answer_needs_live_read');
  });

  test('bad keys and types refuse before any request; a miss without a model credential is vision_unavailable', async () => {
    const storeDir = mkdtempSync(join(tmpdir(), 'edu-ops-item-text-'));
    const f = fakes();
    const bad = await runCli(['item-bank', 'text', '0123'], { storeDir, env: {}, itemCardFetch: f.itemCardFetch });
    expect(bad.stdout).toContain('item_card_key_invalid');
    const type = await runCli(['item-bank', 'text', '9100004', '--type', 'pdf'], { storeDir, env: {}, itemCardFetch: f.itemCardFetch });
    expect(type.stdout).toContain('item_card_type_invalid');
    const noCred = await runCli(['item-bank', 'text', '9100004'], { storeDir, env: {}, itemCardFetch: f.itemCardFetch });
    expect(noCred.stdout).toContain('vision_unavailable');
    expect(f.calls.fetch).toHaveLength(0);
  });

  test('a model answer of the wrong shape is item_text_transcript_invalid and is not cached', () => {
    expect(() => parseItemTranscript('not json')).toThrow('item_text_transcript_invalid');
    expect(() => parseItemTranscript(JSON.stringify({ stem: '', choices: [] }))).toThrow('item_text_transcript_invalid');
    expect(() => parseItemTranscript(JSON.stringify({ stem: 'x', choices: 'a' }))).toThrow('item_text_transcript_invalid');
    expect(parseItemTranscript(JSON.stringify({ stem: ' 문제 ', choices: ['가'], figure: '', answerAreaSeen: false }))).toEqual({ stem: '문제', choices: ['가'], figure: null });
  });

  test('the crop: the cut is the first of two blue lines; a card without them is refused per key', async () => {
    expect(answerCutRow(decodePng(syntheticCard()))).toBe(60);
    expect(() => answerCutRow(decodePng(syntheticCard(false)))).toThrow('card_layout_unqualified');
    const storeDir = mkdtempSync(join(tmpdir(), 'edu-ops-item-text-'));
    const f = fakes();
    const out = await runCli(['item-bank', 'text', '9100010', '9100011'], {
      storeDir, env: {}, visionExtractor: f.visionExtractor,
      itemCardFetch: async (url: string) => (url.includes('9100010') ? syntheticCard(false) : syntheticCard()),
    });
    const o = JSON.parse(out.stdout);
    expect(o.data.failures).toEqual([{ lectureKey: '9100010', reasonCode: 'item_card_layout_unqualified' }]);
    expect(o.data.items).toHaveLength(1);
    expect(f.calls.transcribe).toBe(1);
  });

  test('a Vertex answer of the wrong shape (HTTP 200) is a per-key transcript error, not a cache error', async () => {
    const shapes = [null, { candidates: [{ content: { parts: { text: 'x' } } }] }, { candidates: [] }];
    for (const shape of shapes) {
      const ex = createVertexVisionExtractor({ token: 'invented-token', project: 'invented-project', fetchImpl: (async () => new Response(JSON.stringify(shape))) as unknown as typeof fetch });
      await expect(ex.transcribeItem(new Uint8Array([1]))).rejects.toThrow('item_text_transcript_invalid');
    }
  });

  test('the Vertex extractor posts the card to the global endpoint and ignores thought parts', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const ex = createVertexVisionExtractor({
      token: 'invented-token',
      project: 'invented-project',
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen = { url, init };
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { text: JSON.stringify({ stem: 's', choices: [], figure: null, answerAreaSeen: false }) }] } }] }));
      }) as unknown as typeof fetch,
    });
    const t = await ex.transcribeItem(new Uint8Array([1]));
    expect(t.stem).toBe('s');
    expect(seen!.url).toBe('https://aiplatform.googleapis.com/v1/projects/invented-project/locations/global/publishers/google/models/gemini-4-neon:generateContent');
    expect((seen!.init.headers as Record<string, string>).authorization).toBe('Bearer invented-token');
  });

  test('the worker takes the Vertex token out of its environment', () => {
    const env: Record<string, string | undefined> = { EDU_OPS_VERTEX_TOKEN: 'invented-token', EDU_OPS_VERTEX_PROJECT: 'invented-project' };
    expect(consumeVisionFromEnv(env)).toEqual({ token: 'invented-token', project: 'invented-project' });
    expect('EDU_OPS_VERTEX_TOKEN' in env).toBe(false);
  });

  test('root delegation: item-bank text gets the Vertex token only, never the LMS pair, and its own lock', () => {
    const dir = mkdtempSync(join(tmpdir(), 'edu-ops-entry-'));
    const entry = join(dir, 'edu-ops.mjs');
    writeFileSync(entry, '// synthetic worker\n');
    chmodSync(entry, 0o644);
    let seen: { args: readonly string[]; env: Record<string, string> } | null = null;
    const base = {
      entryPath: entry,
      entryOwnerUid: uid,
      trustedRoot: dirname(entry),
      credentialPaths: { secretEnvPath: join(dir, 'absent'), identityPath: join(dir, 'absent'), expectedOwnerUid: uid },
      visionGrant: () => ({ token: 'invented-token', project: 'invented-project' }),
      spawner: (_c: string, args: readonly string[], opts: { env: Record<string, string> }) => {
        seen = { args, env: opts.env };
        launches.push(args.includes('--cache-only') ? 'local' : 'live');
        return { status: 0, stdout: JSON.stringify({ ok: true, data: { items: [], ...(warm ? {} : { missingKeys: ['9100001'] }) } }), stderr: '', error: undefined };
      },
    };
    const launches: string[] = [];
    let warm = false;
    let grants = 0;
    const counted = { ...base, visionGrant: () => { grants++; return base.visionGrant(); } };
    expect(delegateToIsolatedWorker(['item-bank', 'text', '9100001'], { DC_ACADEMY_HTTP_PASSWORD: 'x', DC_ACADEMY_HTTP_USERNAME: 'y' }, counted).exitCode).toBe(0);
    expect(launches).toEqual(['local', 'live']);
    expect(grants).toBe(1);
    expect(seen!.env.EDU_OPS_VERTEX_TOKEN).toBe('invented-token');
    expect(seen!.env.EDU_OPS_VERTEX_PROJECT).toBe('invented-project');
    expect(seen!.env.DC_ACADEMY_HTTP_PASSWORD).toBeUndefined();
    expect(seen!.args).toContain(ITEM_TEXT_LOCK_PATH);
    expect(seen!.args.join(' ')).not.toContain('invented-token');
    // A warm read asks the cache once and never asks for a token.
    warm = true;
    launches.length = 0;
    delegateToIsolatedWorker(['item-bank', 'text', '9100001'], {}, counted);
    expect(launches).toEqual(['local']);
    expect(grants).toBe(1);
    expect(seen!.env.EDU_OPS_VERTEX_TOKEN).toBeUndefined();
    // A warm read in --format table is rendered from the JSON of the cache read: no grant.
    const table = delegateToIsolatedWorker(['item-bank', 'text', '9100001', '--format', 'table'], {}, counted);
    expect(table.stdout).toContain('# edu-ops');
    expect(grants).toBe(1);
    expect(seen!.args).not.toContain('table');
    // A bad type or key refuses before any launch or grant, --fresh and --with-answer included.
    launches.length = 0;
    expect(() => delegateToIsolatedWorker(['item-bank', 'text', '9100001', '--fresh', '--type', 'pdf'], {}, counted)).toThrow('item_card_type_invalid');
    expect(() => delegateToIsolatedWorker(['item-bank', 'text', '--with-answer', '0123'], {}, counted)).toThrow('item_card_key_invalid');
    expect(launches).toEqual([]);
    expect(grants).toBe(1);
    // --cache-only needs no grant at all.
    delegateToIsolatedWorker(['item-bank', 'text', '9100001', '--cache-only'], {}, { ...base, visionGrant: () => { throw new Error('no grant'); } });
    expect(seen!.env.EDU_OPS_VERTEX_TOKEN).toBeUndefined();
  });

  test('a transcript that mixes the answer area into the item text is refused per key and never cached', async () => {
    const storeDir = mkdtempSync(join(tmpdir(), 'edu-ops-item-text-'));
    const f = fakes();
    const leaky = (): VisionExtractor => ({
      model: 'fake-vision',
      async transcribeItem() { return parseItemTranscript(JSON.stringify({ stem: '합성 문제', choices: ['1개'], figure: '정답 : ' + ANSWER, answerAreaSeen: false })); },
      async transcribeAnswer() { return { answer: ANSWER, explanation: EXPLAIN }; },
    });
    const out = await runCli(['item-bank', 'text', '9100005', '9100006'], { storeDir, env: {}, itemCardFetch: f.itemCardFetch, visionExtractor: leaky });
    expect(out.exitCode).toBe(3);
    expect(out.stdout).toContain('item_text_all_failed');
    expect(out.stdout).toContain('item_text_answer_in_body');
    expect(out.stdout).not.toContain(ANSWER);
    expect(storeBytes(storeDir)).not.toContain(ANSWER);
  });

  test('a mixed batch keeps the good keys, lists the bad ones in input order; a refused model credential stops the call with exit 3', async () => {
    const storeDir = mkdtempSync(join(tmpdir(), 'edu-ops-item-text-'));
    const f = fakes();
    const { EduOpsError } = await import('../src/types.ts');
    const fetchCard = async (url: string) => {
      if (url.includes('9100007')) throw new EduOpsError(2, 'no_data', 'item_card_not_found', ['storage'], 'x');
      return f.itemCardFetch(url);
    };
    const mixed = await runCli(['item-bank', 'text', '9100007', '9100008'], { storeDir, env: {}, itemCardFetch: fetchCard, visionExtractor: f.visionExtractor });
    const m = JSON.parse(mixed.stdout);
    expect(mixed.exitCode).toBe(EXIT_OK);
    expect(m.data.items.map((i: { lectureKey: string }) => i.lectureKey)).toEqual(['9100008']);
    expect(m.data.failures).toEqual([{ lectureKey: '9100007', reasonCode: 'item_card_not_found' }]);

    let calls = 0;
    const refused = (): VisionExtractor => ({
      model: 'fake-vision',
      async transcribeItem() { calls++; throw new EduOpsError(3, 'permission_block', 'vision_auth_refused', ['vision'], 'x'); },
      async transcribeAnswer() { throw new Error('unused'); },
    });
    // The first key's card arrives at once; the others arrive after its 401: none of them reaches the model.
    const slowFetch = async (url: string) => {
      if (!url.includes('9200000')) await new Promise((r) => setTimeout(r, 30));
      return syntheticCard();
    };
    const keys = Array.from({ length: 20 }, (_, i) => String(9200000 + i));
    const stop = await runCli(['item-bank', 'text', ...keys], { storeDir, env: {}, itemCardFetch: slowFetch, visionExtractor: refused });
    expect(stop.exitCode).toBe(3);
    expect(stop.stdout).toContain('vision_auth_refused');
    expect(calls).toBe(1);
  });

  test('--fresh with --cache-only refuses; a different --type is a different cache entry', async () => {
    const storeDir = mkdtempSync(join(tmpdir(), 'edu-ops-item-text-'));
    const f = fakes();
    const both = await runCli(['item-bank', 'text', '9100009', '--fresh', '--cache-only'], { storeDir, env: {} });
    expect(both.stdout).toContain('fresh_cache_only_conflict');
    await runCli(['item-bank', 'text', '9100009'], { storeDir, env: {}, itemCardFetch: f.itemCardFetch, visionExtractor: f.visionExtractor });
    const sbj = await runCli(['item-bank', 'text', '9100009', '--type', 'sbj', '--cache-only'], { storeDir, env: {} });
    expect(JSON.parse(sbj.stdout).data.missingKeys).toEqual(['9100009']);
    await runCli(['item-bank', 'text', '9100009', '--fresh'], { storeDir, env: {}, itemCardFetch: f.itemCardFetch, visionExtractor: f.visionExtractor });
    expect(f.calls.transcribe).toBe(2);
  });

  test('round 3: fail-closed crop, strict root flags, table keeps misses, empty answer refused, no write after a fatal error', async () => {
    // A 정답 line the strict blue test misses still has bluish ink above the cut: refused, not cut lower.
    expect(() => answerCutRow(decodePng(syntheticCard(true, true)))).toThrow('card_layout_unqualified');

    const { delegateToIsolatedWorker: delegate } = await import('../src/delegate.ts');
    const dir = mkdtempSync(join(tmpdir(), 'edu-ops-entry-'));
    const entry = join(dir, 'edu-ops.mjs');
    writeFileSync(entry, '// synthetic worker\n');
    chmodSync(entry, 0o644);
    let launched = 0, granted = 0;
    const opts = {
      entryPath: entry, entryOwnerUid: uid, trustedRoot: dirname(entry),
      visionGrant: () => { granted++; return { token: 't', project: 'invented-project' }; },
      spawner: () => { launched++; return { status: 0, stdout: '{"ok":true,"data":{"items":[]}}', stderr: '', error: undefined }; },
    };
    expect(() => delegate(['item-bank', 'text', '9100001', '--format', 'yaml'], {}, opts)).toThrow('format_invalid');
    expect(() => delegate(['item-bank', 'text', '9100001', '--fresh', '--unknown'], {}, opts)).toThrow('unknown_flag');
    expect(() => delegate(['item-bank', 'text', '9100001', '--type'], {}, opts)).toThrow('flag_value_missing');
    expect(launched + granted).toBe(0);

    const storeDir = mkdtempSync(join(tmpdir(), 'edu-ops-item-text-'));
    const table = await runCli(['item-bank', 'text', '9100012', '--cache-only', '--format', 'table'], { storeDir, env: {} });
    expect(table.stdout).toContain('missingKeys');
    expect(table.stdout).toContain('9100012');

    const { EduOpsError } = await import('../src/types.ts');
    const emptyAnswer = (): VisionExtractor => ({
      model: 'fake-vision',
      async transcribeItem() { return { stem: '합성 문제', choices: [], figure: null }; },
      async transcribeAnswer() { const { parseAnswerTranscript } = await import('../src/item-text.ts'); return parseAnswerTranscript('{}'); },
    });
    const wa = await runCli(['item-bank', 'text', '9100013', '--with-answer'], { storeDir, env: {}, itemCardFetch: async () => syntheticCard(), visionExtractor: emptyAnswer });
    expect(wa.exitCode).toBe(3);
    expect(wa.stdout).toContain('item_text_transcript_invalid');

    // Key A's model answer arrives after key B's 401: A is not written to the cache.
    const ordered = (): VisionExtractor => ({
      model: 'fake-vision',
      async transcribeItem(png) {
        void png;
        if (order++ === 0) { await new Promise((r) => setTimeout(r, 40)); return { stem: '합성 문제 A', choices: [], figure: null }; }
        throw new EduOpsError(3, 'permission_block', 'vision_auth_refused', ['vision'], 'x');
      },
      async transcribeAnswer() { throw new Error('unused'); },
    });
    let order = 0;
    const late = await runCli(['item-bank', 'text', '9100014', '9100015'], { storeDir, env: {}, itemCardFetch: async () => syntheticCard(), visionExtractor: ordered });
    expect(late.exitCode).toBe(3);
    const after = await runCli(['item-bank', 'text', '9100014', '--cache-only'], { storeDir, env: {} });
    expect(JSON.parse(after.stdout).data.missingKeys).toEqual(['9100014']);
  });
  test('round 4: any bluish pixel above the cut refuses, root reads flags as the worker, table lists every key whole', async () => {
    // A first answer line with 2 blue pixels, or 1 pale one, is refused rather than sent to the model.
    expect(() => answerCutRow(decodePng(syntheticCard(true, 2)))).toThrow('card_layout_unqualified');
    expect(() => answerCutRow(decodePng(syntheticCard(true, 1)))).toThrow('card_layout_unqualified');
    expect(answerCutRow(decodePng(syntheticCard(true)))).toBe(60);

    const { delegateToIsolatedWorker: delegate } = await import('../src/delegate.ts');
    const dir = mkdtempSync(join(tmpdir(), 'edu-ops-entry-'));
    const entry = join(dir, 'edu-ops.mjs');
    writeFileSync(entry, '// synthetic worker\n');
    chmodSync(entry, 0o644);
    let launched = 0;
    const opts = {
      entryPath: entry, entryOwnerUid: uid, trustedRoot: dirname(entry),
      visionGrant: () => ({ token: 't', project: 'invented-project' }),
      spawner: () => { launched++; return { status: 0, stdout: '{"ok":true,"command":"item-bank text","data":{"items":[{"lectureKey":"9100001"}]}}', stderr: '', error: undefined }; },
    };
    // A bad key refuses before any launch with --cache-only too.
    expect(() => delegate(['item-bank', 'text', '0123', '--cache-only'], {}, opts)).toThrow('item_card_key_invalid');
    expect(launched).toBe(0);
    // --format table wins over --json, as in the worker: a warm read renders a table.
    const both = delegate(['item-bank', 'text', '9100001', '--format', 'table', '--json'], {}, opts);
    expect(both.stdout.startsWith('# edu-ops')).toBe(true);
    const storeDir = mkdtempSync(join(tmpdir(), 'edu-ops-item-text-'));
    const worker = await runCli(['item-bank', 'text', '9100001', '--cache-only', '--format', 'table', '--json'], { storeDir, env: {} });
    expect(worker.stdout.startsWith('# edu-ops')).toBe(true);

    // 13 seven-digit misses: every key is printed whole, one row each.
    const keys = Array.from({ length: 13 }, (_, i) => String(9100100 + i));
    const table = await runCli(['item-bank', 'text', ...keys, '--cache-only', '--format', 'table'], { storeDir, env: {} });
    for (const k of keys) expect(table.stdout).toContain('| ' + k + ' |');
    const { formatCliOutput } = await import('../src/format.ts');
    const mixed = formatCliOutput({ ok: true, command: 'item-bank text', data: { items: [{ lectureKey: '9100001' }], failures: [
      { lectureKey: '9100002', reasonCode: 'item_card_layout_unqualified' }, { lectureKey: '9100003', reasonCode: 'item_card_layout_unqualified' },
    ] } } as never, 'table');
    expect(mixed).toContain('| 9100003 | item_card_layout_unqualified |');
  });
  test('round 5: the model reports an answer area it sees, and root keeps the last of a repeated flag as the worker does', async () => {
    // An answer line in stem colour, transcribed without its label: the model flag refuses it.
    expect(() => parseItemTranscript(JSON.stringify({ stem: '합성 문제', choices: ['1개'], figure: null, answerAreaSeen: true }))).toThrow('item_text_answer_in_body');
    expect(() => parseItemTranscript(JSON.stringify({ stem: '합성 문제', choices: [], figure: null }))).toThrow('item_text_transcript_invalid');

    const { delegateToIsolatedWorker: delegate } = await import('../src/delegate.ts');
    const dir = mkdtempSync(join(tmpdir(), 'edu-ops-entry-'));
    const entry = join(dir, 'edu-ops.mjs');
    writeFileSync(entry, '// synthetic worker\n');
    chmodSync(entry, 0o644);
    let launched = 0;
    const opts = {
      entryPath: entry, entryOwnerUid: uid, trustedRoot: dirname(entry),
      visionGrant: () => ({ token: 't', project: 'invented-project' }),
      spawner: () => { launched++; return { status: 0, stdout: '{"ok":true,"data":{"items":[]}}', stderr: '', error: undefined }; },
    };
    expect(delegate(['item-bank', 'text', '9100001', '--cache-only', '--format', 'yaml', '--format', 'table'], {}, opts).exitCode).toBe(0);
    expect(launched).toBe(1);
    expect(() => delegate(['item-bank', 'text', '9100001', '--cache-only', '--format', 'table', '--format', 'yaml'], {}, opts)).toThrow('format_invalid');
    const storeDir = mkdtempSync(join(tmpdir(), 'edu-ops-item-text-'));
    const worker = await runCli(['item-bank', 'text', '9100001', '--cache-only', '--format', 'yaml', '--format', 'table'], { storeDir, env: {} });
    expect(worker.stdout.startsWith('# edu-ops')).toBe(true);
  });
  test('round 6: rows are keyed v3, so rows of earlier builds (v1 full card, v2 without answerAreaSeen) are never read', async () => {
    const storeDir = mkdtempSync(join(tmpdir(), 'edu-ops-item-text-'));
    const f = fakes();
    const out = await runCli(['item-bank', 'text', '9100201'], { storeDir, env: {}, itemCardFetch: f.itemCardFetch, visionExtractor: f.visionExtractor });
    expect(out.exitCode).toBe(0);
    expect(storeBytes(storeDir)).toContain('item_bank:text:v3:9100201:obj');
    expect(storeBytes(storeDir)).not.toContain('item_bank:text:v2:');
  });
});
