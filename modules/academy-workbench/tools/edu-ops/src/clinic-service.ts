import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { isStaleSessionText } from '../../../../../apps/academy/dc-gang-a/src/lms/lmsSessionText.ts';
import {
  GatedWriteLedger,
  GatedWriteRefusal,
  REVIEW_TOKEN_TTL_MS,
  changeSha256Of,
  openAttempts,
  reviewTokenOf,
  sha256Hex,
  stepsOf,
  verifyReviewToken,
  type AttemptRecord,
  type LedgerLock,
} from '../../../../../apps/academy/dc-gang-a/src/lms/gatedWriteLedger.ts';
import {
  BOOK_INCORRECT_PAGE,
  CLINIC_PAGE,
  CLINIC_TOOL_FAMILY,
  CLINIC_WIRE,
  clinicReadbackFields,
  clinicSourceScoring,
  expectedWireHash,
  parseClinicReadback,
  parseWriteResponse,
  parseWrongNoteResult,
  parseWrongNoteSources,
  qualifyClinicChange,
  qualifyClinicRequest,
  scopeKeyOf,
  wireSha256OfPage,
  wrongNoteFields,
  writeFields,
  type ClinicChange,
  type ClinicKind,
  type ExpectedWireHashes,
  type WireFields,
  type WrongNoteSource,
} from '../../../../../apps/academy/dc-gang-a/src/lms/clinicPaperWrite.ts';
import { saveClinicReprint } from './clinic-reprint-cache.ts';

/**
 * Gated wrong-note (`book_incorrect`) and clinic (`clinic`: `multiply` | `divide` | `custom`) paper write service.
 *
 * Extracted from the retired legacy MCP server into `edu-ops` with zero MCP or `zod` dependencies, preserving 100% of
 * the gated-write protocol:
 * - Shared append-only JSONL ledger (`/var/lib/academy-gated-writes/ledger.jsonl`), honouring attempts left open by
 *   earlier runs or the retired server.
 * - Observe-when-observable wire drift check on the pinned UI page handler; observed drift refuses `wire_hash_mismatch`
 *   with 0 writes.
 * - Review token bound to change + student + scope + wireSha256 + 15-minute expiry.
 * - Durable `before_write` -> `write_dispatched` -> single POST (0 automatic retries) -> `response_received` ->
 *   read-only scope readback -> `reconciled: persisted`.
 * - Permanent owner-private `print_list` reprint cache (`academy.clinic-reprint/1`, 0700/0600) on every saved write.
 * - Raw private HTTP evidence (`keepClinicWriteEvidence`) on any unparsed write answer.
 */

const WIRE_FETCH_ERROR_MESSAGES = new Set([
  'academy_transport_failed',
  'source_http_failed',
  'authentication_required',
  'clinic_source_port_unavailable',
]);
const WIRE_FETCH_ERROR_NAMES = new Set([
  'AcademyHttpFailure',
  'StaleSessionError',
  'TimeoutError',
  'AbortError',
]);
const WIRE_FETCH_NET_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

function isWirePageFetchFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (WIRE_FETCH_ERROR_NAMES.has(error.name) || WIRE_FETCH_ERROR_NAMES.has(error.constructor?.name ?? '')) return true;
  if (WIRE_FETCH_ERROR_MESSAGES.has(error.message)) return true;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' && WIRE_FETCH_NET_CODES.has(code);
}

const SAFE_CLINIC_CODES = new Set([
  'public_scope_forbidden',
  'clinic_input_invalid',
  'clinic_no_wrong_items',
  'clinic_nothing_created',
  'clinic_scope_unresolved',
  'clinic_response_unverified',
  'clinic_readback_unverified',
  'clinic_evidence_unavailable',
  'clinic_source_port_unavailable',
  'user_approval_required',
  'review_token_invalid',
  'review_token_expired',
  'review_token_used',
  'review_token_mismatch',
  'wire_hash_mismatch',
  'reconcile_blocks_retry',
  'ledger_unavailable',
  'ledger_locked',
  'authentication_required',
  'tool_input_invalid',
  // Source failures before any write, named as the retired clinic tools named them (PR #313 review N11).
  'source_http_failed',
  'source_redirect_rejected',
  'foreign_source_redirect_rejected',
  'teacher_college_conflict',
]);

function safeClinicCode(error: unknown, fallback = 'clinic_source_failed'): string {
  if (error instanceof GatedWriteRefusal) return error.code;
  if (error instanceof Error && SAFE_CLINIC_CODES.has(error.message)) return error.message;
  return fallback;
}

/** The raw answer of the write as the port received it: the Content-Type header, the body bytes and their SHA-256. */
export interface ClinicRawAnswer {
  contentType: string;
  raw: Uint8Array;
  sha256: string;
}

export interface ClinicPaperBackend {
  /** Best-effort live UI-page reader for observe-when-observable wire drift detection. */
  readClinicWirePage?(path: typeof BOOK_INCORRECT_PAGE | typeof CLINIC_PAGE): Promise<string>;
  /** `onRawAnswer`, when given, receives the raw answer besides the text answered; only the save's one write passes it. */
  postTestpageSelectEx(fields: WireFields, onRawAnswer?: (value: ClinicRawAnswer) => void | Promise<void>): Promise<string>;
}

export interface ClinicPaperOptions {
  now?: () => number;
  newId?: () => string;
  /** Test seam: replaces the pinned production wire hashes so synthetic pages can exercise every path. */
  expectedWireHashes?: ExpectedWireHashes;
  pidAlive?: (pid: number) => boolean;
  /** Private directory for unparsed write answers (`<owner artifacts>/clinic-write/http-ack`, 0700). */
  evidenceRoot?: string | null;
  /** Permanent owner-private reprint cache (`<owner artifacts>/clinic-write/reprint`, 0700/0600). */
  reprintRoot?: string | null;
}

const EVIDENCE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/**
 * Keeps the raw answer of a clinic write that `parseWriteResponse` could not read as `<root>/<attemptId>.json`, holding
 * `{attemptId, scopeKey, contentType, sha256, rawBodyBase64}`. Throws `clinic_evidence_unavailable` when any invariant fails.
 */
export function keepClinicWriteEvidence(
  root: string,
  value: { attemptId: string; scopeKey: string; contentType: string; sha256: string; raw: Uint8Array },
): void {
  const fail = (): never => {
    throw new Error('clinic_evidence_unavailable');
  };
  if (!root || !isAbsolute(root) || resolve(root) !== root || root.includes('\0') || !EVIDENCE_NAME.test(value.attemptId)) fail();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const st = lstatSync(root);
  if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o777) !== 0o700 || st.uid !== process.getuid?.() || realpathSync(root) !== root) fail();
  const path = resolve(root, value.attemptId + '.json');
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1 || (file.mode & 0o077) !== 0 || file.uid !== process.getuid?.()) fail();
    writeFileSync(
      fd,
      JSON.stringify({
        attemptId: value.attemptId,
        scopeKey: value.scopeKey,
        contentType: value.contentType,
        sha256: value.sha256,
        rawBodyBase64: Buffer.from(value.raw).toString('base64'),
      }) + '\n',
    );
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    try {
      unlinkSync(path);
    } catch {
      /* nothing more can be done */
    }
    throw error;
  }
  closeSync(fd);
  const directory = openSync(root, constants.O_RDONLY);
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

const SAVE_INPUT_KEYS = new Set(['reviewToken', 'userApproved', 'change', 'printPdf']);

function parseSaveInput(raw: unknown): { reviewToken?: string; userApproved?: unknown; change?: unknown; printPdf?: boolean } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('tool_input_invalid');
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!SAVE_INPUT_KEYS.has(key)) throw new Error('tool_input_invalid');
  }
  if (obj.reviewToken !== undefined && (typeof obj.reviewToken !== 'string' || obj.reviewToken.length > 200)) {
    throw new Error('tool_input_invalid');
  }
  if (obj.printPdf !== undefined && typeof obj.printPdf !== 'boolean') {
    throw new Error('tool_input_invalid');
  }
  return {
    reviewToken: obj.reviewToken as string | undefined,
    userApproved: obj.userApproved,
    change: obj.change,
    printPdf: obj.printPdf as boolean | undefined,
  };
}

const CLEAN = { parentSends: 0, automaticRetryAllowed: false as const };

interface PrintCarry {
  printList?: readonly unknown[];
  keyNo?: string;
  attemptId?: string;
  kind?: ClinicKind;
  studentKey?: string;
  scopeKey?: string;
}

const refused = (error: unknown, extra: Record<string, unknown> = {}) => {
  const code = safeClinicCode(error, 'clinic_source_failed');
  return {
    status: 'refused' as const,
    code,
    reasonCode: code,
    academyWrites: 0,
    ...CLEAN,
    ...extra,
  };
};

/** Infers `kind` from review members when omitted: `sourceTestingNo` -> `clinic`, `courseKey`+`bookNo` -> `book_incorrect`. */
export function inferClinicKind(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const { sourceTestingNo, studentName: _name, ...rest } = raw as Record<string, unknown>;
  const hasSource = rest.testingNo !== undefined || sourceTestingNo !== undefined;
  const kind =
    rest.kind ??
    (sourceTestingNo !== undefined ? 'clinic' : rest.courseKey !== undefined && rest.bookNo !== undefined ? 'book_incorrect' : hasSource ? 'clinic' : undefined);
  return {
    ...rest,
    ...(kind !== undefined ? { kind } : {}),
    ...(sourceTestingNo !== undefined && rest.testingNo === undefined ? { testingNo: sourceTestingNo } : {}),
  };
}

export class ClinicPaperService {
  #tail: Promise<unknown> = Promise.resolve();
  readonly ledger: GatedWriteLedger;

  constructor(
    readonly backend: ClinicPaperBackend | null,
    ledgerPath: string | null,
    private readonly options: ClinicPaperOptions = {},
  ) {
    this.ledger = new GatedWriteLedger(ledgerPath, options.pidAlive);
  }

  readonly #now = () => (this.options.now ?? Date.now)();
  readonly #id = () => (this.options.newId ?? randomUUID)();

  #serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(run, run);
    this.#tail = next.catch(() => undefined);
    return next;
  }

  review(raw: unknown) {
    return this.#serial(() => this.#review(inferClinicKind(raw)));
  }

  async save(raw: unknown) {
    const carry: PrintCarry = {};
    const answer = await this.#serial(() => this.#save(raw, carry));
    const status = (answer as { status: string }).status;
    let reprintAttemptId: string | undefined;
    if (status === 'saved' && this.options.reprintRoot && carry.printList && carry.attemptId && carry.kind && carry.studentKey && carry.scopeKey && carry.keyNo) {
      try {
        saveClinicReprint(
          this.options.reprintRoot,
          {
            attemptId: carry.attemptId,
            kind: carry.kind,
            studentKey: carry.studentKey,
            scopeKey: carry.scopeKey,
            keyNo: carry.keyNo,
            printList: carry.printList,
          },
          this.#now(),
        );
        reprintAttemptId = carry.attemptId;
      } catch {
        reprintAttemptId = undefined;
      }
    }
    delete carry.printList;
    return reprintAttemptId ? { ...(answer as Record<string, unknown>), reprintCached: true } : (answer as Record<string, unknown>);
  }

  async #observeWire(kind: ClinicKind): Promise<{ wireSha256: string; wireObserved: boolean }> {
    const pinned = expectedWireHash(kind, this.options.expectedWireHashes);
    if (!this.backend?.readClinicWirePage) return { wireSha256: pinned, wireObserved: false };
    let page: string;
    try {
      page = await this.backend.readClinicWirePage(CLINIC_WIRE[kind].page);
    } catch (error) {
      if (isWirePageFetchFailure(error)) return { wireSha256: pinned, wireObserved: false };
      throw new GatedWriteRefusal('wire_hash_mismatch');
    }
    if (page.trim().length === 0) return { wireSha256: pinned, wireObserved: false };
    const observed = wireSha256OfPage(kind, page);
    if (observed === pinned) return { wireSha256: pinned, wireObserved: true };
    if (observed === null && page.length <= 512 && isStaleSessionText(page)) return { wireSha256: pinned, wireObserved: false };
    throw new GatedWriteRefusal('wire_hash_mismatch');
  }

  async #readScope(
    change: { kind: 'book_incorrect'; studentKey: string; courseKey: string; bookNo: string } | { kind: 'clinic'; studentKey: string; testingNo: string },
  ): Promise<string[]> {
    if (change.kind === 'book_incorrect') return parseWrongNoteResult(await this.backend!.postTestpageSelectEx(wrongNoteFields(change)), change);
    parseClinicReadback(await this.backend!.postTestpageSelectEx(clinicReadbackFields(change)), change.studentKey);
    return [];
  }

  async #preWriteRead(change: ClinicChange): Promise<void> {
    if (change.kind === 'book_incorrect') {
      const found = await this.#readScope(change);
      if (!change.testingNos.every((n) => found.includes(n))) throw new GatedWriteRefusal('clinic_scope_unresolved');
      return;
    }
    const text = await this.backend!.postTestpageSelectEx(clinicReadbackFields({ studentKey: change.studentKey, testingNo: change.testingNo }));
    parseClinicReadback(text, change.studentKey);
    const scoring = clinicSourceScoring(text, change.studentKey);
    if (scoring && scoring.wrongCount === 0 && scoring.unscoredCount === 0 && scoring.correctCount > 0) {
      throw new GatedWriteRefusal('clinic_no_wrong_items');
    }
  }

  async #readBookNote(change: { studentKey: string; courseKey: string; bookNo: string }): Promise<{ found: string[]; text: string }> {
    const text = await this.backend!.postTestpageSelectEx(wrongNoteFields(change));
    return { found: parseWrongNoteResult(text, change), text };
  }

  async #readClinicScore(change: { studentKey: string; testingNo: string }): Promise<string> {
    const text = await this.backend!.postTestpageSelectEx(clinicReadbackFields(change));
    parseClinicReadback(text, change.studentKey);
    return text;
  }

  async #review(raw: unknown) {
    try {
      const request = qualifyClinicRequest(raw);
      if (!this.backend) {
        return {
          status: 'unavailable' as const,
          code: 'clinic_source_port_unavailable',
          reasonCode: 'clinic_source_port_unavailable',
          academyWrites: 0,
          ...CLEAN,
        };
      }
      this.ledger.assertAvailable();
      const runId = this.#id();
      const studentKey = request.studentKey;
      const scopeKey = scopeKeyOf(request);
      const lock = this.ledger.acquireLock(runId, true, this.#now) as LedgerLock;
      try {
        const { wireSha256, wireObserved } = await this.#observeWire(request.kind);
        let records = this.ledger.read();
        let scoped: string[] | null = null;
        let noteText: string | null = null;
        let clinicScoreText: string | null = null;
        const open = openAttempts(records, { tool: CLINIC_TOOL_FAMILY, studentKey, scopeKey });
        if (open.length) {
          let readable = true;
          try {
            if (request.kind === 'book_incorrect') ({ found: scoped, text: noteText } = await this.#readBookNote(request));
            else clinicScoreText = await this.#readClinicScore({ studentKey, testingNo: request.testingNo });
          } catch {
            readable = false;
          }
          const outcomes = open.map((a) => {
            const last = stepsOf(records, a.attemptId).at(-1)!;
            if (readable && last.step === 'before_write') return { attempt: last, state: 'absent' as const };
            if (readable && last.step === 'response_received' && last.responseSha256) return { attempt: last, state: 'persisted' as const };
            return null;
          });
          if (outcomes.some((o) => o === null)) throw new GatedWriteRefusal('reconcile_blocks_retry');
          const settled = outcomes as { attempt: AttemptRecord; state: 'absent' | 'persisted' }[];
          for (const o of settled) {
            this.ledger.append({ ...o.attempt, step: 'reconciled', state: o.state, at: new Date(this.#now()).toISOString(), runId });
          }
          const done = settled.find((o) => o.state === 'persisted');
          if (done) {
            return {
              status: 'persisted' as const,
              done: true,
              nothingToSave: true,
              kind: request.kind,
              studentKey,
              scopeKey,
              attemptId: done.attempt.attemptId,
              responseSha256: done.attempt.responseSha256,
              paperKeys: done.attempt.paperKeys ?? [],
              reconciled: 'persisted_by_read_only_readback',
              academyWrites: 0,
              ...CLEAN,
            };
          }
          records = this.ledger.read();
        }
        let change: ClinicChange;
        let testingSources: WrongNoteSource[] | null = null;
        if (request.kind === 'clinic') {
          const scoreText = clinicScoreText ?? (await this.#readClinicScore({ studentKey, testingNo: request.testingNo }));
          const scoring = clinicSourceScoring(scoreText, studentKey);
          if (scoring && scoring.wrongCount === 0 && scoring.unscoredCount === 0 && scoring.correctCount > 0) {
            throw new GatedWriteRefusal('clinic_no_wrong_items');
          }
          change = request;
        } else {
          let found: string[];
          try {
            if (scoped !== null) found = scoped;
            else ({ found, text: noteText } = await this.#readBookNote(request));
          } catch {
            throw new GatedWriteRefusal('clinic_scope_unresolved');
          }
          if (request.testingNos && !request.testingNos.every((n) => found.includes(n))) throw new GatedWriteRefusal('clinic_scope_unresolved');
          const chosen = request.testingNos ?? found;
          if (chosen.length < 1 || chosen.length > 50) throw new GatedWriteRefusal('clinic_scope_unresolved');
          change = { kind: 'book_incorrect', studentKey, courseKey: request.courseKey, bookNo: request.bookNo, testingNos: chosen };
          testingSources = parseWrongNoteSources(noteText ?? '', chosen);
        }
        const reviewedAt = new Date(this.#now()).toISOString();
        const expiresAt = new Date(this.#now() + REVIEW_TOKEN_TTL_MS).toISOString();
        const reviewToken = reviewTokenOf({ tool: CLINIC_TOOL_FAMILY, change, studentKey, scopeKey, wireSha256, expiresAt });
        this.ledger.append({
          kind: 'reviewed',
          tool: CLINIC_TOOL_FAMILY,
          reviewToken,
          changeSha256: changeSha256Of(change),
          studentKey,
          scopeKey,
          wireSha256,
          wireObserved,
          reviewedAt,
          expiresAt,
        });
        const wireForm = writeFields(change);
        return {
          status: 'reviewed' as const,
          kind: change.kind,
          studentKey,
          scopeKey,
          change,
          ...(testingSources ? { testingSources } : {}),
          reviewToken,
          wireSha256,
          wireObserved,
          reviewedAt,
          expiresAt,
          postedParameters: {
            path: '/servlet/controller.common.TestpageSelectExServlet',
            p_process: wireForm.p_process,
            condition: JSON.parse(wireForm.condition!) as unknown,
          },
          academyWrites: 0,
          ...CLEAN,
        };
      } finally {
        lock.release();
      }
    } catch (error) {
      return refused(error);
    }
  }

  async #save(raw: unknown, carry: PrintCarry) {
    let lock: LedgerLock | null = null;
    let dispatched = false;
    try {
      const input = parseSaveInput(raw);
      if (input.userApproved !== true) throw new GatedWriteRefusal('user_approval_required');
      const change = qualifyClinicChange(input.change);
      if (typeof input.reviewToken !== 'string') throw new GatedWriteRefusal('review_token_invalid');
      const token = input.reviewToken;
      const studentKey = change.studentKey;
      const scopeKey = scopeKeyOf(change);
      if (!this.backend) {
        return {
          status: 'unavailable' as const,
          code: 'clinic_source_port_unavailable',
          reasonCode: 'clinic_source_port_unavailable',
          academyWrites: 0,
          ...CLEAN,
        };
      }
      this.ledger.assertAvailable();
      const verify = () => verifyReviewToken(this.ledger.read(), { tool: CLINIC_TOOL_FAMILY, token, change, studentKey, scopeKey, now: this.#now() });
      const reviewed = verify();
      if (reviewed.wireSha256 !== expectedWireHash(change.kind, this.options.expectedWireHashes)) {
        throw new GatedWriteRefusal('wire_hash_mismatch');
      }
      const runId = this.#id();
      const taken = this.ledger.acquireLock(runId, false, this.#now);
      if ('stale' in taken) {
        const records = this.ledger.read();
        const blocking = openAttempts(records).filter(
          (a) => taken.staleRunId === null || a.runId === taken.staleRunId || (a.studentKey === studentKey && a.scopeKey === scopeKey),
        );
        if (blocking.length) throw new GatedWriteRefusal('reconcile_blocks_retry');
        lock = this.ledger.acquireLock(runId, false, this.#now) as LedgerLock;
      } else {
        lock = taken;
      }
      verify();
      if (openAttempts(this.ledger.read(), { tool: CLINIC_TOOL_FAMILY, studentKey, scopeKey }).length) {
        throw new GatedWriteRefusal('reconcile_blocks_retry');
      }
      const attemptId = this.#id();
      const base = {
        kind: 'attempt' as const,
        attemptId,
        tool: CLINIC_TOOL_FAMILY,
        reviewToken: token,
        changeSha256: reviewed.changeSha256,
        studentKey,
        scopeKey,
        runId,
      };
      const record = (step: AttemptRecord['step'], state: AttemptRecord['state'], extra: Partial<AttemptRecord> = {}): AttemptRecord => ({
        ...base,
        step,
        state,
        at: new Date(this.#now()).toISOString(),
        ...extra,
      });
      this.ledger.append(record('before_write', 'open'));
      const markAbsent = () => {
        try {
          this.ledger.append(record('reconciled', 'absent'));
        } catch {
          /* stays open until reconcile */
        }
      };
      let wireObserved = false;
      try {
        ({ wireObserved } = await this.#observeWire(change.kind));
        await this.#preWriteRead(change);
        this.ledger.append(record('write_dispatched', 'open', { wireObserved }));
      } catch (error) {
        markAbsent();
        return refused(error, { attemptId });
      }
      const fields = writeFields(change);
      dispatched = true;
      const received: { raw?: ClinicRawAnswer } = {};
      const answer = await this.backend.postTestpageSelectEx(fields, (value) => {
        received.raw = value;
      });
      const unverified = (code: string, extra: Record<string, unknown> = {}) => ({
        status: 'unverified' as const,
        code,
        reasonCode: code,
        kind: change.kind,
        studentKey,
        scopeKey,
        attemptId,
        academyWrites: null,
        effectStatus: 'unknown' as const,
        ...CLEAN,
        nextStep:
          'The attempt stays open. Run edu-ops clinic reconcile --plan <file> (read-only) to check whether the LMS recorded it, or inspect the LMS by hand; never retry automatically.',
        ...extra,
      });
      let parsed: ReturnType<typeof parseWriteResponse>;
      try {
        parsed = parseWriteResponse(answer, studentKey);
      } catch (error) {
        if (error instanceof Error && error.message === 'clinic_nothing_created') {
          markAbsent();
          return refused(error, {
            kind: change.kind,
            studentKey,
            scopeKey,
            attemptId,
            effectStatus: 'none_created' as const,
            responseSha256: sha256Hex(received.raw?.raw ?? answer),
            lmsWriteRequests: 1,
            nextStep:
              "The LMS answered OK and created no paper (a clinic needs at least one wrong item). The attempt is closed; inspect the source attempt's wrong items before planning again.",
          });
        }
        return unverified('clinic_response_unverified', this.#keepUnparsed(answer, received.raw, { attemptId, scopeKey, record }));
      }
      try {
        this.ledger.append(record('response_received', 'open', { responseSha256: parsed.responseSha256, paperKeys: parsed.paperKeys }));
      } catch {
        return unverified('ledger_unavailable', { printListSha256: parsed.printListSha256, paperKeys: parsed.paperKeys });
      }
      try {
        const found = await this.#readScope(change.kind === 'book_incorrect' ? change : { kind: 'clinic', studentKey, testingNo: change.testingNo });
        if (change.kind === 'book_incorrect' && !change.testingNos.every((n) => found.includes(n))) {
          throw new Error('clinic_readback_unverified');
        }
      } catch {
        return unverified('clinic_readback_unverified', { printListSha256: parsed.printListSha256, paperKeys: parsed.paperKeys });
      }
      try {
        this.ledger.append(
          record('reconciled', 'persisted', { wireObserved, responseSha256: parsed.responseSha256, paperKeys: parsed.paperKeys }),
        );
      } catch {
        return unverified('ledger_unavailable', { printListSha256: parsed.printListSha256, paperKeys: parsed.paperKeys });
      }
      try {
        const list = (JSON.parse(answer) as { print_list?: unknown }).print_list;
        const keyNo = parsed.paperKeys[0] ?? (change.kind === 'clinic' ? change.testingNo : change.testingNos[0]!);
        if (Array.isArray(list) && list.length > 0) {
          carry.printList = list;
          carry.keyNo = keyNo;
          carry.attemptId = attemptId;
          carry.kind = change.kind;
          carry.studentKey = studentKey;
          carry.scopeKey = scopeKey;
        }
      } catch {
        delete carry.printList;
      }
      return {
        status: 'saved' as const,
        kind: change.kind,
        studentKey,
        scopeKey,
        attemptId,
        wireObserved,
        paperKeys: parsed.paperKeys,
        paperCount: parsed.paperCount,
        printListSha256: parsed.printListSha256,
        ...(parsed.paperKeys.length === 0 ? { printListKeys: parsed.printListKeys } : {}),
        readback: 'scope_confirmed_by_read_only_request',
        academyWrites: 1,
        ...CLEAN,
      };
    } catch (error) {
      if (dispatched) throw error;
      return refused(error);
    } finally {
      lock?.release();
    }
  }

  #keepUnparsed(
    text: string,
    raw: ClinicRawAnswer | undefined,
    at: { attemptId: string; scopeKey: string; record: (step: AttemptRecord['step'], state: AttemptRecord['state'], extra?: Partial<AttemptRecord>) => AttemptRecord },
  ) {
    const responseSha256 = raw ? sha256Hex(raw.raw) : sha256Hex(text);
    let evidence: 'kept' | 'unavailable' = 'unavailable';
    if (raw && this.options.evidenceRoot) {
      try {
        keepClinicWriteEvidence(this.options.evidenceRoot, {
          attemptId: at.attemptId,
          scopeKey: at.scopeKey,
          contentType: raw.contentType,
          sha256: responseSha256,
          raw: raw.raw,
        });
        evidence = 'kept';
      } catch {
        /* evidence stays unavailable */
      }
    }
    try {
      this.ledger.append(at.record('response_unparsed', 'open', { responseSha256 }));
    } catch {
      /* stays open at write_dispatched */
    }
    return { responseSha256, evidence };
  }
}
