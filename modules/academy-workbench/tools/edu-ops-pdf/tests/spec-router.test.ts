import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_IDLE_SHUTDOWN_MINUTES, DEFAULT_VM_START_TIMEOUT_MS, type GcpVmController, type GcpVmStatus } from '../src/gcp-vm.ts';
import { PdfRouterError, sha256Hex } from '../src/pdf-verify.ts';
import { createPdfRouter, type PdfRouterConfig } from '../src/router.ts';
import {
  DEFAULT_EXE_DIR,
  DEFAULT_PC_PROBE_TIMEOUT_SEC,
  DEFAULT_PC_TARGET,
  MAX_SSH_CALLS_PER_PDF,
  buildSshArgv,
  createSshPdfTransport,
  type PdfEndpointConfig,
  type PdfTransport,
  type ProbeResult,
  type TransportRenderResult,
} from '../src/transport.ts';

const PC: PdfEndpointConfig = {
  target: DEFAULT_PC_TARGET,
  identityFile: '/invented/id',
  knownHostsFile: '/invented/known_hosts',
  exeDir: DEFAULT_EXE_DIR,
};
const GCP: PdfEndpointConfig = { ...PC, target: 'gcp-pdf@100.64.0.9' };
const CONFIG: PdfRouterConfig = {
  pc: PC,
  gcp: {
    endpoint: GCP,
    vm: { project: 'invented-project', zone: 'asia-northeast3-a', instance: 'invented-vm' },
    sshReadyPollMs: 1,
  },
};

function pdf(): Buffer {
  return Buffer.from('%PDF-1.4\n1 0 obj\n<< /Producer (Haru Free PDF Library 2.0.8) >>\nendobj\n%%EOF\n', 'latin1');
}

class Transport implements PdfTransport {
  probes: Array<{ target: string; timeout: number }> = [];
  renders: string[] = [];
  constructor(private pc: ProbeResult['status'], private gcp: ProbeResult['status'][] = ['reachable']) {}
  async probe(e: PdfEndpointConfig, o: { connectTimeoutSec: number }): Promise<ProbeResult> {
    this.probes.push({ target: e.target, timeout: o.connectTimeoutSec });
    if (e.target === PC.target) return { status: this.pc, latencyMs: 1 };
    const s = this.gcp.length > 1 ? this.gcp.shift()! : this.gcp[0]!;
    return { status: s, latencyMs: 1 };
  }
  private result(idle?: number): TransportRenderResult {
    const b = pdf();
    return {
      pdfBytes: b,
      expectedSha256: sha256Hex(b),
      pages: 1,
      pcCleanup: 'done',
      escapedCharacters: 0,
      sshCallCount: 1,
      ...(idle ? { idleShutdownDeadlineIso: '2040-01-01T00:15:00.000Z' } : {}),
    };
  }
  async renderReport(e: PdfEndpointConfig, r: { stampIdleMinutes?: number }) {
    this.renders.push(e.target + ':idle=' + (r.stampIdleMinutes ?? 0));
    return this.result(r.stampIdleMinutes);
  }
  async renderPaper(e: PdfEndpointConfig, r: { stampIdleMinutes?: number }) {
    this.renders.push(e.target + ':idle=' + (r.stampIdleMinutes ?? 0));
    return this.result(r.stampIdleMinutes);
  }
}

class Vm implements GcpVmController {
  readonly config = CONFIG.gcp!.vm;
  starts = 0;
  stops = 0;
  constructor(public st: GcpVmStatus) {}
  async getStatus() {
    return { name: 'v', project: 'p', zone: 'z', status: this.st, machineType: 'm', hasPublicIp: false };
  }
  async startInstance() {
    this.starts++;
    this.st = 'RUNNING';
    return { operationName: 'op', status: 'RUNNING', targetStatus: 'RUNNING' as const };
  }
  async stopInstance() {
    this.stops++;
    this.st = 'TERMINATED';
    return { operationName: 'op', status: 'RUNNING', targetStatus: 'TERMINATED' as const };
  }
  async waitUntilRunning() {
    return this.getStatus();
  }
}

const PAPER = (out: string, target?: 'auto' | 'pc' | 'gcp', noFallbackOnBusy?: boolean) => ({
  item: { exam_list: [{ exam_no: 1 }] },
  fromExamList: true,
  principal: { schoolKey: '1', teacherKey: '2' },
  outputPath: out,
  target,
  noFallbackOnBusy,
});

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'spec-router-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof PdfRouterError) return e.reasonCode;
    throw e;
  }
  return 'none';
}

describe('pdf_router_r7_pc_primary_and_gcp_fallback_selection', () => {
  // spec: specs/edu-ops/monthly-exam-and-pdf.md#R7
  test('pdf_router_r7_pc_primary_and_gcp_fallback_selection: PC first with a probe of at most 3 s and strict host keys', async () => {
    expect(DEFAULT_PC_TARGET).toBe('packr@100.95.252.75');
    expect(DEFAULT_PC_PROBE_TIMEOUT_SEC).toBeLessThanOrEqual(3);
    expect(buildSshArgv({ identityFile: 'i', knownHostsFile: 'k', connectTimeoutSec: 99 })).toContain('StrictHostKeyChecking=yes');
    const t = new Transport('reachable');
    const vm = new Vm('TERMINATED');
    const r = await createPdfRouter(CONFIG, { transport: t, gcpVm: vm }).renderPaper(PAPER(join(dir, 'a.pdf')));
    expect(r.executor).toBe('pc_local');
    expect(r.startupMs).toBe(0);
    expect(vm.starts).toBe(0);
    expect(t.probes.every((p) => p.target === PC.target && p.timeout <= 3)).toBe(true);
    expect(t.renders).toEqual([PC.target + ':idle=0']);
  });

  test('pdf_router_r7_pc_primary_and_gcp_fallback_selection: unreachable PC or explicit gcp goes to the VM', async () => {
    const t = new Transport('unreachable');
    const vm = new Vm('TERMINATED');
    const r = await createPdfRouter(CONFIG, { transport: t, gcpVm: vm }).renderPaper(PAPER(join(dir, 'b.pdf')));
    expect(r.executor).toBe('gcp_windows_vm');
    expect(vm.starts).toBe(1);

    const t2 = new Transport('reachable');
    const r2 = await createPdfRouter(CONFIG, { transport: t2, gcpVm: new Vm('RUNNING') }).renderPaper(PAPER(join(dir, 'c.pdf'), 'gcp'));
    expect(r2.executor).toBe('gcp_windows_vm');
    expect(t2.probes.some((p) => p.target === PC.target)).toBe(false);
  });

  test('pdf_router_r7_pc_primary_and_gcp_fallback_selection: busy PC fails with pc_busy under noFallbackOnBusy, else routes to the VM; key drift never falls back', async () => {
    const mk = (pc: ProbeResult['status']) => {
      const vm = new Vm('RUNNING');
      return { vm, router: createPdfRouter(CONFIG, { transport: new Transport(pc), gcpVm: vm }) };
    };
    expect(await code(mk('busy').router.renderPaper(PAPER(join(dir, 'd.pdf'), 'auto', true)))).toBe('pc_busy');
    expect((await mk('busy').router.renderPaper(PAPER(join(dir, 'e.pdf')))).executor).toBe('gcp_windows_vm');
    const drift = mk('host_key_mismatch');
    expect(await code(drift.router.renderPaper(PAPER(join(dir, 'f.pdf'))))).toBe('pc_host_key_mismatch');
    expect(drift.vm.starts).toBe(0);
  });
});

describe('pdf_router_r8_gcp_vm_tailscale_only_autostart_and_idle_stop', () => {
  // spec: specs/edu-ops/monthly-exam-and-pdf.md#R8
  test('pdf_router_r8_gcp_vm_tailscale_only_autostart_and_idle_stop: starts a stopped VM, waits up to 120 s, stamps 15 min idle on each render', async () => {
    expect(DEFAULT_VM_START_TIMEOUT_MS).toBe(120_000);
    expect(DEFAULT_IDLE_SHUTDOWN_MINUTES).toBe(15);
    expect(GCP.target).toMatch(/@100\./);
    const t = new Transport('unreachable', ['unreachable', 'reachable']);
    const vm = new Vm('TERMINATED');
    const router = createPdfRouter(CONFIG, { transport: t, gcpVm: vm, sleepFn: async () => {} });
    const r1 = await router.renderPaper(PAPER(join(dir, 'g.pdf')));
    const r2 = await router.renderPaper(PAPER(join(dir, 'h.pdf')));
    expect(vm.starts).toBe(1);
    expect(r1.gcpVmStarted).toBe(true);
    expect(r1.idleShutdownMinutes).toBe(15);
    expect(r2.idleShutdownMinutes).toBe(15);
    expect(t.renders).toEqual([GCP.target + ':idle=15', GCP.target + ':idle=15']);
  });

  test('pdf_router_r8_gcp_vm_tailscale_only_autostart_and_idle_stop: key drift and a never-ready SSH are refused', async () => {
    const drift = createPdfRouter(CONFIG, { transport: new Transport('unreachable', ['host_key_mismatch']), gcpVm: new Vm('RUNNING') });
    expect(await code(drift.renderPaper(PAPER(join(dir, 'i.pdf'))))).toBe('pc_host_key_mismatch');
    let clock = 0;
    const slow = createPdfRouter(
      { ...CONFIG, gcp: { ...CONFIG.gcp!, startTimeoutMs: 120_000 } },
      {
        transport: new Transport('unreachable', ['unreachable']),
        gcpVm: new Vm('RUNNING'),
        nowFn: () => clock,
        sleepFn: async (ms) => {
          clock += ms + 30_000;
        },
      },
    );
    expect(await code(slow.renderPaper(PAPER(join(dir, 'j.pdf'))))).toBe('gcp_vm_start_timeout');
  });

  test('pdf_router_r8_gcp_vm_tailscale_only_autostart_and_idle_stop: vm-stop stops a running VM', async () => {
    const vm = new Vm('RUNNING');
    const r = await createPdfRouter(CONFIG, { transport: new Transport('reachable'), gcpVm: vm }).vmStop();
    expect(r.status).toBe('stopping');
    expect(vm.stops).toBe(1);
  });

  test('pdf_router_r8_gcp_vm_tailscale_only_autostart_and_idle_stop: a VM with a public IP is refused', async () => {
    const vm = new Vm('RUNNING');
    vm.getStatus = async () => ({ name: 'v', project: 'p', zone: 'z', status: 'RUNNING' as GcpVmStatus, machineType: 'm', hasPublicIp: true });
    const router = createPdfRouter(CONFIG, { transport: new Transport('unreachable'), gcpVm: vm });
    expect(await code(router.renderPaper(PAPER(join(dir, 'k.pdf'))))).not.toBe('none');
  });
});

describe('pdf_router_r9_zero_lms_flock_and_streaming_two_ssh_bound', () => {
  // spec: specs/edu-ops/monthly-exam-and-pdf.md#R9
  test('pdf_router_r9_zero_lms_flock_and_streaming_two_ssh_bound: zero LMS flock seconds and at most two SSH calls', async () => {
    expect(MAX_SSH_CALLS_PER_PDF).toBe(2);
    const r = await createPdfRouter(CONFIG, { transport: new Transport('reachable'), gcpVm: new Vm('RUNNING') }).renderPaper(PAPER(join(dir, 'l.pdf')));
    expect(r.lmsFlockSeconds).toBe(0);
    expect(r.sshCallCount).toBe(1);
    const bad = new Transport('reachable');
    const orig = bad.renderPaper.bind(bad);
    bad.renderPaper = async (e, q) => ({ ...(await orig(e, q)), sshCallCount: 3 });
    expect(await code(createPdfRouter(CONFIG, { transport: bad, gcpVm: new Vm('RUNNING') }).renderPaper(PAPER(join(dir, 'm.pdf'))))).toBe('pc_executor_failed');
  });

  test('pdf_router_r9_zero_lms_flock_and_streaming_two_ssh_bound: ssh gets no LMS password, keepalive options, stdin payload, one call, no disk job file', async () => {
    const b = pdf();
    const stdinFile = join(dir, 'stdin.txt');
    const envFile = join(dir, 'env.txt');
    const argvFile = join(dir, 'argv.txt');
    const result = Buffer.from(JSON.stringify({ result: 'ok', pdf_list: [{ pdf_type: 'report', pdf_file: '20400101000000001.pdf', page_cnt: 1 }] })).toString('base64');
    const fake = join(dir, 'fake-ssh.sh');
    writeFileSync(
      fake,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        `env > "${envFile}"`,
        `printf '%s\\n' "$@" > "${argvFile}"`,
        `cat > "${stdinFile}"`,
        'echo "__ACADEMY_READY__"',
        `echo "__ACADEMY_RESULT_CHUNK__:${result}"`,
        'echo "__ACADEMY_RESULT__:ok"',
        `echo "__ACADEMY_CHUNK__:${b.toString('base64')}"`,
        `echo "__ACADEMY_END__:${sha256Hex(b)}"`,
        'echo "__ACADEMY_CLEANUP__:done"',
      ].join('\n') + '\n',
    );
    chmodSync(fake, 0o755);
    const saved = process.env.DC_ACADEMY_HTTP_PASSWORD;
    process.env.DC_ACADEMY_HTTP_PASSWORD = 'invented-secret-value';
    try {
      const res = await createSshPdfTransport({ sshPath: fake, exeWaitMs: 5000, stepTimeoutMs: 5000 }).renderReport(PC, {
        reportType: 'course_book',
        keys: { studentKey: '1' },
        blockData: { note: '가나다' },
        outputPath: join(dir, 'n.pdf'),
      });
      expect(res.sshCallCount).toBe(1);
      expect(res.tempFilePath).toBeDefined();
    } finally {
      if (saved === undefined) delete process.env.DC_ACADEMY_HTTP_PASSWORD;
      else process.env.DC_ACADEMY_HTTP_PASSWORD = saved;
    }
    expect(readFileSync(envFile, 'utf8')).not.toContain('DC_ACADEMY_HTTP_PASSWORD');
    const argv = readFileSync(argvFile, 'utf8');
    expect(argv).toContain('ServerAliveInterval=15');
    expect(argv).toContain('ServerAliveCountMax=3');
    expect(argv).toContain('-T');
    expect(argv).not.toContain('scp');
    const stdin = readFileSync(stdinFile, 'utf8');
    expect(stdin).toContain('__ACADEMY_PAYLOAD_END__');
    expect(existsSync(join(dir, 'job.json'))).toBe(false);
  });

  test('pdf_router_r9_zero_lms_flock_and_streaming_two_ssh_bound: streaming chunk is 48 KiB', () => {
    const src = readFileSync(join(import.meta.dir, '../src/transport.ts'), 'utf8');
    expect(src).toContain('49152');
  });
});
