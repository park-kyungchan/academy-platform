import { createHash } from 'node:crypto';
import type { AcademyReadCache } from './cache.ts';
import { computeItemCardUrl, ITEM_CARD_TYPES, type ItemCardType } from './item-bank.ts';
import { EXIT_REFUSED, EXIT_UNAVAILABLE, EduOpsError, refuse, type CacheMeta } from './types.ts';

/**
 * `edu-ops item-bank text <keys...>`: the text of an item (stem, choices, a one-line figure note, answer and
 * explanation) for a list of lectureKeys, so an agent reads and selects items without viewing card images.
 *
 * Source: the StudyQ item bank holds no item text (examtext_key is a passage key; the vendor print path ships
 * images in a password-protected archive, which is not opened), so the public item card PNG (the one the LMS
 * preview shows: stem, choices, 정답 and 해설) is transcribed once by a vision model and kept in the Tier 0
 * immutable cache (items do not change). A hit answers locally with no model call.
 *
 * Answer keys: the record holds the answer and the explanation. It lives only in the host-local academy_read
 * store (uid 10000); tests and fixtures use invented values, and no answer goes to Git.
 * No LMS request is sent: the card lives on public storage, and no LMS credential is needed.
 */

/** v4: the whole card with answer and explanation; rows of earlier builds (v1 to v3, without answers) are never read. */
export const ITEM_TEXT_CACHE_VERSION = 'v4' as const;
export const ITEM_TEXT_ENTITY_KIND = 'item_bank_text' as const;
/** Measured 2026-12-12 on 17 cards: stem, choices, figure and answer equal to gemini-4-neon, explanations equal but for spaces. */
export const DEFAULT_VISION_MODEL = 'gemini-4-hydrogen' as const;
export const MAX_ITEM_TEXT_KEYS = 200;
export const ITEM_TEXT_CONCURRENCY = 8;
const MAX_CARD_BYTES = 4 * 1024 * 1024;
const MAX_FIELD_CHARS = 4000;
const MAX_FIGURE_CHARS = 300;
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export interface ItemTextRecord {
  lectureKey: string;
  type: ItemCardType;
  stem: string;
  choices: string[];
  figure: string | null;
  answer: string;
  explanation: string;
  model: string;
  cardSha256: string;
  extractedAt: string;
}

export interface ItemTranscript {
  stem: string;
  choices: string[];
  figure: string | null;
  answer: string;
  explanation: string;
}

/** Turns a card PNG into text; the default is Vertex AI (createVertexVisionExtractor). */
export interface VisionExtractor {
  model: string;
  transcribe(png: Uint8Array, signal?: AbortSignal): Promise<ItemTranscript>;
}

export interface ItemTextDeps {
  cache: AcademyReadCache;
  cacheOnly?: boolean;
  fresh?: boolean;
  /** Fetches the card PNG; tests inject one. Only the storage origin is ever asked. */
  fetchCard?: (url: string, signal?: AbortSignal) => Promise<Uint8Array>;
  /** Built only on a cache miss, so cache hits and --cache-only need no model credential. */
  extractor?: () => VisionExtractor;
  now?: () => number;
}

export interface ItemTextInput {
  keys: readonly string[];
  type?: string;
}

export const ITEM_TEXT_PROMPT = [
  'This image is one Korean elementary math item card: the stem, the choices if any, then 정답 (answer) and 해설 (explanation).',
  'Transcribe exactly as printed, in Korean. Write fractions as a/b and mixed numbers as "2 1/3"; keep units and the signs × ÷ − as printed.',
  'Answer only JSON: {"stem": string, "choices": [string] (without the circled numbers; [] when there are none),',
  '"figure": string|null (one short sentence describing a picture, table or graph the item needs, else null),',
  '"answer": string (what follows 정답, without the label), "explanation": string (what follows 해설, without the label; "" when there is none)}.',
].join(' ');

const cacheKeyOf = (key: string, type: ItemCardType) => `item_bank:text:${ITEM_TEXT_CACHE_VERSION}:${key}:${type}`;

function transcriptInvalid(field: string): EduOpsError {
  return new EduOpsError(EXIT_UNAVAILABLE, 'parser_drift', 'item_text_transcript_invalid', ['vision', field],
    'The model answer did not have the expected shape; retry, or read the card image.');
}
/** The cached record as stored, reduced to its known members; anything else (an older or foreign payload) is dropped. */
export function sanitizeCachedRecord(payload: unknown): ItemTextRecord | null {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  const stem = str(p.stem);
  const answer = str(p.answer);
  const explanation = str(p.explanation);
  if (!stem || !answer || explanation === null) return null;
  if (!Array.isArray(p.choices) || !p.choices.every((c) => typeof c === 'string')) return null;
  const figure = p.figure === null ? null : str(p.figure);
  return {
    lectureKey: str(p.lectureKey) ?? '', type: (str(p.type) ?? 'obj') as ItemCardType, stem, choices: p.choices as string[], figure,
    answer, explanation, model: str(p.model) ?? '', cardSha256: str(p.cardSha256) ?? '', extractedAt: str(p.extractedAt) ?? '',
  };
}

function cleanText(value: unknown, field: string): string {
  if (typeof value !== 'string') throw transcriptInvalid(field);
  const text = value.replace(CONTROL_CHARS, '').trim();
  if (text.length > MAX_FIELD_CHARS) throw transcriptInvalid(field);
  return text;
}

function parseObject(text: string): Record<string, unknown> {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw transcriptInvalid('json'); }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw transcriptInvalid('json');
  return raw as Record<string, unknown>;
}

/** Checks a model answer; a non-JSON or ill-shaped answer is item_text_transcript_invalid and is never cached. */
export function parseItemTranscript(text: string): ItemTranscript {
  const o = parseObject(text);
  const stem = cleanText(o.stem, 'stem');
  if (!stem) throw transcriptInvalid('stem');
  if (!Array.isArray(o.choices) || o.choices.length > 10) throw transcriptInvalid('choices');
  const choices = o.choices.map((c) => cleanText(c, 'choices'));
  const figure = o.figure === null || o.figure === undefined ? null : cleanText(o.figure, 'figure').replace(/\s*[\r\n]+\s*/g, ' ') || null;
  if (figure && figure.length > MAX_FIGURE_CHARS) throw transcriptInvalid('figure');
  const answer = typeof o.answer === 'number' ? String(o.answer) : cleanText(o.answer, 'answer');
  if (!answer) throw transcriptInvalid('answer');
  // An explanation is always stated by the model, "" when the card has none: a missing one is not read as none.
  const explanation = cleanText(o.explanation, 'explanation');
  return { stem, choices, figure, answer, explanation };
}

async function defaultFetchCard(url: string, signal?: AbortSignal): Promise<Uint8Array> {
  let res: Response;
  try {
    res = await fetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) });
  } catch {
    throw new EduOpsError(EXIT_UNAVAILABLE, 'system_error', 'item_card_unavailable', ['storage'], 'The card storage did not answer; retry later.');
  }
  if (res.status === 404) {
    throw new EduOpsError(EXIT_REFUSED, 'no_data', 'item_card_not_found', ['storage'], 'No card for this key and type; check the key or pass another --type.');
  }
  if (!res.ok) {
    throw new EduOpsError(EXIT_UNAVAILABLE, 'system_error', 'item_card_unavailable', ['storage'], 'The card storage did not answer; retry later.');
  }
  const tooLarge = () => new EduOpsError(EXIT_UNAVAILABLE, 'parser_drift', 'item_card_unqualified', ['storage'], 'The card file is empty or too large.');
  if (Number(res.headers.get('content-length') ?? 0) > MAX_CARD_BYTES || !res.body) throw tooLarge();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += part.length;
    if (size > MAX_CARD_BYTES) throw tooLarge();
    chunks.push(part);
  }
  if (size === 0) throw tooLarge();
  return new Uint8Array(Buffer.concat(chunks));
}

/** A Vertex AI generateContent extractor; token and project come from the caller (the root delegator). */
export function createVertexVisionExtractor(options: {
  token: string;
  project: string;
  model?: string;
  fetchImpl?: typeof fetch;
}): VisionExtractor {
  const model = options.model ?? DEFAULT_VISION_MODEL;
  if (!/^[a-z0-9][a-z0-9.-]{1,62}$/.test(model)) refuse('invalid_input', 'vision_model_invalid', ['vision'], 'Use a Vertex model name.');
  if (!/^[a-z][a-z0-9-]{4,62}$/.test(options.project)) refuse('invalid_input', 'vision_project_invalid', ['vision'], 'Set a GCP project id.');
  const doFetch = options.fetchImpl ?? fetch;
  const url = `https://aiplatform.googleapis.com/v1/projects/${options.project}/locations/global/publishers/google/models/${model}:generateContent`;
  const call = async (png: Uint8Array, prompt: string, signal?: AbortSignal): Promise<string> => {
    const body = JSON.stringify({
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: Buffer.from(png).toString('base64') } }, { text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0, thinkingConfig: { thinkingLevel: 'low' } },
    });
    let res: Response;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + options.token, 'x-goog-user-project': options.project, 'content-type': 'application/json' },
        body,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
      });
    } catch {
      if (signal?.aborted) throw new EduOpsError(EXIT_UNAVAILABLE, 'system_error', 'item_text_aborted', ['vision'], 'Stopped after another key failed the call.');
      throw new EduOpsError(EXIT_UNAVAILABLE, 'system_error', 'vision_unreachable', ['vision'], 'Vertex AI did not answer; retry later.');
    }
    if (res.status === 401 || res.status === 403) {
      throw new EduOpsError(EXIT_UNAVAILABLE, 'permission_block', 'vision_auth_refused', ['vision'], 'Renew Google ADC as root (gcloud auth application-default login).');
    }
    if (res.status === 429 || res.status >= 500) {
      throw new EduOpsError(EXIT_UNAVAILABLE, 'system_error', 'vision_busy', ['vision'], 'Vertex AI answered HTTP ' + res.status + '; retry these keys later.');
    }
    if (!res.ok) {
      // A request the service refuses (project, model, payload) fails every key alike.
      throw new EduOpsError(EXIT_UNAVAILABLE, 'system_error', 'vision_request_refused', ['vision'], 'Vertex AI refused the request (HTTP ' + res.status + '); check the project and model.');
    }
    let raw: string;
    try {
      raw = await res.text();
    } catch {
      // The connection failed after the headers: a transport error of the call, not a malformed answer.
      if (signal?.aborted) throw new EduOpsError(EXIT_UNAVAILABLE, 'system_error', 'item_text_aborted', ['vision'], 'Stopped after another key failed the call.');
      throw new EduOpsError(EXIT_UNAVAILABLE, 'system_error', 'vision_unreachable', ['vision'], 'Vertex AI did not answer; retry later.');
    }
    try {
      const answer = JSON.parse(raw) as { candidates?: { content?: { parts?: { text?: unknown; thought?: unknown }[] } }[] };
      const parts = answer?.candidates?.[0]?.content?.parts;
      if (!Array.isArray(parts)) throw new Error('shape');
      return parts.filter((p) => p && p.thought !== true && typeof p.text === 'string').map((p) => p.text as string).join('');
    } catch {
      throw transcriptInvalid('response');
    }
  };
  return {
    model,
    async transcribe(png, signal) { return parseItemTranscript(await call(png, ITEM_TEXT_PROMPT, signal)); },
  };
}

/** Reads the Vertex token the root delegator handed over, and removes it from the environment. */
export function consumeVisionFromEnv(env: Record<string, string | undefined>): { token: string; project: string } | null {
  const token = env.EDU_OPS_VERTEX_TOKEN;
  if (Object.prototype.hasOwnProperty.call(env, 'EDU_OPS_VERTEX_TOKEN')) delete env.EDU_OPS_VERTEX_TOKEN;
  const project = env.EDU_OPS_VERTEX_PROJECT?.trim();
  return token && project ? { token, project } : null;
}

/** Reason codes listed per key in `failures`; any other EduOpsError (credential, refused request, cache write) stops the call. */
const PER_KEY = new Set(['item_card_not_found', 'item_card_unavailable', 'item_card_unqualified', 'item_text_transcript_invalid', 'vision_busy', 'item_text_aborted']);

/** The input checks of item-bank text, shared with the root delegator so a bad input refuses before any grant. */
export function validateItemTextInput(input: { keys: readonly string[]; type?: string }): { keys: string[]; type: ItemCardType } {
  const type = (input.type ?? 'obj') as ItemCardType;
  if (!(ITEM_CARD_TYPES as readonly string[]).includes(type)) refuse('invalid_input', 'item_card_type_invalid', ['type'], 'Use --type obj, sbj or des.');
  const keys = [...new Set(input.keys.map((k) => k.trim()))];
  if (keys.length === 0) refuse('invalid_input', 'item_keys_required', ['keys'], 'Pass one or more lectureKeys.');
  if (keys.length > MAX_ITEM_TEXT_KEYS) refuse('invalid_input', 'item_keys_too_many', ['keys'], 'Pass at most ' + MAX_ITEM_TEXT_KEYS + ' keys per call.');
  for (const k of keys) computeItemCardUrl(k, type); // refuses a malformed key
  return { keys, type };
}

export async function readItemText(
  deps: ItemTextDeps,
  input: ItemTextInput,
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  const { keys, type } = validateItemTextInput(input);
  if (deps.fresh && deps.cacheOnly) refuse('invalid_input', 'fresh_cache_only_conflict', ['fresh', 'cache-only'], 'Pass --fresh or --cache-only, not both.');

  const now = deps.now ?? Date.now;
  const fetchCard = deps.fetchCard ?? defaultFetchCard;
  let extractor: VisionExtractor | null = null;
  const getExtractor = (): VisionExtractor => {
    if (!extractor) {
      if (!deps.extractor) refuse('system_error', 'vision_unavailable', ['vision'], 'No model credential reached this process; run edu-ops as root (it hands one over) or pass --cache-only.');
      extractor = deps.extractor();
    }
    return extractor;
  };

  type Slot =
    | { kind: 'hit' | 'new'; record: ItemTextRecord }
    | { kind: 'missing' }
    | { kind: 'failed'; reasonCode: string };
  const slots: (Slot | undefined)[] = new Array(keys.length);
  let fatal: unknown = null;
  const abort = new AbortController();
  const stopIfFatal = () => { if (fatal) throw new EduOpsError(EXIT_UNAVAILABLE, 'system_error', 'item_text_aborted', ['vision'], 'Stopped after another key failed the call.'); };

  const one = async (key: string): Promise<Slot> => {
    const cacheKey = cacheKeyOf(key, type);
    if (!deps.fresh) {
      const cached = deps.cache.getEnvelope<unknown>(cacheKey);
      const record = cached ? sanitizeCachedRecord(cached.payload) : null;
      if (record) return { kind: 'hit', record };
    }
    if (deps.cacheOnly) return { kind: 'missing' };
    let record: ItemTextRecord;
    try {
      const ex = getExtractor();
      const png = await fetchCard(computeItemCardUrl(key, type), abort.signal);
      stopIfFatal();
      const t = await ex.transcribe(png, abort.signal);
      stopIfFatal(); // nothing is written once the call has failed
      record = {
        lectureKey: key, type, stem: t.stem, choices: t.choices, figure: t.figure, answer: t.answer, explanation: t.explanation,
        model: ex.model, cardSha256: createHash('sha256').update(png).digest('hex'), extractedAt: new Date(now()).toISOString(),
      };
    } catch (error) {
      if (error instanceof EduOpsError && PER_KEY.has(error.reasonCode)) return { kind: 'failed', reasonCode: error.reasonCode };
      if (error instanceof EduOpsError) {
        // Recorded here, before control returns to the pool, so no key in flight writes after it.
        if (!fatal) { fatal = error; abort.abort(); }
        throw error;
      }
      return { kind: 'failed', reasonCode: 'item_text_failed' };
    }
    // A write error stops the call; nothing is written once another key has failed the call.
    stopIfFatal();
    try {
      deps.cache.putEnvelope({ cacheKey, tier: 'tier0_immutable', entityKind: ITEM_TEXT_ENTITY_KIND, scopeKey: key + ':' + type, payload: record });
    } catch {
      const error = new EduOpsError(EXIT_UNAVAILABLE, 'system_error', 'item_text_cache_write_failed', ['academy_read'], 'The local cache could not be written; check the store directory.');
      // Recorded here, before control returns to the pool, so no key in flight writes after it.
      if (!fatal) { fatal = error; abort.abort(); }
      throw error;
    }
    return { kind: 'new', record };
  };

  // Bounded concurrency; after a fatal error no new key starts and the call refuses once all running keys end.
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(ITEM_TEXT_CONCURRENCY, keys.length) }, async () => {
      for (let i = next++; i < keys.length && !fatal; i = next++) {
        try {
          slots[i] = await one(keys[i]!);
        } catch (error) {
          if (!fatal) { fatal = error; abort.abort(); }
        }
      }
    }),
  );
  if (fatal) {
    if (fatal instanceof EduOpsError) throw fatal;
    throw new EduOpsError(EXIT_UNAVAILABLE, 'system_error', 'item_text_failed', ['edu-ops'], 'The call failed; retry later.');
  }

  const items: Record<string, unknown>[] = [];
  const missingKeys: string[] = [];
  const failures: { lectureKey: string; reasonCode: string }[] = [];
  let hits = 0;
  let transcribed = 0;
  keys.forEach((key, i) => {
    const s = slots[i]!;
    if (s.kind === 'missing') missingKeys.push(key);
    else if (s.kind === 'failed') failures.push({ lectureKey: key, reasonCode: s.reasonCode });
    else {
      if (s.kind === 'hit') hits++;
      else transcribed++;
      items.push({ ...s.record });
    }
  });
  if (items.length === 0 && failures.length > 0) {
    throw new EduOpsError(EXIT_UNAVAILABLE, 'system_error', 'item_text_all_failed', ['storage', 'vision', ...new Set(failures.map((f) => f.reasonCode))],
      'No key could be read; retry later, or check the keys and --type.');
  }
  return {
    data: {
      type,
      items,
      ...(missingKeys.length ? { missingKeys } : {}),
      ...(failures.length ? { failures } : {}),
      totalCount: items.length,
      transcribed,
    },
    cache: {
      tier: 'tier0_immutable',
      hit: hits === keys.length,
      // No LMS source exists here: a fill from the card storage and the model is an incremental fill.
      source: transcribed === 0 ? 'local_cache' : 'hybrid_incremental',
      lmsCalls: 0,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
    },
  };
}
