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
          : reasonCode === 'output_exists'
            ? 'Refused to overwrite existing PDF file; pass a new --output path.'
            : `PDF router failed (${reasonCode}); inspect "edu-ops pdf status" before retrying.`;

  throw new EduOpsError(exitCode, causeClass, reasonCode, [`pdf ${sub}`], nextAction);
}
