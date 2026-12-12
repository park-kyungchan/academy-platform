import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcademyCredential, AcademyPrincipal, SourceTransport } from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import { runCli, type CliRuntimeOverrides } from '../src/cli.ts';
import { createGuardedReadTransport } from '../src/readers.ts';
import { EXIT_OK, EXIT_REFUSED, toRefusal } from '../src/types.ts';

// All values are invented; the transport is a stub, nothing leaves the process.
const PRINCIPAL: AcademyPrincipal = { teacherLabel: 'Synthetic Teacher', teacherKey: '99001', collegeKey: '88001' };
const PASSWORD = ['syn', 'pw', 'r12'].join('-');
const COOKIE_VALUE = 'syn-session-cookie-r12';
const STUDENT_NAME = 'Student Alpha';
const credential = (): AcademyCredential => ({ username: 'synthetic-teacher', password: PASSWORD });

const SELECT_EX = 'https://lms.example.test/servlet/controller.common.TestpageSelectExServlet';
const WRITE_ROUTES = [
  'https://lms.example.test/servlet/controller.cct.tutor.DayRecordServlet',
  'https://lms.example.test/servlet/controller.appui.alimtalk.AlimtalkServlet?p_process=sendMultiStudyReport',
];

const tempDirs: string[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'edu-ops-rs-'));
  tempDirs.push(d);
  return d;
};
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function countingBase() {
  const seen: string[] = [];
  const base: SourceTransport = async (url) => {
    seen.push(url);
    return new Response('{}', { status: 200 });
  };
  return { base, seen };
}

async function rejection(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected rejection');
}

// spec: specs/edu-ops/cli-and-cache.md#R10
describe('edu_ops_r10_read_commands_forbid_write_routes', () => {
  test('write routes and create-flag conditions are refused before any request leaves the process', async () => {
    const { base, seen } = countingBase();
    const { transport, getCount } = createGuardedReadTransport(base);
    for (const url of WRITE_ROUTES) {
      const err = await rejection(transport(url, { method: 'POST', body: '{}' }));
      expect(err.message).toBe('write_forbidden');
    }
    for (const flag of ['incorrect', 'similar', 'advance', 'report']) {
      const cond = JSON.stringify({ incorrect: { create: 0 }, similar: { create: 0 }, advance: { create: 0 }, report: { create: 0 }, [flag]: { create: 1 } });
      const body = new URLSearchParams({ p_process: 'getWrongAnswerNoteResult', condition: cond }).toString();
      expect((await rejection(transport(SELECT_EX, { method: 'POST', body }))).message).toBe('write_forbidden');
    }
    expect(getCount()).toBe(0);
    expect(seen).toHaveLength(0);
  });

  test('the vendor report request exactly as probed passes (one request); a variant is refused', async () => {
    const { base, seen } = countingBase();
    const { transport, getCount } = createGuardedReadTransport(base);
    const cond = (over: Record<string, unknown> = {}) =>
      JSON.stringify({ testing_no: 6101, pri_no: 77001, student_name: STUDENT_NAME, score: { create: 0 }, incorrect: { create: 0 }, similar: { create: 0 }, advance: { create: 0 }, report: { create: 1 }, ...over });
    const form = (c: string) => new URLSearchParams({ p_process: 'getStudyResultSingleTestingSingleUser', condition: c }).toString();
    await transport(SELECT_EX, { method: 'POST', body: form(cond()) });
    expect(getCount()).toBe(1);
    const err = await rejection(transport(SELECT_EX, { method: 'POST', body: form(cond({ similar: { create: 1 } })) }));
    expect(err.message).toBe('write_forbidden');
    expect(getCount()).toBe(1);
    expect(seen).toHaveLength(1);
  });

  test('the CLI maps the refusal to exit 2 with reasonCode write_forbidden', () => {
    const r = toRefusal(new Error('write_forbidden'));
    expect(r.exitCode).toBe(EXIT_REFUSED);
    expect(r.reasonCode).toBe('write_forbidden');
  });
});

// spec: specs/edu-ops/cli-and-cache.md#R11
describe('edu_ops_r11_drive_excluded_from_operational_reads', () => {
  test('Drive targets are refused with drive_read_forbidden and cost zero requests', async () => {
    const { base, seen } = countingBase();
    const { transport, getCount } = createGuardedReadTransport(base);
    for (const url of [
      'https://www.googleapis.com/drive/v3/files',
      'https://drive.google.com/file/d/12345',
      'https://docs.google.com/document/d/12345',
      'gdrive://folder/12345',
    ]) {
      expect((await rejection(transport(url, { method: 'GET' }))).message).toBe('drive_read_forbidden');
    }
    expect(getCount()).toBe(0);
    expect(seen).toHaveLength(0);
    const r = toRefusal(new Error('drive_read_forbidden'));
    expect(r.exitCode).toBe(EXIT_REFUSED);
    expect(r.reasonCode).toBe('drive_read_forbidden');
  });

  test('an operational read and a sync reach no Drive host', async () => {
    const storeDir = tempDir();
    const hosts: string[] = [];
    const transport: SourceTransport = async (url) => {
      hosts.push(new URL(url).host);
      return new Response('{}', { status: 200 });
    };
    const overrides: CliRuntimeOverrides = { storeDir, principal: PRINCIPAL, credential, transport, ontRunner: null };
    await runCli(['item-bank', 'categories', '--cl1', '3', '--store-dir', storeDir], overrides);
    await runCli(['sync', '--tier', '0', '--store-dir', storeDir], overrides);
    expect(hosts.filter((h) => /google|drive/i.test(h))).toEqual([]);
  });
});

function allFileText(dir: string): string {
  let out = '';
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    out += statSync(p).isDirectory() ? allFileText(p) : readFileSync(p).toString('latin1');
  }
  return out;
}

// spec: specs/edu-ops/cli-and-cache.md#R12
describe('edu_ops_r12_zero_pii_and_credentials', () => {
  test('a prestudy cache miss never echoes the supplied name and makes no requests', async () => {
    const storeDir = tempDir();
    let requests = 0;
    const transport: SourceTransport = async () => {
      requests++;
      return new Response('{}');
    };
    const result = await runCli(['prestudy', STUDENT_NAME, '--cache-only', '--store-dir', storeDir],
      { storeDir, principal: PRINCIPAL, credential, transport, ontRunner: null });
    expect(result.exitCode).toBe(EXIT_REFUSED);
    expect(result.stdout).toContain('cache_stale_or_missing');
    expect(result.stdout + result.stderr).not.toContain(STUDENT_NAME);
    expect(requests).toBe(0);
  });

  test('student, textbook-results and dailyrecord cache misses never echo the supplied name', async () => {
    for (const argv of [
      ['student', 'show', STUDENT_NAME],
      ['textbook-results', STUDENT_NAME],
      ['dailyrecord', '--student-name', STUDENT_NAME],
    ]) {
      const storeDir = tempDir();
      let requests = 0;
      const transport: SourceTransport = async () => {
        requests++;
        return new Response('{}');
      };
      const result = await runCli([...argv, '--cache-only', '--store-dir', storeDir],
        { storeDir, principal: PRINCIPAL, credential, transport, ontRunner: null });
      expect(result.exitCode).toBe(EXIT_REFUSED);
      expect(result.stdout + result.stderr).not.toContain(STUDENT_NAME);
      expect(requests).toBe(0);
    }
  });

  test('errors, outputs, cache files carry no cookie, credential or student name', async () => {
    const storeDir = tempDir();
    const cookie = `JSESSIONID=${COOKIE_VALUE}; Path=/`;
    const transport: SourceTransport = async () =>
      new Response(`{"student_name":"${STUDENT_NAME}"}`, { status: 500, headers: { 'Set-Cookie': cookie } });
    const overrides: CliRuntimeOverrides = { storeDir, principal: PRINCIPAL, credential, transport, ontRunner: null };
    const outs = [
      await runCli(['item-bank', 'categories', '--cl1', '3', '--store-dir', storeDir], overrides),
      await runCli(['prestudy', '77001', '--store-dir', storeDir], overrides),
      await runCli(['sync', '--tier', '0', '--store-dir', storeDir], overrides),
      await runCli(['nonexistent-cmd', '--store-dir', storeDir], overrides),
    ];
    const text = outs.map((o) => o.stdout + o.stderr).join('\n') + allFileText(storeDir);
    for (const secret of [COOKIE_VALUE, PASSWORD, STUDENT_NAME]) expect(text).not.toContain(secret);
    expect(outs.some((o) => o.exitCode !== EXIT_OK)).toBe(true);
  });
});
