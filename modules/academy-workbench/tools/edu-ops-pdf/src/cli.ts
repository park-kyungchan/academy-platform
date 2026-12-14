#!/usr/bin/env bun
import { existsSync, readFileSync } from 'node:fs';
import {
  DEFAULT_GCP_INSTANCE,
  DEFAULT_GCP_PROJECT,
  DEFAULT_GCP_ZONE,
  DEFAULT_IDLE_SHUTDOWN_MINUTES,
  type GcpVmController,
} from './gcp-vm.ts';
import {
  EXAM_DISPOSE_TYPES,
  PC_REPORT_TYPES,
  PdfRouterError,
  applyPrintOptionOverrides,
  type ExamDisposeType,
  type PcReportType,
  type PrintOptionOverrides,
  type ReportInfoKeys,
} from './pdf-verify.ts';
import {
  createPdfRouter,
  type PdfRouter,
  type PdfRouterConfig,
  type PdfTarget,
} from './router.ts';
import {
  DEFAULT_EXE_DIR,
  DEFAULT_PC_PROBE_TIMEOUT_SEC,
  DEFAULT_PC_TARGET,
  type PdfEndpointConfig,
  type PdfTransport,
} from './transport.ts';

/**
 * Standalone CLI (`edu-ops-pdf status|report|paper|vm-start|vm-stop`)
 * outputting single-line JSON on stdout (ready to be wired into `edu-ops pdf`).
 */

export const DEFAULT_PDF_ENV_FILE = '/etc/agent-platform/edu-ops-pdf.env' as const;
export const DEFAULT_PC_IDENTITY_PATH = '/opt/data/academy-pc/id_ed25519' as const;
export const DEFAULT_PC_KNOWN_HOSTS_PATH = '/opt/data/academy-pc/known_hosts' as const;

export interface CliResult {
  exitCode: number;
  output: Record<string, unknown>;
}

export interface CliDeps {
  router?: PdfRouter;
  transport?: PdfTransport;
  gcpVm?: GcpVmController;
  env?: NodeJS.ProcessEnv;
  envFilePath?: string;
  fileExists?: (path: string) => boolean;
  readInputFile?: (path: string) => string;
  readStdin?: () => string;
}

/**
 * Parses non-secret `EDU_OPS_PDF_*` KEY=VALUE lines from an env file,
 * ignoring `#` comments, blank lines, and non-matching keys.
 */
export function parsePdfEnvFile(raw: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^EDU_OPS_PDF_[A-Z0-9_]+$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1);
    }
    if (val.length > 0) {
      parsed[key] = val;
    }
  }
  return parsed;
}

/**
 * Merges unset `EDU_OPS_PDF_*` defaults from `/etc/agent-platform/edu-ops-pdf.env` (when present)
 * without overriding explicit env vars. Preserves test isolation when `deps.env` is passed.
 */
export function resolvePdfEnv(deps: Pick<CliDeps, 'env' | 'envFilePath' | 'fileExists'> = {}): {
  env: NodeJS.ProcessEnv;
  allowDefaultHostKeyPaths: boolean;
  fileExists: (path: string) => boolean;
} {
  const customEnvPassed = deps.env !== undefined;
  const env: NodeJS.ProcessEnv = { ...(deps.env ?? process.env) };
  const fileExists = deps.fileExists ?? existsSync;
  const envFilePath =
    deps.envFilePath ??
    (customEnvPassed ? undefined : (env.EDU_OPS_PDF_ENV_FILE?.trim() || DEFAULT_PDF_ENV_FILE));

  if (envFilePath && fileExists(envFilePath)) {
    try {
      const defaults = parsePdfEnvFile(readFileSync(envFilePath, 'utf8'));
      for (const [key, val] of Object.entries(defaults)) {
        if (!env[key]) {
          env[key] = val;
        }
      }
    } catch {
      // Ignore unreadable default env file; explicit flags/env still work.
    }
  }

  const allowDefaultHostKeyPaths = !customEnvPassed || deps.fileExists !== undefined;
  return { env, allowDefaultHostKeyPaths, fileExists };
}

interface ParsedArgs {
  command: string;
  flags: Record<string, string | boolean>;
}

function parseArgv(argv: readonly string[]): ParsedArgs {
  const command = argv[0] ?? '';
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq > 2) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[name] = next;
      i++;
    } else {
      flags[name] = true;
    }
  }
  return { command, flags };
}

function strFlag(flags: Record<string, string | boolean>, ...names: string[]): string | undefined {
  for (const name of names) {
    const val = flags[name];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return undefined;
}

function boolFlag(flags: Record<string, string | boolean>, ...names: string[]): boolean {
  for (const name of names) {
    const val = flags[name];
    if (val === true || val === 'true' || val === '1') return true;
  }
  return false;
}

function parseTarget(raw: string | undefined): PdfTarget {
  if (!raw || raw === 'auto') return 'auto';
  if (raw === 'pc' || raw === 'gcp') return raw;
  throw new PdfRouterError('invalid_arguments');
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new PdfRouterError('invalid_arguments');
  return n;
}

function parseBinaryFlagValue(raw: string | boolean | undefined): 0 | 1 | undefined {
  if (raw === undefined) return undefined;
  if (raw === true || raw === '1' || raw === 'true') return 1;
  if (raw === false || raw === '0' || raw === 'false') return 0;
  throw new PdfRouterError('invalid_arguments');
}

function parsePrintOptionOverrides(flags: Record<string, string | boolean>): PrintOptionOverrides {
  const out: PrintOptionOverrides = {};
  const dispose = strFlag(flags, 'dispose', 'exam-dispose-type');
  if (dispose !== undefined) {
    if (!(EXAM_DISPOSE_TYPES as readonly string[]).includes(dispose)) {
      throw new PdfRouterError('invalid_arguments');
    }
    out.examDisposeType = dispose as ExamDisposeType;
  }
  const spacerRaw = strFlag(flags, 'spacer', 'exam-spacer');
  if (spacerRaw !== undefined) {
    if (!/^[0-9]+$/.test(spacerRaw)) throw new PdfRouterError('invalid_arguments');
    const n = Number(spacerRaw);
    if (!Number.isInteger(n) || n < 0 || n > 20) throw new PdfRouterError('invalid_arguments');
    out.examSpacer = n;
  }
  const addAnswer = parseBinaryFlagValue(flags['add-answer']);
  if (addAnswer !== undefined) out.addAnswer = addAnswer;
  const addExplain = parseBinaryFlagValue(flags['add-explain']);
  if (addExplain !== undefined) out.addExplain = addExplain;
  const addPat = parseBinaryFlagValue(flags['add-pat']);
  if (addPat !== undefined) out.addPat = addPat;
  const addCode = parseBinaryFlagValue(flags['add-code']);
  if (addCode !== undefined) out.addCode = addCode;
  const addDifficulty = parseBinaryFlagValue(flags['add-difficulty']);
  if (addDifficulty !== undefined) out.addDifficulty = addDifficulty;
  const addPart = parseBinaryFlagValue(flags['add-part']);
  if (addPart !== undefined) out.addPart = addPart;
  const createAnswer = parseBinaryFlagValue(flags['create-answer']);
  if (createAnswer !== undefined) out.createAnswer = createAnswer;
  return out;
}

function buildConfigFromFlagsAndEnv(
  flags: Record<string, string | boolean>,
  env: NodeJS.ProcessEnv,
  options: { allowDefaultHostKeyPaths?: boolean; fileExists?: (path: string) => boolean } = {},
): PdfRouterConfig {
  const checkExists = options.fileExists ?? existsSync;
  const defaultIdentity =
    options.allowDefaultHostKeyPaths && checkExists(DEFAULT_PC_IDENTITY_PATH)
      ? DEFAULT_PC_IDENTITY_PATH
      : undefined;
  const defaultKnownHosts =
    options.allowDefaultHostKeyPaths && checkExists(DEFAULT_PC_KNOWN_HOSTS_PATH)
      ? DEFAULT_PC_KNOWN_HOSTS_PATH
      : undefined;

  const pcTarget = strFlag(flags, 'pc-target') ?? env.EDU_OPS_PDF_PC_TARGET ?? DEFAULT_PC_TARGET;
  const pcIdentity =
    strFlag(flags, 'pc-identity') ?? env.EDU_OPS_PDF_PC_IDENTITY ?? defaultIdentity;
  const pcKnownHosts =
    strFlag(flags, 'pc-known-hosts') ?? env.EDU_OPS_PDF_PC_KNOWN_HOSTS ?? defaultKnownHosts;
  const pcExeDir = strFlag(flags, 'pc-exe-dir') ?? env.EDU_OPS_PDF_PC_EXE_DIR ?? DEFAULT_EXE_DIR;

  let pc: PdfEndpointConfig | undefined;
  if (pcTarget && pcIdentity && pcKnownHosts) {
    pc = {
      target: pcTarget,
      identityFile: pcIdentity,
      knownHostsFile: pcKnownHosts,
      exeDir: pcExeDir,
    };
  }

  const gcpProject =
    strFlag(flags, 'gcp-project', 'project') ?? env.EDU_OPS_PDF_GCP_PROJECT ?? DEFAULT_GCP_PROJECT;
  const gcpZone =
    strFlag(flags, 'gcp-zone', 'zone') ?? env.EDU_OPS_PDF_GCP_ZONE ?? DEFAULT_GCP_ZONE;
  const gcpInstance =
    strFlag(flags, 'gcp-instance', 'instance') ??
    env.EDU_OPS_PDF_GCP_INSTANCE ??
    DEFAULT_GCP_INSTANCE;
  const gcpTarget = strFlag(flags, 'gcp-target') ?? env.EDU_OPS_PDF_GCP_TARGET;
  const gcpIdentity = strFlag(flags, 'gcp-identity') ?? env.EDU_OPS_PDF_GCP_IDENTITY ?? pcIdentity;
  const gcpKnownHosts =
    strFlag(flags, 'gcp-known-hosts') ?? env.EDU_OPS_PDF_GCP_KNOWN_HOSTS ?? pcKnownHosts;
  const gcpExeDir = strFlag(flags, 'gcp-exe-dir') ?? env.EDU_OPS_PDF_GCP_EXE_DIR ?? DEFAULT_EXE_DIR;
  const idleMinutes = parsePositiveInt(
    strFlag(flags, 'idle-minutes') ?? env.EDU_OPS_PDF_GCP_IDLE_MINUTES,
    DEFAULT_IDLE_SHUTDOWN_MINUTES,
  );

  let gcp: PdfRouterConfig['gcp'];
  if (gcpTarget && gcpIdentity && gcpKnownHosts) {
    gcp = {
      endpoint: {
        target: gcpTarget,
        identityFile: gcpIdentity,
        knownHostsFile: gcpKnownHosts,
        exeDir: gcpExeDir,
      },
      vm: {
        project: gcpProject,
        zone: gcpZone,
        instance: gcpInstance,
      },
      idleShutdownMinutes: idleMinutes,
    };
  }

  return {
    pc,
    gcp,
    pcProbeTimeoutSec: parsePositiveInt(
      strFlag(flags, 'pc-probe-timeout') ?? env.EDU_OPS_PDF_PC_PROBE_TIMEOUT_SEC,
      DEFAULT_PC_PROBE_TIMEOUT_SEC,
    ),
    noFallbackOnBusy: boolFlag(flags, 'no-fallback-on-busy'),
  };
}

function readJsonPayload(
  flags: Record<string, string | boolean>,
  deps: CliDeps,
): Record<string, unknown> {
  const inputPath = strFlag(flags, 'input');
  let rawText: string;
  try {
    if (inputPath) {
      rawText = (deps.readInputFile ?? ((p: string) => readFileSync(p, 'utf8')))(inputPath);
    } else {
      rawText = (deps.readStdin ?? (() => readFileSync(0, 'utf8')))();
    }
  } catch {
    throw new PdfRouterError('invalid_arguments');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new PdfRouterError('invalid_arguments');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PdfRouterError('invalid_arguments');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Accepts the stdout of `edu-ops report book --json` as the input of `report`: its envelope
 * ({ok: true, command: 'report book', data: {raw}}) becomes the course_book input
 * {reportType: 'course_book', keys: {}, blockData: data.raw}. Any other payload is returned as is.
 */
export function unwrapEduOpsReportEnvelope(payload: Record<string, unknown>): Record<string, unknown> {
  if (payload.ok !== true || payload.command !== 'report book') return payload;
  const data = payload.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new PdfRouterError('invalid_arguments');
  const raw = (data as Record<string, unknown>).raw;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new PdfRouterError('invalid_arguments');
  return { reportType: 'course_book', keys: {}, blockData: raw };
}

export async function runCli(argv: readonly string[], deps: CliDeps = {}): Promise<CliResult> {
  try {
    const { command, flags } = parseArgv(argv);
    const resolved = resolvePdfEnv(deps);
    const router =
      deps.router ??
      createPdfRouter(
        buildConfigFromFlagsAndEnv(flags, resolved.env, {
          allowDefaultHostKeyPaths: resolved.allowDefaultHostKeyPaths,
          fileExists: resolved.fileExists,
        }),
        {
          transport: deps.transport,
          gcpVm: deps.gcpVm,
        },
      );

    if (command === 'status') {
      const checkGcp = boolFlag(flags, 'check-gcp') ? true : undefined;
      const result = await router.status({ checkGcp });
      return { exitCode: 0, output: result as unknown as Record<string, unknown> };
    }

    if (command === 'vm-start') {
      const result = await router.vmStart();
      return { exitCode: 0, output: result as unknown as Record<string, unknown> };
    }

    if (command === 'vm-stop') {
      const result = await router.vmStop();
      return { exitCode: 0, output: result as unknown as Record<string, unknown> };
    }

    if (command === 'report') {
      const target = parseTarget(strFlag(flags, 'target', 'backend'));
      const payload = unwrapEduOpsReportEnvelope(readJsonPayload(flags, deps));
      const reportTypeRaw =
        strFlag(flags, 'report-type') ??
        (typeof payload.reportType === 'string' ? payload.reportType : undefined);
      if (!reportTypeRaw || !Object.hasOwn(PC_REPORT_TYPES, reportTypeRaw)) {
        throw new PdfRouterError('invalid_arguments');
      }
      const outputPath =
        strFlag(flags, 'output', 'output-path') ??
        (typeof payload.outputPath === 'string' ? payload.outputPath : undefined);
      if (!outputPath) throw new PdfRouterError('output_path_invalid');

      const keys = (
        payload.keys && typeof payload.keys === 'object' && !Array.isArray(payload.keys)
          ? payload.keys
          : {}
      ) as ReportInfoKeys;
      const blockData = (
        payload.blockData &&
        typeof payload.blockData === 'object' &&
        !Array.isArray(payload.blockData)
          ? payload.blockData
          : payload
      ) as Record<string, unknown>;

      const result = await router.renderReport({
        reportType: reportTypeRaw as PcReportType,
        keys,
        blockData,
        outputPath,
        target,
        noFallbackOnBusy: boolFlag(flags, 'no-fallback-on-busy'),
      });
      return { exitCode: 0, output: result as unknown as Record<string, unknown> };
    }

    if (command === 'paper') {
      const target = parseTarget(strFlag(flags, 'target', 'backend'));
      const payload = readJsonPayload(flags, deps);
      const outputPath =
        strFlag(flags, 'output', 'output-path') ??
        (typeof payload.outputPath === 'string' ? payload.outputPath : undefined);
      if (!outputPath) throw new PdfRouterError('output_path_invalid');

      const principalObj =
        payload.principal &&
        typeof payload.principal === 'object' &&
        !Array.isArray(payload.principal)
          ? (payload.principal as Record<string, unknown>)
          : {};
      const schoolKey =
        strFlag(flags, 'school-key') ??
        (typeof principalObj.schoolKey === 'string' ? principalObj.schoolKey : undefined);
      const teacherKey =
        strFlag(flags, 'teacher-key') ??
        (typeof principalObj.teacherKey === 'string' ? principalObj.teacherKey : undefined);
      if (!schoolKey || !teacherKey) throw new PdfRouterError('invalid_arguments');

      const rawItem = (
        payload.item && typeof payload.item === 'object' && !Array.isArray(payload.item)
          ? payload.item
          : payload
      ) as Record<string, unknown>;
      const overrides = parsePrintOptionOverrides(flags);
      const item = Object.keys(overrides).length > 0 ? applyPrintOptionOverrides(rawItem, overrides) : rawItem;
      const fromExamList =
        boolFlag(flags, 'from-exam-list') || payload.fromExamList === true;

      const result = await router.renderPaper({
        item,
        fromExamList,
        principal: { schoolKey, teacherKey },
        outputPath,
        target,
        noFallbackOnBusy: boolFlag(flags, 'no-fallback-on-busy'),
      });
      return { exitCode: 0, output: result as unknown as Record<string, unknown> };
    }

    throw new PdfRouterError('invalid_arguments');
  } catch (err) {
    if (err instanceof PdfRouterError) {
      return {
        exitCode: 1,
        output: {
          status: 'unavailable',
          reasonCode: err.reasonCode,
          ...(err.executor ? { executor: err.executor } : {}),
          ...(err.pcCleanup ? { pcCleanup: err.pcCleanup } : {}),
          ...(err.pcDiagnostic ? { pcDiagnostic: err.pcDiagnostic } : {}),
          ...(err.evidenceLocator ? { evidenceLocator: err.evidenceLocator } : {}),
          ...(err.httpStatus !== undefined ? { httpStatus: err.httpStatus } : {}),
        },
      };
    }
    return {
      exitCode: 1,
      output: {
        status: 'unavailable',
        reasonCode: 'pc_executor_failed',
      },
    };
  }
}

if (import.meta.main) {
  const res = await runCli(process.argv.slice(2));
  process.stdout.write(JSON.stringify(res.output) + '\n');
  process.exit(res.exitCode);
}
