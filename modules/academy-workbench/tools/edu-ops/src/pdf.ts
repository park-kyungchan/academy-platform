import { closeSync, constants, fsyncSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import {
  assertValidNewOutputPath,
  runCli as runPdfRouterCli,
  subOutputPath,
  type CliDeps as PdfCliDeps,
  type ExamDisposeType,
} from '../../edu-ops-pdf/src/index.ts';
import type { AcademyReadCache } from './cache.ts';
import {
  DEFAULT_CLINIC_REPRINT_ROOT,
  MERGE_VERSIONS,
  SECTION_STAMP_MODES,
  extractPrintItemsFromPaperRecord,
  extractPrintItemsFromPayload,
  findClinicReprintByScopeReadOnly,
  loadClinicReprintReadOnly,
  mergePrintSources,
  previewClinicCountFromAttempt,
  type AttemptClinicCountPreview,
  type MergeSourceInput,
  type MergeVersion,
  type SectionStampMode,
} from './paper-merge.ts';
import type { PaperLabelsResult } from './paper-labels.ts';
import {
  DEFAULT_RENDER_CACHE_DIR,
  copyFromRenderCache,
  isStudentFreeItem,
  lookupRenderCache,
  renderCacheKey,
  storeRenderCache,
} from './render-cache.ts';
import { loadPrincipalFromEnv } from './runner.ts';
import {
  EXIT_REFUSED,
  EXIT_UNAVAILABLE,
  EduOpsError,
  redactSensitive,
  refuse,
  type CauseClass,
} from './types.ts';

export type { PdfCliDeps };

export const PDF_SUBCOMMANDS = new Set(['status', 'report', 'paper', 'merge', 'vm-start', 'vm-stop'] as const);
export type PdfSubcommand = 'status' | 'report' | 'paper' | 'merge' | 'vm-start' | 'vm-stop';

const PDF_INVALID_INPUT_CODES = new Set([
  'invalid_arguments',
  'output_path_invalid',
  'output_exists',
  'pc_input_unencodable',
  'pc_payload_too_large',
  'formative_source_incomplete',
]);

const PDF_PERMISSION_CODES = new Set(['pc_host_key_mismatch']);
const PDF_PARSER_DRIFT_CODES = new Set(['pc_output_invalid']);

const PDF_ALLOWED_BOOLEANS = new Set(['check-gcp', 'no-fallback-on-busy', 'from-exam-list']);
const PDF_ALLOWED_VALUES = new Set([
  'target',
  'backend',
  'input',
  'report-type',
  'output',
  'output-path',
  'school-key',
  'teacher-key',
  'dispose',
  'exam-dispose-type',
  'spacer',
  'exam-spacer',
  'add-answer',
  'add-explain',
  'add-pat',
  'add-code',
  'add-difficulty',
  'add-part',
  'create-answer',
  'pc-target',
  'pc-identity',
  'pc-known-hosts',
  'pc-exe-dir',
  'pc-probe-timeout',
  'gcp-project',
  'project',
  'gcp-zone',
  'zone',
  'gcp-instance',
  'instance',
  'gcp-target',
  'gcp-identity',
  'gcp-known-hosts',
  'gcp-exe-dir',
  'idle-minutes',
]);

export const PDF_FLAG_SPEC = {
  booleans: PDF_ALLOWED_BOOLEANS,
  values: PDF_ALLOWED_VALUES,
} as const;

export const PDF_MERGE_FLAG_SPEC = {
  booleans: new Set(['dry-run', 'preview', 'no-fallback-on-busy', 'allow-paper-sources', 'book-labels', 'no-render-cache']),
  values: new Set([
    'source',
    'clinic',
    'scope',
    'paper-no',
    'input',
    'preview-testing',
    'multiply',
    'student-key',
    'reprint-dir',
    'variant',
    'dispose',
    'exam-dispose-type',
    'answer-dispose',
    'spacer',
    'exam-spacer',
    'answer-spacer',
    'add-answer',
    'add-explain',
    'add-pat',
    'add-code',
    'add-difficulty',
    'add-part',
    'create-answer',
    'section-stamp',
    'title',
    'sub-title',
    'book',
    'answer-title',
    'student-name',
    'output',
    'output-path',
    'answer-output',
    'out-json',
    'out',
    'school-key',
    'teacher-key',
    'target',
    'backend',
    'pc-target',
    'pc-identity',
    'pc-known-hosts',
    'pc-exe-dir',
    'pc-probe-timeout',
    'gcp-project',
    'project',
    'gcp-zone',
    'zone',
    'gcp-instance',
    'instance',
    'gcp-target',
    'gcp-identity',
    'gcp-known-hosts',
    'gcp-exe-dir',
    'idle-minutes',
  ]),
  repeatable: new Set(['source', 'clinic', 'scope', 'paper-no', 'input', 'preview-testing']),
} as const;

export interface OrderedMergeSourceSpec {
  kind: 'clinic_attempt' | 'clinic_scope' | 'paper' | 'file';
  value: string;
}

/**
 * Extracts merge source specifications from raw subcommand argv in exact caller order,
 * preserving relative ordering across mixed `--source`, `--clinic`, `--scope`, `--paper-no`, and `--input` flags.
 */
export function extractOrderedMergeSources(argv: readonly string[]): OrderedMergeSourceSpec[] {
  const specs: OrderedMergeSourceSpec[] = [];
  const pushPrefixed = (raw: string) => {
    const idx = raw.indexOf(':');
    if (idx <= 0) {
      refuse(
        'invalid_input',
        'invalid_arguments',
        ['--source'],
        'Use --source clinic:<attemptId> | scope:<testingNo> | paper:<paperNo> | file:<path>.',
      );
    }
    const prefix = raw.slice(0, idx).trim();
    const val = raw.slice(idx + 1).trim();
    if (!val) {
      refuse('invalid_input', 'invalid_arguments', ['--source'], 'Empty value in --source.');
    }
    if (prefix === 'clinic' || prefix === 'attempt') {
      specs.push({ kind: 'clinic_attempt', value: val });
    } else if (prefix === 'scope' || prefix === 'testing') {
      specs.push({ kind: 'clinic_scope', value: val });
    } else if (prefix === 'paper') {
      specs.push({ kind: 'paper', value: val });
    } else if (prefix === 'file') {
      specs.push({ kind: 'file', value: val });
    } else {
      refuse(
        'invalid_input',
        'invalid_arguments',
        ['--source'],
        `Unknown --source prefix "${prefix}". Use clinic:, scope:, paper:, or file:.`,
      );
    }
  };
  const pushFlag = (name: string, val: string) => {
    if (name === 'source') {
      pushPrefixed(val);
      return;
    }
    if (name === 'input') {
      specs.push({ kind: 'file', value: val });
      return;
    }
    const parts = val
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const part of parts) {
      if (name === 'clinic') specs.push({ kind: 'clinic_attempt', value: part });
      else if (name === 'scope') specs.push({ kind: 'clinic_scope', value: part });
      else if (name === 'paper-no') specs.push({ kind: 'paper', value: part });
    }
  };

  const SOURCE_FLAGS = new Set(['source', 'clinic', 'scope', 'paper-no', 'input']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') break;
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    const name = eq > 2 ? arg.slice(2, eq) : arg.slice(2);
    if (!SOURCE_FLAGS.has(name)) continue;
    const val = eq > 2 ? arg.slice(eq + 1) : argv[++i];
    if (val === undefined || val.startsWith('--')) {
      refuse('invalid_input', 'missing_flag_value', [`--${name}`], `Flag --${name} requires a value.`);
    }
    pushFlag(name, val);
  }
  return specs;
}

/**
 * Reconstructs clean argv tokens for `edu-ops-pdf` after strict validation in `edu-ops`,
 * stripping `edu-ops`-only global flags (`--json`, `--format`, `--store-dir`, etc.).
 */
export function buildPdfForwardArgv(
  subcommand: Exclude<PdfSubcommand, 'merge'>,
  flags: Record<string, string | boolean | string[]>,
): string[] {
  const out: string[] = [subcommand];
  for (const key of PDF_ALLOWED_BOOLEANS) {
    if (flags[key] === true) out.push(`--${key}`);
  }
  for (const key of PDF_ALLOWED_VALUES) {
    const val = flags[key];
    if (typeof val === 'string') {
      out.push(`--${key}`, val);
    }
  }
  return out;
}

/**
 * The router's `pcDiagnostic` reduced to its known members, each a fixed word or a count (spec monthly-exam-and-pdf R10):
 * `detailCode`, `resultStatus` and each of at most 8 `pdfTypes` match `^[A-Za-z0-9_]{1,40}$` (else the word is the value's type),
 * `pdfListCount` and `bytes` are non-negative integers or null; any other member is dropped. Undefined without a `detailCode`.
 */
export function pcDiagnosticOf(v: unknown): Record<string, unknown> | undefined {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const d = v as Record<string, unknown>;
  const fixed = (x: unknown) =>
    typeof x === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(x) ? x : x === null ? 'null' : typeof x;
  const count = (x: unknown) =>
    x === null ? null : Number.isSafeInteger(x) && (x as number) >= 0 ? (x as number) : undefined;
  if (typeof d.detailCode !== 'string' || !/^[A-Za-z0-9_]{1,40}$/.test(d.detailCode)) return undefined;
  const out: Record<string, unknown> = { detailCode: d.detailCode };
  if ('resultStatus' in d) out.resultStatus = fixed(d.resultStatus);
  if ('pdfListCount' in d && count(d.pdfListCount) !== undefined) out.pdfListCount = count(d.pdfListCount);
  if (Array.isArray(d.pdfTypes)) out.pdfTypes = d.pdfTypes.slice(0, 8).map(fixed);
  if ('bytes' in d && count(d.bytes) !== undefined) out.bytes = count(d.bytes);
  return out;
}

function throwFromPdfCliFailure(
  sub: string,
  resOutput: Record<string, unknown>,
): never {
  const reasonCode =
    typeof resOutput.reasonCode === 'string' && resOutput.reasonCode.length > 0
      ? resOutput.reasonCode
      : 'pc_executor_failed';

  let causeClass: CauseClass = 'system_error';
  let exitCode: typeof EXIT_REFUSED | typeof EXIT_UNAVAILABLE = EXIT_UNAVAILABLE;
  if (PDF_INVALID_INPUT_CODES.has(reasonCode)) {
    causeClass = 'invalid_input';
    exitCode = EXIT_REFUSED;
  } else if (PDF_PERMISSION_CODES.has(reasonCode)) {
    causeClass = 'permission_block';
    exitCode = EXIT_REFUSED;
  } else if (PDF_PARSER_DRIFT_CODES.has(reasonCode)) {
    causeClass = 'parser_drift';
    exitCode = EXIT_UNAVAILABLE;
  }

  const nextAction =
    reasonCode === 'pc_busy'
      ? 'Local Windows PC is busy; retry without --no-fallback-on-busy or pass --target gcp.'
      : reasonCode === 'pc_unreachable'
        ? 'Target Windows PDF executor unreachable; check Tailscale or retry with --target auto|gcp after "edu-ops pdf status --check-gcp".'
        : reasonCode === 'pc_host_key_mismatch'
          ? 'SSH host key mismatch detected; verify known_hosts pinning before retrying.'
          : reasonCode === 'formative_source_incomplete'
            ? 'The formative input lacks parts StudyQReport draws (FaView answers none for them); the PC was not used. Read it with "edu-ops report official --view FaView" instead.'
            : reasonCode === 'output_exists'
              ? 'Refused to overwrite existing PDF file; pass a new --output path.'
              : `PDF router failed (${reasonCode}); inspect "edu-ops pdf status" before retrying.`;

  const word = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9_./:-]{1,120}$/.test(v) ? v : undefined);
  const detail: ConstructorParameters<typeof EduOpsError>[5] = {
    ...(word(resOutput.executor) ? { executor: word(resOutput.executor) } : {}),
    ...(word(resOutput.pcCleanup) ? { pcCleanup: word(resOutput.pcCleanup) } : {}),
    ...(pcDiagnosticOf(resOutput.pcDiagnostic) ? { pcDiagnostic: pcDiagnosticOf(resOutput.pcDiagnostic) } : {}),
    ...(word(resOutput.evidenceLocator) ? { evidenceLocator: word(resOutput.evidenceLocator) } : {}),
  };
  throw new EduOpsError(exitCode, causeClass, reasonCode, [`pdf ${sub}`], nextAction, detail);
}

/**
 * Delegates `edu-ops pdf status|report|paper|vm-start|vm-stop` directly to the
 * 2-tier exact vendor `.exe` router (`modules/academy-workbench/tools/edu-ops-pdf/`).
 */
export async function runPdfSubcommand(
  subcommand: string | undefined,
  flags: Record<string, string | boolean | string[]>,
  deps: PdfCliDeps = {},
): Promise<Record<string, unknown>> {
  if (!subcommand || subcommand === 'merge' || !PDF_SUBCOMMANDS.has(subcommand as PdfSubcommand)) {
    refuse(
      'invalid_input',
      'unknown_subcommand',
      ['pdf'],
      'Use "edu-ops pdf status|report|paper|merge|vm-start|vm-stop".',
    );
  }
  const sub = subcommand as Exclude<PdfSubcommand, 'merge'>;
  const forwardArgv = buildPdfForwardArgv(sub, flags);
  const res = await runPdfRouterCli(forwardArgv, deps);

  if (res.exitCode === 0) {
    return redactSensitive(res.output);
  }
  throwFromPdfCliFailure(sub, res.output);
}

function parseBinaryOpt(raw: unknown, flagName: string): 0 | 1 | undefined {
  if (raw === undefined) return undefined;
  if (raw === '1' || raw === 'true' || raw === true) return 1;
  if (raw === '0' || raw === 'false' || raw === false) return 0;
  refuse('invalid_input', 'invalid_arguments', [`--${flagName}`], `Flag --${flagName} must be 0 or 1.`);
}

function parseIntOpt(raw: unknown, flagName: string, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) {
    refuse('invalid_input', 'invalid_arguments', [`--${flagName}`], `Flag --${flagName} must be an integer ${min}..${max}.`);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    refuse('invalid_input', 'invalid_arguments', [`--${flagName}`], `Flag --${flagName} must be an integer ${min}..${max}.`);
  }
  return n;
}

function writeNewJsonFile(filePath: string, value: unknown): void {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      refuse('invalid_input', 'output_exists', [filePath], 'Refused to overwrite existing JSON file; pass a new --out-json path.');
    }
    refuse('invalid_input', 'output_path_invalid', [filePath], 'Cannot create --out-json file.');
  }
  try {
    const body = Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8');
    let offset = 0;
    while (offset < body.length) {
      const n = writeSync(fd, body, offset, body.length - offset);
      if (n <= 0) break;
      offset += n;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export interface PdfMergeRuntimeDeps {
  pdfDeps?: PdfCliDeps;
  env?: NodeJS.ProcessEnv;
  getCache?: () => AcademyReadCache;
  /** Optional read-only paper fetcher for `--paper-no` cache misses (must release LMS lock before returning). */
  fetchPaper?: (paperNo: string) => Promise<Record<string, unknown>>;
  /** Labels of one book-linked paper (`edu-ops paper labels`), cached per paper. */
  fetchPaperLabels?: (paperNo: string, book?: string) => Promise<PaperLabelsResult>;
  /** Directory of the rendered-PDF cache (default `DEFAULT_RENDER_CACHE_DIR`; tests pass a temp dir). */
  renderCacheDir?: string;
  cacheOnly?: boolean;
  fresh?: boolean;
  allowHostPrincipalDefault?: boolean;
}

/**
 * Runs `edu-ops pdf merge`:
 * 1. Resolves ordered clinic reprint / existing paper / local JSON sources (0 LMS writes; any LMS paper read finishes before PC render).
 * 2. Stamps per-item section labels across ALL books using native `exam_part` + `add_part` (with `pat_name` fallback on `des` items).
 * 3. Computes count preview (including `multiply` x1 pattern-count rule) and optional `--preview-testing` pre-creation preview.
 * 4. Emits preview JSON (`--dry-run` / `--out-json`) or renders student and/or answer/explanation PDFs via the 2-tier router.
 */
export async function runPdfMerge(
  orderedSpecs: readonly OrderedMergeSourceSpec[],
  flags: Record<string, string | boolean | string[]>,
  deps: PdfMergeRuntimeDeps = {},
): Promise<Record<string, unknown>> {
  const str = (...names: string[]): string | undefined => {
    for (const name of names) {
      const v = flags[name];
      if (typeof v === 'string' && v.length > 0) return v;
    }
    return undefined;
  };
  const env = deps.env ?? process.env;
  const reprintRoot = str('reprint-dir') ?? DEFAULT_CLINIC_REPRINT_ROOT;
  const studentKeyFilter = str('student-key');
  const dryRun = flags['dry-run'] === true || flags.preview === true;
  const outputPath = str('output', 'output-path');
  const answerOutputPath = str('answer-output');
  const outJsonPath = str('out-json', 'out');

  const rawVariant = str('variant');
  let variant: MergeVersion;
  if (rawVariant !== undefined) {
    if (!(MERGE_VERSIONS as readonly string[]).includes(rawVariant)) {
      refuse('invalid_input', 'invalid_arguments', ['--variant'], `Use --variant ${MERGE_VERSIONS.join('|')}.`);
    }
    variant = rawVariant as MergeVersion;
  } else if (answerOutputPath && outputPath) {
    variant = 'both';
  } else if (answerOutputPath && !outputPath) {
    variant = 'answer';
  } else {
    variant = 'student';
  }

  const rawStamp = str('section-stamp') ?? 'auto';
  if (!(SECTION_STAMP_MODES as readonly string[]).includes(rawStamp)) {
    refuse(
      'invalid_input',
      'invalid_arguments',
      ['--section-stamp'],
      `Use --section-stamp ${SECTION_STAMP_MODES.join('|')}.`,
    );
  }
  const sectionStamp = rawStamp as SectionStampMode;

  const dispose = str('dispose', 'exam-dispose-type') as ExamDisposeType | undefined;
  const answerDispose = str('answer-dispose') as ExamDisposeType | undefined;
  const spacer = parseIntOpt(str('spacer', 'exam-spacer'), 'spacer', 0, 20);
  const answerSpacer = parseIntOpt(str('answer-spacer'), 'answer-spacer', 0, 20);
  const addAnswer = parseBinaryOpt(flags['add-answer'], 'add-answer');
  const addExplain = parseBinaryOpt(flags['add-explain'], 'add-explain');
  const addPat = parseBinaryOpt(flags['add-pat'], 'add-pat');
  const addCode = parseBinaryOpt(flags['add-code'], 'add-code');
  const addDifficulty = parseBinaryOpt(flags['add-difficulty'], 'add-difficulty');
  const addPart = parseBinaryOpt(flags['add-part'], 'add-part');
  const createAnswer = parseBinaryOpt(flags['create-answer'], 'create-answer');
  const multiply = parseIntOpt(str('multiply'), 'multiply', 1, 20) ?? 1;

  // Optional standalone or accompanying pre-creation clinic count preview from cached attempt items.
  const previewTestings = Array.isArray(flags['preview-testing'])
    ? (flags['preview-testing'] as string[]).flatMap((s) => s.split(',').map((x) => x.trim()).filter(Boolean))
    : [];
  const clinicCountPreviews: AttemptClinicCountPreview[] = [];
  if (previewTestings.length > 0) {
    if (!deps.getCache) {
      // As root no academy_read store is opened (R12); the attempt items live in the uid 10000 worker's store.
      refuse(
        'system_error',
        'cache_unavailable',
        ['preview-testing'],
        'Local cache is unavailable for --preview-testing (as root pdf merge opens no store; read the attempt with "edu-ops paper <paperNo> --testing-no <n>").',
      );
    }
    const cache = deps.getCache();
    for (const tno of previewTestings) {
      if (!/^[1-9][0-9]{0,15}$/.test(tno)) {
        refuse('invalid_input', 'testing_no_invalid', ['--preview-testing'], 'testingNo must be positive decimal digits.');
      }
      const rows = cache.queryAttemptItems({ studentId: studentKeyFilter ?? '', testingNo: tno });
      if (rows.length === 0) {
        refuse(
          'no_data',
          'cache_miss',
          ['object_attempt_item', tno],
          `Attempt ${tno} is not hydrated in local cache; run "edu-ops paper <paperNo> --testing-no ${tno}" or "edu-ops assessments <student> --testing-no ${tno}" first.`,
        );
      }
      clinicCountPreviews.push(
        previewClinicCountFromAttempt(
          tno,
          rows.map((r) => ({ result: r.result, patNo: r.pat_no, patName: r.pat_name })),
          multiply,
        ),
      );
    }
    if (orderedSpecs.length === 0) {
      return {
        status: 'preview',
        clinicCountPreviews,
      };
    }
  }

  if (orderedSpecs.length === 0) {
    refuse(
      'invalid_input',
      'paper_merge_sources_required',
      ['pdf merge'],
      'Pass one or more sources via --clinic <attemptId>, --scope <testingNo>, --paper-no <n>, --input <file>, or --source <spec>.',
    );
  }

  // Lazy cache helper ONLY invoked when `--paper-no` or attempt stats enrichment is needed.
  let cachedInstance: AcademyReadCache | null = null;
  const tryOpenCache = (): AcademyReadCache | null => {
    if (!deps.getCache) return null;
    if (cachedInstance) return cachedInstance;
    try {
      cachedInstance = deps.getCache();
      return cachedInstance;
    } catch {
      return null;
    }
  };

  const lookupSourceAttemptStats = (
    studentKey: string | undefined,
    testingNo: string | undefined,
  ): { wrongItemCount: number; distinctWrongPatCount: number } | undefined => {
    if (!testingNo || !/^[1-9][0-9]{0,15}$/.test(testingNo)) return undefined;
    const cache = tryOpenCache();
    if (!cache) return undefined;
    try {
      const rows = cache.queryAttemptItems({ studentId: studentKey ?? '', testingNo });
      if (rows.length === 0) return undefined;
      const p = previewClinicCountFromAttempt(
        testingNo,
        rows.map((r) => ({ result: r.result, patNo: r.pat_no, patName: r.pat_name })),
        1,
      );
      return {
        wrongItemCount: p.wrongItemCount,
        distinctWrongPatCount: p.distinctWrongPatCount,
      };
    } catch {
      return undefined;
    }
  };

  let principalFromInput: { schoolKey?: string; teacherKey?: string } = {};
  const resolvedSources: MergeSourceInput[] = [];

  for (const spec of orderedSpecs) {
    if (spec.kind === 'clinic_attempt') {
      const entry = loadClinicReprintReadOnly(reprintRoot, spec.value);
      const sourceTestingNo = entry.scopeKey.startsWith('clinic:') ? entry.scopeKey.slice(7) : undefined;
      resolvedSources.push({
        kind: 'clinic_attempt',
        ref: `clinic:${entry.attemptId}`,
        sourceTestingNo,
        studentKey: entry.studentKey,
        printItems: entry.printList,
        sourceAttemptStats: lookupSourceAttemptStats(entry.studentKey, sourceTestingNo),
      });
      continue;
    }

    if (spec.kind === 'clinic_scope') {
      const entry = findClinicReprintByScopeReadOnly(reprintRoot, {
        testingNo: spec.value,
        studentKey: studentKeyFilter,
      });
      resolvedSources.push({
        kind: 'clinic_scope',
        ref: `scope:${spec.value}`,
        sourceTestingNo: spec.value,
        studentKey: entry.studentKey,
        printItems: entry.printList,
        sourceAttemptStats: lookupSourceAttemptStats(entry.studentKey, spec.value),
      });
      continue;
    }

    if (spec.kind === 'file') {
      let rawText: string;
      try {
        rawText = readFileSync(spec.value, 'utf8');
      } catch {
        refuse('invalid_input', 'input_file_unreadable', [spec.value], `Cannot read input file: ${spec.value}`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        refuse('invalid_input', 'paper_merge_source_invalid', [spec.value], `Invalid JSON in ${spec.value}`);
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        refuse('invalid_input', 'paper_merge_source_invalid', [spec.value], `Expected JSON object in ${spec.value}`);
      }
      const obj = parsed as Record<string, unknown>;
      if (obj.principal && typeof obj.principal === 'object' && !Array.isArray(obj.principal)) {
        const p = obj.principal as Record<string, unknown>;
        if (!principalFromInput.schoolKey && typeof p.schoolKey === 'string') principalFromInput.schoolKey = p.schoolKey;
        if (!principalFromInput.teacherKey && typeof p.teacherKey === 'string') principalFromInput.teacherKey = p.teacherKey;
      }
      const extracted = extractPrintItemsFromPayload(obj);
      resolvedSources.push({
        kind: 'file',
        ref: `file:${spec.value}`,
        sourceTestingNo: extracted.sourceTestingNo,
        paperNo: extracted.paperNo,
        studentKey: extracted.studentKey,
        printItems: extracted.items,
        testingName: extracted.testingName,
        sourceAttemptStats: lookupSourceAttemptStats(extracted.studentKey, extracted.sourceTestingNo),
      });
      continue;
    }

    // spec.kind === 'paper'
    const paperNo = spec.value;
    if (!/^[1-9][0-9]{0,8}$/.test(paperNo)) {
      refuse('invalid_input', 'paper_no_invalid', ['--paper-no'], `Invalid paperNo: ${paperNo}`);
    }
    let paperRec: Record<string, unknown> | null = null;
    if (!deps.fresh) {
      const cache = tryOpenCache();
      if (cache) {
        for (const key of [
          `paper:${paperNo}:student_paper`,
          `paper:${paperNo}:teacher_paper`,
          `paper:${paperNo}:2`,
          `paper:${paperNo}:2:`,
        ]) {
          const hit = cache.getEnvelope<Record<string, unknown>>(key);
          if (hit) {
            paperRec = hit.payload;
            break;
          }
        }
      }
    }
    if (!paperRec) {
      // With no local store (root), `--cache-only` is passed on to the worker's own Tier 0 read instead.
      if (deps.cacheOnly && deps.getCache) {
        refuse('no_data', 'cache_miss', ['paper', paperNo], `Paper ${paperNo} is not in local Tier 0 cache.`);
      }
      if (!deps.fetchPaper) {
        refuse(
          'system_error',
          'paper_source_unavailable',
          ['paper', paperNo],
          `Paper ${paperNo} is not cached and no read-only paper fetcher is configured.`,
        );
      }
      paperRec = await deps.fetchPaper(paperNo);
    }
    const extracted = extractPrintItemsFromPaperRecord(paperRec);
    resolvedSources.push({
      kind: 'paper',
      ref: `paper:${paperNo}`,
      paperNo,
      printItems: extracted.items,
      testingName: extracted.testingName,
    });
  }

  // Resolve principal (explicit flags > input JSON > env > host owner-identity.json when allowed).
  const loadedPrincipal =
    deps.allowHostPrincipalDefault === false
      ? (env.EDU_OPS_COLLEGE_KEY && env.EDU_OPS_TEACHER_KEY
          ? { collegeKey: env.EDU_OPS_COLLEGE_KEY.trim(), teacherKey: env.EDU_OPS_TEACHER_KEY.trim() }
          : null)
      : loadPrincipalFromEnv(env);
  const schoolKey =
    str('school-key') ??
    principalFromInput.schoolKey ??
    loadedPrincipal?.collegeKey ??
    (dryRun || (outJsonPath && !outputPath && !answerOutputPath) ? '1' : undefined);
  const teacherKey =
    str('teacher-key') ??
    principalFromInput.teacherKey ??
    loadedPrincipal?.teacherKey ??
    (dryRun || (outJsonPath && !outputPath && !answerOutputPath) ? '1' : undefined);
  if (!schoolKey || !teacherKey) {
    refuse(
      'invalid_input',
      'invalid_arguments',
      ['school-key', 'teacher-key'],
      'Pass --school-key and --teacher-key (or configure EDU_OPS_COLLEGE_KEY / EDU_OPS_TEACHER_KEY).',
    );
  }

  let bookLabels: Parameters<typeof mergePrintSources>[1]['bookLabels'];
  if (flags['book-labels'] === true) {
    const only = resolvedSources.length === 1 ? resolvedSources[0]! : undefined;
    if (!only || !only.paperNo) {
      refuse(
        'invalid_input',
        'book_labels_single_paper',
        ['--book-labels'],
        '--book-labels labels one LMS paper: pass exactly one --paper-no <n> (or one paper JSON that carries its paperNo).',
      );
    }
    if (!deps.fetchPaperLabels) {
      refuse('system_error', 'paper_source_unavailable', ['paper', 'labels'], 'The labels cannot be read: no read-only labels reader is configured.');
    }
    // One read-only call (inside the uid 10000 worker as root): cached plan, else the cached section papers of the unit.
    const labels = await deps.fetchPaperLabels(only.paperNo, str('book'));
    bookLabels = {
      book: labels.book,
      title: labels.title,
      subTitle: labels.subTitle,
      badgeByPat: labels.badgeByPat,
      unbadgedItems: labels.unbadgedItems,
      warnings: labels.warnings,
    };
  }

  const bundle = mergePrintSources(resolvedSources, {
    ...(bookLabels ? { bookLabels } : {}),
    schoolKey,
    examDisposeType: dispose,
    examSpacer: spacer,
    answerDisposeType: answerDispose ?? (variant === 'answer' ? dispose : undefined),
    answerSpacer,
    addAnswer,
    addExplain,
    addPat,
    addCode,
    addDifficulty,
    addPart,
    createAnswer,
    sectionStamp,
    title: str('title'),
    subTitle: str('sub-title'),
    answerTitle: str('answer-title'),
    studentName: str('student-name'),
    allowPaperSources: flags['allow-paper-sources'] === true,
  });

  const principal = { schoolKey, teacherKey };
  if (outJsonPath) {
    const jsonOut =
      variant === 'student'
        ? { item: bundle.studentItem, principal, preview: bundle.preview }
        : variant === 'answer'
          ? { item: bundle.answerItem, principal, preview: bundle.preview }
          : {
              student: { item: bundle.studentItem, principal },
              answer: { item: bundle.answerItem, principal },
              preview: bundle.preview,
            };
    writeNewJsonFile(outJsonPath, jsonOut);
  }

  const shouldRender = !dryRun && Boolean(outputPath || answerOutputPath);
  if (!shouldRender) {
    return redactSensitive({
      status: 'preview',
      variant,
      preview: bundle.preview,
      ...(clinicCountPreviews.length > 0 ? { clinicCountPreviews } : {}),
      ...(outJsonPath ? { outJsonPath } : {}),
      studentItem: bundle.studentItem,
      answerItem: bundle.answerItem,
    });
  }

  const jobs: Array<{ role: 'student' | 'answer'; item: Record<string, unknown>; outputPath: string }> = [];
  if (variant === 'student') {
    if (!outputPath) {
      refuse('invalid_input', 'output_path_invalid', ['--output'], 'Pass --output <pdf> for student PDF rendering.');
    }
    jobs.push({ role: 'student', item: bundle.studentItem, outputPath });
  } else if (variant === 'answer') {
    const ansPath = answerOutputPath ?? outputPath;
    if (!ansPath) {
      refuse('invalid_input', 'output_path_invalid', ['--answer-output'], 'Pass --output or --answer-output <pdf>.');
    }
    jobs.push({ role: 'answer', item: bundle.answerItem, outputPath: ansPath });
  } else {
    if (!outputPath) {
      refuse('invalid_input', 'output_path_invalid', ['--output'], 'Pass --output <student.pdf> when --variant both.');
    }
    const ansPath = answerOutputPath ?? outputPath.replace(/\.pdf$/, '-answer.pdf');
    if (ansPath === outputPath) {
      refuse('invalid_input', 'output_path_invalid', ['--answer-output'], 'Student and answer output paths must differ.');
    }
    jobs.push({ role: 'student', item: bundle.studentItem, outputPath });
    jobs.push({ role: 'answer', item: bundle.answerItem, outputPath: ansPath });
  }

  // Fail closed on any existing or invalid destination path BEFORE starting any PC render.
  try {
    for (const job of jobs) {
      assertValidNewOutputPath(job.outputPath);
      if (job.item.create_answer === 1 || job.item.create_answer === '1') {
        assertValidNewOutputPath(subOutputPath(job.outputPath, 1));
      }
    }
  } catch (err) {
    const code = err instanceof Error && 'reasonCode' in err ? String((err as { reasonCode: unknown }).reasonCode) : 'output_path_invalid';
    refuse('invalid_input', code, ['output'], code === 'output_exists' ? 'Refused to overwrite existing PDF file.' : 'Invalid PDF output path.');
  }

  // Forward only router/endpoint flags to edu-ops-pdf, injecting each merged JSON via readStdin.
  const routerFlags: Record<string, string | boolean | string[]> = {};
  for (const key of [
    'target',
    'backend',
    'no-fallback-on-busy',
    'pc-target',
    'pc-identity',
    'pc-known-hosts',
    'pc-exe-dir',
    'pc-probe-timeout',
    'gcp-project',
    'project',
    'gcp-zone',
    'zone',
    'gcp-instance',
    'instance',
    'gcp-target',
    'gcp-identity',
    'gcp-known-hosts',
    'gcp-exe-dir',
    'idle-minutes',
  ]) {
    if (flags[key] !== undefined) routerFlags[key] = flags[key]!;
  }

  let studentResult: Record<string, unknown> | undefined;
  let answerResult: Record<string, unknown> | undefined;
  const allPdfs: Record<string, unknown>[] = [];

  // A later job's refusal removes the PDFs an earlier job of this call committed (--variant both is all or nothing).
  const removeCommitted = (): void => {
    for (const entry of allPdfs) {
      const p = entry.outputPath;
      if (typeof p !== 'string' || p.length === 0) continue;
      try {
        unlinkSync(p);
      } catch {
        // already gone
      }
    }
  };

  // A rendered student paper of an LMS paper carries no student: reuse it (render-cache.ts). Clinics, student names and
  // --no-render-cache never use it.
  const renderEpoch = (env.EDU_OPS_PDF_RENDER_EPOCH ?? '1').trim() || '1';
  const renderCacheDir = deps.renderCacheDir ?? env.EDU_OPS_PDF_RENDER_CACHE_DIR ?? DEFAULT_RENDER_CACHE_DIR;
  const renderCacheOn = flags['no-render-cache'] !== true && resolvedSources.length > 0 && resolvedSources.every((src) => src.kind === 'paper');

  for (const job of jobs) {
    const cacheable =
      renderCacheOn && isStudentFreeItem(job.item) && job.item.create_answer !== 1 && job.item.create_answer !== '1';
    const cacheKey = cacheable ? renderCacheKey(job.item, renderEpoch) : null;
    if (cacheKey) {
      let entry: ReturnType<typeof lookupRenderCache> = null;
      try {
        entry = lookupRenderCache(renderCacheDir, cacheKey);
      } catch {
        entry = null;
      }
      if (entry) {
        try {
          copyFromRenderCache(entry, job.outputPath);
          const hit = {
            status: 'rendered',
            executor: 'render_cache',
            renderCache: { status: 'hit', key: cacheKey },
            outputPath: job.outputPath,
            sha256: entry.meta.sha256,
            bytes: entry.meta.bytes,
            pages: entry.meta.pages,
            paperType: entry.meta.paperType,
            producer: entry.meta.producer,
          };
          if (job.role === 'student') studentResult = hit;
          else answerResult = hit;
          allPdfs.push({ role: job.role, ...hit });
          continue;
        } catch {
          // a copy that failed (e.g. the path appeared meanwhile) falls through to a normal render, which refuses a taken path itself
        }
      }
    }
    const payloadText = JSON.stringify({ item: job.item, principal, fromExamList: false });
    const forward = buildPdfForwardArgv('paper', {
      ...routerFlags,
      output: job.outputPath,
      'school-key': schoolKey,
      'teacher-key': teacherKey,
    });
    let res: Awaited<ReturnType<typeof runPdfRouterCli>>;
    try {
      res = await runPdfRouterCli(forward, {
        ...(deps.env !== undefined ? { env: deps.env } : {}),
        ...deps.pdfDeps,
        readStdin: () => payloadText,
      });
    } catch (err) {
      removeCommitted();
      throw err;
    }
    if (res.exitCode !== 0) {
      removeCommitted();
      throwFromPdfCliFailure('merge', res.output);
    }
    const clean = redactSensitive(res.output);
    if (cacheKey) {
      const rendered = (Array.isArray(clean.pdfs) && clean.pdfs.length === 1 ? (clean.pdfs[0] as Record<string, unknown>) : clean) as Record<string, unknown>;
      let status: 'stored' | 'not_stored' = 'not_stored';
      if (typeof rendered.outputPath === 'string' && typeof rendered.sha256 === 'string' && typeof rendered.bytes === 'number') {
        try {
          storeRenderCache(renderCacheDir, cacheKey, { path: rendered.outputPath, sha256: rendered.sha256, bytes: rendered.bytes, pages: rendered.pages, paperType: rendered.paperType, producer: rendered.producer }, renderEpoch);
          status = 'stored';
        } catch {
          // a cache that cannot be written never fails a render that succeeded
        }
      }
      (clean as Record<string, unknown>).renderCache = { status, key: cacheKey };
    }
    if (job.role === 'student') studentResult = clean;
    else answerResult = clean;

    if (Array.isArray(clean.pdfs) && clean.pdfs.length > 0) {
      for (const entry of clean.pdfs as Record<string, unknown>[]) {
        allPdfs.push({ role: job.role, ...entry });
      }
    } else {
      allPdfs.push({
        role: job.role,
        outputPath: clean.outputPath,
        sha256: clean.sha256,
        bytes: clean.bytes,
        pages: clean.pages,
        paperType: clean.paperType,
        producer: clean.producer,
      });
    }
  }

  return redactSensitive({
    status: 'rendered',
    variant,
    preview: bundle.preview,
    ...(clinicCountPreviews.length > 0 ? { clinicCountPreviews } : {}),
    ...(outJsonPath ? { outJsonPath } : {}),
    pdfs: allPdfs,
    ...(studentResult ? { student: studentResult } : {}),
    ...(answerResult ? { answer: answerResult } : {}),
  });
}
