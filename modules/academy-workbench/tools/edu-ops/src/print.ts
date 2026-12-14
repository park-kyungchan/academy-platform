import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { buildSshArgv, powershellEncodedCommand } from '../../edu-ops-pdf/src/index.ts';
import { DEFAULT_PDF_ENV_FILE, resolvePdfEnv } from '../../edu-ops-pdf/src/cli.ts';
import { RASTER_DPI, rasterizePdf, type CommandRunner } from './raster-pdf.ts';
import { refuse } from './types.ts';

/**
 * `edu-ops print plan|apply|status` (specs/edu-ops/lesson-and-print.md R6..R10): local PDFs to the academy's IPP printer,
 * through the teacher PC (the printer sits on the academy LAN; the host reaches the PC over Tailscale SSH with the
 * pc-executor identity and pinned host key). Every PDF is rasterized first (300 dpi JPEG pages in an image-only PDF), one
 * approval covers one batch (planSha256 over printer, options and every file's source and raster sha256), and a persistent
 * host-side queue (SQLite in the edu-ops store) sends one job at a time, retries 0x0507 server-error-busy with backoff,
 * polls the printer's job-state to completed/aborted/canceled, resumes after a restart, and never resends a completed job.
 * No address, key or secret lives in this file: the printer host comes from config (`EDU_OPS_PRINT_PRINTER_HOST` or
 * `/etc/agent-platform/edu-ops-print.env`), the PC target, identity and known_hosts from the pc-executor config.
 */

export const PRINT_PLAN_SCHEMA = 'edu-ops.print-plan/1' as const;
export const PRINT_ENV_FILE = '/etc/agent-platform/edu-ops-print.env' as const;
export const PRINT_PLAN_TTL_MS = 15 * 60 * 1000;
export const PRINT_SIDES = ['one-sided', 'two-sided-long-edge', 'two-sided-short-edge'] as const;
export const PRINT_COLORS = ['color', 'monochrome'] as const;
export type PrintSides = (typeof PRINT_SIDES)[number];
export type PrintColor = (typeof PRINT_COLORS)[number];
/** Teacher defaults (2026-12-14): both sides along the long edge, in color. */
export const DEFAULT_PRINT_OPTIONS = { sides: 'two-sided-long-edge' as PrintSides, color: 'color' as PrintColor, copies: 1 };
export const MAX_PRINT_FILES = 40;
export const MAX_PRINT_COPIES = 20;
export const MAX_RASTER_BYTES = 64 * 1024 * 1024;

// IPP operation and status codes (RFC 8011).
export const IPP_PRINT_JOB = 0x0002;
export const IPP_GET_JOBS = 0x000a;
export const IPP_GET_PRINTER_ATTRIBUTES = 0x000b;
export const IPP_SERVER_ERROR_BUSY = 0x0507;
export const IPP_JOB_STATES: Readonly<Record<number, string>> = {
  3: 'pending',
  4: 'pending-held',
  5: 'processing',
  6: 'processing-stopped',
  7: 'canceled',
  8: 'aborted',
  9: 'completed',
};
const TERMINAL_JOB_STATES = new Set([7, 8, 9]);

// ---- config -------------------------------------------------------------------------------------------

export interface PrintConfig {
  printerHost: string;
  printerPort: number;
  printerPath: string;
  pc: { target: string; identityFile: string; knownHostsFile: string } | null;
}

const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const PATH_RE = /^\/[A-Za-z0-9/_.-]{0,62}$/;
const PC_TARGET_RE = /^[A-Za-z0-9._-]{1,64}@[A-Za-z0-9.-]{1,253}$/;

function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trimStart().startsWith('#')) out[m[1]!] = m[2]!.replace(/^['"]|['"]$/g, '');
  }
  return out;
}

/**
 * Resolves the print endpoint: flags, then `EDU_OPS_PRINT_*` variables, then the root-owned env file `PRINT_ENV_FILE`; the PC
 * from `EDU_OPS_PRINT_PC_*` or else the pc-executor's `EDU_OPS_PDF_PC_*` (and its env file, via edu-ops-pdf resolvePdfEnv).
 */
export function resolvePrintConfig(
  flags: { printerHost?: string; printerPort?: string; printerPath?: string; pcTarget?: string; pcIdentity?: string; pcKnownHosts?: string },
  envIn: Record<string, string | undefined>,
  options: { envFilePath?: string | null; usePdfEnvFile?: boolean } = {},
): PrintConfig {
  const env: Record<string, string | undefined> = { ...envIn };
  const envFile = options.envFilePath === undefined ? PRINT_ENV_FILE : options.envFilePath;
  if (envFile && existsSync(envFile)) {
    try {
      for (const [k, v] of Object.entries(parseEnvFile(readFileSync(envFile, 'utf8')))) if (!env[k]) env[k] = v;
    } catch {
      // unreadable: flags and variables still apply
    }
  }
  const pdfEnv =
    options.usePdfEnvFile === false
      ? env
      : (resolvePdfEnv({ env: env as NodeJS.ProcessEnv, envFilePath: env.EDU_OPS_PDF_ENV_FILE?.trim() || DEFAULT_PDF_ENV_FILE }).env as Record<string, string | undefined>);
  const host = flags.printerHost ?? env.EDU_OPS_PRINT_PRINTER_HOST;
  if (!host) {
    refuse('invalid_input', 'print_printer_not_configured', ['EDU_OPS_PRINT_PRINTER_HOST', PRINT_ENV_FILE], `Set EDU_OPS_PRINT_PRINTER_HOST in ${PRINT_ENV_FILE} (root-owned, 0644) or pass --printer-host.`);
  }
  if (!HOST_RE.test(host)) refuse('invalid_input', 'print_printer_invalid', ['printer-host'], 'Printer host must be a hostname or IPv4 address.');
  const portRaw = flags.printerPort ?? env.EDU_OPS_PRINT_PRINTER_PORT ?? '631';
  if (!/^[0-9]{1,5}$/.test(portRaw) || Number(portRaw) < 1 || Number(portRaw) > 65535) {
    refuse('invalid_input', 'print_printer_invalid', ['printer-port'], 'Printer port must be 1..65535.');
  }
  const path = flags.printerPath ?? env.EDU_OPS_PRINT_PRINTER_PATH ?? '/ipp/print';
  if (!PATH_RE.test(path)) refuse('invalid_input', 'print_printer_invalid', ['printer-path'], 'Printer path must look like /ipp/print.');
  const target = flags.pcTarget ?? env.EDU_OPS_PRINT_PC_TARGET ?? pdfEnv.EDU_OPS_PDF_PC_TARGET;
  const identity = flags.pcIdentity ?? env.EDU_OPS_PRINT_PC_IDENTITY ?? pdfEnv.EDU_OPS_PDF_PC_IDENTITY;
  const knownHosts = flags.pcKnownHosts ?? env.EDU_OPS_PRINT_PC_KNOWN_HOSTS ?? pdfEnv.EDU_OPS_PDF_PC_KNOWN_HOSTS;
  let pc: PrintConfig['pc'] = null;
  if (target && identity && knownHosts) {
    if (!PC_TARGET_RE.test(target) || !isAbsolute(identity) || !isAbsolute(knownHosts)) {
      refuse('invalid_input', 'print_pc_invalid', ['pc-target'], 'PC target must be user@host and the identity and known_hosts paths absolute.');
    }
    pc = { target, identityFile: identity, knownHostsFile: knownHosts };
  }
  return { printerHost: host, printerPort: Number(portRaw), printerPath: path, pc };
}

export const printerUriOf = (c: Pick<PrintConfig, 'printerHost' | 'printerPort' | 'printerPath'>): string =>
  `ipp://${c.printerHost}:${c.printerPort}${c.printerPath}`;

// ---- IPP encoding ---------------------------------------------------------------------------------------

export type IppValue = string | number;
export interface IppAttr {
  tag: number;
  name: string;
  values: IppValue[];
}
const TAG_OPERATION = 0x01;
const TAG_JOB = 0x02;
const TAG_END = 0x03;
const TAG_PRINTER = 0x04;
export const TAG = { integer: 0x21, boolean: 0x22, enum: 0x23, text: 0x41, name: 0x42, keyword: 0x44, uri: 0x45, charset: 0x47, language: 0x48, mime: 0x49 } as const;

const utf8 = (s: string) => new TextEncoder().encode(s);

function encodeAttr(out: number[], attr: IppAttr): void {
  attr.values.forEach((value, idx) => {
    const name = idx === 0 ? utf8(attr.name) : new Uint8Array(0);
    let v: Uint8Array;
    if (attr.tag === TAG.integer || attr.tag === TAG.enum) {
      const n = Number(value) | 0;
      v = new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
    } else if (attr.tag === TAG.boolean) {
      v = new Uint8Array([value ? 1 : 0]);
    } else {
      v = utf8(String(value));
    }
    out.push(attr.tag, name.length >> 8, name.length & 255, ...name, v.length >> 8, v.length & 255, ...v);
  });
}

/** One IPP/2.0 request: operation attributes (charset, language, printer-uri first), then optional job attributes. */
export function encodeIppRequest(operation: number, requestId: number, printerUri: string, operationAttrs: IppAttr[], jobAttrs: IppAttr[] = []): Uint8Array {
  const out: number[] = [2, 0, operation >> 8, operation & 255, (requestId >>> 24) & 255, (requestId >>> 16) & 255, (requestId >>> 8) & 255, requestId & 255];
  out.push(TAG_OPERATION);
  encodeAttr(out, { tag: TAG.charset, name: 'attributes-charset', values: ['utf-8'] });
  encodeAttr(out, { tag: TAG.language, name: 'attributes-natural-language', values: ['en'] });
  encodeAttr(out, { tag: TAG.uri, name: 'printer-uri', values: [printerUri] });
  for (const a of operationAttrs) encodeAttr(out, a);
  if (jobAttrs.length > 0) {
    out.push(TAG_JOB);
    for (const a of jobAttrs) encodeAttr(out, a);
  }
  out.push(TAG_END);
  return new Uint8Array(out);
}

export interface IppGroup {
  tag: number;
  attrs: Record<string, IppValue[]>;
}
export interface IppResponse {
  status: number;
  requestId: number;
  groups: IppGroup[];
}

/** Parses an IPP response into its status, request id and attribute groups (each job of Get-Jobs is its own group). */
export function parseIppResponse(buf: Uint8Array): IppResponse {
  if (buf.length < 9) refuse('parser_drift', 'ipp_response_invalid', ['ipp'], 'IPP response is shorter than its header.');
  const status = (buf[2]! << 8) | buf[3]!;
  const requestId = ((buf[4]! << 24) | (buf[5]! << 16) | (buf[6]! << 8) | buf[7]!) >>> 0;
  const groups: IppGroup[] = [];
  let group: IppGroup | null = null;
  let last = '';
  let i = 8;
  const dec = new TextDecoder();
  while (i < buf.length) {
    const tag = buf[i++]!;
    if (tag === TAG_END) break;
    if (tag < 0x10) {
      group = { tag, attrs: {} };
      groups.push(group);
      continue;
    }
    if (i + 2 > buf.length) break;
    const nl = (buf[i]! << 8) | buf[i + 1]!;
    i += 2;
    const name = dec.decode(buf.subarray(i, i + nl));
    i += nl;
    if (i + 2 > buf.length) break;
    const vl = (buf[i]! << 8) | buf[i + 1]!;
    i += 2;
    const raw = buf.subarray(i, i + vl);
    i += vl;
    // textWithLanguage (0x35) and nameWithLanguage (0x36): 2-byte language length, language, 2-byte text length, text.
    if ((tag === 0x35 || tag === 0x36) && vl >= 4) {
      const ll = (raw[0]! << 8) | raw[1]!;
      const tl = vl >= 4 + ll ? (raw[2 + ll]! << 8) | raw[3 + ll]! : 0;
      if (name) last = name;
      if (!group) {
        group = { tag: TAG_OPERATION, attrs: {} };
        groups.push(group);
      }
      (group.attrs[last] ??= []).push(dec.decode(raw.subarray(4 + ll, 4 + ll + tl)));
      continue;
    }
    const value: IppValue =
      (tag === TAG.integer || tag === TAG.enum) && vl === 4
        ? ((raw[0]! << 24) | (raw[1]! << 16) | (raw[2]! << 8) | raw[3]!) | 0
        : tag === TAG.boolean
          ? raw[0] ?? 0
          : dec.decode(raw);
    if (name) last = name;
    if (!group) {
      group = { tag: TAG_OPERATION, attrs: {} };
      groups.push(group);
    }
    (group.attrs[last] ??= []).push(value);
  }
  return { status, requestId, groups };
}

const firstOf = (r: IppResponse, tag: number, name: string): IppValue | undefined =>
  r.groups.find((g) => g.tag === tag && g.attrs[name] !== undefined)?.attrs[name]?.[0];

export interface IppJobRow {
  jobId: number;
  state: number;
  stateName: string;
  name: string | null;
  reasons: string[];
}
export function jobsOf(r: IppResponse): IppJobRow[] {
  return r.groups
    .filter((g) => g.tag === TAG_JOB && typeof g.attrs['job-id']?.[0] === 'number')
    .map((g) => {
      const state = Number(g.attrs['job-state']?.[0] ?? 0);
      return {
        jobId: Number(g.attrs['job-id']![0]),
        state,
        stateName: IPP_JOB_STATES[state] ?? 'unknown',
        name: typeof g.attrs['job-name']?.[0] === 'string' ? (g.attrs['job-name']![0] as string) : null,
        reasons: (g.attrs['job-state-reasons'] ?? []).map(String),
      };
    });
}

// ---- transport ----------------------------------------------------------------------------------------

/** Sends one IPP request (and, for Print-Job, the document after it) to the printer and answers the raw IPP response. */
export interface IppTransport {
  post(body: Uint8Array, documentPath?: string): Promise<Uint8Array>;
  /** The copied documents left in the PC's home directory (a cleanup that could not run); PC transports only. */
  pcLeftovers?(): Promise<PcLeftover[]>;
}
export interface PcLeftover {
  name: string;
  bytes: number | null;
  lastWriteUtc: string | null;
}
const REMOTE_NAME_RE = /^edu-ops-print-[a-f0-9]{24}\.pdf$/;

export interface SshRunner {
  (cmd: 'ssh' | 'scp', args: readonly string[], timeoutMs: number): { status: number | null; stdout: string; stderr: string };
}
const defaultSshRunner: SshRunner = (cmd, args, timeoutMs) => {
  const res = spawnSync(cmd, [...args], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
  return { status: res.status, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
};

/** The PowerShell the PC runs: reads the document the host copied (if any), posts header+document to the printer, answers B64:<response>. */
export function buildIppPowerShell(printerUrl: string, headerB64: string, remoteName: string | null): string {
  if (!/^http:\/\/[A-Za-z0-9.-]+:[0-9]{1,5}\/[A-Za-z0-9/_.-]*$/.test(printerUrl) || !/^[A-Za-z0-9+/=]*$/.test(headerB64)) {
    refuse('invalid_input', 'print_transport_invalid', ['printer-url'], 'Printer URL or header encoding is invalid.');
  }
  if (remoteName !== null && !REMOTE_NAME_RE.test(remoteName)) {
    refuse('invalid_input', 'print_transport_invalid', ['remote-name'], 'Remote document name is invalid.');
  }
  const body =
    remoteName === null
      ? '$b=$h;'
      : `$f=Join-Path $HOME '${remoteName}'; try { $d=[IO.File]::ReadAllBytes($f) } finally { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue }; $b=New-Object byte[] ($h.Length+$d.Length); [Array]::Copy($h,0,$b,0,$h.Length); [Array]::Copy($d,0,$b,$h.Length,$d.Length);`;
  return (
    "$ProgressPreference='SilentlyContinue'; $ErrorActionPreference='Stop'; " +
    `$h=[Convert]::FromBase64String('${headerB64}'); ${body} ` +
    `try { $r=Invoke-WebRequest -Uri '${printerUrl}' -Method Post -ContentType 'application/ipp' -Body $b -UseBasicParsing -TimeoutSec 120; 'B64:'+[Convert]::ToBase64String($r.Content) } catch { 'ERR:'+$_.Exception.GetType().Name }`
  );
}

/** Best-effort removal of one copied document on the PC (after a failed scp, ssh or PowerShell); answers REMOVED or LEFT. */
export function buildPcCleanupPowerShell(remoteName: string): string {
  if (!REMOTE_NAME_RE.test(remoteName)) refuse('invalid_input', 'print_transport_invalid', ['remote-name'], 'Remote document name is invalid.');
  return (
    "$ProgressPreference='SilentlyContinue'; " +
    `$f=Join-Path $HOME '${remoteName}'; Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue; if (Test-Path -LiteralPath $f) { 'LEFT' } else { 'REMOVED' }`
  );
}

/** Lists the copied documents still in the PC's home directory (names only match edu-ops-print-<24 hex>.pdf). */
export const PC_LEFTOVERS_POWERSHELL =
  "$ProgressPreference='SilentlyContinue'; Get-ChildItem -LiteralPath $HOME -Filter 'edu-ops-print-*.pdf' -File -ErrorAction SilentlyContinue | ForEach-Object { 'F:'+$_.Name+'|'+$_.Length+'|'+$_.LastWriteTimeUtc.ToString('o') }; 'END'";

export function parsePcLeftovers(stdout: string): PcLeftover[] {
  const out: PcLeftover[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^F:([^|]+)\|(\d*)\|(.*)$/.exec(line.trim());
    if (!m || !REMOTE_NAME_RE.test(m[1]!)) continue;
    out.push({ name: m[1]!, bytes: m[2] ? Number(m[2]) : null, lastWriteUtc: m[3] || null });
  }
  return out;
}

/**
 * IPP over the teacher PC: the document goes by `scp` (PowerShell stdin over SSH never sees EOF), then one `ssh` runs
 * PowerShell `Invoke-WebRequest` against the printer (exact bytes: IPP header + document) and returns the response in base64.
 */
export function createPcIppTransport(config: PrintConfig, run: SshRunner = defaultSshRunner): IppTransport {
  if (!config.pc) {
    refuse('invalid_input', 'print_pc_not_configured', ['EDU_OPS_PDF_PC_TARGET'], 'The PC target, identity and known_hosts are not configured (pc-executor config).');
  }
  const pc = config.pc;
  const sshOpts = buildSshArgv({ connectTimeoutSec: 5, identityFile: pc.identityFile, knownHostsFile: pc.knownHostsFile });
  const url = `http://${config.printerHost}:${config.printerPort}${config.printerPath}`;
  return {
    async post(body, documentPath) {
      let remoteName: string | null = null;
      // Every failure path after the copy may have started removes the copied document (best effort, one ssh call);
      // the PowerShell of a run that reached ReadAllBytes removes it itself. What stays is listed by print status --printer.
      const cleanup = (): string => {
        if (!remoteName) return 'none';
        try {
          const r = run('ssh', [...sshOpts, '-T', pc.target, powershellEncodedCommand(buildPcCleanupPowerShell(remoteName))], 60_000);
          return /REMOVED/.test(r.stdout) ? 'removed' : 'left';
        } catch {
          return 'left';
        }
      };
      if (documentPath) {
        remoteName = `edu-ops-print-${randomBytes(12).toString('hex')}.pdf`;
        let copy: ReturnType<SshRunner>;
        try {
          copy = run('scp', [...sshOpts, '-q', documentPath, `${pc.target}:${remoteName}`], 300_000);
        } catch (error) {
          cleanup();
          throw error;
        }
        // A partial scp can leave part of the file behind.
        if (copy.status !== 0) refuse('system_error', 'print_pc_unreachable', ['scp', `pc_cleanup:${cleanup()}`], 'Copying the document to the PC failed (scp).');
      }
      const script = buildIppPowerShell(url, Buffer.from(body).toString('base64'), remoteName);
      let res: ReturnType<SshRunner>;
      try {
        res = run('ssh', [...sshOpts, '-T', pc.target, powershellEncodedCommand(script)], 300_000);
      } catch (error) {
        cleanup();
        throw error;
      }
      const m = /B64:([A-Za-z0-9+/=]+)/.exec(res.stdout);
      if (!m) {
        const err = /ERR:([A-Za-z0-9_.]+)/.exec(res.stdout)?.[1];
        const cleaned = cleanup();
        refuse('system_error', res.status === 255 ? 'print_pc_unreachable' : 'printer_unreachable', ['ipp', err ?? 'no_answer', `pc_cleanup:${cleaned}`], 'The printer gave no IPP answer through the PC.');
      }
      return new Uint8Array(Buffer.from(m[1]!, 'base64'));
    },
    async pcLeftovers() {
      const r = run('ssh', [...sshOpts, '-T', pc.target, powershellEncodedCommand(PC_LEFTOVERS_POWERSHELL)], 60_000);
      if (r.status !== 0 || !/END/.test(r.stdout)) refuse('system_error', 'print_pc_unreachable', ['ssh', 'pc_leftovers'], 'The PC did not answer the leftover listing.');
      return parsePcLeftovers(r.stdout);
    },
  };
}

// ---- IPP operations -------------------------------------------------------------------------------------

let requestCounter = 1;
const nextRequestId = () => (requestCounter = (requestCounter % 0x7ffffff0) + 1);

export async function getPrinterAttributes(t: IppTransport, uri: string): Promise<{ state: string | null; reasons: string[]; makeModel: string | null; formats: string[]; sides: string[] }> {
  const res = parseIppResponse(
    await t.post(
      encodeIppRequest(IPP_GET_PRINTER_ATTRIBUTES, nextRequestId(), uri, [
        { tag: TAG.keyword, name: 'requested-attributes', values: ['printer-state', 'printer-state-reasons', 'printer-make-and-model', 'document-format-supported', 'sides-supported'] },
      ]),
    ),
  );
  if (res.status > 0x00ff) refuse('system_error', 'printer_refused', ['Get-Printer-Attributes', `0x${res.status.toString(16).padStart(4, '0')}`], 'The printer refused Get-Printer-Attributes.');
  const g = res.groups.find((x) => x.tag === TAG_PRINTER)?.attrs ?? {};
  const stateNo = Number(g['printer-state']?.[0] ?? 0);
  return {
    state: ({ 3: 'idle', 4: 'processing', 5: 'stopped' } as Record<number, string>)[stateNo] ?? null,
    reasons: (g['printer-state-reasons'] ?? []).map(String),
    makeModel: typeof g['printer-make-and-model']?.[0] === 'string' ? (g['printer-make-and-model']![0] as string) : null,
    formats: (g['document-format-supported'] ?? []).map(String),
    sides: (g['sides-supported'] ?? []).map(String),
  };
}

export async function getJobs(t: IppTransport, uri: string, which: 'completed' | 'not-completed'): Promise<IppJobRow[]> {
  const res = parseIppResponse(
    await t.post(
      encodeIppRequest(IPP_GET_JOBS, nextRequestId(), uri, [
        { tag: TAG.name, name: 'requesting-user-name', values: ['edu-ops'] },
        { tag: TAG.keyword, name: 'which-jobs', values: [which] },
        { tag: TAG.keyword, name: 'requested-attributes', values: ['job-id', 'job-state', 'job-name', 'job-state-reasons'] },
      ]),
    ),
  );
  if (res.status > 0x00ff) refuse('system_error', 'printer_refused', ['Get-Jobs', `0x${res.status.toString(16).padStart(4, '0')}`], 'The printer refused Get-Jobs.');
  return jobsOf(res);
}

export function printJobRequest(uri: string, jobName: string, options: { sides: PrintSides; color: PrintColor; copies: number }): Uint8Array {
  return encodeIppRequest(
    IPP_PRINT_JOB,
    nextRequestId(),
    uri,
    [
      { tag: TAG.name, name: 'requesting-user-name', values: ['edu-ops'] },
      { tag: TAG.name, name: 'job-name', values: [jobName] },
      { tag: TAG.mime, name: 'document-format', values: ['application/pdf'] },
    ],
    [
      { tag: TAG.keyword, name: 'sides', values: [options.sides] },
      { tag: TAG.keyword, name: 'print-color-mode', values: [options.color] },
      { tag: TAG.integer, name: 'copies', values: [options.copies] },
    ],
  );
}

// ---- plan ---------------------------------------------------------------------------------------------

export interface PrintPlanFile {
  index: number;
  file: string;
  bytes: number;
  sha256: string;
  pages: number;
  sheets: number;
  rasterPath: string;
  rasterSha256: string;
  rasterBytes: number;
  rasterPages: number;
  jobName: string;
}
export interface PrintPlan {
  schema: typeof PRINT_PLAN_SCHEMA;
  planSha256: string;
  createdAt: string;
  /** Per-plan random nonce: a new plan of identical files is a new batch (new sha, new job names). */
  nonce: string;
  expiresAt: string;
  printer: { uri: string };
  options: { sides: PrintSides; color: PrintColor; copies: number; rasterDpi: number };
  files: PrintPlanFile[];
  totals: { files: number; pages: number; sheets: number };
  printerState?: unknown;
}

const sha256Hex = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The approval hash of a print batch: created time, nonce, printer, options and, per file, its source and raster sha256, pages and job name. */
export function printPlanSha256(plan: Pick<PrintPlan, 'createdAt' | 'nonce' | 'printer' | 'options' | 'files'>): string {
  return sha256Hex(
    stableJson({
      schema: PRINT_PLAN_SCHEMA,
      createdAt: plan.createdAt,
      nonce: plan.nonce,
      printer: plan.printer,
      options: plan.options,
      files: plan.files.map((f) => ({ sha256: f.sha256, pages: f.pages, rasterSha256: f.rasterSha256, rasterPages: f.rasterPages, jobName: f.jobName })),
    }),
  );
}

export interface PrintStoreLayout {
  dir: string;
  sqlitePath: string;
  spoolDir: string;
  lockPath: string;
}
export function printStoreLayout(storeDir: string): PrintStoreLayout {
  const dir = join(storeDir, 'edu-ops-print');
  return { dir, sqlitePath: join(dir, 'print-queue.sqlite'), spoolDir: join(dir, 'spool'), lockPath: join(dir, 'print-queue.lock') };
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()) {
    refuse('permission_block', 'print_store_unqualified', [dir], 'The print store directory must be a private (0700) directory of this user.');
  }
}

function writeFileExclusive(path: string, data: Uint8Array | string, mode = 0o600): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    const body = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    let off = 0;
    while (off < body.length) off += writeSync(fd, body, off, body.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export interface PrintDeps {
  transport?: IppTransport;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  run?: CommandRunner;
  /** Tests: skip the printer-state read in plan. */
  skipPrinterState?: boolean;
  /** Tests: the per-plan nonce (default 8 random bytes, hex). */
  nonce?: () => string;
}

export interface PrintPlanInput {
  files: string[];
  sides?: string;
  color?: string;
  copies?: number;
  planOut?: string;
  storeDir: string;
  config: PrintConfig;
}

export async function runPrintPlan(input: PrintPlanInput, deps: PrintDeps = {}): Promise<Record<string, unknown>> {
  if (input.files.length === 0) refuse('invalid_input', 'print_file_required', ['--file'], 'Pass --file <pdf> at least once.');
  if (input.files.length > MAX_PRINT_FILES) refuse('invalid_input', 'print_too_many_files', ['--file'], `At most ${MAX_PRINT_FILES} files per batch.`);
  const sides = (input.sides ?? DEFAULT_PRINT_OPTIONS.sides) as PrintSides;
  if (!(PRINT_SIDES as readonly string[]).includes(sides)) refuse('invalid_input', 'print_sides_invalid', ['--sides'], `Use --sides ${PRINT_SIDES.join('|')}.`);
  const color = (input.color ?? DEFAULT_PRINT_OPTIONS.color) as PrintColor;
  if (!(PRINT_COLORS as readonly string[]).includes(color)) refuse('invalid_input', 'print_color_invalid', ['--color'], 'Use --color color|monochrome.');
  const copies = input.copies ?? DEFAULT_PRINT_OPTIONS.copies;
  if (!Number.isInteger(copies) || copies < 1 || copies > MAX_PRINT_COPIES) refuse('invalid_input', 'print_copies_invalid', ['--copies'], `Copies 1..${MAX_PRINT_COPIES}.`);
  const now = deps.now ?? Date.now;
  const layout = printStoreLayout(input.storeDir);
  ensurePrivateDir(layout.dir);
  ensurePrivateDir(layout.spoolDir);

  const seen = new Set<string>();
  const staged = join(layout.spoolDir, `.staging-${randomBytes(8).toString('hex')}`);
  ensurePrivateDir(staged);
  const files: PrintPlanFile[] = [];
  try {
    for (const [index, raw] of input.files.entries()) {
      const file = resolve(raw);
      let st;
      try {
        st = lstatSync(file);
      } catch {
        refuse('invalid_input', 'print_file_unreadable', [file], 'The file does not exist.');
      }
      if (!st.isFile() || st.size < 5) refuse('invalid_input', 'print_file_unreadable', [file], 'Pass regular PDF files.');
      const bytes = new Uint8Array(readFileSync(file));
      if (new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-') refuse('invalid_input', 'print_file_not_pdf', [file], 'The file is not a PDF.');
      const sha256 = sha256Hex(bytes);
      if (seen.has(sha256)) refuse('invalid_input', 'print_duplicate_file', [file], 'The same PDF is listed twice; use --copies instead.');
      seen.add(sha256);
      const raster = rasterizePdf(file, { dpi: RASTER_DPI, gray: color === 'monochrome', tmpRoot: staged, run: deps.run });
      if (raster.pdf.length > MAX_RASTER_BYTES) refuse('invalid_input', 'print_raster_too_large', [file], 'The rasterized PDF exceeds 64 MiB; split the file.');
      const rasterSha256 = sha256Hex(raster.pdf);
      writeFileExclusive(join(staged, `${index + 1}.pdf`), raster.pdf);
      files.push({
        index: index + 1,
        file,
        bytes: bytes.length,
        sha256,
        pages: raster.pages,
        sheets: Math.ceil(raster.pages / (sides === 'one-sided' ? 1 : 2)) * copies,
        rasterPath: '',
        rasterSha256,
        rasterBytes: raster.pdf.length,
        rasterPages: raster.pages,
        jobName: '',
      });
    }
    const printer = { uri: printerUriOf(input.config) };
    const options = { sides, color, copies, rasterDpi: RASTER_DPI };
    // Job names carry a hash of this plan (content, created time and nonce) so a resumed batch finds its own jobs on the
    // printer, and a later plan of the same files is a new batch with new names (printable again after a completed batch).
    const createdAt = new Date(now()).toISOString();
    const nonce = deps.nonce?.() ?? randomBytes(8).toString('hex');
    if (!/^[a-f0-9]{8,64}$/.test(nonce)) refuse('invalid_input', 'print_plan_invalid', ['nonce'], 'The plan nonce must be hex.');
    const contentSha = sha256Hex(stableJson({ createdAt, nonce, printer, options, files: files.map((f) => [f.sha256, f.rasterSha256]) }));
    for (const f of files) f.jobName = `edu-ops-${contentSha.slice(0, 12)}-${f.index}`;
    const partial = { createdAt, nonce, printer, options, files };
    const planSha256 = printPlanSha256(partial);
    const finalDir = join(layout.spoolDir, planSha256);
    if (!existsSync(finalDir)) {
      renameSync(staged, finalDir);
    } else {
      rmSync(staged, { recursive: true, force: true });
    }
    for (const f of files) f.rasterPath = join(finalDir, `${f.index}.pdf`);
    const plan: PrintPlan = {
      schema: PRINT_PLAN_SCHEMA,
      planSha256,
      createdAt,
      nonce,
      expiresAt: new Date(now() + PRINT_PLAN_TTL_MS).toISOString(),
      printer,
      options,
      files,
      totals: { files: files.length, pages: files.reduce((s, f) => s + f.pages, 0) * copies, sheets: files.reduce((s, f) => s + f.sheets, 0) },
    };
    if (!deps.skipPrinterState && deps.transport) {
      try {
        plan.printerState = await getPrinterAttributes(deps.transport, printer.uri);
      } catch (error) {
        plan.printerState = { unavailable: (error as { reasonCode?: string }).reasonCode ?? 'printer_unreachable' };
      }
    }
    const planOut = input.planOut ?? join(layout.dir, `plan-${planSha256.slice(0, 16)}.json`);
    if (!existsSync(planOut)) writeFileExclusive(planOut, JSON.stringify(plan, null, 2) + '\n');
    else {
      const prior = JSON.parse(readFileSync(planOut, 'utf8')) as { planSha256?: string };
      if (prior.planSha256 !== planSha256) refuse('invalid_input', 'output_exists', [planOut], 'The plan file exists for another plan; pass a new --plan-out.');
    }
    return { status: 'planned', ...plan, plan: planOut, nextStep: `Show the teacher the files, pages, sheets and options; on approval run: edu-ops print apply --plan ${planOut} --approve ${planSha256}` };
  } catch (error) {
    rmSync(staged, { recursive: true, force: true });
    throw error;
  }
}

// ---- queue --------------------------------------------------------------------------------------------

export type PrintJobState = 'queued' | 'submitting' | 'submitted' | 'completed' | 'aborted' | 'canceled' | 'failed' | 'uncertain' | 'gone';

export class PrintQueueStore {
  readonly #db: Database;
  constructor(readonly sqlitePath: string) {
    this.#db = new Database(sqlitePath, { create: true });
    try {
      chmodSync(sqlitePath, 0o600);
    } catch {
      // filesystem without chmod
    }
    this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS print_batch (
        batch_sha TEXT PRIMARY KEY, created_at TEXT NOT NULL, approved_at TEXT NOT NULL, plan_json TEXT NOT NULL, state TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS print_job (
        batch_sha TEXT NOT NULL, seq INTEGER NOT NULL, file_sha256 TEXT NOT NULL, raster_sha256 TEXT NOT NULL, raster_path TEXT NOT NULL,
        pages INTEGER NOT NULL, job_name TEXT NOT NULL, state TEXT NOT NULL, ipp_job_id INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
        busy_retries INTEGER NOT NULL DEFAULT 0, last_status INTEGER, last_error TEXT, submitted_at TEXT, finished_at TEXT, updated_at TEXT NOT NULL,
        PRIMARY KEY (batch_sha, seq)
      );`);
  }
  close(): void {
    this.#db.close();
  }
  batch(sha: string): { batch_sha: string; state: string; created_at: string; approved_at: string } | null {
    return (this.#db.query('SELECT batch_sha, state, created_at, approved_at FROM print_batch WHERE batch_sha = ?').get(sha) as never) ?? null;
  }
  batches(limit = 20): Array<{ batch_sha: string; state: string; created_at: string; approved_at: string }> {
    return this.#db.query('SELECT batch_sha, state, created_at, approved_at FROM print_batch ORDER BY approved_at DESC LIMIT ?').all(limit) as never;
  }
  enqueue(plan: PrintPlan, nowIso: string): void {
    const tx = this.#db.transaction(() => {
      this.#db.query('INSERT INTO print_batch (batch_sha, created_at, approved_at, plan_json, state) VALUES (?, ?, ?, ?, ?)').run(plan.planSha256, plan.createdAt, nowIso, JSON.stringify(plan), 'open');
      for (const f of plan.files) {
        this.#db
          .query('INSERT INTO print_job (batch_sha, seq, file_sha256, raster_sha256, raster_path, pages, job_name, state, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(plan.planSha256, f.index, f.sha256, f.rasterSha256, f.rasterPath, f.rasterPages, f.jobName, 'queued', nowIso);
      }
    });
    tx();
  }
  jobs(sha: string): PrintJobRow[] {
    return this.#db.query('SELECT * FROM print_job WHERE batch_sha = ? ORDER BY seq').all(sha) as never;
  }
  update(sha: string, seq: number, patch: Partial<Omit<PrintJobRow, 'batch_sha' | 'seq'>>, nowIso: string): void {
    const keys = Object.keys(patch);
    if (keys.length === 0) return;
    this.#db
      .query(`UPDATE print_job SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE batch_sha = ? AND seq = ?`)
      .run(...(keys.map((k) => (patch as Record<string, unknown>)[k] ?? null) as never[]), nowIso, sha, seq);
  }
  setBatchState(sha: string, state: string): void {
    this.#db.query('UPDATE print_batch SET state = ? WHERE batch_sha = ?').run(state, sha);
  }
}

export interface PrintJobRow {
  batch_sha: string;
  seq: number;
  file_sha256: string;
  raster_sha256: string;
  raster_path: string;
  pages: number;
  job_name: string;
  state: PrintJobState;
  ipp_job_id: number | null;
  attempts: number;
  busy_retries: number;
  last_status: number | null;
  last_error: string | null;
  submitted_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

/** One queue runner per host: an exclusive lock file holding the pid; a lock of a dead pid is removed. */
function acquireQueueLock(lockPath: string): () => void {
  const body = JSON.stringify({ pid: process.pid, at: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileExclusive(lockPath, body);
      return () => {
        try {
          unlinkSync(lockPath);
        } catch {
          // already gone
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let pid = 0;
      try {
        pid = Number((JSON.parse(readFileSync(lockPath, 'utf8')) as { pid?: number }).pid ?? 0);
      } catch {
        pid = 0;
      }
      let alive = false;
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch (e) {
          alive = (e as NodeJS.ErrnoException).code === 'EPERM';
        }
      }
      if (alive) refuse('system_error', 'print_queue_busy', [lockPath], 'Another print apply is running; wait for it or check edu-ops print status.');
      unlinkSync(lockPath);
    }
  }
  return refuse('system_error', 'print_queue_busy', [lockPath], 'The print queue lock could not be taken.');
}

export interface PrintApplyInput {
  planPath: string;
  approve: string;
  storeDir: string;
  config: PrintConfig;
  resendUncertain?: boolean;
  /** Bounds (tests shorten them). */
  busyBackoffMs?: number[];
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
}

export const DEFAULT_BUSY_BACKOFF_MS = [5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000];

function loadPlan(path: string): PrintPlan {
  let plan: PrintPlan;
  try {
    plan = JSON.parse(readFileSync(path, 'utf8')) as PrintPlan;
  } catch {
    return refuse('invalid_input', 'print_plan_invalid', [path], 'The plan file cannot be read as JSON.');
  }
  if (plan?.schema !== PRINT_PLAN_SCHEMA || !Array.isArray(plan.files) || plan.files.length === 0) {
    refuse('invalid_input', 'print_plan_invalid', [path], 'Not an edu-ops print plan.');
  }
  return plan;
}

export async function runPrintApply(input: PrintApplyInput, deps: PrintDeps = {}): Promise<Record<string, unknown>> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const iso = () => new Date(now()).toISOString();
  if (!/^[a-f0-9]{64}$/.test(input.approve)) refuse('invalid_input', 'user_approval_required', ['--approve'], 'Pass --approve <planSha256> as the teacher approved it.');
  const plan = loadPlan(input.planPath);
  const recomputed = printPlanSha256(plan);
  if (recomputed !== plan.planSha256 || input.approve !== plan.planSha256) {
    refuse('invalid_input', 'approval_plan_mismatch', ['--approve', '--plan'], 'The approved sha does not match this plan; plan again and ask again.');
  }
  if (plan.printer.uri !== printerUriOf(input.config)) {
    refuse('invalid_input', 'print_printer_changed', ['printer'], 'The configured printer differs from the plan; plan again.');
  }
  const layout = printStoreLayout(input.storeDir);
  ensurePrivateDir(layout.dir);
  const transport = deps.transport ?? createPcIppTransport(input.config);
  const release = acquireQueueLock(layout.lockPath);
  const store = new PrintQueueStore(layout.sqlitePath);
  try {
    if (!store.batch(plan.planSha256)) {
      // A new batch: the approval must be fresh and every file unchanged; nothing is sent before all of them check.
      if (now() > Date.parse(plan.expiresAt)) refuse('invalid_input', 'approval_expired', ['--plan'], 'The plan is older than 15 minutes; plan again and ask again.');
      for (const f of plan.files) {
        if (!existsSync(f.file) || sha256Hex(new Uint8Array(readFileSync(f.file))) !== f.sha256) {
          refuse('invalid_input', 'print_file_changed', [f.file], 'A planned file changed or vanished; plan again.');
        }
        if (!existsSync(f.rasterPath) || sha256Hex(new Uint8Array(readFileSync(f.rasterPath))) !== f.rasterSha256) {
          refuse('invalid_input', 'print_raster_changed', [f.rasterPath], 'A rasterized copy changed or vanished; plan again.');
        }
      }
      store.enqueue(plan, iso());
    }
    const backoff = input.busyBackoffMs ?? DEFAULT_BUSY_BACKOFF_MS;
    const pollMs = input.pollIntervalMs ?? 3_000;
    const pollTimeout = input.pollTimeoutMs ?? 15 * 60_000;
    const uri = plan.printer.uri;
    let stopped: { reasonCode: string; seq: number } | null = null;

    const pollToEnd = async (row: PrintJobRow): Promise<PrintJobState | 'timeout'> => {
      const started = now();
      for (;;) {
        const open = await getJobs(transport, uri, 'not-completed');
        const mine = open.find((j) => j.jobId === row.ipp_job_id);
        if (!mine) {
          const done = (await getJobs(transport, uri, 'completed')).find((j) => j.jobId === row.ipp_job_id);
          const state: PrintJobState = !done ? 'gone' : done.state === 9 ? 'completed' : done.state === 8 ? 'aborted' : done.state === 7 ? 'canceled' : 'gone';
          store.update(plan.planSha256, row.seq, { state, finished_at: iso() }, iso());
          return state;
        }
        if (TERMINAL_JOB_STATES.has(mine.state)) {
          const state: PrintJobState = mine.state === 9 ? 'completed' : mine.state === 8 ? 'aborted' : 'canceled';
          store.update(plan.planSha256, row.seq, { state, finished_at: iso() }, iso());
          return state;
        }
        if (now() - started > pollTimeout) return 'timeout';
        await sleep(pollMs);
      }
    };

    for (const row of store.jobs(plan.planSha256)) {
      if (row.state === 'completed' || row.state === 'aborted' || row.state === 'canceled' || row.state === 'gone') continue;
      let current = row;
      if (current.state === 'submitting' || current.state === 'uncertain') {
        // A crash between the durable 'submitting' mark and the answer: look for our job name before any resend.
        const all = [...(await getJobs(transport, uri, 'not-completed')), ...(await getJobs(transport, uri, 'completed'))];
        const found = all.find((j) => j.name === current.job_name);
        if (found) {
          store.update(plan.planSha256, current.seq, { state: 'submitted', ipp_job_id: found.jobId }, iso());
        } else if (!input.resendUncertain) {
          store.update(plan.planSha256, current.seq, { state: 'uncertain', last_error: 'job_not_found_after_restart' }, iso());
          stopped = { reasonCode: 'print_job_uncertain', seq: current.seq };
          break;
        } else {
          store.update(plan.planSha256, current.seq, { state: 'queued' }, iso());
        }
        current = store.jobs(plan.planSha256).find((r) => r.seq === row.seq)!;
      }
      if (current.state === 'queued' || current.state === 'failed') {
        if (sha256Hex(new Uint8Array(readFileSync(current.raster_path))) !== current.raster_sha256) {
          store.update(plan.planSha256, current.seq, { state: 'failed', last_error: 'print_raster_changed' }, iso());
          stopped = { reasonCode: 'print_raster_changed', seq: current.seq };
          break;
        }
        // Busy retries count per apply run: a run after a printer_busy stop starts its backoff again.
        let busy = 0;
        let submitted = false;
        for (;;) {
          store.update(plan.planSha256, current.seq, { state: 'submitting', attempts: current.attempts + 1, busy_retries: busy }, iso());
          let res: IppResponse;
          try {
            res = parseIppResponse(await transport.post(printJobRequest(uri, current.job_name, plan.options), current.raster_path));
          } catch (error) {
            // The request may or may not have reached the printer: stays 'submitting' (resolved by job name on the next run).
            stopped = { reasonCode: (error as { reasonCode?: string }).reasonCode ?? 'printer_unreachable', seq: current.seq };
            break;
          }
          if (res.status === IPP_SERVER_ERROR_BUSY) {
            if (busy >= backoff.length) {
              store.update(plan.planSha256, current.seq, { state: 'queued', last_status: res.status, busy_retries: busy, last_error: 'server_error_busy' }, iso());
              stopped = { reasonCode: 'printer_busy', seq: current.seq };
              break;
            }
            store.update(plan.planSha256, current.seq, { state: 'queued', last_status: res.status, busy_retries: busy + 1 }, iso());
            await sleep(backoff[busy]!);
            busy++;
            current = { ...current, attempts: current.attempts + 1 };
            continue;
          }
          if (res.status > 0x00ff) {
            store.update(plan.planSha256, current.seq, { state: 'failed', last_status: res.status, last_error: `ipp_0x${res.status.toString(16).padStart(4, '0')}` }, iso());
            stopped = { reasonCode: 'printer_refused', seq: current.seq };
            break;
          }
          const jobId = Number(firstOf(res, TAG_JOB, 'job-id') ?? 0);
          store.update(plan.planSha256, current.seq, { state: 'submitted', ipp_job_id: jobId || null, last_status: res.status, submitted_at: iso() }, iso());
          submitted = true;
          break;
        }
        if (!submitted) break;
        current = store.jobs(plan.planSha256).find((r) => r.seq === row.seq)!;
      }
      if (current.state === 'submitted') {
        if (!current.ipp_job_id) {
          store.update(plan.planSha256, current.seq, { state: 'gone', finished_at: iso(), last_error: 'no_job_id' }, iso());
          continue;
        }
        const end = await pollToEnd(current);
        if (end === 'timeout') {
          stopped = { reasonCode: 'print_job_still_running', seq: current.seq };
          break;
        }
        if (end === 'aborted' || end === 'canceled') {
          stopped = { reasonCode: `print_job_${end}`, seq: current.seq };
          break;
        }
      }
    }
    const jobs = store.jobs(plan.planSha256);
    const allDone = jobs.every((j) => j.state === 'completed');
    store.setBatchState(plan.planSha256, allDone ? 'completed' : stopped ? 'stopped' : 'open');
    return {
      status: allDone ? 'printed' : 'incomplete',
      planSha256: plan.planSha256,
      ...(stopped ? { stoppedAt: stopped } : {}),
      jobs: jobs.map((j) => ({ seq: j.seq, file: basename(plan.files.find((f) => f.index === j.seq)?.file ?? ''), pages: j.pages, state: j.state, ippJobId: j.ipp_job_id, attempts: j.attempts, busyRetries: j.busy_retries, lastError: j.last_error })),
      nextStep: allDone
        ? 'Every job completed on the printer.'
        : 'Run the same edu-ops print apply again to resume (completed jobs are never resent); an uncertain job needs the teacher to check the printer before --resend-uncertain.',
    };
  } finally {
    store.close();
    release();
  }
}

export async function runPrintStatus(input: { storeDir: string; batch?: string; config?: PrintConfig | null; printer?: boolean }, deps: PrintDeps = {}): Promise<Record<string, unknown>> {
  const layout = printStoreLayout(input.storeDir);
  const out: Record<string, unknown> = { store: layout.sqlitePath };
  if (existsSync(layout.sqlitePath)) {
    const store = new PrintQueueStore(layout.sqlitePath);
    try {
      const batches = input.batch ? [store.batch(input.batch)].filter(Boolean) : store.batches();
      out.batches = batches.map((b) => ({ ...b!, jobs: store.jobs(b!.batch_sha).map((j) => ({ seq: j.seq, state: j.state, ippJobId: j.ipp_job_id, pages: j.pages, attempts: j.attempts, busyRetries: j.busy_retries, lastError: j.last_error })) }));
    } finally {
      store.close();
    }
  } else out.batches = [];
  if (input.printer && input.config) {
    const transport = deps.transport ?? createPcIppTransport(input.config);
    const uri = printerUriOf(input.config);
    out.printer = await getPrinterAttributes(transport, uri);
    // Jobs of other senders (the teacher's own prints) keep their id and state; their names (file names) are not shown.
    const own = (j: IppJobRow) => (j.name !== null && j.name.startsWith('edu-ops-') ? j : { ...j, name: null, foreign: true });
    out.printerJobs = {
      notCompleted: (await getJobs(transport, uri, 'not-completed')).map(own),
      completed: (await getJobs(transport, uri, 'completed')).slice(0, 10).map(own),
    };
    // Copied documents a failed cleanup left on the PC (names only; the teacher or a later run removes them).
    if (transport.pcLeftovers) {
      try {
        out.pcLeftovers = await transport.pcLeftovers();
      } catch (error) {
        out.pcLeftovers = { unavailable: (error as { reasonCode?: string }).reasonCode ?? 'print_pc_unreachable' };
      }
    }
  }
  return out;
}

