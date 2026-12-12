import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import type {
  DailyReportAlimtalkTransport,
  HttpResponseLike,
} from '../../../../../apps/academy/dc-gang-a/src/lms/dailyReportAlimtalkProtocol.ts';
import { runCli } from '../src/cli.ts';
import {
  createOntAlimtalkLedgerFence,
  reconcileAlimtalkDispatch,
  runAlimtalkSend,
  type OntActionApplier,
} from '../src/alimtalk.ts';

// All identities and payloads below are invented.
const DATE = '2031-04-14';
const NOW = Date.parse('2031-04-14T09:00:00Z');

function pageHtml(sentKey: number): string {
  const entries = [{
    report_seq: '551001', stu_pri_no: '9000001', student_name: 'Student A',
    sent_alim_key: sentKey, sent_is_reserve: 'N', sent_datetime: sentKey ? `${DATE} 18:00` : '',
  }];
  return `<html><body><script>var schoolKey = "88001"; var sendUserKey = "99001"; var reportDate = "${DATE}"; var allList = ${JSON.stringify(entries)};</script></body></html>`;
}
function listHtml(rows: Array<{ alimKey: number; status: string }>): string {
  const trs = rows.map(r =>
    `<tr data-alim-key="${r.alimKey}" data-report-seq="551001" data-stu-pri-no="9000001" data-report-date="${DATE}">` +
    `<td>${DATE} 18:00</td><td>Student A</td><td>StudyReport</td><td>${r.status}</td><td>Teacher</td></tr>`).join('');
  return `<html><body><table><thead><tr><th>D</th><th>S</th><th>T</th><th>St</th><th>Se</th></tr></thead><tbody>${trs || '<tr><td colspan="5">조회된 데이터가 없습니다</td></tr>'}</tbody></table></body></html>`;
}

function fakeTransport(state: { sentKey: number; listRows: Array<{ alimKey: number; status: string }>; posts: number }): DailyReportAlimtalkTransport {
  return {
    async requireFreshAuth() {},
    async get(path: string): Promise<HttpResponseLike> {
      if (path.startsWith('/alimtalk/send_studyreport_alimtalk.jsp')) return { status: 200, body: pageHtml(state.sentKey) };
      if (path.includes('p_process=AlimtalkList')) return { status: 200, body: listHtml(state.listRows) };
      return { status: 404, body: '' };
    },
    async postForm() { return { status: 400, body: '' }; },
    async postJson(path: string): Promise<HttpResponseLike> {
      state.posts++;
      if (path.includes('p_process=sendMultiStudyReport')) {
        state.sentKey = 9101;
        state.listRows = [{ alimKey: 9101, status: '발송완료' }];
        return { status: 200, body: JSON.stringify({ result: 'OK' }) };
      }
      return { status: 400, body: '' };
    },
  };
}

async function plan(transport: DailyReportAlimtalkTransport) {
  const res = await runCli(['alimtalk', 'plan', '--date', DATE, '--target', '551001'], { alimtalkTransport: transport, now: () => NOW });
  return res;
}

// spec: specs/edu-ops/dailyrecord-alimtalk.md#R5
// The spec says `dailyrecord send`; the CLI spells it `alimtalk send`.
// The spec says `alimtalk_already_dispatched`; the code's refusal is `alimtalk_already_sent`.
describe('dailyrecord_alimtalk_r5_pre_send_dedup_blocks_duplicate_post', () => {
  test('sent_alim_key > 0 on the page refuses at plan with 0 send POSTs', async () => {
    const st = { sentKey: 9001, listRows: [], posts: 0 };
    const res = await plan(fakeTransport(st));
    expect(res.exitCode).not.toBe(0);
    expect(JSON.parse(res.stdout).reasonCode).toBe('alimtalk_already_sent');
    expect(st.posts).toBe(0);
  });

  test('an active AlimtalkList row refuses at plan with 0 send POSTs', async () => {
    const st = { sentKey: 0, listRows: [{ alimKey: 9002, status: '예약발송' }], posts: 0 };
    const res = await plan(fakeTransport(st));
    expect(JSON.parse(res.stdout).reasonCode).toBe('alimtalk_already_sent');
    expect(st.posts).toBe(0);
  });

  test('a duplicate that appears after approval is refused at send time with 0 POSTs', async () => {
    const st = { sentKey: 0, listRows: [] as Array<{ alimKey: number; status: string }>, posts: 0 };
    const t = fakeTransport(st);
    const planned = JSON.parse((await plan(t)).stdout);
    const sha = planned.planSha256 ?? planned.data?.planSha256;
    expect(sha).toMatch(/^[a-f0-9]{64}$/);
    const planFile = `${process.env.TMPDIR ?? '/tmp'}/presend-plan-${sha.slice(0, 8)}.json`;
    await Bun.write(planFile, JSON.stringify(planned.plan ?? planned.data?.plan));
    st.listRows = [{ alimKey: 9003, status: '발송완료' }];
    const res = await runCli(['alimtalk', 'send', '--plan', planFile, '--approve', sha], { alimtalkTransport: t, now: () => NOW });
    expect(JSON.parse(res.stdout).reasonCode).toBe('alimtalk_already_sent');
    expect(st.posts).toBe(0);
  });
});

// spec: specs/edu-ops/dailyrecord-alimtalk.md#R6
// The spec says `dailyrecord send`; the CLI spells it `alimtalk send`.
describe('dailyrecord_alimtalk_r6_ontology_ledger_fences_and_reconciles', () => {
  function fakeStore() {
    const openKeys = new Set<string>();
    const applied: Array<Record<string, any>> = [];
    const registered = new Set<string>();
    const attemptKeys = new Set<string>();
    const apply: OntActionApplier = payload => {
      applied.push(payload);
      // Same constraints the real `ont` enforces on these payloads.
      if (!/^[A-Za-z0-9._-]+$/.test(String(payload.request_id))) return { exitCode: 2, stderr: '', stdout: '{"code":"invalid_request"}' };
      if (String(payload.request_id).length > 64) return { exitCode: 2, stderr: '', stdout: '{"code":"invalid_request"}' };
      const pr = payload.parameters as any;
      if (payload.action_type === 'register_student') {
        if (pr.scope.namespace.instance !== 'academy://owner' || !pr.source_namespace || !pr.teacher_id || !pr.student_id) return { exitCode: 2, stderr: '', stdout: '{"code":"invalid_parameter"}' };
        registered.add(pr.student_id);
        return { exitCode: 0, stderr: '' };
      }
      const ns = pr.attempt.namespace.instance;
      if (ns !== 'academy://owner' || (payload.action_type === 'begin_alimtalk_dispatch' && !registered.has(pr.student_id))) return { exitCode: 2, stderr: '', stdout: '{"code":"invalid_parameter"}' };
      const p = payload.parameters as Record<string, any>;
      if (payload.action_type === 'begin_alimtalk_dispatch') {
        const fence = `${p.student_id}:${p.report_date}:${p.report_seq}`;
        if (openKeys.has(fence)) return { exitCode: 2, stderr: '', stdout: '{"code":"submission_criteria","failed":["dispatch_fenced"]}' };
        if (attemptKeys.has(pr.attempt.native_key)) return { exitCode: 2, stderr: '', stdout: '{"code":"dispatch_attempt_exists"}' };
        attemptKeys.add(pr.attempt.native_key);
        openKeys.add(fence);
      } else {
        const [s, d, q] = String(p.attempt.native_key).split(':');
        openKeys.delete(`${s}:${d}:${q}`);
      }
      return { exitCode: 0, stderr: '' };
    };
    return { apply, applied, openKeys };
  }

  async function sendOnce(st: { sentKey: number; listRows: any[]; posts: number }, fence: ReturnType<typeof createOntAlimtalkLedgerFence>) {
    const t = fakeTransport(st);
    const planned = JSON.parse((await plan(t)).stdout);
    const planObj = planned.plan ?? planned.data?.plan;
    const planFile = `${process.env.TMPDIR ?? '/tmp'}/presend-r6-${planObj.planSha256.slice(0, 8)}.json`;
    await Bun.write(planFile, JSON.stringify(planObj));
    return runAlimtalkSend(
      { principal: { teacherLabel: 'Synthetic Teacher', teacherKey: '99001', collegeKey: '88001' }, credential: { username: 'u', password: 'p' }, alimtalkTransport: t, ledgerFence: fence, now: () => NOW } as any,
      { planPath: planFile, approve: planObj.planSha256 },
    );
  }

  test('begin is applied before the POST; settle closes it; open attempt fences with 0 POSTs; reconcile reopens the way', async () => {
    const store = fakeStore();
    // 1. An open attempt (outcome unknown) fences the next send: 0 POSTs.
    store.openKeys.add(`9000001:${DATE}:551001`);
    const st1 = { sentKey: 0, listRows: [] as any[], posts: 0 };
    let code = '';
    try {
      await sendOnce(st1, createOntAlimtalkLedgerFence(store.apply, () => NOW));
    } catch (e: any) {
      code = e?.reasonCode ?? e?.code ?? JSON.stringify(e?.details ?? e?.message ?? '');
    }
    expect(code).toContain('dispatch_fenced');
    expect(st1.posts).toBe(0);

    // 2. Reconcile against the live list closes it.
    const reconciled = reconcileAlimtalkDispatch(store.apply, {
      attemptKey: `9000001:${DATE}:551001:x`, state: 'reconciled_not_sent', listEvidence: 'rows=0',
    });
    expect(reconciled.exitCode).toBe(0);
    expect(store.openKeys.size).toBe(0);

    // 3. The send now goes through: begin before the one POST, then settle.
    store.applied.length = 0;
    const st2 = { sentKey: 0, listRows: [] as any[], posts: 0 };
    const out = await sendOnce(st2, createOntAlimtalkLedgerFence(store.apply, () => NOW));
    expect(out.dispatch?.status).toBe('sent_confirmed');
    expect(st2.posts).toBe(1);
    expect(store.applied.map(a => a.action_type)).toEqual(['register_student', 'begin_alimtalk_dispatch', 'settle_alimtalk_dispatch']);
  });

  test('default send (no injected fence) applies begin through the ont binary and refuses a fenced attempt with 0 POSTs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'presend-ont-'));
    const bin = join(dir, 'ont');
    writeFileSync(bin, '#!/bin/sh\ncat | grep -q register_student && exit 0\necho \'{"code":"submission_criteria","failed":["dispatch_fenced"]}\'\nexit 2\n', { mode: 0o755 });
    const prev = process.env.EDU_OPS_ONT_BIN;
    process.env.EDU_OPS_ONT_BIN = bin;
    const prevDir = process.env.EDU_OPS_LEDGER_STORE_DIR;
    process.env.EDU_OPS_LEDGER_STORE_DIR = dir;
    try {
      const st = { sentKey: 0, listRows: [] as any[], posts: 0 };
      let code = '';
      try {
        await sendOnce(st, undefined as any);
      } catch (e: any) {
        code = e?.reasonCode ?? e?.code ?? JSON.stringify(e?.details ?? e?.message ?? '');
      }
      expect(code).toContain('dispatch_fenced');
      expect(st.posts).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.EDU_OPS_ONT_BIN; else process.env.EDU_OPS_ONT_BIN = prev;
      if (prevDir === undefined) delete process.env.EDU_OPS_LEDGER_STORE_DIR; else process.env.EDU_OPS_LEDGER_STORE_DIR = prevDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
