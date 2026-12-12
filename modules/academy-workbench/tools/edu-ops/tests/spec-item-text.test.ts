import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runCli } from '../src/cli.ts';
import { delegateToIsolatedWorker, ITEM_TEXT_LOCK_PATH } from '../src/delegate.ts';
import { consumeVisionFromEnv, createVertexVisionExtractor, parseVisionTranscript, type VisionExtractor } from '../src/item-text.ts';
import { EXIT_OK, EXIT_REFUSED } from '../src/types.ts';

// All keys, texts and answers below are invented.
const ANSWER = 'INVENTED-ANSWER-7731';
const EXPLAIN = 'INVENTED-EXPLANATION-5520';
const uid = process.getuid?.() ?? 0;

function fakes() {
  const calls = { fetch: [] as string[], transcribe: 0 };
  const itemCardFetch = async (url: string) => {
    calls.fetch.push(url);
    return new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  };
  const visionExtractor = (): VisionExtractor => ({
    model: 'fake-vision',
    async transcribe() {
      calls.transcribe++;
      return { stem: '합성 문제: 사과 8개의 1/4은 몇 개입니까?', choices: ['1개', '2개'], figure: null, answer: ANSWER, explanation: EXPLAIN };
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
    expect(() => parseVisionTranscript('not json')).toThrow('item_text_transcript_invalid');
    expect(() => parseVisionTranscript(JSON.stringify({ stem: '', choices: [] }))).toThrow('item_text_transcript_invalid');
    expect(() => parseVisionTranscript(JSON.stringify({ stem: 'x', choices: 'a' }))).toThrow('item_text_transcript_invalid');
    const ok = parseVisionTranscript(JSON.stringify({ stem: ' 문제 ', choices: ['가'], figure: '', answer: 5 }));
    expect(ok).toEqual({ stem: '문제', choices: ['가'], figure: null, answer: '5', explanation: '' });
  });

  test('the Vertex extractor posts the card to the global endpoint and ignores thought parts', async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const ex = createVertexVisionExtractor({
      token: 'invented-token',
      project: 'invented-project',
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen = { url, init };
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { text: JSON.stringify({ stem: 's', choices: [], figure: null, answer: 'a', explanation: 'e' }) }] } }] }));
      }) as unknown as typeof fetch,
    });
    const t = await ex.transcribe(new Uint8Array([1]));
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
    // --cache-only needs no grant at all.
    delegateToIsolatedWorker(['item-bank', 'text', '9100001', '--cache-only'], {}, { ...base, visionGrant: () => { throw new Error('no grant'); } });
    expect(seen!.env.EDU_OPS_VERTEX_TOKEN).toBeUndefined();
  });

  test('a transcript that mixes the answer area into the item text is refused per key and never cached', async () => {
    const storeDir = mkdtempSync(join(tmpdir(), 'edu-ops-item-text-'));
    const f = fakes();
    const leaky = (): VisionExtractor => ({
      model: 'fake-vision',
      async transcribe() { return parseVisionTranscript(JSON.stringify({ stem: '합성 문제', choices: ['1개'], figure: '정답 : ' + ANSWER, answer: ANSWER, explanation: EXPLAIN })); },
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
      async transcribe() { calls++; throw new EduOpsError(3, 'permission_block', 'vision_auth_refused', ['vision'], 'x'); },
    });
    const keys = Array.from({ length: 20 }, (_, i) => String(9200000 + i));
    const stop = await runCli(['item-bank', 'text', ...keys], { storeDir, env: {}, itemCardFetch: f.itemCardFetch, visionExtractor: refused });
    expect(stop.exitCode).toBe(3);
    expect(stop.stdout).toContain('vision_auth_refused');
    expect(calls).toBeLessThanOrEqual(8);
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
});
