import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parsePdfEnvFile, resolvePdfEnv, runCli } from '../src/cli.ts';
import {
  DEFAULT_GCP_INSTANCE,
  DEFAULT_GCP_PROJECT,
  DEFAULT_GCP_ZONE,
  createGcpVmController,
  type GcpVmController,
  type GcpVmInstanceInfo,
  type GcpVmStatus,
} from '../src/gcp-vm.ts';
import {
  MAX_PDF_BYTES,
  PC_PDF_PRODUCER,
  PdfRouterError,
  buildPdfInfo,
  buildReportInfo,
  commitVerifiedTempPdfAtomically,
  cp949JsonText,
  encodeCp949,
  extractPdfProducer,
  formativeInputGaps,
  sha256Hex,
  verifyPdfBytes,
} from '../src/pdf-verify.ts';
import { createPdfRouter, type PdfRouterConfig } from '../src/router.ts';
import {
  DEFAULT_EXE_DIR,
  DEFAULT_PC_TARGET,
  buildPaperPowerShellScript,
  buildReportPowerShellScript,
  buildSshArgv,
  createSshPdfTransport,
  pcPdfTypeWord,
  pcResultWord,
  type PaperRenderRequest,
  type PdfEndpointConfig,
  type PdfTransport,
  type ProbeResult,
  type ReportRenderRequest,
  type TransportRenderResult,
} from '../src/transport.ts';

function makeValidHaruPdf(options: { octalEscaped?: boolean; bodyTag?: string } = {}): Buffer {
  const producer = options.octalEscaped
    ? 'Haru\\040Free\\040PDF\\040Library'
    : 'Haru Free PDF Library';
  const tag = options.bodyTag ?? 'sample-page';
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Producer (${producer}) /Title (${tag}) >>\nendobj\n%%EOF\n`,
    'latin1',
  );
}

/** A synthetic formative input with every part StudyQReport reads (block1 columns 1-4 and a row in block1..block13). */
function completeFormative(): Record<string, unknown> {
  const b: Record<string, unknown> = { block1: [{ '1': 'x', '2': '2040.01.16', '3': 'Invented', '4': 'https://storage.invalid/logo.png' }] };
  for (let n = 2; n <= 13; n++) b['block' + n] = [{ '1': '1' }];
  return b;
}

const PC_ENDPOINT: PdfEndpointConfig = {
  target: DEFAULT_PC_TARGET,
  identityFile: '/etc/academy-pdf/id_ed25519',
  knownHostsFile: '/etc/academy-pdf/known_hosts',
  exeDir: DEFAULT_EXE_DIR,
};

const GCP_ENDPOINT: PdfEndpointConfig = {
  target: 'gcp-pdf@100.88.77.66',
  identityFile: '/etc/academy-pdf/id_ed25519',
  knownHostsFile: '/etc/academy-pdf/known_hosts',
  exeDir: DEFAULT_EXE_DIR,
};

const BASE_CONFIG: PdfRouterConfig = {
  pc: PC_ENDPOINT,
  gcp: {
    endpoint: GCP_ENDPOINT,
    vm: {
      project: DEFAULT_GCP_PROJECT,
      zone: DEFAULT_GCP_ZONE,
      instance: DEFAULT_GCP_INSTANCE,
    },
    startTimeoutMs: 10_000,
    sshReadyPollMs: 1,
    idleShutdownMinutes: 15,
  },
  pcProbeTimeoutSec: 3,
};

const SAMPLE_PAPER_ITEM: Record<string, unknown> = {
  print_type: 'each',
  paper_type: 'test',
  add_answer: '0',
  add_code: '1',
  add_difficulty: '1',
  add_explain: '0',
  add_pat: '1',
  add_incorrect_comment: '0',
  exam_dispose_type: '1',
  exam_spacer: '1',
  exam_list: [{ exam_no: 10001, exam_size_list: '[1,2]' }],
};

class FakeGcpVm implements GcpVmController {
  readonly config = BASE_CONFIG.gcp!.vm;
  statusSequence: GcpVmStatus[];
  currentStatus: GcpVmStatus;
  getStatusCalls = 0;
  startCalls = 0;
  stopCalls = 0;
  waitCalls = 0;
  hasPublicIp = false;

  constructor(initialStatus: GcpVmStatus, afterStartSequence: GcpVmStatus[] = ['RUNNING']) {
    this.currentStatus = initialStatus;
    this.statusSequence = [...afterStartSequence];
  }

  async getStatus(): Promise<GcpVmInstanceInfo> {
    this.getStatusCalls++;
    return {
      name: this.config.instance,
      project: this.config.project,
      zone: this.config.zone,
      status: this.currentStatus,
      machineType: 'e2-medium',
      hasPublicIp: this.hasPublicIp,
    };
  }

  async startInstance() {
    this.startCalls++;
    if (this.statusSequence.length > 0) {
      this.currentStatus = this.statusSequence.shift()!;
    } else {
      this.currentStatus = 'RUNNING';
    }
    return { operationName: 'op-start-1', status: 'RUNNING', targetStatus: 'RUNNING' as const };
  }

  async stopInstance() {
    this.stopCalls++;
    this.currentStatus = 'TERMINATED';
    return { operationName: 'op-stop-1', status: 'RUNNING', targetStatus: 'TERMINATED' as const };
  }

  async waitUntilRunning() {
    this.waitCalls++;
    while (this.currentStatus !== 'RUNNING') {
      if (this.statusSequence.length === 0) {
        throw new PdfRouterError('gcp_vm_start_timeout', { executor: 'gcp_windows_vm' });
      }
      this.currentStatus = this.statusSequence.shift()!;
    }
    return this.getStatus();
  }
}

class FakeSshTransport implements PdfTransport {
  pcProbeQueue: ProbeResult['status'][];
  gcpProbeQueue: ProbeResult['status'][];
  pcProbeCalls = 0;
  gcpProbeCalls = 0;
  renderCalls: Array<{ target: string; kind: 'report' | 'paper'; stampIdleMinutes?: number }> = [];
  nextPdfBytes: Uint8Array = makeValidHaruPdf();
  overrideExpectedSha256?: string;
  overrideSshCallCount = 1;
  overridePages = 2;

  constructor(
    pcStatuses: ProbeResult['status'][] = ['reachable'],
    gcpStatuses: ProbeResult['status'][] = ['reachable'],
  ) {
    this.pcProbeQueue = [...pcStatuses];
    this.gcpProbeQueue = [...gcpStatuses];
  }

  async probe(endpoint: PdfEndpointConfig): Promise<ProbeResult> {
    if (endpoint.target === PC_ENDPOINT.target) {
      this.pcProbeCalls++;
      const st =
        this.pcProbeQueue.length > 1 ? this.pcProbeQueue.shift()! : (this.pcProbeQueue[0] ?? 'unreachable');
      return { status: st, latencyMs: 12 };
    }
    this.gcpProbeCalls++;
    const st =
      this.gcpProbeQueue.length > 1 ? this.gcpProbeQueue.shift()! : (this.gcpProbeQueue[0] ?? 'unreachable');
    return { status: st, latencyMs: 18 };
  }

  private buildResult(stampIdleMinutes?: number): TransportRenderResult {
    const bytes = this.nextPdfBytes;
    return {
      pdfBytes: bytes,
      expectedSha256: this.overrideExpectedSha256 ?? sha256Hex(bytes),
      pages: this.overridePages,
      paperType: 'report',
      pcCleanup: 'done',
      escapedCharacters: 0,
      sshCallCount: this.overrideSshCallCount,
      ...(stampIdleMinutes
        ? { idleShutdownDeadlineIso: new Date(Date.UTC(2026, 11, 8, 13, 15, 0)).toISOString() }
        : {}),
    };
  }

  async renderReport(
    endpoint: PdfEndpointConfig,
    request: ReportRenderRequest,
  ): Promise<TransportRenderResult> {
    this.renderCalls.push({
      target: endpoint.target,
      kind: 'report',
      stampIdleMinutes: request.stampIdleMinutes,
    });
    return this.buildResult(request.stampIdleMinutes);
  }

  async renderPaper(
    endpoint: PdfEndpointConfig,
    request: PaperRenderRequest,
  ): Promise<TransportRenderResult> {
    this.renderCalls.push({
      target: endpoint.target,
      kind: 'paper',
      stampIdleMinutes: request.stampIdleMinutes,
    });
    return { ...this.buildResult(request.stampIdleMinutes), paperType: 'test' };
  }
}

let tempDir = '';

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'edu-ops-pdf-test-'));
});

afterEach(() => {
  if (tempDir && existsSync(tempDir)) {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

describe('2-Tier PDF Router (PC Primary + GCP Seoul Windows VM Fallback)', () => {
  test('auto mode with PC online runs on PC with 0 GCP API calls and verifies Haru PDF + SHA-256', async () => {
    const transport = new FakeSshTransport(['reachable'], ['reachable']);
    const gcpVm = new FakeGcpVm('TERMINATED');
    const router = createPdfRouter(BASE_CONFIG, {
      transport,
      gcpVm,
      sleepFn: async () => {},
    });

    const outPath = join(tempDir, 'report-pc-primary.pdf');
    const res = await router.renderReport({
      reportType: 'course_book',
      keys: { studentKey: '77001' },
      blockData: { block1: [{ '1': 'ok' }] },
      outputPath: outPath,
      target: 'auto',
    });

    expect(res.status).toBe('rendered');
    expect(res.executor).toBe('pc_local');
    expect(res.startupMs).toBe(0);
    expect(res.gcpVmStarted).toBe(false);
    expect(res.lmsFlockSeconds).toBe(0);
    expect(res.producer).toBe(PC_PDF_PRODUCER);
    expect(res.sha256).toBe(sha256Hex(transport.nextPdfBytes));
    expect(res.sshCallCount).toBe(1);
    expect(res.idleShutdownDeadlineIso).toBeUndefined();

    // ZERO GCP Compute Engine API calls when local PC is online!
    expect(gcpVm.getStatusCalls).toBe(0);
    expect(gcpVm.startCalls).toBe(0);
    expect(gcpVm.waitCalls).toBe(0);
    expect(transport.pcProbeCalls).toBe(1);
    expect(transport.gcpProbeCalls).toBe(0);
    expect(transport.renderCalls).toEqual([{ target: PC_ENDPOINT.target, kind: 'report', stampIdleMinutes: undefined }]);

    // Verify atomic file written and zero leftover .tmp files
    expect(readFileSync(outPath)).toEqual(Buffer.from(transport.nextPdfBytes));
    expect(readdirSync(tempDir)).toEqual(['report-pc-primary.pdf']);
  });

  test('auto mode with PC offline auto-starts TERMINATED GCP VM, waits for RUNNING + SSH, renders paper, and stamps 15m idle deadline', async () => {
    const transport = new FakeSshTransport(
      ['unreachable'],
      ['unreachable', 'unreachable', 'reachable'],
    );
    transport.nextPdfBytes = makeValidHaruPdf({ octalEscaped: true, bodyTag: 'monthly-exam-1161' });
    const gcpVm = new FakeGcpVm('TERMINATED', ['PROVISIONING', 'STAGING', 'RUNNING']);
    let fakeClock = Date.UTC(2026, 11, 8, 13, 0, 0);

    const router = createPdfRouter(BASE_CONFIG, {
      transport,
      gcpVm,
      sleepFn: async () => {
        fakeClock += 500;
      },
      nowFn: () => fakeClock,
    });

    const outPath = join(tempDir, 'monthly-exam-gcp-fallback.pdf');
    const res = await router.renderPaper({
      item: SAMPLE_PAPER_ITEM,
      fromExamList: true,
      principal: { schoolKey: '88001', teacherKey: '90001' },
      outputPath: outPath,
      target: 'auto',
    });

    expect(res.status).toBe('rendered');
    expect(res.kind).toBe('paper');
    expect(res.executor).toBe('gcp_windows_vm');
    expect(res.gcpVmStarted).toBe(true);
    expect(res.producer).toBe(PC_PDF_PRODUCER);
    expect(res.sha256).toBe(sha256Hex(transport.nextPdfBytes));
    expect(res.idleShutdownMinutes).toBe(15);
    expect(res.idleShutdownDeadlineIso).toBe('2026-12-08T13:15:00.000Z');
    expect(res.lmsFlockSeconds).toBe(0);

    expect(transport.pcProbeCalls).toBe(1);
    expect(gcpVm.getStatusCalls).toBeGreaterThanOrEqual(1);
    expect(gcpVm.startCalls).toBe(1);
    expect(gcpVm.waitCalls).toBe(1);
    expect(transport.gcpProbeCalls).toBe(3);
    expect(transport.renderCalls).toEqual([
      { target: GCP_ENDPOINT.target, kind: 'paper', stampIdleMinutes: 15 },
    ]);
    expect(existsSync(outPath)).toBe(true);
  });

  test('auto mode with PC offline and GCP VM already RUNNING skips startInstance and renders immediately', async () => {
    const transport = new FakeSshTransport(['unreachable'], ['reachable']);
    const gcpVm = new FakeGcpVm('RUNNING');
    const router = createPdfRouter(BASE_CONFIG, {
      transport,
      gcpVm,
      sleepFn: async () => {},
    });

    const outPath = join(tempDir, 'report-gcp-warm.pdf');
    const res = await router.renderReport({
      reportType: 'cism',
      keys: {},
      blockData: { block1: [{ '1': '0' }] },
      outputPath: outPath,
      target: 'auto',
    });

    expect(res.executor).toBe('gcp_windows_vm');
    expect(res.gcpVmStarted).toBe(false);
    expect(gcpVm.getStatusCalls).toBe(1);
    expect(gcpVm.startCalls).toBe(0);
    expect(gcpVm.waitCalls).toBe(0);
    expect(transport.gcpProbeCalls).toBe(1);
    expect(existsSync(outPath)).toBe(true);
  });

  test('--target pc refuses cleanly with pc_unreachable and makes 0 GCP API calls', async () => {
    const transport = new FakeSshTransport(['unreachable'], ['reachable']);
    const gcpVm = new FakeGcpVm('TERMINATED');
    const router = createPdfRouter(BASE_CONFIG, { transport, gcpVm });

    const outPath = join(tempDir, 'report-pc-only.pdf');
    await expect(
      router.renderReport({
        reportType: 'diag',
        keys: { testingNo: '901', studentKey: '77001' },
        blockData: { block1: [] },
        outputPath: outPath,
        target: 'pc',
      }),
    ).rejects.toMatchObject({ reasonCode: 'pc_unreachable' });

    expect(transport.pcProbeCalls).toBe(1);
    expect(gcpVm.getStatusCalls).toBe(0);
    expect(gcpVm.startCalls).toBe(0);
    expect(existsSync(outPath)).toBe(false);
  });

  test('--target gcp bypasses PC probe completely and starts stopped GCP VM', async () => {
    const transport = new FakeSshTransport(['reachable'], ['reachable']);
    const gcpVm = new FakeGcpVm('TERMINATED', ['RUNNING']);
    const router = createPdfRouter(BASE_CONFIG, {
      transport,
      gcpVm,
      sleepFn: async () => {},
    });

    const outPath = join(tempDir, 'report-gcp-explicit.pdf');
    const res = await router.renderReport({
      reportType: 'formative',
      keys: { testingNo: '902', studentKey: '77001' },
      blockData: completeFormative(),
      outputPath: outPath,
      target: 'gcp',
    });

    expect(res.executor).toBe('gcp_windows_vm');
    expect(res.targetRequested).toBe('gcp');
    expect(res.gcpVmStarted).toBe(true);
    expect(transport.pcProbeCalls).toBe(0);
    expect(gcpVm.startCalls).toBe(1);
    expect(transport.renderCalls[0]?.target).toBe(GCP_ENDPOINT.target);
  });

  test('auto mode respects noFallbackOnBusy and fails closed on host_key_mismatch', async () => {
    const busyTransport = new FakeSshTransport(['busy'], ['reachable']);
    const gcpVm = new FakeGcpVm('RUNNING');
    const router = createPdfRouter(BASE_CONFIG, { transport: busyTransport, gcpVm });

    await expect(
      router.renderReport({
        reportType: 'course_book',
        keys: {},
        blockData: {},
        outputPath: join(tempDir, 'busy-refused.pdf'),
        target: 'auto',
        noFallbackOnBusy: true,
      }),
    ).rejects.toMatchObject({ reasonCode: 'pc_busy' });
    expect(gcpVm.getStatusCalls).toBe(0);

    // Without noFallbackOnBusy, busy local PC falls back to Tier 2 GCP VM
    const fallbackRes = await router.renderReport({
      reportType: 'course_book',
      keys: {},
      blockData: {},
      outputPath: join(tempDir, 'busy-fallback.pdf'),
      target: 'auto',
      noFallbackOnBusy: false,
    });
    expect(fallbackRes.executor).toBe('gcp_windows_vm');

    // Host key mismatch MUST fail closed (never silently fall back)
    const mitmTransport = new FakeSshTransport(['host_key_mismatch'], ['reachable']);
    const gcpVm2 = new FakeGcpVm('RUNNING');
    const router2 = createPdfRouter(BASE_CONFIG, { transport: mitmTransport, gcpVm: gcpVm2 });
    await expect(
      router2.renderReport({
        reportType: 'course_book',
        keys: {},
        blockData: {},
        outputPath: join(tempDir, 'host-key-drift.pdf'),
        target: 'auto',
      }),
    ).rejects.toMatchObject({ reasonCode: 'pc_host_key_mismatch' });
    expect(gcpVm2.getStatusCalls).toBe(0);
  });

  test('times out cleanly with gcp_vm_start_timeout if Tailscale SSH never becomes ready', async () => {
    const transport = new FakeSshTransport(['unreachable'], ['unreachable']);
    const gcpVm = new FakeGcpVm('RUNNING');
    let clock = 1_000_000;
    const router = createPdfRouter(
      {
        ...BASE_CONFIG,
        gcp: { ...BASE_CONFIG.gcp!, startTimeoutMs: 50, sshReadyPollMs: 20 },
      },
      {
        transport,
        gcpVm,
        sleepFn: async (ms) => {
          clock += ms;
        },
        nowFn: () => clock,
      },
    );

    await expect(
      router.renderReport({
        reportType: 'course_book',
        keys: {},
        blockData: {},
        outputPath: join(tempDir, 'timeout.pdf'),
        target: 'gcp',
      }),
    ).rejects.toMatchObject({ reasonCode: 'gcp_vm_start_timeout' });
  });

  test('refuses corrupt PDFs fail-closed (missing %PDF-, non-Haru producer, SHA-256 mismatch, >64MiB, output_exists)', async () => {
    const gcpVm = new FakeGcpVm('TERMINATED');

    // 1. Missing %PDF- header
    const tBadHeader = new FakeSshTransport(['reachable']);
    tBadHeader.nextPdfBytes = Buffer.from('NOT-A-PDF /Producer (Haru Free PDF Library)', 'latin1');
    const r1 = createPdfRouter(BASE_CONFIG, { transport: tBadHeader, gcpVm });
    const p1 = join(tempDir, 'bad-header.pdf');
    await expect(
      r1.renderReport({ reportType: 'course_book', keys: {}, blockData: {}, outputPath: p1 }),
    ).rejects.toMatchObject({
      reasonCode: 'pc_output_invalid',
      pcDiagnostic: { detailCode: 'pc_pdf_header_or_producer_invalid' },
    });
    expect(existsSync(p1)).toBe(false);

    // 2. Wrong producer (Linux/Chromium approximation rejected)
    const tWrongProducer = new FakeSshTransport(['reachable']);
    tWrongProducer.nextPdfBytes = Buffer.from('%PDF-1.4\n/Producer (Chromium)\n%%EOF\n', 'latin1');
    const r2 = createPdfRouter(BASE_CONFIG, { transport: tWrongProducer, gcpVm });
    const p2 = join(tempDir, 'wrong-producer.pdf');
    await expect(
      r2.renderReport({ reportType: 'course_book', keys: {}, blockData: {}, outputPath: p2 }),
    ).rejects.toMatchObject({
      reasonCode: 'pc_output_invalid',
      pcDiagnostic: { detailCode: 'pc_pdf_header_or_producer_invalid' },
    });
    expect(existsSync(p2)).toBe(false);

    // 3. SHA-256 checksum mismatch
    const tBadSha = new FakeSshTransport(['reachable']);
    tBadSha.nextPdfBytes = makeValidHaruPdf();
    tBadSha.overrideExpectedSha256 = '0'.repeat(64);
    const r3 = createPdfRouter(BASE_CONFIG, { transport: tBadSha, gcpVm });
    const p3 = join(tempDir, 'bad-sha.pdf');
    await expect(
      r3.renderReport({ reportType: 'course_book', keys: {}, blockData: {}, outputPath: p3 }),
    ).rejects.toMatchObject({
      reasonCode: 'pc_output_invalid',
      pcDiagnostic: { detailCode: 'pc_pdf_checksum_mismatch' },
    });
    expect(existsSync(p3)).toBe(false);

    // 4. Existing outputPath refused before any probe or GCP call
    const existingPath = join(tempDir, 'already-there.pdf');
    writeFileSync(existingPath, 'keep-me');
    const tExisting = new FakeSshTransport(['reachable']);
    const r4 = createPdfRouter(BASE_CONFIG, { transport: tExisting, gcpVm });
    await expect(
      r4.renderReport({ reportType: 'course_book', keys: {}, blockData: {}, outputPath: existingPath }),
    ).rejects.toMatchObject({ reasonCode: 'output_exists' });
    expect(tExisting.pcProbeCalls).toBe(0);
    expect(readFileSync(existingPath, 'utf8')).toBe('keep-me');

    // 5. > 64 MiB bound rejected
    const oversized = new Uint8Array(MAX_PDF_BYTES + 1);
    oversized.set(Buffer.from('%PDF-1.4\n/Producer (Haru Free PDF Library)\n', 'latin1'), 0);
    expect(() => verifyPdfBytes(oversized)).toThrow(PdfRouterError);

    // Zero leftover temp files in tempDir
    expect(readdirSync(tempDir)).toEqual(['already-there.pdf']);
  });
});

describe('Task 3: the versioned Haru producer, the formative input check and the CLI failure detail', () => {
  test('a StudyQReport PDF whose producer carries the library version is accepted (Haru Free PDF Library 2.0.8)', async () => {
    // StudyQReport writes /Producer (Haru\040Free\040PDF\040Library\0402.0.8); an exact match refused every real report.
    const versioned = Buffer.from('%PDF-1.3\n1 0 obj\n<< /Producer (Haru\\040Free\\040PDF\\040Library\\0402.0.8) >>\nendobj\n%%EOF\n', 'latin1');
    expect(extractPdfProducer(versioned)).toBe('Haru Free PDF Library 2.0.8');
    expect(verifyPdfBytes(versioned).producer).toBe('Haru Free PDF Library 2.0.8');
    const transport = new FakeSshTransport(['reachable']);
    transport.nextPdfBytes = versioned;
    const router = createPdfRouter(BASE_CONFIG, { transport, gcpVm: new FakeGcpVm('TERMINATED') });
    const out = join(tempDir, 'course-book-208.pdf');
    const res = await router.renderReport({ reportType: 'course_book', keys: {}, blockData: { block1: [{ '1': 'ok' }] }, outputPath: out, target: 'pc' });
    expect(res).toMatchObject({ status: 'rendered', producer: 'Haru Free PDF Library 2.0.8' });
    // Another producer that merely contains the name is still refused, with the locator of the check.
    expect(() => verifyPdfBytes(Buffer.from('%PDF-1.4\n/Producer (Not Haru Free PDF Library)\n', 'latin1'))).toThrow(PdfRouterError);
    try { verifyPdfBytes(Buffer.from('%PDF-1.4\n/Producer (Chromium)\n', 'latin1')); } catch (e) {
      expect((e as PdfRouterError).evidenceLocator).toBe('edu-ops-pdf/src/pdf-verify.ts:verifyPdfBytes');
    }
  });

  test('a formative input without what StudyQReport reads is refused before any probe or PC run', async () => {
    const transport = new FakeSshTransport(['reachable']);
    const gcpVm = new FakeGcpVm('TERMINATED');
    const router = createPdfRouter(BASE_CONFIG, { transport, gcpVm });
    const faView = { block1: [{ '1': 'Invented unit test' }], block2: [], block10: [{ '1': '1', '4': null }] };
    await expect(router.renderReport({ reportType: 'formative', keys: { testingNo: '901' }, blockData: faView, outputPath: join(tempDir, 'fa.pdf'), target: 'auto' }))
      .rejects.toMatchObject({ reasonCode: 'formative_source_incomplete', evidenceLocator: 'edu-ops-pdf/src/pdf-verify.ts:formativeInputGaps' });
    expect(transport.pcProbeCalls).toBe(0);
    expect(transport.renderCalls).toEqual([]);
    expect(gcpVm.getStatusCalls).toBe(0);
    expect(formativeInputGaps(faView)).toEqual(['block2', 'block3', 'block4', 'block5', 'block6', 'block7', 'block8', 'block9', 'block11', 'block12', 'block13', 'block1.2', 'block1.3', 'block1.4']);
    const complete: Record<string, unknown> = { block1: [{ '1': 'x', '2': '2040.01.16', '3': 'Invented', '4': 'https://storage.invalid/logo.png' }] };
    for (let n = 2; n <= 13; n++) complete['block' + n] = [{ '1': '1' }];
    expect(formativeInputGaps(complete)).toEqual([]);
  });

  test('review 270 R1: pdfTypes are fixed words; a local refusal keeps pcCleanup; the temp check names its own locator; padded inputs stay gaps', async () => {
    // Finding 1: a free-text pdf_type never leaves as text.
    expect(['report', 'Invented free text', 7, null, ['x']].map((t) => pcPdfTypeWord({ pdf_type: t }))).toEqual(['report', 'string', 'number', 'object', 'object']);
    expect(pcPdfTypeWord('report')).toBe('non_object');
    // Finding 2a: the PC cleaned up (done), then the local producer check refused: pcCleanup stays in the answer.
    const transport = new FakeSshTransport(['reachable']);
    transport.nextPdfBytes = Buffer.from('%PDF-1.4\n/Producer (Chromium)\n%%EOF\n', 'latin1');
    const router = createPdfRouter(BASE_CONFIG, { transport, gcpVm: new FakeGcpVm('TERMINATED') });
    await expect(router.renderReport({ reportType: 'course_book', keys: {}, blockData: {}, outputPath: join(tempDir, 'r1.pdf'), target: 'pc' }))
      .rejects.toMatchObject({ reasonCode: 'pc_output_invalid', pcCleanup: 'done', evidenceLocator: 'edu-ops-pdf/src/pdf-verify.ts:verifyPdfBytes' });
    // Finding 2b: an empty streamed temp file is refused by commitVerifiedTempPdfAtomically under its own locator.
    const tmp = join(tempDir, '.pc-executor-0011223344556677.tmp');
    writeFileSync(tmp, '');
    let caught: unknown;
    try { commitVerifiedTempPdfAtomically(tmp, join(tempDir, 'r2.pdf')); } catch (e) { caught = e; }
    expect(caught).toMatchObject({ reasonCode: 'pc_output_invalid', evidenceLocator: 'edu-ops-pdf/src/pdf-verify.ts:commitVerifiedTempPdfAtomically' });
    expect(existsSync(tmp)).toBe(false);
    // Finding 3: an array as a row and a whitespace-only block1 column are gaps.
    const padded = completeFormative();
    padded.block2 = [[]];
    (padded.block1 as Array<Record<string, unknown>>)[0]['4'] = '   ';
    expect(formativeInputGaps(padded)).toEqual(['block2', 'block1.4']);
  });

  test('a PdfRouterError with a pcDiagnostic carries an evidenceLocator into the CLI answer', () => {
    const e = new PdfRouterError('pc_executor_failed', { executor: 'pc_local', pcCleanup: 'done', pcDiagnostic: { detailCode: 'pc_result_not_ok', resultStatus: 'absent', pdfListCount: null, pdfTypes: [] } });
    expect(e.evidenceLocator).toBe('edu-ops-pdf/src/transport.ts:render');
    expect(new PdfRouterError('pc_unreachable').evidenceLocator).toBeUndefined();
    expect(pcResultWord('fail')).toBe('fail');
    expect(pcResultWord('Invented free text with spaces')).toBe('string');
    expect(pcResultWord(undefined)).toBe('undefined');
  });
});

describe('PDF verification, CP949 encoding, and SSH argv helpers', () => {
  test('decodes octal and hex PDF /Producer strings and escapes non-CP949 Unicode', () => {
    expect(extractPdfProducer(makeValidHaruPdf({ octalEscaped: true }))).toBe(PC_PDF_PRODUCER);
    const hexProducer = Buffer.from(PC_PDF_PRODUCER, 'latin1').toString('hex');
    const hexPdf = Buffer.from(`%PDF-1.4\n/Producer <${hexProducer}>\n%%EOF\n`, 'latin1');
    expect(extractPdfProducer(hexPdf)).toBe(PC_PDF_PRODUCER);

    const escaped = cp949JsonText('수학 평가\u207a');
    expect(escaped.escaped).toBe(1);
    expect(escaped.text).toBe('수학 평가\\u207a');
    expect(encodeCp949(escaped.text).length).toBeGreaterThan(0);

    const report = buildReportInfo('course_book', { studentKey: '77001' }, { note: '가\u207a' });
    expect(report.escaped).toBe(1);
    expect(report.text).toContain('"report_type":22');
    expect(report.text).toContain('"pri_no":77001');

    // formative null cells are sent as "" (parity with academy-mcp reportInfo, spec pc-executor R13); other types stay verbatim.
    const nullBlock = { ...completeFormative(), block10: [{ '1': '1', '4': null }] };
    expect(buildReportInfo('formative', { testingNo: '901', studentKey: '770011' }, nullBlock).text).toContain('"block10":[{"1":"1","4":""}]');
    expect(buildReportInfo('diag', { testingNo: '901', studentKey: '770011' }, nullBlock).text).toContain('"block10":[{"1":"1","4":null}]');

    const pdfInfo = buildPdfInfo(
      SAMPLE_PAPER_ITEM,
      { schoolKey: '88001', teacherKey: '90001' },
      '1700000000000',
      { fromExamList: true },
    );
    expect(pdfInfo.text).toContain('"sk":88001,"uk":90001');

    const argv = buildSshArgv({
      connectTimeoutSec: 3,
      identityFile: '/etc/academy-pdf/id_ed25519',
      knownHostsFile: '/etc/academy-pdf/known_hosts',
      streaming: true,
    });
    expect(argv).toContain('StrictHostKeyChecking=yes');
    expect(argv).toContain('BatchMode=yes');
    expect(argv).toContain('ConnectTimeout=3');
    expect(argv).toContain('ServerAliveInterval=15');
    expect(argv).toContain('-F');
  });

  test('PowerShell scripts omit post-END $ack ReadLine wait and streaming SSH sends stdinFrame immediately with EOF', async () => {
    const reportScript = buildReportPowerShellScript(DEFAULT_EXE_DIR, { idleMinutes: 15 });
    const paperScript = buildPaperPowerShellScript(DEFAULT_EXE_DIR, { idleMinutes: 15 });

    for (const script of [reportScript, paperScript]) {
      expect(script).toContain('__ACADEMY_END__');
      expect(script).toContain('__ACADEMY_CLEANUP__');
      expect(script).toContain('AcaStampIdle 15');
      expect(script).toContain('[AcaIn]::ReadLine()');
      expect(script).not.toContain('[Console]::In.ReadLine()');
      expect(script).not.toContain('$ack=[Console]::In.ReadLine()');
      expect(script).not.toContain('__ACADEMY_ACK_COMMIT__');
      expect(script).not.toContain('__ACADEMY_ACK_CLEANUP__');
    }

    // Fake SSH binary that reads ALL of stdin until EOF BEFORE writing __ACADEMY_READY__.
    // If executeStreamingRender waited for __ACADEMY_READY__ or kept stdin open, this test would deadlock!
    const pdfBytes = makeValidHaruPdf({ bodyTag: 'immediate-stdin-eof' });
    const pdfSha = sha256Hex(pdfBytes);
    const pdfB64 = pdfBytes.toString('base64');
    const resultJson = JSON.stringify({
      result: 'ok',
      pdf_list: [{ pdf_type: 'report', pdf_file: '20261208150000001.pdf', page_cnt: 3 }],
    });
    const resultB64 = Buffer.from(resultJson, 'utf8').toString('base64');
    const capturedStdin = join(tempDir, 'captured-stdin.txt');
    const fakeSsh = join(tempDir, 'fake-ssh.sh');
    writeFileSync(
      fakeSsh,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        `cat > "${capturedStdin}"`,
        'echo "__ACADEMY_READY__"',
        'echo "__ACADEMY_IDLE_DEADLINE__:2026-12-08T15:15:00.000Z"',
        `echo "__ACADEMY_RESULT_CHUNK__:${resultB64}"`,
        'echo "__ACADEMY_RESULT__:ok"',
        `echo "__ACADEMY_CHUNK__:${pdfB64}"`,
        `echo "__ACADEMY_END__:${pdfSha}"`,
        'echo "__ACADEMY_CLEANUP__:done"',
      ].join('\n') + '\n',
      'utf8',
    );
    chmodSync(fakeSsh, 0o755);

    const transport = createSshPdfTransport({ sshPath: fakeSsh, exeWaitMs: 5000, stepTimeoutMs: 5000 });
    const outPath = join(tempDir, 'streamed-ok.pdf');
    const res = await transport.renderReport(PC_ENDPOINT, {
      reportType: 'course_book',
      keys: { studentKey: '77001' },
      blockData: { ok: 1 },
      outputPath: outPath,
      stampIdleMinutes: 15,
    });

    expect(res.expectedSha256).toBe(pdfSha);
    expect(res.pages).toBe(3);
    expect(res.pcCleanup).toBe('done');
    expect(res.sshCallCount).toBe(1);
    expect(res.idleShutdownDeadlineIso).toBe('2026-12-08T15:15:00.000Z');
    expect(res.tempFilePath).toBeDefined();
    expect(readFileSync(res.tempFilePath!).equals(pdfBytes)).toBe(true);
    const stdinText = readFileSync(capturedStdin, 'utf8');
    expect(stdinText).toContain('__ACADEMY_SCRIPT_END__');
    expect(stdinText).toContain('__ACADEMY_PAYLOAD_END__');
  });

  test('parsePdfEnvFile and resolvePdfEnv load unset EDU_OPS_PDF_* defaults without overriding explicit env or leaking in tests', () => {
    const envPath = join(tempDir, 'edu-ops-pdf.env');
    writeFileSync(
      envPath,
      [
        '# comment line',
        '',
        'EDU_OPS_PDF_PC_TARGET=packr@100.95.252.75',
        'EDU_OPS_PDF_PC_IDENTITY="/opt/data/academy-pc/id_ed25519"',
        'EDU_OPS_PDF_GCP_INSTANCE=edu-ops-pdf-win',
        'IGNORED_VAR=should-not-load',
      ].join('\n'),
      'utf8',
    );

    const parsed = parsePdfEnvFile(readFileSync(envPath, 'utf8'));
    expect(parsed).toEqual({
      EDU_OPS_PDF_PC_TARGET: 'packr@100.95.252.75',
      EDU_OPS_PDF_PC_IDENTITY: '/opt/data/academy-pc/id_ed25519',
      EDU_OPS_PDF_GCP_INSTANCE: 'edu-ops-pdf-win',
    });

    // Explicit env wins over env file defaults
    const merged = resolvePdfEnv({
      env: { EDU_OPS_PDF_PC_TARGET: 'override@100.64.0.9' },
      envFilePath: envPath,
    });
    expect(merged.env.EDU_OPS_PDF_PC_TARGET).toBe('override@100.64.0.9');
    expect(merged.env.EDU_OPS_PDF_PC_IDENTITY).toBe('/opt/data/academy-pc/id_ed25519');
    expect(merged.env.EDU_OPS_PDF_GCP_INSTANCE).toBe('edu-ops-pdf-win');
    expect(merged.env.IGNORED_VAR).toBeUndefined();

    // Passing deps.env without envFilePath preserves test isolation (does not load host file)
    const isolated = resolvePdfEnv({ env: {} });
    expect(isolated.allowDefaultHostKeyPaths).toBe(false);
    expect(isolated.env.EDU_OPS_PDF_PC_TARGET).toBeUndefined();
  });
});

describe('GCP Compute Engine v1 REST client (gcp-vm.ts)', () => {
  test('getStatus, startInstance, stopInstance, and waitUntilRunning use Compute Engine v1 REST API without leaking tokens', async () => {
    const calls: Array<{ method: string; url: string; hasAuth: boolean }> = [];
    const statusQueue: GcpVmStatus[] = ['TERMINATED', 'STAGING', 'RUNNING'];

    const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      calls.push({ method, url, hasAuth: headers.get('Authorization')?.startsWith('Bearer ') ?? false });

      if (url.endsWith('/start') && method === 'POST') {
        return new Response(JSON.stringify({ name: 'operation-start-1', status: 'RUNNING' }), {
          status: 200,
        });
      }
      if (url.endsWith('/stop') && method === 'POST') {
        return new Response(JSON.stringify({ name: 'operation-stop-1', status: 'RUNNING' }), {
          status: 200,
        });
      }
      const nextStatus = statusQueue.shift() ?? 'RUNNING';
      return new Response(
        JSON.stringify({
          name: DEFAULT_GCP_INSTANCE,
          status: nextStatus,
          machineType: 'zones/asia-northeast3-a/machineTypes/e2-medium',
          networkInterfaces: [{ network: 'global/networks/default' }],
        }),
        { status: 200 },
      );
    };

    const vm = createGcpVmController(
      {
        project: DEFAULT_GCP_PROJECT,
        zone: DEFAULT_GCP_ZONE,
        instance: DEFAULT_GCP_INSTANCE,
      },
      {
        fetchFn: fakeFetch,
        getAccessToken: async () => 'mock-adc-value',
        sleepFn: async () => {},
      },
    );

    const st0 = await vm.getStatus();
    expect(st0.status).toBe('TERMINATED');
    expect(st0.machineType).toBe('e2-medium');
    expect(st0.hasPublicIp).toBe(false);

    const startOp = await vm.startInstance();
    expect(startOp.operationName).toBe('operation-start-1');

    const running = await vm.waitUntilRunning({ timeoutMs: 5000, pollIntervalMs: 1 });
    expect(running.status).toBe('RUNNING');
    expect(running.hasPublicIp).toBe(false);

    const stopOp = await vm.stopInstance();
    expect(stopOp.operationName).toBe('operation-stop-1');

    expect(calls.every((c) => c.hasAuth)).toBe(true);
    expect(calls[0]?.url).toBe(
      `https://compute.googleapis.com/compute/v1/projects/${DEFAULT_GCP_PROJECT}/zones/${DEFAULT_GCP_ZONE}/instances/${DEFAULT_GCP_INSTANCE}`,
    );
    expect(calls[1]?.url).toEndWith('/start');
    expect(calls[4]?.url).toEndWith('/stop');
  });

  test('maps 401/403 to gcp_vm_auth_failed without echoing credentials', async () => {
    const vm = createGcpVmController(
      { project: DEFAULT_GCP_PROJECT, zone: DEFAULT_GCP_ZONE, instance: DEFAULT_GCP_INSTANCE },
      {
        fetchFn: async () => new Response('unauthorized', { status: 401 }),
        getAccessToken: async () => 'ephemeral-mock',
      },
    );

    try {
      await vm.getStatus();
      expect.unreachable('expected gcp_vm_auth_failed');
    } catch (err) {
      expect(err).toBeInstanceOf(PdfRouterError);
      expect((err as PdfRouterError).reasonCode).toBe('gcp_vm_auth_failed');
      expect((err as PdfRouterError).httpStatus).toBe(401);
      expect(String(err)).not.toContain('ephemeral-mock');
    }
  });
});

describe('Standalone CLI (src/cli.ts) & provisioning script (scripts/gcp-windows-pdf-vm.sh)', () => {
  test('CLI status, report, vm-start, vm-stop return structured single-line JSON payloads', async () => {
    const transport = new FakeSshTransport(['reachable'], ['reachable']);
    const gcpVm = new FakeGcpVm('TERMINATED', ['RUNNING']);
    const router = createPdfRouter(BASE_CONFIG, {
      transport,
      gcpVm,
      sleepFn: async () => {},
    });

    const statusRes = await runCli(['status'], { router });
    expect(statusRes.exitCode).toBe(0);
    expect(statusRes.output.preferredTier).toBe('pc_local');
    expect(JSON.stringify(statusRes.output)).not.toContain('\n');

    const outPath = join(tempDir, 'cli-report.pdf');
    const reportRes = await runCli(
      ['report', '--report-type', 'course_book', '--output', outPath, '--target', 'auto'],
      {
        router,
        readStdin: () => JSON.stringify({ keys: { studentKey: '77001' }, blockData: { ok: 1 } }),
      },
    );
    expect(reportRes.exitCode).toBe(0);
    expect(reportRes.output.status).toBe('rendered');
    expect(reportRes.output.executor).toBe('pc_local');

    const startRes = await runCli(['vm-start'], { router });
    expect(startRes.exitCode).toBe(0);
    expect(startRes.output.status).toBe('running');
    expect(startRes.output.startedVm).toBe(true);

    const stopRes = await runCli(['vm-stop'], { router });
    expect(stopRes.exitCode).toBe(0);
    expect(stopRes.output.status).toBe('stopping');
  });

  test('scripts/gcp-windows-pdf-vm.sh passes bash -n and --dry-run / setup-guide checks', () => {
    const repoRoot = resolve(import.meta.dir, '../../../../..');
    const scriptPath = join(repoRoot, 'scripts/gcp-windows-pdf-vm.sh');
    expect(existsSync(scriptPath)).toBe(true);

    execFileSync('bash', ['-n', scriptPath], { encoding: 'utf8' });

    const createDry = execFileSync('bash', [scriptPath, '--dry-run', 'create'], {
      encoding: 'utf8',
    });
    expect(createDry).toContain('project-7a7ef156-6ea9-43dd-a46');
    expect(createDry).toContain('asia-northeast3-a');
    expect(createDry).toContain('e2-medium');
    expect(createDry).toContain('windows-2022');
    expect(createDry).toContain('--no-address');
    expect(createDry).toContain('enable-oslogin=TRUE');

    const statusDry = execFileSync('bash', [scriptPath, '--dry-run', 'status'], { encoding: 'utf8' });
    expect(statusDry).toContain('compute instances describe');

    const startDry = execFileSync('bash', [scriptPath, '--dry-run', 'start'], { encoding: 'utf8' });
    expect(startDry).toContain('compute instances start');

    const stopDry = execFileSync('bash', [scriptPath, '--dry-run', 'stop'], { encoding: 'utf8' });
    expect(stopDry).toContain('compute instances stop');

    const guide = execFileSync('bash', [scriptPath, 'setup-guide'], { encoding: 'utf8' });
    expect(guide).toContain('StudyQReport.exe');
    expect(guide).toContain('StudyQPdfManager.exe');
    expect(guide).toContain('ETestMaker.exe');
    expect(guide).toContain('malgun.ttf');
    expect(guide).toContain('gulim.ttc');
    expect(guide).toContain('NanumGothic');
    expect(guide).toContain('EduOpsPdfIdleAutoStop');
    expect(guide).toContain('edu-ops-pdf-router');
    expect(guide).toContain('edu-ops-pdf-nat');
    expect(guide).toContain('"grants"');
    expect(guide).toContain('tcp:22');
  });

  test('pdf_router_r11_multi_pdf_paper_atomic_commit: the transport streams and commits all PDFs (similar + answer) with pcCleanup done', async () => {
    const similarPdf = makeValidHaruPdf({ bodyTag: 'similar-body' });
    const answerPdf = makeValidHaruPdf({ bodyTag: 'answer-body' });
    const resultJson = JSON.stringify({
      result: 'ok',
      pdf_list: [
        { pdf_type: 'similar', pdf_file: '20400101000000001.pdf', page_cnt: 2 },
        { pdf_type: 'answer', pdf_file: '20400101000000002.pdf', page_cnt: 1 },
      ],
    });
    const fakeSsh = join(tempDir, 'fake-ssh-multi.sh');
    writeFileSync(
      fakeSsh,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'if echo "$*" | grep -q "VABSAEUARQ" || [ -t 0 ]; then :; fi',
        'cat > /dev/null',
        'echo "__ACADEMY_READY__"',
        `echo "__ACADEMY_RESULT_CHUNK__:${Buffer.from(resultJson).toString('base64')}"`,
        'echo "__ACADEMY_RESULT__:ok"',
        `echo "__ACADEMY_CHUNK__:${similarPdf.toString('base64')}"`,
        `echo "__ACADEMY_END__:${sha256Hex(similarPdf)}"`,
        `echo "__ACADEMY_CHUNK__:${answerPdf.toString('base64')}"`,
        `echo "__ACADEMY_END__:${sha256Hex(answerPdf)}"`,
        'echo "__ACADEMY_CLEANUP__:done"',
      ].join('\n') + '\n',
    );
    chmodSync(fakeSsh, 0o755);

    const transport = createSshPdfTransport({ sshPath: fakeSsh });
    const probeOkTransport: PdfTransport = {
      probe: async () => ({ status: 'reachable', latencyMs: 1 }),
      renderReport: transport.renderReport,
      renderPaper: transport.renderPaper,
    };
    const router = createPdfRouter({ pc: PC_ENDPOINT }, { transport: probeOkTransport });

    const out1 = join(tempDir, 'clinic-multi.pdf');
    const out2 = join(tempDir, 'clinic-multi-2.pdf');
    const res = await router.renderPaper({
      item: { ...SAMPLE_PAPER_ITEM, paper_type: 'similar', create_answer: 1 },
      fromExamList: false,
      principal: { schoolKey: '88001', teacherKey: '99001' },
      outputPath: out1,
      target: 'pc',
    });

    expect(res.status).toBe('rendered');
    expect(res.pcCleanup).toBe('done');
    expect(res.outputPath).toBe(out1);
    expect(res.paperType).toBe('similar');
    expect(res.pages).toBe(2);
    expect(res.pdfs).toHaveLength(2);
    expect(res.pdfs![0]!.outputPath).toBe(out1);
    expect(res.pdfs![0]!.paperType).toBe('similar');
    expect(res.pdfs![0]!.sha256).toBe(sha256Hex(similarPdf));
    expect(res.pdfs![1]!.outputPath).toBe(out2);
    expect(res.pdfs![1]!.paperType).toBe('answer');
    expect(res.pdfs![1]!.pages).toBe(1);
    expect(res.pdfs![1]!.sha256).toBe(sha256Hex(answerPdf));
    expect(readFileSync(out1).equals(similarPdf)).toBe(true);
    expect(readFileSync(out2).equals(answerPdf)).toBe(true);

    // Pre-check refuses output_exists if <out>-2.pdf already exists when create_answer=1 (0 renders).
    const outConflict = join(tempDir, 'conflict.pdf');
    writeFileSync(join(tempDir, 'conflict-2.pdf'), 'existing');
    await expect(
      router.renderPaper({
        item: { ...SAMPLE_PAPER_ITEM, paper_type: 'similar', create_answer: 1 },
        fromExamList: false,
        principal: { schoolKey: '88001', teacherKey: '99001' },
        outputPath: outConflict,
        target: 'pc',
      }),
    ).rejects.toThrow('output_exists');
  });

  test('pdf_router_r11_multi_pdf_paper_atomic_commit: buildPaperPowerShellScript streams every PDF, stops before descendants and cleans up fully', () => {
    const script = buildPaperPowerShellScript(DEFAULT_EXE_DIR);
    expect(script).toContain('$q.Count -le 8');
    expect(script).toContain('foreach($nm in $okList)');
    expect(script).toContain('foreach($nm in $q)');
    expect(script).toContain('$_.CreationDate');
    expect(script.indexOf('Stop-Process -Id $p.Id')).toBeLessThan(script.indexOf('Get-CimInstance Win32_Process'));
  });

  test('pdf_router_r11_native_print_option_overrides: the CLI paper subcommand applies native print-option overrides and refuses invalid dispose/spacer', async () => {
    const capturedItems: Record<string, unknown>[] = [];
    const transport = new FakeSshTransport(['reachable']);
    const origRenderPaper = transport.renderPaper.bind(transport);
    transport.renderPaper = async (ep, req) => {
      capturedItems.push(req.item);
      return origRenderPaper(ep, req);
    };
    const router = createPdfRouter(BASE_CONFIG, { transport, gcpVm: new FakeGcpVm('TERMINATED') });

    const outPath = join(tempDir, 'override-paper.pdf');
    const res = await runCli(
      [
        'paper',
        '--output',
        outPath,
        '--school-key',
        '88001',
        '--teacher-key',
        '99001',
        '--dispose',
        'd6',
        '--spacer',
        '3',
        '--add-answer',
        '1',
        '--add-explain',
        '1',
        '--add-pat',
        '1',
        '--add-code',
        '0',
        '--add-difficulty',
        '1',
        '--add-part',
        '1',
        '--create-answer',
        '0',
      ],
      {
        router,
        readStdin: () => JSON.stringify({ item: SAMPLE_PAPER_ITEM }),
      },
    );
    expect(res.exitCode).toBe(0);
    expect(capturedItems).toHaveLength(1);
    expect(capturedItems[0]!.exam_dispose_type).toBe('d6');
    expect(capturedItems[0]!.exam_spacer).toBe(3);
    expect(capturedItems[0]!.add_answer).toBe(1);
    expect(capturedItems[0]!.add_explain).toBe(1);
    expect(capturedItems[0]!.add_pat).toBe(1);
    expect(capturedItems[0]!.add_code).toBe(0);
    expect(capturedItems[0]!.add_difficulty).toBe(1);
    expect(capturedItems[0]!.add_part).toBe(1);
    expect(capturedItems[0]!.create_answer).toBe(0);

    const badDispose = await runCli(
      [
        'paper',
        '--output',
        join(tempDir, 'bad-dispose.pdf'),
        '--school-key',
        '88001',
        '--teacher-key',
        '99001',
        '--dispose',
        'd8',
      ],
      {
        router,
        readStdin: () => JSON.stringify({ item: SAMPLE_PAPER_ITEM }),
      },
    );
    expect(badDispose.exitCode).toBe(1);
    expect(badDispose.output.reasonCode).toBe('invalid_arguments');
  });
  test('pdf_router_r11_multi_pdf_paper_atomic_commit: a refusal of a later PDF unlinks the PDFs already linked and every temp file', async () => {
    const goodPdf = makeValidHaruPdf({ bodyTag: 'similar-ok' });
    const badPdf = makeValidHaruPdf({ bodyTag: 'answer-bad' });
    for (const badCase of ['checksum', 'producer'] as const) {
      const transport: PdfTransport = {
        probe: async () => ({ status: 'reachable', latencyMs: 1 }),
        renderReport: async () => {
          throw new Error('unused');
        },
        renderPaper: async () => ({
          pdfs: [
            { pdfBytes: goodPdf, expectedSha256: sha256Hex(goodPdf), pages: 2, paperType: 'similar' },
            badCase === 'checksum'
              ? { pdfBytes: badPdf, expectedSha256: 'f'.repeat(64), pages: 1, paperType: 'answer' }
              : {
                  pdfBytes: Buffer.from('%PDF-1.4\n/Producer (Other Library)\n%%EOF\n'),
                  expectedSha256: sha256Hex(Buffer.from('%PDF-1.4\n/Producer (Other Library)\n%%EOF\n')),
                  pages: 1,
                  paperType: 'answer',
                },
          ],
          expectedSha256: sha256Hex(goodPdf),
          pages: 2,
          paperType: 'similar',
          pcCleanup: 'done',
          escapedCharacters: 0,
          sshCallCount: 1,
        }),
      };
      const router = createPdfRouter({ pc: PC_ENDPOINT }, { transport });
      const out = join(tempDir, `atomic-${badCase}.pdf`);
      let caught: unknown;
      try {
        await router.renderPaper({
          item: { ...SAMPLE_PAPER_ITEM, paper_type: 'similar', create_answer: 1 },
          fromExamList: false,
          principal: { schoolKey: '88001', teacherKey: '99001' },
          outputPath: out,
          target: 'pc',
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PdfRouterError);
      expect((caught as PdfRouterError).reasonCode).toBe('pc_output_invalid');
      expect((caught as PdfRouterError).pcCleanup).toBe('done');
      expect(existsSync(out)).toBe(false);
      expect(existsSync(join(tempDir, `atomic-${badCase}-2.pdf`))).toBe(false);
    }
    // No PDF and no .pc-executor temp file is left in the output directory.
    expect(readdirSync(tempDir).filter((n) => n.endsWith('.pdf') || n.endsWith('.tmp'))).toEqual([]);
  });
});
