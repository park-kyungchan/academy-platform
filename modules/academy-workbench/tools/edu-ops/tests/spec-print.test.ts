import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli, type CliRuntimeOverrides } from '../src/cli.ts';
import {
  IPP_GET_JOBS,
  IPP_GET_PRINTER_ATTRIBUTES,
  IPP_PRINT_JOB,
  TAG,
  buildIppPowerShell,
  PC_LEFTOVERS_POWERSHELL,
  buildPcCleanupPowerShell,
  createPcIppTransport,
  encodeIppRequest,
  parsePcLeftovers,
  jobsOf,
  parseIppResponse,
  resolvePrintConfig,
  type IppTransport,
} from '../src/print.ts';
import { buildImagePdf, rasterizePdf, readJpegInfo } from '../src/raster-pdf.ts';
import { writeAllSync } from '../src/stdout.ts';
import { EXIT_OK, EXIT_REFUSED } from '../src/types.ts';

// Synthetic values only: an invented printer name, no PC, no network, no host store.
const PRINTER_ENV = { EDU_OPS_PRINT_PRINTER_HOST: 'printer.example' };
const NOW = Date.parse('2031-03-10T01:00:00Z');
const HOST_STORES = ['/var/lib/academy-read/edu-ops-cache.sqlite', '/var/lib/academy-read/edu-ops/edu-ops-cache.sqlite'];
const hostStamp = () => HOST_STORES.map((p) => (existsSync(p) ? `${statSync(p).mtimeMs}:${statSync(p).size}` : 'absent')).join('|');
const HOST_STAMP_AT_LOAD = hostStamp();

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'edu-ops-print-'));
  chmodSync(d, 0o700);
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A small vector-only PDF (one filled square per page), with no font at all. */
function syntheticPdf(path: string, pages = 1, seed = 0): void {
  const objs: string[] = [];
  const kids: string[] = [];
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  for (let p = 0; p < pages; p++) {
    const pageNo = 3 + p * 2;
    kids.push(`${pageNo} 0 R`);
    const content = `${(seed % 10) / 10} 0 1 rg ${10 + p * 5} 10 60 60 re f\n`;
    objs[pageNo] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 144 144] /Contents ${pageNo + 1} 0 R >>`;
    objs[pageNo + 1] = `<< /Length ${content.length} >>\nstream\n${content}endstream`;
  }
  objs[2] = `<< /Type /Pages /Count ${pages} /Kids [${kids.join(' ')}] >>`;
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let n = 1; n < objs.length; n++) {
    offsets[n] = out.length;
    out += `${n} 0 obj\n${objs[n]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let n = 1; n < objs.length; n++) out += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  writeFileSync(path, out);
}

// ---- a synthetic IPP printer ------------------------------------------------------------------------------

function encodeResponse(status: number, requestId: number, groups: Array<{ tag: number; attrs: Array<{ tag: number; name: string; value: string | number }> }>): Uint8Array {
  const out: number[] = [2, 0, status >> 8, status & 255, (requestId >>> 24) & 255, (requestId >>> 16) & 255, (requestId >>> 8) & 255, requestId & 255];
  const enc = new TextEncoder();
  for (const g of groups) {
    out.push(g.tag);
    for (const a of g.attrs) {
      const n = enc.encode(a.name);
      const v = typeof a.value === 'number' ? [(a.value >>> 24) & 255, (a.value >>> 16) & 255, (a.value >>> 8) & 255, a.value & 255] : [...enc.encode(a.value)];
      out.push(a.tag, n.length >> 8, n.length & 255, ...n, v.length >> 8, v.length & 255, ...v);
    }
  }
  out.push(3);
  return new Uint8Array(out);
}

interface FakeJob {
  id: number;
  name: string;
  state: number;
  polls: number;
  docSha: string;
}
interface FakePrinter extends IppTransport {
  jobs: FakeJob[];
  printJobs: number;
  ops: number[];
  busyNext: number;
  /** Print-Job: 'lose-answer' records the job then throws; 'drop' throws before the printer sees it. */
  failNext: 'lose-answer' | 'drop' | null;
  pollsToComplete: number;
  sentWhileActive: number;
}
function fakePrinter(): FakePrinter {
  let nextId = 200;
  const p: FakePrinter = {
    jobs: [],
    printJobs: 0,
    ops: [],
    busyNext: 0,
    failNext: null,
    pollsToComplete: 2,
    sentWhileActive: 0,
    async post(body, documentPath) {
      const req = parseIppResponse(body);
      const op = req.status;
      p.ops.push(op);
      const opAttrs = req.groups.find((g) => g.tag === 1)?.attrs ?? {};
      if (op === IPP_GET_PRINTER_ATTRIBUTES) {
        return encodeResponse(0, req.requestId, [
          { tag: 1, attrs: [{ tag: TAG.charset, name: 'attributes-charset', value: 'utf-8' }] },
          { tag: 4, attrs: [{ tag: TAG.enum, name: 'printer-state', value: 3 }, { tag: TAG.keyword, name: 'printer-state-reasons', value: 'none' }] },
        ]);
      }
      if (op === IPP_GET_JOBS) {
        const which = String(opAttrs['which-jobs']?.[0] ?? 'not-completed');
        for (const j of p.jobs) {
          if (j.state === 5 && ++j.polls >= p.pollsToComplete) j.state = 9;
        }
        const list = p.jobs.filter((j) => (which === 'completed' ? j.state >= 7 : j.state < 7));
        return encodeResponse(0, req.requestId, [
          { tag: 1, attrs: [{ tag: TAG.charset, name: 'attributes-charset', value: 'utf-8' }] },
          ...list.map((j) => ({ tag: 2, attrs: [{ tag: TAG.integer, name: 'job-id', value: j.id }, { tag: TAG.enum, name: 'job-state', value: j.state }, { tag: TAG.name, name: 'job-name', value: j.name }] })),
        ]);
      }
      if (op === IPP_PRINT_JOB) {
        if (p.jobs.some((j) => j.state < 7)) {
          p.sentWhileActive++;
          return encodeResponse(0x0507, req.requestId, [{ tag: 1, attrs: [] }]);
        }
        if (p.busyNext > 0) {
          p.busyNext--;
          return encodeResponse(0x0507, req.requestId, [{ tag: 1, attrs: [] }]);
        }
        if (p.failNext === 'drop') {
          p.failNext = null;
          throw Object.assign(new Error('printer_unreachable'), { reasonCode: 'printer_unreachable' });
        }
        p.printJobs++;
        const docSha = createHash('sha256').update(readFileSync(documentPath!)).digest('hex');
        const job = { id: ++nextId, name: String(opAttrs['job-name']?.[0]), state: 5, polls: 0, docSha };
        p.jobs.push(job);
        if (p.failNext === 'lose-answer') {
          p.failNext = null;
          throw Object.assign(new Error('printer_unreachable'), { reasonCode: 'printer_unreachable' });
        }
        return encodeResponse(0, req.requestId, [
          { tag: 1, attrs: [{ tag: TAG.charset, name: 'attributes-charset', value: 'utf-8' }] },
          { tag: 2, attrs: [{ tag: TAG.integer, name: 'job-id', value: job.id }, { tag: TAG.enum, name: 'job-state', value: 5 }] },
        ]);
      }
      return encodeResponse(0x0501, req.requestId, [{ tag: 1, attrs: [] }]);
    },
  };
  return p;
}

function printOverrides(store: string, printer: FakePrinter, sleeps: number[], now = () => NOW): CliRuntimeOverrides {
  return {
    storeDir: store,
    env: { ...PRINTER_ENV },
    now,
    print: {
      transport: printer,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      envFilePath: null,
      usePdfEnvFile: false,
      busyBackoffMs: [5, 10, 20],
      pollIntervalMs: 1,
      pollTimeoutMs: 60_000,
    },
  };
}

async function planFiles(base: string, printer: FakePrinter, n = 2, extra: string[] = []) {
  const files = Array.from({ length: n }, (_, i) => {
    const f = join(base, `doc-${i + 1}.pdf`);
    syntheticPdf(f, i + 1, i);
    return f;
  });
  const store = join(base, 'store');
  const sleeps: number[] = [];
  const res = await runCli(['print', 'plan', ...files.flatMap((f) => ['--file', f]), '--store-dir', store, ...extra], printOverrides(store, printer, sleeps));
  return { files, store, res, plan: JSON.parse(res.stdout).data as Record<string, any> };
}

describe('edu_ops_r5_large_output_never_cut_when_piped', () => {
  test('edu_ops_r5_large_output_never_cut_when_piped: a 1 MB answer written right before exit reaches a pipe whole', () => {
    const dir = tmp();
    const script = join(dir, 'big.ts');
    writeFileSync(script, `import { writeAllSync } from '${join(import.meta.dir, '../src/stdout.ts')}';\nwriteAllSync(1, 'x'.repeat(1_000_000) + '\\n');\nprocess.exit(0);\n`);
    const res = spawnSync(process.execPath, [script], { maxBuffer: 8 * 1024 * 1024 });
    expect(res.status).toBe(0);
    expect(res.stdout.length).toBe(1_000_001);
    expect(typeof writeAllSync).toBe('function');
    // The CLI entry writes its answer with writeAllSync, never process.stdout.write before process.exit.
    const cli = readFileSync(join(import.meta.dir, '../src/cli.ts'), 'utf8');
    expect(cli).toContain('writeAllSync(1, result.stdout)');
    expect(cli).not.toContain('process.stdout.write(result.stdout)');
  });
});

describe('edu_ops_print_r7_image_only_pdf_writer', () => {
  test('edu_ops_print_r7_image_only_pdf_writer: pages are rendered at 300 dpi and wrapped in an image-only PDF with no font', () => {
    const dir = tmp();
    const src = join(dir, 'src.pdf');
    syntheticPdf(src, 2);
    const r = rasterizePdf(src, { tmpRoot: dir });
    expect(r.pages).toBe(2);
    expect(r.dpi).toBe(300);
    const out = join(dir, 'raster.pdf');
    writeFileSync(out, r.pdf);
    const info = spawnSync('pdfinfo', [out], { encoding: 'utf8' }).stdout;
    expect(info).toMatch(/Pages:\s+2/);
    expect(info).toMatch(/Page size:\s+144 x 144 pts/);
    expect(info).toContain('edu-ops raster/1');
    const fonts = spawnSync('pdffonts', [out], { encoding: 'utf8' }).stdout.trim().split('\n');
    expect(fonts.length).toBe(2); // the two header lines, no font row
    // Deterministic: the same source gives the same bytes.
    expect(createHash('sha256').update(rasterizePdf(src, { tmpRoot: dir }).pdf).digest('hex')).toBe(createHash('sha256').update(r.pdf).digest('hex'));
    // JPEG frame header: 144 pt at 300 dpi = 600 px.
    const jpegAt = Buffer.from(r.pdf).indexOf(Buffer.from([0xff, 0xd8, 0xff]));
    expect(readJpegInfo(r.pdf.subarray(jpegAt))).toMatchObject({ width: 600, height: 600, components: 3 });
    // Monochrome: gray JPEGs (1 component, DeviceGray), as pdfimages reads them back.
    const gray = rasterizePdf(src, { tmpRoot: dir, gray: true });
    const grayOut = join(dir, 'raster-gray.pdf');
    writeFileSync(grayOut, gray.pdf);
    const list = spawnSync('pdfimages', ['-list', grayOut], { encoding: 'utf8' }).stdout.trim().split('\n').slice(2);
    expect(list).toHaveLength(2);
    for (const row of list) {
      const cols = row.trim().split(/\s+/); // page num type width height color comp bpc enc ...
      expect([cols[3], cols[4], cols[5], cols[6], cols[8]]).toEqual(['600', '600', 'gray', '1', 'jpeg']);
    }
    const colorList = spawnSync('pdfimages', ['-list', out], { encoding: 'utf8' }).stdout.trim().split('\n').slice(2);
    expect(colorList[0]!.trim().split(/\s+/)[5]).toBe('rgb');
    expect(() => buildImagePdf([])).toThrow();
    expect(() => readJpegInfo(new Uint8Array([1, 2, 3, 4]))).toThrow();
  });
});

describe('edu_ops_print_r6_plan_rasterizes_and_hashes_the_batch', () => {
  test('edu_ops_print_r6_plan_rasterizes_and_hashes_the_batch: defaults two-sided-long-edge and color, sheets counted, raster copies kept, the same batch gives the same sha', async () => {
    const base = tmp();
    const printer = fakePrinter();
    const { res, plan, files, store } = await planFiles(base, printer);
    expect(res.exitCode).toBe(EXIT_OK);
    expect(plan.options).toEqual({ sides: 'two-sided-long-edge', color: 'color', copies: 1, rasterDpi: 300 });
    expect(plan.totals).toEqual({ files: 2, pages: 3, sheets: 2 });
    expect(plan.files.map((f: { sheets: number }) => f.sheets)).toEqual([1, 1]); // 2 pages two-sided = 1 sheet
    expect(plan.planSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(existsSync(plan.files[0].rasterPath)).toBe(true);
    expect(statSync(plan.plan).mode & 0o777).toBe(0o600);
    expect(printer.printJobs).toBe(0);
    // Rasterizing is deterministic, but every plan is its own batch: a nonce and the created time are in the sha and job names.
    const again = JSON.parse((await runCli(['print', 'plan', ...files.flatMap((f) => ['--file', f]), '--store-dir', store, '--plan-out', join(base, 'p2.json')], printOverrides(store, printer, []))).stdout).data;
    expect(again.files.map((f: { rasterSha256: string }) => f.rasterSha256)).toEqual(plan.files.map((f: { rasterSha256: string }) => f.rasterSha256));
    expect(again.planSha256).not.toBe(plan.planSha256);
    expect(again.nonce).not.toBe(plan.nonce);
    expect(again.files[0].jobName).not.toBe(plan.files[0].jobName);
    const mono = await runCli(['print', 'plan', '--file', files[0]!, '--color', 'monochrome', '--sides', 'one-sided', '--copies', '2', '--store-dir', store], printOverrides(store, printer, []));
    expect(JSON.parse(mono.stdout).data.totals).toEqual({ files: 1, pages: 2, sheets: 2 });
    for (const [args, code] of [
      [['--file', files[0]!, '--file', files[0]!], 'print_duplicate_file'],
      [['--file', join(base, 'missing.pdf')], 'print_file_unreadable'],
      [['--file', files[0]!, '--sides', 'both'], 'print_sides_invalid'],
      [[], 'print_file_required'],
    ] as Array<[string[], string]>) {
      const r = await runCli(['print', 'plan', ...args, '--store-dir', store], printOverrides(store, printer, []));
      expect(r.exitCode).toBe(EXIT_REFUSED);
      expect(JSON.parse(r.stdout).reasonCode).toBe(code);
    }
    const notPdf = join(base, 'note.pdf');
    writeFileSync(notPdf, 'hello world');
    expect(JSON.parse((await runCli(['print', 'plan', '--file', notPdf, '--store-dir', store], printOverrides(store, printer, []))).stdout).reasonCode).toBe('print_file_not_pdf');
  });
});

describe('edu_ops_print_r8_queue_one_job_busy_backoff_resume_no_resend', () => {
  test('edu_ops_print_r8_queue_one_job_busy_backoff_resume_no_resend: busy is retried with backoff, each job is polled to completed before the next, a re-run sends nothing again', async () => {
    const base = tmp();
    const printer = fakePrinter();
    const { plan, store } = await planFiles(base, printer);
    printer.busyNext = 2;
    const sleeps: number[] = [];
    const res = await runCli(['print', 'apply', '--plan', plan.plan, '--approve', plan.planSha256, '--store-dir', store], printOverrides(store, printer, sleeps));
    expect(res.exitCode).toBe(EXIT_OK);
    const data = JSON.parse(res.stdout).data;
    expect(data.status).toBe('printed');
    expect(data.jobs.map((j: { state: string }) => j.state)).toEqual(['completed', 'completed']);
    expect(printer.printJobs).toBe(2);
    expect(printer.sentWhileActive).toBe(0); // one job at a time
    expect(sleeps.slice(0, 2)).toEqual([5, 10]); // two busy answers, backoff 5 then 10
    // The printer received the rasterized copies, exactly as planned.
    expect(printer.jobs.map((j) => j.docSha)).toEqual(plan.files.map((f: { rasterSha256: string }) => f.rasterSha256));
    expect(printer.jobs.map((j) => j.name)).toEqual(plan.files.map((f: { jobName: string }) => f.jobName));
    const again = await runCli(['print', 'apply', '--plan', plan.plan, '--approve', plan.planSha256, '--store-dir', store], printOverrides(store, printer, []));
    expect(JSON.parse(again.stdout).data.status).toBe('printed');
    expect(printer.printJobs).toBe(2);
    const status = await runCli(['print', 'status', '--store-dir', store, '--batch', plan.planSha256], printOverrides(store, printer, []));
    expect(JSON.parse(status.stdout).data.batches[0].state).toBe('completed');
    // A new plan of the identical files after the completed batch prints again (new batch, new job names).
    const files = plan.files.map((f: { file: string }) => f.file);
    const next = JSON.parse((await runCli(['print', 'plan', ...files.flatMap((f: string) => ['--file', f]), '--store-dir', store, '--plan-out', join(base, 'again.json')], printOverrides(store, printer, []))).stdout).data;
    expect(next.planSha256).not.toBe(plan.planSha256);
    const reprinted = JSON.parse((await runCli(['print', 'apply', '--plan', next.plan, '--approve', next.planSha256, '--store-dir', store], printOverrides(store, printer, []))).stdout).data;
    expect(reprinted.status).toBe('printed');
    expect(printer.printJobs).toBe(4);
    // ... and is idempotent within that plan.
    await runCli(['print', 'apply', '--plan', next.plan, '--approve', next.planSha256, '--store-dir', store], printOverrides(store, printer, []));
    expect(printer.printJobs).toBe(4);
  });

  test('edu_ops_print_r8_queue_one_job_busy_backoff_resume_no_resend: busy retries count per run, so a run after a printer_busy stop backs off again', async () => {
    const base = tmp();
    const printer = fakePrinter();
    const { plan, store } = await planFiles(base, printer, 1);
    printer.busyNext = 4; // backoff [5, 10, 20]: three retries, then the fourth busy stops the run
    const sleeps: number[] = [];
    const first = JSON.parse((await runCli(['print', 'apply', '--plan', plan.plan, '--approve', plan.planSha256, '--store-dir', store], printOverrides(store, printer, sleeps))).stdout).data;
    expect(first.stoppedAt.reasonCode).toBe('printer_busy');
    expect(sleeps).toEqual([5, 10, 20]);
    expect(first.jobs[0].busyRetries).toBe(3);
    printer.busyNext = 1;
    const sleeps2: number[] = [];
    const second = JSON.parse((await runCli(['print', 'apply', '--plan', plan.plan, '--approve', plan.planSha256, '--store-dir', store], printOverrides(store, printer, sleeps2))).stdout).data;
    expect(second.status).toBe('printed');
    expect(sleeps2[0]).toBe(5); // the backoff starts again
    expect(second.jobs[0].busyRetries).toBe(1);
    expect(printer.printJobs).toBe(1);
  });

  test('edu_ops_print_r8_queue_one_job_busy_backoff_resume_no_resend: a lost answer is resolved by job name after a restart, a dropped request stays uncertain until the teacher says resend', async () => {
    const base = tmp();
    const printer = fakePrinter();
    const { plan, store } = await planFiles(base, printer, 2);
    printer.failNext = 'lose-answer';
    const first = await runCli(['print', 'apply', '--plan', plan.plan, '--approve', plan.planSha256, '--store-dir', store], printOverrides(store, printer, []));
    expect(JSON.parse(first.stdout).data.status).toBe('incomplete');
    expect(printer.printJobs).toBe(1);
    const second = await runCli(['print', 'apply', '--plan', plan.plan, '--approve', plan.planSha256, '--store-dir', store], printOverrides(store, printer, []));
    expect(JSON.parse(second.stdout).data.status).toBe('printed');
    expect(printer.printJobs).toBe(2); // job 1 adopted by name, never sent twice

    const base2 = tmp();
    const p2 = fakePrinter();
    const b = await planFiles(base2, p2, 1);
    p2.failNext = 'drop';
    await runCli(['print', 'apply', '--plan', b.plan.plan, '--approve', b.plan.planSha256, '--store-dir', b.store], printOverrides(b.store, p2, []));
    const stuck = JSON.parse((await runCli(['print', 'apply', '--plan', b.plan.plan, '--approve', b.plan.planSha256, '--store-dir', b.store], printOverrides(b.store, p2, []))).stdout).data;
    expect(stuck.status).toBe('incomplete');
    expect(stuck.stoppedAt.reasonCode).toBe('print_job_uncertain');
    expect(p2.printJobs).toBe(0);
    const resent = JSON.parse((await runCli(['print', 'apply', '--plan', b.plan.plan, '--approve', b.plan.planSha256, '--store-dir', b.store, '--resend-uncertain'], printOverrides(b.store, p2, []))).stdout).data;
    expect(resent.status).toBe('printed');
    expect(p2.printJobs).toBe(1);
  });

  test('edu_ops_print_r8_queue_one_job_busy_backoff_resume_no_resend: a wrong sha, an expired plan or a changed file refuse before any Print-Job', async () => {
    const base = tmp();
    const printer = fakePrinter();
    const { plan, store, files } = await planFiles(base, printer, 1);
    const opsBefore = printer.ops.length;
    const wrong = await runCli(['print', 'apply', '--plan', plan.plan, '--approve', 'a'.repeat(64), '--store-dir', store], printOverrides(store, printer, []));
    expect(JSON.parse(wrong.stdout).reasonCode).toBe('approval_plan_mismatch');
    const late = await runCli(['print', 'apply', '--plan', plan.plan, '--approve', plan.planSha256, '--store-dir', store], printOverrides(store, printer, [], () => NOW + 16 * 60_000));
    expect(JSON.parse(late.stdout).reasonCode).toBe('approval_expired');
    syntheticPdf(files[0]!, 3, 7);
    const changed = await runCli(['print', 'apply', '--plan', plan.plan, '--approve', plan.planSha256, '--store-dir', store], printOverrides(store, printer, []));
    expect(JSON.parse(changed.stdout).reasonCode).toBe('print_file_changed');
    const otherPrinter = await runCli(['print', 'apply', '--plan', plan.plan, '--approve', plan.planSha256, '--store-dir', store], { ...printOverrides(store, printer, []), env: { EDU_OPS_PRINT_PRINTER_HOST: 'other.example' } });
    expect(JSON.parse(otherPrinter.stdout).reasonCode).toBe('print_printer_changed');
    expect(printer.ops.length).toBe(opsBefore);
  });
});

describe('edu_ops_print_r9_config_transport_and_status', () => {
  test('edu_ops_print_r9_config_transport_and_status: the printer comes from config only, the PC from the pc-executor config, and the PowerShell takes only checked words', () => {
    expect(() => resolvePrintConfig({}, {}, { envFilePath: null, usePdfEnvFile: false })).toThrow('print_printer_not_configured');
    expect(() => resolvePrintConfig({ printerHost: 'bad host;rm' }, {}, { envFilePath: null, usePdfEnvFile: false })).toThrow('print_printer_invalid');
    const dir = tmp();
    const envFile = join(dir, 'print.env');
    writeFileSync(envFile, '# synthetic\nEDU_OPS_PRINT_PRINTER_HOST=printer.example\n');
    const cfg = resolvePrintConfig({}, { EDU_OPS_PDF_PC_TARGET: 'teacher@pc.example', EDU_OPS_PDF_PC_IDENTITY: '/synthetic/id', EDU_OPS_PDF_PC_KNOWN_HOSTS: '/synthetic/known_hosts' }, { envFilePath: envFile, usePdfEnvFile: false });
    expect(cfg).toEqual({ printerHost: 'printer.example', printerPort: 631, printerPath: '/ipp/print', pc: { target: 'teacher@pc.example', identityFile: '/synthetic/id', knownHostsFile: '/synthetic/known_hosts' } });
    const ps = buildIppPowerShell('http://printer.example:631/ipp/print', 'AAEC', 'edu-ops-print-0123456789abcdef01234567.pdf');
    expect(ps).toContain("Remove-Item -LiteralPath $f");
    expect(ps).toContain('Invoke-WebRequest');
    expect(() => buildIppPowerShell("http://x'; Remove-Item C:\\ ;'/", 'AAEC', null)).toThrow('print_transport_invalid');
    expect(() => buildIppPowerShell('http://printer.example:631/ipp/print', 'AAEC', '../../x.pdf')).toThrow('print_transport_invalid');
    // The source holds no address: the printer and PC come from config files only.
    const src = readFileSync(join(import.meta.dir, '../src/print.ts'), 'utf8');
    expect(src).not.toMatch(/\b(?:\d{1,3}\.){3}\d{1,3}\b/);
  });

  test('edu_ops_print_r9_config_transport_and_status: IPP requests round-trip, nameWithLanguage is decoded and status hides other senders job names', async () => {
    const req = encodeIppRequest(IPP_GET_JOBS, 7, 'ipp://printer.example:631/ipp/print', [{ tag: TAG.keyword, name: 'which-jobs', values: ['completed'] }]);
    const back = parseIppResponse(req);
    expect(back.status).toBe(IPP_GET_JOBS);
    expect(back.requestId).toBe(7);
    expect(back.groups[0]!.attrs['which-jobs']).toEqual(['completed']);
    const enc = new TextEncoder();
    const lang = enc.encode('ko-kr');
    const text = enc.encode('C:\\Users\\someone\\file.pdf');
    const value = [0, lang.length, ...lang, text.length >> 8, text.length & 255, ...text];
    const nameAttr = [0x36, 0, 8, ...enc.encode('job-name'), value.length >> 8, value.length & 255, ...value];
    const resp = new Uint8Array([2, 0, 0, 0, 0, 0, 0, 1, 2, 0x21, 0, 6, ...enc.encode('job-id'), 0, 4, 0, 0, 0, 9, 0x23, 0, 9, ...enc.encode('job-state'), 0, 4, 0, 0, 0, 9, ...nameAttr, 3]);
    expect(jobsOf(parseIppResponse(resp))).toEqual([{ jobId: 9, state: 9, stateName: 'completed', name: 'C:\\Users\\someone\\file.pdf', reasons: [] }]);
    const foreign: IppTransport = { post: async () => (parseIppResponse(new Uint8Array([2, 0, 0, 0, 0, 0, 0, 1, 3])).status === 0 ? resp : resp) };
    const store = tmp();
    const res = await runCli(['print', 'status', '--printer', '--store-dir', store], {
      storeDir: store,
      env: { ...PRINTER_ENV },
      print: { transport: foreign, envFilePath: null, usePdfEnvFile: false },
    });
    const data = JSON.parse(res.stdout).data;
    expect(data.printerJobs.completed[0]).toMatchObject({ jobId: 9, name: null, foreign: true });
    expect(res.stdout).not.toContain('someone');
  });

  test('edu_ops_print_r9_config_transport_and_status: the copied document is removed on every failure path and leftovers are listed by status', async () => {
    const cfg = { printerHost: 'printer.example', printerPort: 631, printerPath: '/ipp/print', pc: { target: 'teacher@pc.example', identityFile: '/synthetic/id', knownHostsFile: '/synthetic/known_hosts' } };
    const decode = (args: readonly string[]) => Buffer.from(String(args[args.length - 1]).split(' ').pop()!, 'base64').toString('utf16le');
    type Call = { cmd: string; script: string; remote: string | null };
    const runner = (mode: 'scp-fail' | 'ssh-255' | 'ssh-throw' | 'ok', calls: Call[]) => (cmd: 'ssh' | 'scp', args: readonly string[]) => {
      const script = cmd === 'ssh' ? decode(args) : '';
      const remote = cmd === 'scp' ? String(args[args.length - 1]).split(':')[1]! : /edu-ops-print-[a-f0-9]{24}\.pdf/.exec(script)?.[0] ?? null;
      calls.push({ cmd, script, remote });
      if (cmd === 'scp') return { status: mode === 'scp-fail' ? 1 : 0, stdout: '', stderr: '' };
      if (script.includes("'REMOVED'")) return { status: 0, stdout: 'REMOVED\r\n', stderr: '' };
      if (mode === 'ssh-throw') throw new Error('spawn_failed');
      if (mode === 'ssh-255') return { status: 255, stdout: '', stderr: '' };
      return { status: 0, stdout: 'B64:AgAAAAAAAAED\r\n', stderr: '' };
    };
    const dir = tmp();
    const doc = join(dir, 'doc.pdf');
    syntheticPdf(doc);
    for (const mode of ['scp-fail', 'ssh-255', 'ssh-throw'] as const) {
      const calls: Call[] = [];
      const t = createPcIppTransport(cfg, runner(mode, calls));
      await expect(t.post(new Uint8Array([2, 0]), doc)).rejects.toThrow();
      const copied = calls[0]!.remote;
      const cleanup = calls.at(-1)!;
      expect(calls[0]!.cmd).toBe('scp');
      expect(cleanup.cmd).toBe('ssh');
      expect(cleanup.script).toContain('Remove-Item -LiteralPath $f');
      expect(cleanup.remote).toBe(copied);
      expect(cleanup.script).not.toContain('Invoke-WebRequest');
    }
    const okCalls: Call[] = [];
    await createPcIppTransport(cfg, runner('ok', okCalls)).post(new Uint8Array([2, 0]), doc);
    expect(okCalls.map((c) => c.cmd)).toEqual(['scp', 'ssh']); // the print PowerShell removes it itself
    const name = 'edu-ops-print-0123456789abcdef01234567.pdf';
    expect(parsePcLeftovers(`F:${name}|1234|2031-03-10T01:00:00.0000000Z\r\nF:other.pdf|1|x\r\nEND\r\n`)).toEqual([{ name, bytes: 1234, lastWriteUtc: '2031-03-10T01:00:00.0000000Z' }]);
    const printer = fakePrinter();
    const withLeftovers: IppTransport = { post: (b, d) => printer.post(b, d), pcLeftovers: async () => [{ name, bytes: 1234, lastWriteUtc: null }] };
    const store = tmp();
    const res = await runCli(['print', 'status', '--printer', '--store-dir', store], { storeDir: store, env: { ...PRINTER_ENV }, print: { transport: withLeftovers, envFilePath: null, usePdfEnvFile: false } });
    expect(JSON.parse(res.stdout).data.pcLeftovers).toEqual([{ name, bytes: 1234, lastWriteUtc: null }]);
  });

  test('edu_ops_print_r9_config_transport_and_status: the host stores are unchanged by every print test', () => {
    expect(hostStamp()).toBe(HOST_STAMP_AT_LOAD);
  });
});

describe('edu_ops_print_r10_spooler_not_used', () => {
  test('edu_ops_print_r10_spooler_not_used: every PowerShell the print path sends to the PC posts IPP over HTTP and never touches the Windows spooler', () => {
    // The 2026-12-14 measurement itself (PC queue driver, port, datatype, no .pdf association) needs the PC and is not repeated
    // here; what is testable offline is that no print path uses the spooler: no Out-Printer, WritePrinter, Start-Process -Verb Print or printer cmdlet.
    const scripts = [
      buildIppPowerShell('http://printer.example:631/ipp/print', 'AAEC', 'edu-ops-print-0123456789abcdef01234567.pdf'),
      buildIppPowerShell('http://printer.example:631/ipp/print', 'AAEC', null),
      buildPcCleanupPowerShell('edu-ops-print-0123456789abcdef01234567.pdf'),
      PC_LEFTOVERS_POWERSHELL,
    ];
    const spooler = /Out-Printer|WritePrinter|OpenPrinter|winspool|-Verb\s+Print|Get-Printer(?![-\w])|Add-PrinterJob|Start-Process|PrintTicket/i;
    for (const s of scripts) expect(s).not.toMatch(spooler);
    expect(scripts[0]).toContain("Invoke-WebRequest -Uri 'http://printer.example:631/ipp/print' -Method Post -ContentType 'application/ipp'");
    const src = readFileSync(join(import.meta.dir, '../src/print.ts'), 'utf8');
    expect(src).not.toMatch(spooler);
  });
});
