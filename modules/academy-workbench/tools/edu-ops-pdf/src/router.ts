import { unlinkSync } from 'node:fs';
import {
  DEFAULT_IDLE_SHUTDOWN_MINUTES,
  DEFAULT_VM_POLL_INTERVAL_MS,
  DEFAULT_VM_START_TIMEOUT_MS,
  createGcpVmController,
  type GcpVmConfig,
  type GcpVmController,
  type GcpVmInstanceInfo,
  type GcpVmStatus,
} from './gcp-vm.ts';
import {
  PdfRouterError,
  assertValidNewOutputPath,
  buildReportInfo,
  commitVerifiedTempPdfAtomically,
  subOutputPath,
  writeVerifiedPdfAtomically,
  type PcCleanup,
  type PcReportType,
  type PdfExecutorKind,
  type PrintPrincipal,
  type ReportInfoKeys,
} from './pdf-verify.ts';
import {
  DEFAULT_PC_PROBE_TIMEOUT_SEC,
  MAX_SSH_CALLS_PER_PDF,
  createSshPdfTransport,
  type PdfEndpointConfig,
  type PdfTransport,
  type ProbeResult,
  type TransportPdfArtifact,
  type TransportRenderResult,
} from './transport.ts';

/**
 * 2-Tier Exact Vendor `.exe` PDF Router:
 *   - Tier 1 (Primary): Local Windows PC (`kcpalantir`, `packr@100.95.252.75`),
 *     fast 3s SSH probe -> 0s startup, $0 cost, 0s LMS flock, 0 GCP API calls.
 *   - Tier 2 (Fallback): On-Demand GCP Seoul (`asia-northeast3-a`) Windows Server VM,
 *     auto-started via GCP Compute Engine v1 REST API (ADC, zero stored keys),
 *     Tailscale-only SSH (zero public IP), 15m idle auto-shutdown stamp.
 *
 * Every rendered PDF is verified fail-closed before atomic link to `outputPath`:
 *   - `%PDF-` header
 *   - `Haru Free PDF Library` producer (PDF escapes decoded)
 *   - `<= 64 MiB` size bound
 *   - Exact SHA-256 checksum match
 */

export type PdfTarget = 'auto' | 'pc' | 'gcp';

export interface GcpTierConfig {
  endpoint: PdfEndpointConfig;
  vm: GcpVmConfig;
  startTimeoutMs?: number;
  sshReadyPollMs?: number;
  idleShutdownMinutes?: number;
}

export interface PdfRouterConfig {
  pc?: PdfEndpointConfig;
  gcp?: GcpTierConfig;
  pcProbeTimeoutSec?: number;
  noFallbackOnBusy?: boolean;
}

export interface PdfRouterDeps {
  transport?: PdfTransport;
  gcpVm?: GcpVmController;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
}

export interface RouterReportRequest {
  reportType: PcReportType;
  keys: ReportInfoKeys;
  blockData: Record<string, unknown>;
  outputPath: string;
  target?: PdfTarget;
  noFallbackOnBusy?: boolean;
}

export interface RouterPaperRequest {
  item: Record<string, unknown>;
  fromExamList: boolean;
  principal: PrintPrincipal;
  outputPath: string;
  target?: PdfTarget;
  noFallbackOnBusy?: boolean;
}

export interface RouterRenderedPdf {
  outputPath: string;
  sha256: string;
  bytes: number;
  pages: number;
  paperType?: string;
  producer: string;
}

export interface RouterRenderResult {
  status: 'rendered';
  kind: 'report' | 'paper';
  executor: PdfExecutorKind;
  targetRequested: PdfTarget;
  outputPath: string;
  sha256: string;
  bytes: number;
  pages: number;
  paperType?: string;
  producer: string;
  /** Present when a single paper render produces multiple PDFs (e.g. `create_answer: 1` yielding `similar` + `answer`). */
  pdfs?: RouterRenderedPdf[];
  pcCleanup: PcCleanup;
  escapedCharacters: number;
  sshCallCount: number;
  startupMs: number;
  renderMs: number;
  gcpVmStarted: boolean;
  idleShutdownMinutes?: number;
  idleShutdownDeadlineIso?: string;
  lmsFlockSeconds: 0;
}

export interface PdfRouterStatus {
  status: 'ok';
  preferredTier: PdfExecutorKind | 'none';
  idleShutdownMinutes: number;
  pc: {
    configured: boolean;
    target?: string;
    probe?: ProbeResult;
  };
  gcp: {
    configured: boolean;
    project?: string;
    zone?: string;
    instance?: string;
    target?: string;
    vm?: GcpVmInstanceInfo;
    probe?: ProbeResult;
  };
}

export interface VmStartResult {
  status: 'running';
  project: string;
  zone: string;
  instance: string;
  vmStatus: GcpVmStatus;
  startedVm: boolean;
  hasPublicIp: boolean;
  startupMs: number;
}

export interface VmStopResult {
  status: 'stopping' | 'terminated';
  project: string;
  zone: string;
  instance: string;
  vmStatus: GcpVmStatus;
  operationName?: string;
}

export interface PdfRouter {
  status(options?: { checkGcp?: boolean }): Promise<PdfRouterStatus>;
  renderReport(request: RouterReportRequest): Promise<RouterRenderResult>;
  renderPaper(request: RouterPaperRequest): Promise<RouterRenderResult>;
  vmStart(): Promise<VmStartResult>;
  vmStop(): Promise<VmStopResult>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

const STOPPED_VM_STATES: ReadonlySet<GcpVmStatus> = new Set([
  'TERMINATED',
  'STOPPED',
  'SUSPENDED',
]);

export function createPdfRouter(config: PdfRouterConfig, deps: PdfRouterDeps = {}): PdfRouter {
  const transport = deps.transport ?? createSshPdfTransport();
  const gcpVm = deps.gcpVm ?? (config.gcp ? createGcpVmController(config.gcp.vm) : undefined);
  const sleepFn = deps.sleepFn ?? defaultSleep;
  const nowFn = deps.nowFn ?? Date.now;
  const pcProbeTimeoutSec = config.pcProbeTimeoutSec ?? DEFAULT_PC_PROBE_TIMEOUT_SEC;
  const idleShutdownMinutes = config.gcp?.idleShutdownMinutes ?? DEFAULT_IDLE_SHUTDOWN_MINUTES;

  function requireGcp(): { tier: GcpTierConfig; vm: GcpVmController } {
    if (!config.gcp || !gcpVm) {
      throw new PdfRouterError('gcp_vm_not_configured');
    }
    return { tier: config.gcp, vm: gcpVm };
  }

  async function ensureGcpVmReady(): Promise<{
    endpoint: PdfEndpointConfig;
    startedVm: boolean;
    startupMs: number;
  }> {
    const { tier, vm } = requireGcp();
    const startMs = nowFn();
    const timeoutMs = tier.startTimeoutMs ?? DEFAULT_VM_START_TIMEOUT_MS;
    const pollMs = tier.sshReadyPollMs ?? DEFAULT_VM_POLL_INTERVAL_MS;
    const deadline = startMs + Math.max(1, timeoutMs);

    let info = await vm.getStatus();
    let startedVm = false;
    // Tier 2 is reachable over Tailscale only: a VM that carries a public IP is refused (R8).
    if (info.hasPublicIp) {
      throw new PdfRouterError('gcp_vm_public_ip', { executor: 'gcp_windows_vm' });
    }

    if (info.status !== 'RUNNING') {
      if (STOPPED_VM_STATES.has(info.status)) {
        await vm.startInstance();
        startedVm = true;
      }
      const remaining = deadline - nowFn();
      if (remaining <= 0) {
        throw new PdfRouterError('gcp_vm_start_timeout', { executor: 'gcp_windows_vm' });
      }
      info = await vm.waitUntilRunning({ timeoutMs: remaining, pollIntervalMs: pollMs });
    }

    // Wait for Tailscale SSH readiness on the GCP Windows VM (bounded timeout).
    for (;;) {
      const probe = await transport.probe(tier.endpoint, {
        connectTimeoutSec: Math.min(pcProbeTimeoutSec, 3),
      });
      if (probe.status === 'host_key_mismatch') {
        throw new PdfRouterError('pc_host_key_mismatch', { executor: 'gcp_windows_vm' });
      }
      if (probe.status === 'reachable') {
        return {
          endpoint: tier.endpoint,
          startedVm,
          startupMs: Math.max(0, nowFn() - startMs),
        };
      }
      const remaining = deadline - nowFn();
      if (remaining <= 0) {
        throw new PdfRouterError('gcp_vm_start_timeout', { executor: 'gcp_windows_vm' });
      }
      await sleepFn(Math.min(pollMs, remaining));
    }
  }

  async function selectTier(
    target: PdfTarget,
    noFallbackOnBusy: boolean,
  ): Promise<{
    executor: PdfExecutorKind;
    endpoint: PdfEndpointConfig;
    startedVm: boolean;
    startupMs: number;
  }> {
    if (target === 'pc') {
      if (!config.pc) {
        throw new PdfRouterError('pc_executor_not_configured');
      }
      const probe = await transport.probe(config.pc, { connectTimeoutSec: pcProbeTimeoutSec });
      if (probe.status === 'host_key_mismatch') {
        throw new PdfRouterError('pc_host_key_mismatch', { executor: 'pc_local' });
      }
      if (probe.status === 'busy') {
        throw new PdfRouterError('pc_busy', { executor: 'pc_local' });
      }
      if (probe.status !== 'reachable') {
        throw new PdfRouterError('pc_unreachable', { executor: 'pc_local' });
      }
      return {
        executor: 'pc_local',
        endpoint: config.pc,
        startedVm: false,
        startupMs: 0,
      };
    }

    if (target === 'gcp') {
      const ready = await ensureGcpVmReady();
      return {
        executor: 'gcp_windows_vm',
        endpoint: ready.endpoint,
        startedVm: ready.startedVm,
        startupMs: ready.startupMs,
      };
    }

    // `auto` mode: Tier 1 Local PC primary -> Tier 2 GCP Seoul Windows VM fallback.
    if (config.pc) {
      const probe = await transport.probe(config.pc, { connectTimeoutSec: pcProbeTimeoutSec });
      if (probe.status === 'reachable') {
        return {
          executor: 'pc_local',
          endpoint: config.pc,
          startedVm: false,
          startupMs: 0,
        };
      }
      if (probe.status === 'host_key_mismatch') {
        // Fail closed on host key drift; never silently fall back on MITM / key mismatch.
        throw new PdfRouterError('pc_host_key_mismatch', { executor: 'pc_local' });
      }
      if (probe.status === 'busy' && noFallbackOnBusy) {
        throw new PdfRouterError('pc_busy', { executor: 'pc_local' });
      }
      if (!config.gcp || !gcpVm) {
        throw new PdfRouterError(probe.status === 'busy' ? 'pc_busy' : 'pc_unreachable', {
          executor: 'pc_local',
        });
      }
    } else if (!config.gcp || !gcpVm) {
      throw new PdfRouterError('pc_executor_not_configured');
    }

    const ready = await ensureGcpVmReady();
    return {
      executor: 'gcp_windows_vm',
      endpoint: ready.endpoint,
      startedVm: ready.startedVm,
      startupMs: ready.startupMs,
    };
  }

  function finalizeOutputs(
    outputPath: string,
    transportResult: TransportRenderResult,
    executor: PdfExecutorKind,
  ): RouterRenderedPdf[] {
    const artifacts: TransportPdfArtifact[] =
      transportResult.pdfs && transportResult.pdfs.length > 0
        ? transportResult.pdfs
        : [
            {
              pdfBytes: transportResult.pdfBytes,
              tempFilePath: transportResult.tempFilePath,
              expectedSha256: transportResult.expectedSha256,
              pages: transportResult.pages,
              paperType: transportResult.paperType,
            },
          ];

    const cleanupRemainingTemps = () => {
      for (const art of artifacts) {
        if (art.tempFilePath) {
          try {
            unlinkSync(art.tempFilePath);
          } catch {
            // ignore
          }
        }
      }
    };

    if (
      !Number.isInteger(transportResult.sshCallCount) ||
      transportResult.sshCallCount < 1 ||
      transportResult.sshCallCount > MAX_SSH_CALLS_PER_PDF
    ) {
      cleanupRemainingTemps();
      throw new PdfRouterError('pc_executor_failed', {
        executor,
        pcCleanup: transportResult.pcCleanup,
      });
    }
    // A refusal of the local check (bad producer, checksum, size, output_exists) keeps the PC's cleanup state of the transport.
    const withCleanup = <T>(commit: () => T): T => {
      try {
        return commit();
      } catch (err) {
        cleanupRemainingTemps();
        if (err instanceof PdfRouterError && err.pcCleanup === undefined && transportResult.pcCleanup !== undefined) {
          throw new PdfRouterError(err.reasonCode, {
            executor: err.executor ?? executor,
            pcCleanup: transportResult.pcCleanup,
            pcDiagnostic: err.pcDiagnostic,
            httpStatus: err.httpStatus,
            evidenceLocator: err.evidenceLocator,
          });
        }
        throw err;
      }
    };

    return withCleanup(() => {
      // Fail closed before linking anything if any destination already exists.
      const targets = artifacts.map((_, idx) => subOutputPath(outputPath, idx));
      for (const target of targets) {
        assertValidNewOutputPath(target);
      }
      const committed: RouterRenderedPdf[] = [];
      // All or nothing (R11): a refusal of a later PDF (checksum, producer, size, output_exists) unlinks the
      // PDFs this call already linked, so no partial set is left at <output>.pdf, <output>-2.pdf, ...
      const unlinkCommitted = (): void => {
        for (const c of committed) {
          try {
            unlinkSync(c.outputPath);
          } catch {
            // already gone
          }
        }
      };
      try {
        for (let idx = 0; idx < artifacts.length; idx++) {
          const art = artifacts[idx]!;
          const target = targets[idx]!;
          if (art.pdfBytes !== undefined) {
            const verified = writeVerifiedPdfAtomically(target, art.pdfBytes, {
              expectedSha256: art.expectedSha256,
              executor,
            });
            committed.push({
              outputPath: target,
              sha256: verified.sha256,
              bytes: verified.bytes,
              pages: art.pages,
              paperType: art.paperType,
              producer: verified.producer,
            });
            continue;
          }
          if (art.tempFilePath !== undefined) {
            const verified = commitVerifiedTempPdfAtomically(art.tempFilePath, target, {
              expectedSha256: art.expectedSha256,
              executor,
            });
            committed.push({
              outputPath: target,
              sha256: verified.sha256,
              bytes: verified.bytes,
              pages: art.pages,
              paperType: art.paperType,
              producer: verified.producer,
            });
            continue;
          }
          throw new PdfRouterError('pc_output_invalid', {
            executor,
            pcCleanup: transportResult.pcCleanup,
            pcDiagnostic: { detailCode: 'pc_pdf_not_named' },
          });
        }
      } catch (err) {
        unlinkCommitted();
        throw err;
      }
      return committed;
    });
  }

  async function renderReport(request: RouterReportRequest): Promise<RouterRenderResult> {
    assertValidNewOutputPath(request.outputPath);
    // The input is checked before any tier is chosen (no probe, no VM start, no PC run on an input the exe cannot take).
    buildReportInfo(request.reportType, request.keys, request.blockData);
    const target: PdfTarget = request.target ?? 'auto';
    const noFallbackOnBusy = request.noFallbackOnBusy ?? config.noFallbackOnBusy ?? false;
    const selected = await selectTier(target, noFallbackOnBusy);

    const renderStart = nowFn();
    const stampIdleMinutes = selected.executor === 'gcp_windows_vm' ? idleShutdownMinutes : undefined;
    const tr = await transport.renderReport(selected.endpoint, {
      reportType: request.reportType,
      keys: request.keys,
      blockData: request.blockData,
      outputPath: request.outputPath,
      stampIdleMinutes,
      executor: selected.executor,
    });
    const committed = finalizeOutputs(request.outputPath, tr, selected.executor);
    const verified = committed[0]!;
    const renderMs = Math.max(0, nowFn() - renderStart);

    const idleDeadlineIso =
      selected.executor === 'gcp_windows_vm'
        ? (tr.idleShutdownDeadlineIso ??
          new Date(nowFn() + idleShutdownMinutes * 60_000).toISOString())
        : undefined;

    return {
      status: 'rendered',
      kind: 'report',
      executor: selected.executor,
      targetRequested: target,
      outputPath: request.outputPath,
      sha256: verified.sha256,
      bytes: verified.bytes,
      pages: tr.pages,
      paperType: tr.paperType ?? 'report',
      producer: verified.producer,
      pcCleanup: tr.pcCleanup,
      escapedCharacters: tr.escapedCharacters,
      sshCallCount: tr.sshCallCount,
      startupMs: selected.startupMs,
      renderMs,
      gcpVmStarted: selected.startedVm,
      ...(selected.executor === 'gcp_windows_vm'
        ? { idleShutdownMinutes, idleShutdownDeadlineIso: idleDeadlineIso }
        : {}),
      lmsFlockSeconds: 0,
    };
  }

  async function renderPaper(request: RouterPaperRequest): Promise<RouterRenderResult> {
    assertValidNewOutputPath(request.outputPath);
    if (request.item.create_answer === 1 || request.item.create_answer === '1') {
      assertValidNewOutputPath(subOutputPath(request.outputPath, 1));
    }
    const target: PdfTarget = request.target ?? 'auto';
    const noFallbackOnBusy = request.noFallbackOnBusy ?? config.noFallbackOnBusy ?? false;
    const selected = await selectTier(target, noFallbackOnBusy);

    const renderStart = nowFn();
    const stampIdleMinutes = selected.executor === 'gcp_windows_vm' ? idleShutdownMinutes : undefined;
    const tr = await transport.renderPaper(selected.endpoint, {
      item: request.item,
      fromExamList: request.fromExamList,
      principal: request.principal,
      outputPath: request.outputPath,
      stampIdleMinutes,
      executor: selected.executor,
    });
    const committed = finalizeOutputs(request.outputPath, tr, selected.executor);
    const first = committed[0]!;
    const renderMs = Math.max(0, nowFn() - renderStart);

    const idleDeadlineIso =
      selected.executor === 'gcp_windows_vm'
        ? (tr.idleShutdownDeadlineIso ??
          new Date(nowFn() + idleShutdownMinutes * 60_000).toISOString())
        : undefined;

    return {
      status: 'rendered',
      kind: 'paper',
      executor: selected.executor,
      targetRequested: target,
      outputPath: first.outputPath,
      sha256: first.sha256,
      bytes: first.bytes,
      pages: first.pages,
      paperType: first.paperType,
      producer: first.producer,
      ...(committed.length > 1 ? { pdfs: committed } : {}),
      pcCleanup: tr.pcCleanup,
      escapedCharacters: tr.escapedCharacters,
      sshCallCount: tr.sshCallCount,
      startupMs: selected.startupMs,
      renderMs,
      gcpVmStarted: selected.startedVm,
      ...(selected.executor === 'gcp_windows_vm'
        ? { idleShutdownMinutes, idleShutdownDeadlineIso: idleDeadlineIso }
        : {}),
      lmsFlockSeconds: 0,
    };
  }

  async function status(options: { checkGcp?: boolean } = {}): Promise<PdfRouterStatus> {
    const pcInfo: PdfRouterStatus['pc'] = {
      configured: Boolean(config.pc),
      ...(config.pc ? { target: config.pc.target } : {}),
    };
    if (config.pc) {
      pcInfo.probe = await transport.probe(config.pc, { connectTimeoutSec: pcProbeTimeoutSec });
    }

    const gcpInfo: PdfRouterStatus['gcp'] = {
      configured: Boolean(config.gcp && gcpVm),
      ...(config.gcp
        ? {
            project: config.gcp.vm.project,
            zone: config.gcp.vm.zone,
            instance: config.gcp.vm.instance,
            target: config.gcp.endpoint.target,
          }
        : {}),
    };

    const shouldCheckGcp = options.checkGcp ?? pcInfo.probe?.status !== 'reachable';
    if (config.gcp && gcpVm && shouldCheckGcp) {
      gcpInfo.vm = await gcpVm.getStatus();
      if (gcpInfo.vm.status === 'RUNNING') {
        gcpInfo.probe = await transport.probe(config.gcp.endpoint, {
          connectTimeoutSec: pcProbeTimeoutSec,
        });
      }
    }

    let preferredTier: PdfExecutorKind | 'none' = 'none';
    if (pcInfo.probe?.status === 'reachable') {
      preferredTier = 'pc_local';
    } else if (config.gcp && gcpVm) {
      preferredTier = 'gcp_windows_vm';
    }

    return {
      status: 'ok',
      preferredTier,
      idleShutdownMinutes,
      pc: pcInfo,
      gcp: gcpInfo,
    };
  }

  async function vmStart(): Promise<VmStartResult> {
    const { tier, vm } = requireGcp();
    const startMs = nowFn();
    let info = await vm.getStatus();
    let startedVm = false;
    if (info.status !== 'RUNNING') {
      if (STOPPED_VM_STATES.has(info.status)) {
        await vm.startInstance();
        startedVm = true;
      }
      info = await vm.waitUntilRunning({
        timeoutMs: tier.startTimeoutMs ?? DEFAULT_VM_START_TIMEOUT_MS,
        pollIntervalMs: tier.sshReadyPollMs ?? DEFAULT_VM_POLL_INTERVAL_MS,
      });
    }
    return {
      status: 'running',
      project: tier.vm.project,
      zone: tier.vm.zone,
      instance: tier.vm.instance,
      vmStatus: info.status,
      startedVm,
      hasPublicIp: info.hasPublicIp,
      startupMs: Math.max(0, nowFn() - startMs),
    };
  }

  async function vmStop(): Promise<VmStopResult> {
    const { tier, vm } = requireGcp();
    const info = await vm.getStatus();
    if (info.status === 'TERMINATED' || info.status === 'STOPPED') {
      return {
        status: 'terminated',
        project: tier.vm.project,
        zone: tier.vm.zone,
        instance: tier.vm.instance,
        vmStatus: info.status,
      };
    }
    const op = await vm.stopInstance();
    return {
      status: 'stopping',
      project: tier.vm.project,
      zone: tier.vm.zone,
      instance: tier.vm.instance,
      vmStatus: info.status,
      operationName: op.operationName,
    };
  }

  return {
    status,
    renderReport,
    renderPaper,
    vmStart,
    vmStop,
  };
}
