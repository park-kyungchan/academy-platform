import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

/**
 * Pure PDF verification, CP949 JSON encoding, StudyQ payload builders,
 * and atomic file writing for the 2-Tier exact vendor .exe PDF router.
 *
 * Guarantees (specs/edu-ops/monthly-exam-and-pdf.md R6, R9, R10):
 * - `%PDF-` header validation
 * - `Haru Free PDF Library` producer marker (decoding PDF octal & hex string escapes)
 * - `<= 64 MiB` size bound
 * - SHA-256 checksum verification
 * - Atomic `.pc-executor-<hex>.tmp` -> `link()` output write (never overwrites existing files)
 * - Structural diagnostics only (zero PII, zero remote output text, zero credentials)
 */

export const PC_PDF_MAGIC = '%PDF-';
export const PC_PDF_PRODUCER = 'Haru Free PDF Library';
export const MAX_PDF_BYTES = 64 * 1024 * 1024; // 64 MiB (67,108,864 B)
export const MAX_CP949_PAYLOAD_BYTES = 4 * 1024 * 1024; // 4 MiB
export const STREAM_CHUNK_BYTES = 49_152; // 48 KiB (multiple of 3 for base64 alignment)
export const MAX_PAPER_PDFS_PER_ITEM = 8;

/** Native `ETestMaker.exe` `exam_dispose_type` values verified from PE `.text` (0x4133df..0x413452, 0x41a808). */
export const EXAM_DISPOSE_TYPES = ['line', 'd2', 'd4', 'd6'] as const;
export type ExamDisposeType = (typeof EXAM_DISPOSE_TYPES)[number];

/** Output path for the `subIndex`-th PDF (0-based) of a multi-PDF paper render (`base.pdf`, `base-2.pdf`, ...). */
export function subOutputPath(basePath: string, subIndex: number): string {
  return subIndex === 0 ? basePath : basePath.replace(/\.pdf$/, `-${subIndex + 1}.pdf`);
}

export interface PrintOptionOverrides {
  examDisposeType?: ExamDisposeType;
  examSpacer?: number;
  addAnswer?: 0 | 1;
  addExplain?: 0 | 1;
  addPat?: 0 | 1;
  addCode?: 0 | 1;
  addDifficulty?: 0 | 1;
  addPart?: 0 | 1;
  createAnswer?: 0 | 1;
}

/** Validates and applies native `ETestMaker.exe` print-option overrides onto a print item copy. */
export function applyPrintOptionOverrides(
  item: Record<string, unknown>,
  overrides: PrintOptionOverrides,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...item };
  if (overrides.examDisposeType !== undefined) {
    if (!(EXAM_DISPOSE_TYPES as readonly string[]).includes(overrides.examDisposeType)) {
      throw new PdfRouterError('invalid_arguments');
    }
    out.exam_dispose_type = overrides.examDisposeType;
  }
  if (overrides.examSpacer !== undefined) {
    if (!Number.isInteger(overrides.examSpacer) || overrides.examSpacer < 0 || overrides.examSpacer > 20) {
      throw new PdfRouterError('invalid_arguments');
    }
    out.exam_spacer = overrides.examSpacer;
  }
  const binaryFields: ReadonlyArray<[keyof PrintOptionOverrides, string]> = [
    ['addAnswer', 'add_answer'],
    ['addExplain', 'add_explain'],
    ['addPat', 'add_pat'],
    ['addCode', 'add_code'],
    ['addDifficulty', 'add_difficulty'],
    ['addPart', 'add_part'],
    ['createAnswer', 'create_answer'],
  ];
  for (const [key, wire] of binaryFields) {
    const val = overrides[key];
    if (val !== undefined) {
      if (val !== 0 && val !== 1) throw new PdfRouterError('invalid_arguments');
      out[wire] = val;
    }
  }
  return out;
}

export const PC_TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
export const PC_EXE_DIR_RE = /^[A-Za-z]:\\[A-Za-z0-9 ()._\\-]+$/;
export const PC_PDF_NAME_RE = /^[0-9]{17}\.pdf$/;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export const PC_REPORT_TYPES = {
  course_book: 22,
  cism: 200,
  diag: 20,
  new_diag: 19,
  formative: 17,
  ganga: 16,
  na_score: 18,
  smart_book: 21,
} as const;

export type PcReportType = keyof typeof PC_REPORT_TYPES;

export type PcCleanup = 'done' | 'incomplete' | 'uncertain';
export type PdfExecutorKind = 'pc_local' | 'gcp_windows_vm';

export type PdfOutputDetailCode =
  | 'pc_result_not_ok'
  | 'pc_pdf_not_named'
  | 'pc_page_count_invalid'
  | 'pc_pdf_size_exceeded'
  | 'pc_pdf_header_or_producer_invalid'
  | 'pc_pdf_checksum_mismatch'
  | 'pc_stream_invalid';

export interface PdfOutputDiagnostic {
  detailCode: PdfOutputDetailCode;
  resultStatus?: string;
  pdfListCount?: number | null;
  pdfTypes?: string[];
  bytes?: number;
}

export type PdfRouterReasonCode =
  | 'pc_executor_not_configured'
  | 'pc_executor_arguments_invalid'
  | 'pc_unreachable'
  | 'pc_busy'
  | 'pc_host_key_mismatch'
  | 'pc_executor_timeout'
  | 'pc_executor_failed'
  | 'pc_output_invalid'
  | 'pc_input_unencodable'
  | 'paper_print_item_incomplete'
  | 'gcp_vm_not_configured'
  | 'gcp_vm_public_ip'
  | 'gcp_vm_auth_failed'
  | 'gcp_vm_api_failed'
  | 'gcp_vm_start_timeout'
  | 'output_exists'
  | 'output_path_invalid'
  | 'invalid_arguments'
  | 'formative_source_incomplete';

export class PdfRouterError extends Error {
  readonly reasonCode: PdfRouterReasonCode;
  readonly pcCleanup?: PcCleanup;
  readonly pcDiagnostic?: PdfOutputDiagnostic;
  readonly executor?: PdfExecutorKind;
  readonly httpStatus?: number;
  /** Where the check that failed lives, as the MCP's failure.evidenceLocator (set whenever a pcDiagnostic is). */
  readonly evidenceLocator?: string;

  constructor(
    reasonCode: PdfRouterReasonCode,
    options?: {
      pcCleanup?: PcCleanup;
      pcDiagnostic?: PdfOutputDiagnostic;
      executor?: PdfExecutorKind;
      httpStatus?: number;
      evidenceLocator?: string;
    },
  ) {
    super(reasonCode);
    this.name = 'PdfRouterError';
    this.reasonCode = reasonCode;
    this.pcCleanup = options?.pcCleanup;
    this.pcDiagnostic = options?.pcDiagnostic;
    this.executor = options?.executor;
    this.httpStatus = options?.httpStatus;
    this.evidenceLocator =
      options?.evidenceLocator ?? (options?.pcDiagnostic ? 'edu-ops-pdf/src/transport.ts:render' : undefined);
  }
}

export interface ReportInfoKeys {
  testingNo?: string;
  bookCode?: string;
  paperNo?: string;
  studentKey?: string;
  classNo?: string;
  applyCode?: string;
}

export interface PrintPrincipal {
  schoolKey: string;
  teacherKey: string;
}

let cp949Cache: Map<number, number> | null = null;

function cp949Table(): Map<number, number> {
  if (cp949Cache) return cp949Cache;
  const decoder = new TextDecoder('euc-kr');
  const table = new Map<number, number>();
  for (let lead = 0x81; lead <= 0xfe; lead++) {
    for (let trail = 0x41; trail <= 0xfe; trail++) {
      const text = decoder.decode(new Uint8Array([lead, trail]));
      if (text.length === 1 && text !== '\ufffd') {
        const cp = text.codePointAt(0)!;
        if (!table.has(cp)) table.set(cp, (lead << 8) | trail);
      }
    }
  }
  cp949Cache = table;
  return table;
}

/**
 * Escapes characters outside CP949 as JSON `\uxxxx` sequences while preserving
 * CP949 characters verbatim (matching StudyQReport.exe and StudyQPdfManager.exe).
 */
export function cp949JsonText(text: string): { text: string; escaped: number } {
  const table = cp949Table();
  let escaped = 0;
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code < 0x80 || table.has(code)) {
      out += char;
      continue;
    }
    escaped++;
    for (let i = 0; i < char.length; i++) {
      out += '\\u' + char.charCodeAt(i).toString(16).padStart(4, '0');
    }
  }
  return { text: escaped > 0 ? out : text, escaped };
}

export function encodeCp949(text: string): Buffer {
  const table = cp949Table();
  const out: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code < 0x80) {
      out.push(code);
      continue;
    }
    const bytes = table.get(code);
    if (bytes === undefined) {
      throw new PdfRouterError('pc_input_unencodable');
    }
    out.push(bytes >> 8, bytes & 0xff);
  }
  return Buffer.from(out);
}

export function decodeCp949(bytes: Uint8Array): string {
  return new TextDecoder('euc-kr', { fatal: true }).decode(bytes);
}

const numberWord = (value: string | undefined): string =>
  value !== undefined && /^[0-9]{1,64}$/.test(value) ? value.replace(/^0+(?=\d)/, '') : '0';

/** The parts StudyQReport.exe report_type 17 reads without a check (the same rule as academy-mcp pc-executor.ts formativeInputGaps):
 * block1..block13 each with a first row, and block1 row 1 columns 2-4 (date, name, school logo URL). */
export function formativeInputGaps(blockData: Record<string, unknown>): string[] {
  const gaps: string[] = [];
  for (let n = 1; n <= 13; n++) {
    const rows = blockData['block' + n];
    if (!Array.isArray(rows) || rows.length === 0 || rows[0] === null || typeof rows[0] !== 'object' || Array.isArray(rows[0])) gaps.push('block' + n);
  }
  const first = Array.isArray(blockData.block1) ? (blockData.block1[0] as Record<string, unknown> | undefined) : undefined;
  if (first && typeof first === 'object' && !Array.isArray(first)) {
    for (const c of ['2', '3', '4']) if (typeof first[c] !== 'string' || (first[c] as string).trim() === '') gaps.push('block1.' + c);
  }
  return gaps;
}

export function buildReportInfo(
  reportType: PcReportType,
  keys: ReportInfoKeys,
  blockData: Record<string, unknown>,
): { text: string; escaped: number } {
  if (!Object.hasOwn(PC_REPORT_TYPES, reportType)) {
    throw new PdfRouterError('pc_executor_arguments_invalid');
  }
  if (blockData === null || typeof blockData !== 'object' || Array.isArray(blockData)) {
    throw new PdfRouterError('pc_executor_arguments_invalid');
  }
  // The exe crashes on a formative input that lacks what it reads; refuse before any PC run.
  if (reportType === 'formative' && formativeInputGaps(blockData).length > 0) {
    throw new PdfRouterError('formative_source_incomplete', { evidenceLocator: 'edu-ops-pdf/src/pdf-verify.ts:formativeInputGaps' });
  }
  // formative (FaView) answers JSON null cells; they are sent as "" exactly as academy-mcp does (pc-executor.ts reportInfo, spec R13).
  const block = cp949JsonText(
    reportType === 'formative'
      ? JSON.stringify(blockData, (_k, v: unknown) => (v === null ? '' : v))
      : JSON.stringify(blockData),
  );
  const text =
    '{"testing_no":' +
    numberWord(keys.testingNo) +
    ',"book_code":' +
    numberWord(keys.bookCode) +
    ',"p_no":' +
    numberWord(keys.paperNo) +
    ',"pri_no":' +
    numberWord(keys.studentKey) +
    ',"cls_no":' +
    numberWord(keys.classNo) +
    ',"apply_code":' +
    numberWord(keys.applyCode) +
    ',"report_type":' +
    PC_REPORT_TYPES[reportType] +
    ',"block_data":' +
    block.text +
    '}';
  return { text, escaped: block.escaped };
}

const PRINT_ITEM_MEMBERS = [
  'add_answer',
  'add_code',
  'add_difficulty',
  'add_explain',
  'add_pat',
  'exam_dispose_type',
  'exam_spacer',
] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function normalizeExamRow(exam: unknown): Record<string, unknown> {
  if (!isRecord(exam)) throw new PdfRouterError('paper_print_item_incomplete');
  if (exam.exam_size_list === undefined) return exam;
  let sizes: unknown = exam.exam_size_list;
  if (typeof sizes === 'string') {
    try {
      sizes = JSON.parse(sizes);
    } catch {
      throw new PdfRouterError('paper_print_item_incomplete');
    }
  }
  if (!Array.isArray(sizes)) throw new PdfRouterError('paper_print_item_incomplete');
  return { ...exam, exam_size_list: sizes };
}

export function validatePrintItem(
  raw: unknown,
  options: { fromExamList: boolean },
): Record<string, unknown> {
  if (!isRecord(raw)) throw new PdfRouterError('paper_print_item_incomplete');
  const required = options.fromExamList
    ? [...PRINT_ITEM_MEMBERS, 'add_incorrect_comment']
    : [...PRINT_ITEM_MEMBERS];
  if (required.some((member) => raw[member] === undefined || raw[member] === null)) {
    throw new PdfRouterError('paper_print_item_incomplete');
  }
  const isAnswerForm =
    raw.paper_type === 'answer' && raw.exam_list === undefined && Array.isArray(raw.user_list);
  if (isAnswerForm) {
    const users = raw.user_list as unknown[];
    if (users.length === 0 || users.length > 200) {
      throw new PdfRouterError('paper_print_item_incomplete');
    }
    const userList = users.map((user) => {
      if (
        !isRecord(user) ||
        !Array.isArray(user.exam_list) ||
        user.exam_list.length === 0 ||
        user.exam_list.length > 5000
      ) {
        throw new PdfRouterError('paper_print_item_incomplete');
      }
      return {
        ...user,
        exam_list: user.exam_list.map((exam) => {
          const row = normalizeExamRow(exam);
          if (row.exam_no === undefined || row.exam_no === null) {
            throw new PdfRouterError('paper_print_item_incomplete');
          }
          return row;
        }),
      };
    });
    return { ...raw, user_list: userList };
  }
  if (!Array.isArray(raw.exam_list) || raw.exam_list.length === 0) {
    throw new PdfRouterError('paper_print_item_incomplete');
  }
  return { ...raw, exam_list: raw.exam_list.map(normalizeExamRow) };
}

const POSITIVE_KEY_RE = /^[1-9][0-9]{0,15}$/;

export function buildPdfInfo(
  item: Record<string, unknown>,
  principal: PrintPrincipal,
  pid: string,
  options: { fromExamList: boolean },
): { text: string; escaped: number } {
  if (
    !POSITIVE_KEY_RE.test(principal.schoolKey) ||
    !POSITIVE_KEY_RE.test(principal.teacherKey) ||
    !/^[0-9]{1,16}$/.test(pid)
  ) {
    throw new PdfRouterError('pc_executor_arguments_invalid');
  }
  const normalized = validatePrintItem(item, options);
  const rawJson =
    '{"app_ver":"8.6","cmd":"Print","pid":"' +
    pid +
    '","print_list":[' +
    JSON.stringify(normalized) +
    '],"sk":' +
    principal.schoolKey +
    ',"uk":' +
    principal.teacherKey +
    '}';
  return cp949JsonText(rawJson);
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Extracts `/Producer` from raw PDF bytes, decoding PDF literal string escapes
 * (including octal escapes like `Haru\040Free\040PDF\040Library`) and hex string form.
 */
export function extractPdfProducer(bytes: Uint8Array): string | null {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const text = buf.toString('latin1');
  const literal = /\/Producer\s*\(((?:\\[\s\S]|[^\\)])*)\)/.exec(text);
  if (literal) {
    return literal[1]!.replace(/\\(\r\n|\n|\r|[0-7]{1,3}|[\s\S])/g, (_, esc: string) => {
      if (/^[0-7]+$/.test(esc)) return String.fromCharCode(parseInt(esc, 8) & 0xff);
      const map: Record<string, string> = {
        n: '\n',
        r: '\r',
        t: '\t',
        b: '\b',
        f: '\f',
      };
      if (Object.hasOwn(map, esc)) return map[esc]!;
      return /^[\r\n]+$/.test(esc) ? '' : esc;
    });
  }
  const hex = /\/Producer\s*<([0-9A-Fa-f\s]*)>/.exec(text);
  if (!hex) return null;
  const digits = hex[1]!.replace(/\s+/g, '');
  const padded = digits.length % 2 === 1 ? digits + '0' : digits;
  return Buffer.from(padded, 'hex').toString('latin1');
}

export interface PdfVerificationResult {
  sha256: string;
  bytes: number;
  producer: string;
}

export function verifyPdfBytes(
  bytes: Uint8Array,
  expectedSha256?: string,
  executor?: PdfExecutorKind,
): PdfVerificationResult {
  if (bytes.length === 0 || bytes.length > MAX_PDF_BYTES) {
    throw new PdfRouterError('pc_output_invalid', {
      executor,
      evidenceLocator: 'edu-ops-pdf/src/pdf-verify.ts:verifyPdfBytes',
      pcDiagnostic: {
        detailCode:
          bytes.length > MAX_PDF_BYTES ? 'pc_pdf_size_exceeded' : 'pc_pdf_header_or_producer_invalid',
        bytes: bytes.length,
      },
    });
  }

  const header = Buffer.from(bytes.subarray(0, 5)).toString('ascii');
  if (header !== PC_PDF_MAGIC) {
    throw new PdfRouterError('pc_output_invalid', {
      executor,
      evidenceLocator: 'edu-ops-pdf/src/pdf-verify.ts:verifyPdfBytes',
      pcDiagnostic: {
        detailCode: 'pc_pdf_header_or_producer_invalid',
        bytes: bytes.length,
      },
    });
  }

  // StudyQReport writes `Haru Free PDF Library 2.0.8` (the version follows the name): the name is a prefix, as in academy-mcp
  // (pc-executor.ts StreamingPdfSink.commit, spec pc-executor R8).
  const producer = extractPdfProducer(bytes);
  if (producer === null || !producer.startsWith(PC_PDF_PRODUCER)) {
    throw new PdfRouterError('pc_output_invalid', {
      executor,
      evidenceLocator: 'edu-ops-pdf/src/pdf-verify.ts:verifyPdfBytes',
      pcDiagnostic: {
        detailCode: 'pc_pdf_header_or_producer_invalid',
        bytes: bytes.length,
      },
    });
  }

  const actualSha256 = sha256Hex(bytes);
  if (expectedSha256 !== undefined) {
    if (!SHA256_HEX_RE.test(expectedSha256) || actualSha256 !== expectedSha256.toLowerCase()) {
      throw new PdfRouterError('pc_output_invalid', {
        executor,
        evidenceLocator: 'edu-ops-pdf/src/pdf-verify.ts:verifyPdfBytes',
        pcDiagnostic: {
          detailCode: 'pc_pdf_checksum_mismatch',
          bytes: bytes.length,
        },
      });
    }
  }

  return { sha256: actualSha256, bytes: bytes.length, producer };
}

export function assertValidNewOutputPath(outputPath: string): void {
  if (!outputPath || !isAbsolute(outputPath) || outputPath.includes('\0') || !outputPath.endsWith('.pdf')) {
    throw new PdfRouterError('output_path_invalid');
  }
  if (existsSync(outputPath)) {
    throw new PdfRouterError('output_exists');
  }
}

/**
 * Verifies PDF bytes fail-closed, writes to `.pc-executor-<hex>.tmp` in the
 * output directory, and atomically `link()`s to `outputPath` (refusing `output_exists`).
 */
export function writeVerifiedPdfAtomically(
  outputPath: string,
  bytes: Uint8Array,
  options?: { expectedSha256?: string; executor?: PdfExecutorKind },
): PdfVerificationResult {
  assertValidNewOutputPath(outputPath);
  const verified = verifyPdfBytes(bytes, options?.expectedSha256, options?.executor);

  const dir = dirname(outputPath);
  const tempPath = join(dir, '.pc-executor-' + randomBytes(8).toString('hex') + '.tmp');
  let fd: number | null = null;
  try {
    fd = openSync(
      tempPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new PdfRouterError('pc_executor_failed', { executor: options?.executor });
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;

    try {
      linkSync(tempPath, outputPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new PdfRouterError('output_exists', { executor: options?.executor });
      }
      throw new PdfRouterError('pc_executor_failed', { executor: options?.executor });
    }
    return verified;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error during cleanup
      }
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore unlink error if already removed
    }
  }
}

/**
 * Verifies an already-streamed `.pc-executor-<hex>.tmp` file on disk and atomically
 * links it to `outputPath`, unconditionally unlinking the temp file afterward.
 */
export function commitVerifiedTempPdfAtomically(
  tempPath: string,
  outputPath: string,
  options?: { expectedSha256?: string; executor?: PdfExecutorKind },
): PdfVerificationResult {
  try {
    assertValidNewOutputPath(outputPath);
    const st = statSync(tempPath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_PDF_BYTES) {
      throw new PdfRouterError('pc_output_invalid', {
        executor: options?.executor,
        evidenceLocator: 'edu-ops-pdf/src/pdf-verify.ts:commitVerifiedTempPdfAtomically',
        pcDiagnostic: {
          detailCode:
            st.size > MAX_PDF_BYTES ? 'pc_pdf_size_exceeded' : 'pc_pdf_header_or_producer_invalid',
          bytes: st.size,
        },
      });
    }
    const bytes = readFileSync(tempPath);
    const verified = verifyPdfBytes(bytes, options?.expectedSha256, options?.executor);
    try {
      linkSync(tempPath, outputPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new PdfRouterError('output_exists', { executor: options?.executor });
      }
      throw new PdfRouterError('pc_executor_failed', { executor: options?.executor });
    }
    return verified;
  } finally {
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore cleanup error
    }
  }
}
