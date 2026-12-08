import { spawn } from 'node:child_process';
import { PdfRouterError } from './pdf-verify.ts';

/**
 * Pure `fetch`-based GCP Compute Engine v1 REST API client for Tier 2
 * on-demand Windows Server PDF VM management.
 *
 * Uses `gcloud auth application-default print-access-token` (`HOME=/root` safe,
 * zero stored keys in repo or process args) and NEVER prints or leaks tokens.
 */

export const DEFAULT_GCP_PROJECT = 'project-7a7ef156-6ea9-43dd-a46';
export const DEFAULT_GCP_ZONE = 'asia-northeast3-a';
export const DEFAULT_GCP_INSTANCE = 'edu-ops-pdf-win';
export const DEFAULT_GCP_API_BASE = 'https://compute.googleapis.com/compute/v1';
export const DEFAULT_VM_START_TIMEOUT_MS = 120_000;
export const DEFAULT_VM_POLL_INTERVAL_MS = 3_000;
export const DEFAULT_IDLE_SHUTDOWN_MINUTES = 15;

export type GcpVmStatus =
  | 'PROVISIONING'
  | 'STAGING'
  | 'RUNNING'
  | 'STOPPING'
  | 'SUSPENDING'
  | 'SUSPENDED'
  | 'REPAIRING'
  | 'TERMINATED'
  | 'STOPPED'
  | 'UNKNOWN';

export interface GcpVmConfig {
  project: string;
  zone: string;
  instance: string;
  gcloudPath?: string;
  adcHome?: string;
  apiBaseUrl?: string;
}

export interface GcpVmInstanceInfo {
  name: string;
  project: string;
  zone: string;
  status: GcpVmStatus;
  machineType?: string;
  hasPublicIp: boolean;
}

export interface GcpVmOperationResult {
  operationName: string;
  status: string;
  targetStatus: 'RUNNING' | 'TERMINATED';
}

export interface WaitUntilRunningOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export interface GcpVmController {
  readonly config: Readonly<GcpVmConfig>;
  getStatus(): Promise<GcpVmInstanceInfo>;
  startInstance(): Promise<GcpVmOperationResult>;
  stopInstance(): Promise<GcpVmOperationResult>;
  waitUntilRunning(options?: WaitUntilRunningOptions): Promise<GcpVmInstanceInfo>;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface GcpVmControllerDeps {
  fetchFn?: FetchLike;
  getAccessToken?: () => Promise<string>;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
}

const VALID_GCP_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function validateGcpVmConfig(config: GcpVmConfig): void {
  if (
    !VALID_GCP_ID_RE.test(config.project) ||
    !VALID_GCP_ID_RE.test(config.zone) ||
    !VALID_GCP_ID_RE.test(config.instance)
  ) {
    throw new PdfRouterError('pc_executor_arguments_invalid');
  }
}

const KNOWN_STATUSES: ReadonlySet<string> = new Set<GcpVmStatus>([
  'PROVISIONING',
  'STAGING',
  'RUNNING',
  'STOPPING',
  'SUSPENDING',
  'SUSPENDED',
  'REPAIRING',
  'TERMINATED',
  'STOPPED',
]);

function normalizeVmStatus(raw: unknown): GcpVmStatus {
  if (typeof raw === 'string' && KNOWN_STATUSES.has(raw)) {
    return raw as GcpVmStatus;
  }
  return 'UNKNOWN';
}

function basenameOfUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  const parts = value.split('/');
  return parts[parts.length - 1] || undefined;
}

function detectPublicIp(networkInterfaces: unknown): boolean {
  if (!Array.isArray(networkInterfaces)) return false;
  for (const nic of networkInterfaces) {
    if (!nic || typeof nic !== 'object') continue;
    const accessConfigs = (nic as { accessConfigs?: unknown }).accessConfigs;
    if (!Array.isArray(accessConfigs)) continue;
    for (const ac of accessConfigs) {
      if (ac && typeof ac === 'object' && typeof (ac as { natIP?: unknown }).natIP === 'string') {
        const natIP = (ac as { natIP: string }).natIP.trim();
        if (natIP.length > 0) return true;
      }
    }
  }
  return false;
}

/**
 * Obtains an OAuth2 access token from host Application Default Credentials via
 * `gcloud auth application-default print-access-token`.
 *
 * Defaults `HOME=/root` so account-scoped HOME overrides (e.g. `/root/.agy-accounts/*`)
 * still resolve the host's `/root/.config/gcloud/application_default_credentials.json`.
 * Never echoes stdout/stderr or tokens in errors.
 */
export function getAdcAccessToken(options?: {
  gcloudPath?: string;
  adcHome?: string;
  timeoutMs?: number;
}): Promise<string> {
  const gcloud = options?.gcloudPath ?? 'gcloud';
  const adcHome = options?.adcHome ?? process.env.GCP_ADC_HOME ?? '/root';
  const timeoutMs = options?.timeoutMs ?? 15_000;

  return new Promise((resolvePromise, rejectPromise) => {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      LANG: 'C.UTF-8',
      HOME: adcHome,
    };
    if (process.env.CLOUDSDK_CONFIG) env.CLOUDSDK_CONFIG = process.env.CLOUDSDK_CONFIG;
    if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      env.GOOGLE_APPLICATION_CREDENTIALS = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(gcloud, ['auth', 'application-default', 'print-access-token'], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
    } catch {
      rejectPromise(new PdfRouterError('gcp_vm_auth_failed'));
      return;
    }

    let settled = false;
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    const maxTokenBytes = 16 * 1024;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore kill error
      }
      rejectPromise(new PdfRouterError('gcp_vm_auth_failed'));
    }, Math.max(500, timeoutMs));

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes + chunk.length <= maxTokenBytes) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });
    // Drain stderr without ever storing or printing it.
    child.stderr?.resume();

    child.once('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(new PdfRouterError('gcp_vm_auth_failed'));
    });

    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        rejectPromise(new PdfRouterError('gcp_vm_auth_failed'));
        return;
      }
      const token = Buffer.concat(stdoutChunks).toString('utf8').trim();
      if (!token || /\s/.test(token)) {
        rejectPromise(new PdfRouterError('gcp_vm_auth_failed'));
        return;
      }
      resolvePromise(token);
    });
  });
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

export function createGcpVmController(
  config: GcpVmConfig,
  deps: GcpVmControllerDeps = {},
): GcpVmController {
  validateGcpVmConfig(config);

  const apiBase = (config.apiBaseUrl ?? DEFAULT_GCP_API_BASE).replace(/\/+$/, '');
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const getToken =
    deps.getAccessToken ??
    (() => getAdcAccessToken({ gcloudPath: config.gcloudPath, adcHome: config.adcHome }));
  const sleepFn = deps.sleepFn ?? defaultSleep;
  const nowFn = deps.nowFn ?? Date.now;

  const instanceUrl = `${apiBase}/projects/${encodeURIComponent(config.project)}/zones/${encodeURIComponent(config.zone)}/instances/${encodeURIComponent(config.instance)}`;

  async function requestJson(
    method: 'GET' | 'POST',
    url: string,
  ): Promise<Record<string, unknown>> {
    const token = await getToken();
    let res: Response;
    try {
      res = await fetchFn(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
      });
    } catch {
      throw new PdfRouterError('gcp_vm_api_failed', { executor: 'gcp_windows_vm' });
    }

    if (res.status === 401 || res.status === 403) {
      throw new PdfRouterError('gcp_vm_auth_failed', {
        executor: 'gcp_windows_vm',
        httpStatus: res.status,
      });
    }
    if (!res.ok) {
      throw new PdfRouterError('gcp_vm_api_failed', {
        executor: 'gcp_windows_vm',
        httpStatus: res.status,
      });
    }

    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new PdfRouterError('gcp_vm_api_failed', {
        executor: 'gcp_windows_vm',
        httpStatus: res.status,
      });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new PdfRouterError('gcp_vm_api_failed', {
        executor: 'gcp_windows_vm',
        httpStatus: res.status,
      });
    }
    return body as Record<string, unknown>;
  }

  async function getStatus(): Promise<GcpVmInstanceInfo> {
    const data = await requestJson('GET', instanceUrl);
    return {
      name: typeof data.name === 'string' ? data.name : config.instance,
      project: config.project,
      zone: config.zone,
      status: normalizeVmStatus(data.status),
      machineType: basenameOfUrl(data.machineType),
      hasPublicIp: detectPublicIp(data.networkInterfaces),
    };
  }

  async function startInstance(): Promise<GcpVmOperationResult> {
    const data = await requestJson('POST', `${instanceUrl}/start`);
    return {
      operationName: typeof data.name === 'string' ? data.name : 'start',
      status: typeof data.status === 'string' ? data.status : 'RUNNING',
      targetStatus: 'RUNNING',
    };
  }

  async function stopInstance(): Promise<GcpVmOperationResult> {
    const data = await requestJson('POST', `${instanceUrl}/stop`);
    return {
      operationName: typeof data.name === 'string' ? data.name : 'stop',
      status: typeof data.status === 'string' ? data.status : 'RUNNING',
      targetStatus: 'TERMINATED',
    };
  }

  async function waitUntilRunning(
    options: WaitUntilRunningOptions = {},
  ): Promise<GcpVmInstanceInfo> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_VM_START_TIMEOUT_MS;
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_VM_POLL_INTERVAL_MS;
    const deadline = nowFn() + Math.max(1, timeoutMs);

    for (;;) {
      const info = await getStatus();
      if (info.status === 'RUNNING') {
        return info;
      }
      const remaining = deadline - nowFn();
      if (remaining <= 0) {
        throw new PdfRouterError('gcp_vm_start_timeout', { executor: 'gcp_windows_vm' });
      }
      await sleepFn(Math.min(pollIntervalMs, remaining));
    }
  }

  return {
    config: Object.freeze({ ...config }),
    getStatus,
    startInstance,
    stopInstance,
    waitUntilRunning,
  };
}
