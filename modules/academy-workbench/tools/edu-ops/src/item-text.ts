import { createHash } from 'node:crypto';
import type { AcademyReadCache } from './cache.ts';
import { computeItemCardUrl, ITEM_CARD_TYPES, type ItemCardType } from './item-bank.ts';
import { EXIT_REFUSED, EXIT_UNAVAILABLE, EduOpsError, refuse, type CacheMeta } from './types.ts';

/**
 * `edu-ops item-bank text <keys...>`: the text of an item (stem, choices, a one-line figure note) for a
 * list of lectureKeys, so an agent selects items without viewing card images.
 *
 * Source: the StudyQ item bank holds no item text (examtext_key is a passage key; the vendor print
 * path ships images too), so the public item card PNG (the one the LMS preview shows) is transcribed
 * once by a vision model and kept in the Tier 0 immutable cache (items do not change).
 *
 * Answer-key rule: the cache and the default answer hold no answer and no explanation. Only
 * --with-answer adds them, from a live transcription, on stdout only; they are never cached.
 * No LMS request is sent: the card lives on public storage, and no LMS credential is needed.
 */

export const ITEM_TEXT_CACHE_VERSION = 'v1' as const;
export const ITEM_TEXT_ENTITY_KIND = 'item_bank_text' as const;
export const DEFAULT_VISION_MODEL = 'gemini-4-neon' as const;
export const MAX_ITEM_TEXT_KEYS = 200;
export const ITEM_TEXT_CONCURRENCY = 8;
const MAX_CARD_BYTES = 4 * 1024 * 1024;
const MAX_FIELD_CHARS = 4000;
const MAX_FIGURE_CHARS = 300;
/** Markers of the answer area of a card: a stem, choice or figure holding one is refused, never cached. */
const ANSWER_MARKERS = /정답|해설/;
const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export interface ItemTextRecord {
  lectureKey: string;
  type: ItemCardType;
  stem: string;
  choices: string[];
  figure: string | null;
  model: string;
  cardSha256: string;
  extractedAt: string;
}

export interface VisionTranscript {
  stem: string;
  choices: string[];
  figure: string | null;
  answer: string;
  explanation: string;
}

/** Turns one card PNG into a transcript; the default is Vertex AI (createVertexVisionExtractor). */
export interface VisionExtractor {
  model: string;
  transcribe(png: Uint8Array): Promise<VisionTranscript>;
}

export interface ItemTextDeps {
  cache: AcademyReadCache;
  cacheOnly?: boolean;
  fresh?: boolean;
  /** Fetches the card PNG; tests inject one. Only the storage origin is ever asked. */
  fetchCard?: (url: string) => Promise<Uint8Array>;
  /** Built only on a cache miss, so cache hits and --cache-only need no model credential. */
  extractor?: () => VisionExtractor;
  now?: () => number;
}

export interface ItemTextInput {
  keys: readonly string[];
  type?: string;
  withAnswer?: boolean;
}

export const ITEM_TEXT_PROMPT = [
  'This image is one Korean elementary math item card: the stem, the choices, then 정답 and 해설.',
  'Put only the question text in stem and only the choice texts in choices; never put any part of 정답 or 해설 into stem, choices or figure.',
  'Transcribe exactly as printed, in Korean. Write fractions as a/b and mixed numbers as "2 1/3"; keep units and the signs × ÷ − as printed.',
  'Answer only JSON: {"stem": string, "choices": [string] (without the circled numbers; [] when there are none),',
  '"figure": string|null (one short sentence describing a picture, table or graph the item needs, else null),',
  '"answer": string, "explanation": string}.',
].join(' ');

const cacheKeyOf = (key: string, type: ItemCardType) => `item_bank:text:${ITEM_TEXT_CACHE_VERSION}:${key}:${type}`;

function transcriptInvalid(field: string): EduOpsError {
  return new EduOpsError(EXIT_UNAVAILABLE, 'parser_drift', 'item_text_transcript_invalid', ['vision', field],
    'The model answer did not have the expected shape; retry, or read the card image.');
}
function answerLeak(field: string): EduOpsError {
  return new EduOpsError(EXIT_UNAVAILABLE, 'parser_drift', 'item_text_answer_in_body', ['vision', field],
    'The transcript mixed the answer area into the item text; it was not cached. Retry, or read the card image.');
}

/** The cached record as stored, reduced to its known members; anything else (an older or foreign payload) is dropped. */
export function sanitizeCachedRecord(payload: unknown): ItemTextRecord | null {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  const stem = str(p.stem);
  if (!stem || ANSWER_MARKERS.test(stem) || !Array.isArray(p.choices) || !p.choices.every((c) => typeof c === 'string' && !ANSWER_MARKERS.test(c))) return null;
  const figure = p.figure === null ? null : str(p.figure);
  if (figure && ANSWER_MARKERS.test(figure)) return null;
  return {
    lectureKey: str(p.lectureKey) ?? '', type: (str(p.type) ?? 'obj') as ItemCardType, stem, choices: p.choices as string[], figure,
    model: str(p.model) ?? '', cardSha256: str(p.cardSha256) ?? '', extractedAt: str(p.extractedAt) ?? '',
  };
}

function cleanText(value: unknown, field: string): string {
  if (typeof value !== 'string') throw transcriptInvalid(field);
  const text = value.replace(CONTROL_CHARS, '').trim();
  if (text.length > MAX_FIELD_CHARS) throw transcriptInvalid(field);
  return text;
}

/** Checks a model answer; a non-JSON or ill-shaped answer is item_text_transcript_invalid. */
export function parseVisionTranscript(text: string): VisionTranscript {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw transcriptInvalid('json'); }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw transcriptInvalid('json');
  const o = raw as Record<string, unknown>;
  const stem = cleanText(o.stem, 'stem');
  if (!stem) throw transcriptInvalid('stem');
  if (!Array.isArray(o.choices) || o.choices.length > 10) throw transcriptInvalid('choices');
  const choices = o.choices.map((c) => cleanText(c, 'choices'));
  const figure = o.figure === null || o.figure === undefined ? null : cleanText(o.figure, 'figure') || null;
  if (figure && figure.length > MAX_FIGURE_CHARS) throw transcriptInvalid('figure');
  if (ANSWER_MARKERS.test(stem)) throw answerLeak('stem');
  if (choices.some((c) => ANSWER_MARKERS.test(c))) throw answerLeak('choices');
  if (figure && ANSWER_MARKERS.test(figure)) throw answerLeak('figure');
  return {
    stem, choices, figure,
    answer: o.answer === undefined || o.answer === null ? '' : cleanText(String(o.answer), 'answer'),
    explanation: o.explanation === undefined || o.explanation === null ? '' : cleanText(o.explanation, 'explanation'),
  };
}

async function defaultFetchCard(url: string): Promise<Uint8Array> {
  let res: Response;
  try {
    res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new EduOpsError(EXIT_UNAVAILABLE, 'system_error', 'item_card_unavailable', ['storage'], 'The card storage did not answer; retry later.');
  }
  if (res.status === 404) {
    throw new EduOpsError(EXIT_REFUSED, 'no_data', 'item_card_not_found', ['storage'], 'No card for this key and type; check the key or pass another --type.');
  }
  if (!res.ok) {
    throw new EduOpsError(EXIT_UNAVAILABLE, 'system_error', 'item_card_unavailable', ['storage'], 'The card storage did not answer; retry later.');
  }
  const body = new Uint8Array(await res.arrayBuffer());
  if (body.length === 0 || body.length > MAX_CARD_BYTES) {
    throw new EduOpsError(EXIT_UNAVAILABLE, 'parser_drift', 'item_card_unqualified', ['storage'], 'The card file is empty or too large.');
  }
  return body;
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
  return {
    model,
    async transcribe(png) {
      const body = JSON.stringify({
        contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: Buffer.from(png).toString('base64') } }, { text: ITEM_TEXT_PROMPT }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0, thinkingConfig: { thinkingLevel: 'low' } },
      });
      let res: Response;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + options.token, 'x-goog-user-project': options.project, 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(90_000),
        });
      } catch {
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
      let answer: { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[] };
      try { answer = (await res.json()) as typeof answer; } catch { throw transcriptInvalid('json'); }
      const text = (answer.candidates?.[0]?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join('');
      return parseVisionTranscript(text);
    },
  };
}

/** Reads the Vertex token the root delegator handed over, and removes it from the environment. */
export function consumeVisionFromEnv(env: Record<string, string | undefined>): { token: string; project: string } | null {
  const token = env.EDU_OPS_VERTEX_TOKEN;
  if (Object.prototype.hasOwnProperty.call(env, 'EDU_OPS_VERTEX_TOKEN')) delete env.EDU_OPS_VERTEX_TOKEN;
  const project = env.EDU_OPS_VERTEX_PROJECT?.trim();
  return token && project ? { token, project } : null;
}

/** Reason codes that fail every key alike: the call stops and refuses (exit 3) instead of listing them per key. */
const FATAL_VISION = new Set(['vision_unavailable', 'vision_auth_refused', 'vision_unreachable', 'vision_request_refused']);
/** Reason codes listed per key in `failures`; any other error stops the call. */
const PER_KEY = new Set(['item_card_not_found', 'item_card_unavailable', 'item_card_unqualified', 'item_text_transcript_invalid', 'item_text_answer_in_body', 'vision_busy']);

export async function readItemText(
  deps: ItemTextDeps,
  input: ItemTextInput,
): Promise<{ data: Record<string, unknown>; cache: CacheMeta }> {
  const started = performance.now();
  const type = (input.type ?? 'obj') as ItemCardType;
  if (!(ITEM_CARD_TYPES as readonly string[]).includes(type)) refuse('invalid_input', 'item_card_type_invalid', ['type'], 'Use --type obj, sbj or des.');
  const keys = [...new Set(input.keys.map((k) => k.trim()))];
  if (keys.length === 0) refuse('invalid_input', 'item_keys_required', ['keys'], 'Pass one or more lectureKeys.');
  if (keys.length > MAX_ITEM_TEXT_KEYS) refuse('invalid_input', 'item_keys_too_many', ['keys'], 'Pass at most ' + MAX_ITEM_TEXT_KEYS + ' keys per call.');
  for (const k of keys) computeItemCardUrl(k, type); // refuses a malformed key before any request
  if (input.withAnswer && deps.cacheOnly) refuse('invalid_input', 'with_answer_needs_live_read', ['with-answer'], 'Answers are never cached; drop --cache-only.');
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
    | { kind: 'hit' | 'new'; record: ItemTextRecord; extra: { answer: string; explanation: string } | null }
    | { kind: 'missing' }
    | { kind: 'failed'; reasonCode: string };
  const slots: (Slot | undefined)[] = new Array(keys.length);
  let fatal: unknown = null;

  const one = async (key: string): Promise<Slot> => {
    const cacheKey = cacheKeyOf(key, type);
    if (!deps.fresh && !input.withAnswer) {
      const cached = deps.cache.getEnvelope<unknown>(cacheKey);
      const record = cached ? sanitizeCachedRecord(cached.payload) : null;
      if (record) return { kind: 'hit', record, extra: null };
    }
    if (deps.cacheOnly) return { kind: 'missing' };
    try {
      const ex = getExtractor();
      const png = await fetchCard(computeItemCardUrl(key, type));
      const t = await ex.transcribe(png);
      const record: ItemTextRecord = {
        lectureKey: key, type, stem: t.stem, choices: t.choices, figure: t.figure, model: ex.model,
        cardSha256: createHash('sha256').update(png).digest('hex'), extractedAt: new Date(now()).toISOString(),
      };
      if (fatal) return { kind: 'failed', reasonCode: 'item_text_aborted' };
      // Only the record goes to the cache: answer and explanation never do. A write error stops the call.
      deps.cache.putEnvelope({ cacheKey, tier: 'tier0_immutable', entityKind: ITEM_TEXT_ENTITY_KIND, scopeKey: key + ':' + type, payload: record });
      return { kind: 'new', record, extra: input.withAnswer ? { answer: t.answer, explanation: t.explanation } : null };
    } catch (error) {
      if (error instanceof EduOpsError && PER_KEY.has(error.reasonCode)) return { kind: 'failed', reasonCode: error.reasonCode };
      throw error;
    }
  };

  // Bounded concurrency; after a fatal error no new key starts and the call refuses once all running keys end.
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(ITEM_TEXT_CONCURRENCY, keys.length) }, async () => {
      for (let i = next++; i < keys.length && !fatal; i = next++) {
        try {
          slots[i] = await one(keys[i]!);
        } catch (error) {
          fatal ??= error;
        }
      }
    }),
  );
  if (fatal) {
    if (fatal instanceof EduOpsError && (FATAL_VISION.has(fatal.reasonCode) || fatal.exitCode === EXIT_REFUSED || fatal.exitCode === EXIT_UNAVAILABLE)) throw fatal;
    throw new EduOpsError(EXIT_UNAVAILABLE, 'system_error', 'item_text_cache_write_failed', ['academy_read'], 'The local cache could not be written; check the store directory.');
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
      items.push({ ...s.record, ...(s.extra ?? {}) });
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
      answersIncluded: Boolean(input.withAnswer),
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
