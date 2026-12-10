import {
  runCli as runPdfRouterCli,
  type CliDeps as PdfCliDeps,
} from '../../edu-ops-pdf/src/index.ts';
import {
  EXIT_REFUSED,
  EXIT_UNAVAILABLE,
  EduOpsError,
  redactSensitive,
  refuse,
  type CauseClass,
} from './types.ts';

export type { PdfCliDeps };

export const PDF_SUBCOMMANDS = new Set(['status', 'report', 'paper', 'vm-start', 'vm-stop'] as const);
export type PdfSubcommand = 'status' | 'report' | 'paper' | 'vm-start' | 'vm-stop';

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

/**
 * Reconstructs clean argv tokens for `edu-ops-pdf` after strict validation in `edu-ops`,
 * stripping `edu-ops`-only global flags (`--json`, `--format`, `--store-dir`, etc.).
 */
export function buildPdfForwardArgv(
  subcommand: PdfSubcommand,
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
 * Delegates `edu-ops pdf status|report|paper|vm-start|vm-stop` directly to the
 * 2-tier exact vendor `.exe` router (`modules/academy-workbench/tools/edu-ops-pdf/`).
 * When `deps.env` is omitted, `edu-ops-pdf` automatically loads unset `EDU_OPS_PDF_*`
 * defaults from `/etc/agent-platform/edu-ops-pdf.env` (explicit env/CLI flags win).
 */
/**
 * The router's `pcDiagnostic` reduced to its known members, each a fixed word or a count (spec monthly-exam-and-pdf R10):
 * `detailCode`, `resultStatus` and each of at most 8 `pdfTypes` match `^[A-Za-z0-9_]{1,40}$` (else the word is the value's type),
 * `pdfListCount` and `bytes` are non-negative integers or null; any other member is dropped. Undefined without a `detailCode`.
 */
export function pcDiagnosticOf(v: unknown): Record<string, unknown> | undefined {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const d = v as Record<string, unknown>;
  const fixed = (x: unknown) => (typeof x === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(x) ? x : x === null ? 'null' : typeof x);
  const count = (x: unknown) => (x === null ? null : Number.isSafeInteger(x) && (x as number) >= 0 ? (x as number) : undefined);
  if (typeof d.detailCode !== 'string' || !/^[A-Za-z0-9_]{1,40}$/.test(d.detailCode)) return undefined;
  const out: Record<string, unknown> = { detailCode: d.detailCode };
  if ('resultStatus' in d) out.resultStatus = fixed(d.resultStatus);
  if ('pdfListCount' in d && count(d.pdfListCount) !== undefined) out.pdfListCount = count(d.pdfListCount);
  if (Array.isArray(d.pdfTypes)) out.pdfTypes = d.pdfTypes.slice(0, 8).map(fixed);
  if ('bytes' in d && count(d.bytes) !== undefined) out.bytes = count(d.bytes);
  return out;
}

export async function runPdfSubcommand(
  subcommand: string | undefined,
  flags: Record<string, string | boolean | string[]>,
  deps: PdfCliDeps = {},
): Promise<Record<string, unknown>> {
  if (!subcommand || !PDF_SUBCOMMANDS.has(subcommand as PdfSubcommand)) {
    refuse(
      'invalid_input',
      'unknown_subcommand',
      ['pdf'],
      'Use "edu-ops pdf status|report|paper|vm-start|vm-stop".',
    );
  }
  const sub = subcommand as PdfSubcommand;
  const forwardArgv = buildPdfForwardArgv(sub, flags);
  const res = await runPdfRouterCli(forwardArgv, deps);

  if (res.exitCode === 0) {
    return redactSensitive(res.output);
  }

  const reasonCode =
    typeof res.output.reasonCode === 'string' && res.output.reasonCode.length > 0
      ? res.output.reasonCode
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

  // The router's structural detail goes through unchanged (fixed words and counts only), like academy-mcp's pcDiagnostic and
  // failure.evidenceLocator; anything else in its answer is dropped.
  const o = res.output;
  const word = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9_./:-]{1,120}$/.test(v) ? v : undefined);
  const detail: ConstructorParameters<typeof EduOpsError>[5] = {
    ...(word(o.executor) ? { executor: word(o.executor) } : {}),
    ...(word(o.pcCleanup) ? { pcCleanup: word(o.pcCleanup) } : {}),
    ...(pcDiagnosticOf(o.pcDiagnostic) ? { pcDiagnostic: pcDiagnosticOf(o.pcDiagnostic) } : {}),
    ...(word(o.evidenceLocator) ? { evidenceLocator: word(o.evidenceLocator) } : {}),
  };
  throw new EduOpsError(exitCode, causeClass, reasonCode, [`pdf ${sub}`], nextAction, detail);
}
