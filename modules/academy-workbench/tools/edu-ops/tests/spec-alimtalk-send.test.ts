import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AlimtalkLedgerFence,
  DailyReportAlimtalkTransport,
  HttpResponseLike,
} from '../../../../../apps/academy/dc-gang-a/src/lms/dailyReportAlimtalkProtocol.ts';
import { runAlimtalkCancel, runAlimtalkSend } from '../src/alimtalk.ts';

// All identities and payloads below are invented.
const DATE = '2031-04-14';
const NOW = Date.parse('2031-04-14T09:00:00Z');
const SEND = 'p_process=sendMultiStudyReport';
const CANCEL = 'p_process=cancelAlimtalk';

interface World {
  sentKey: number;
  reserve: 'Y' | 'N';
  rows: Array<{ alimKey: number; status: string; sender?: string }>;
  cancelReadbackStatus: string;
  posts: Array<{ path: string; body: string; headers: Record<string, string> }>;
  postForms: Array<{ path: string; body: string }>;
  gets: string[];
  sendReply: () => string;
  cancelReply: string;
  sendThrows: boolean;
  authChecks: number;
}
function world(): World {
  return { sentKey: 0, reserve: 'N', rows: [], posts: [], postForms: [], gets: [], sendReply: () => JSON.stringify({ result: 'OK' }), cancelReply: JSON.stringify({ result: 'OK' }), cancelReadbackStatus: '취소', sendThrows: false, authChecks: 0 };
}
function pageHtml(w: World): string {
  const entries = [{
    report_seq: '551001', stu_pri_no: '9000001', student_name: 'Student A',
    sent_alim_key: w.sentKey, sent_is_reserve: w.reserve, sent_datetime: w.sentKey ? `${DATE} 18:00` : '',
  }];
  return `<html><body><script>var schoolKey = "88001"; var sendUserKey = "99001"; var reportDate = "${DATE}"; var allList = ${JSON.stringify(entries)};</script></body></html>`;
}
function listHtml(rows: World['rows']): string {
  const trs = rows.map(r =>
    `<tr data-alim-key="${r.alimKey}" data-report-seq="551001" data-stu-pri-no="9000001" data-report-date="${DATE}">` +
    `<td>${DATE} 18:00</td><td>Student A</td><td>StudyReport</td><td>${r.status}</td><td>${r.sender ?? 'Synthetic Teacher'}</td></tr>`).join('');
  return `<html><body><table><thead><tr><th>D</th><th>S</th><th>T</th><th>St</th><th>Se</th></tr></thead><tbody>${trs || '<tr><td colspan="5">조회된 데이터가 없습니다</td></tr>'}</tbody></table></body></html>`;
}
function transport(w: World): DailyReportAlimtalkTransport {
  return {
    async requireFreshAuth() { w.authChecks++; },
    async get(path: string): Promise<HttpResponseLike> {
      w.gets.push(path);
      if (path.startsWith('/alimtalk/send_studyreport_alimtalk.jsp')) return { status: 200, body: pageHtml(w) };
      if (path.includes('p_process=AlimtalkList')) return { status: 200, body: listHtml(w.rows) };
      return { status: 404, body: '' };
    },
    async postForm(path: string, body: string) {
      w.postForms.push({ path, body });
      return { status: 400, body: '' };
    },
    async postJson(path, body, headers): Promise<HttpResponseLike> {
      w.posts.push({ path, body, headers: { ...headers } });
      if (path.includes(SEND)) {
        if (w.sendThrows) throw new Error('network');
        const reply = w.sendReply();
        if (reply.includes('"OK"')) {
          const reserved = JSON.parse(body).reserveDateTime !== '';
          w.sentKey = 9101; w.reserve = reserved ? 'Y' : 'N';
          w.rows = [{ alimKey: 9101, status: reserved ? '예약발송' : '발송완료' }];
        }
        return { status: 200, body: reply };
      }
      if (path.includes(CANCEL)) {
        if (this && w.cancelReply.includes('"OK"')) { w.rows = [{ alimKey: 9101, status: w.cancelReadbackStatus }]; w.sentKey = 0; }
        return { status: 200, body: w.cancelReply };
      }
      return { status: 400, body: '' };
    },
  };
}
function fence(log: string[]): AlimtalkLedgerFence {
  return {
    async beginDispatch() { log.push('begin'); },
    async markUncertain(c) { log.push(`uncertain:${c.reasonCode}`); },
    async settleDispatch(c) { log.push(`settle:${c.outcome}`); },
  };
}
function rt(w: World, log: string[]) {
  return {
    principal: { teacherLabel: 'Synthetic Teacher', teacherKey: '99001', collegeKey: '88001' },
    credential: () => ({ username: 'u', password: 'p' }),
    alimtalkTransport: transport(w),
    ledgerFence: fence(log),
    now: () => NOW,
  } as any;
}
async function sendWith(w: World, log: string[], reserveDateTime?: string) {
  const runtime = rt(w, log);
  const planned = await runAlimtalkSend(runtime, {
    dryRun: true, reportDate: DATE, targetReportSeqs: ['551001'], reserveDateTime,
  });
  expect(w.posts.length).toBe(0);
  const dir = mkdtempSync(join(tmpdir(), 'send-spec-'));
  try {
    const f = join(dir, 'plan.json');
    writeFileSync(f, JSON.stringify(planned.plan));
    return await runAlimtalkSend(runtime, { planPath: f, approve: planned.planSha256 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
async function code(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e: any) { return e?.reasonCode ?? e?.code ?? JSON.stringify(e?.details ?? e?.message ?? ''); }
  return '';
}

// spec: specs/edu-ops/dailyrecord-alimtalk.md#R7
// The spec says `dailyrecord send`; the CLI spells it `alimtalk send`.
describe('dailyrecord_alimtalk_r7_send_multi_study_report_immediate_and_scheduled', () => {
  test('immediate send posts one JSON body with reserveDateTime "" after a fresh auth check', async () => {
    const w = world(); const log: string[] = [];
    const out = await sendWith(w, log);
    expect(w.posts.length).toBe(1);
    expect(w.posts[0].path).toContain(SEND);
    expect(w.posts[0].headers['Content-Type']).toBe('application/json; charset=utf-8');
    const body = JSON.parse(w.posts[0].body);
    expect(Object.keys(body).sort()).toEqual(['reportDate', 'reserveDateTime', 'schoolKey', 'sendUserKey', 'targetData']);
    expect(body.reserveDateTime).toBe('');
    expect(body.reportDate).toBe(DATE);
    expect(w.authChecks).toBeGreaterThan(0);
    expect(out.dispatch?.status).toBe('sent_confirmed');
    expect(log[0]).toBe('begin');
  });

  test('scheduled send carries "yyyy-MM-dd HH:mm" and settles scheduled_confirmed', async () => {
    const w = world();
    const out = await sendWith(w, [], '2031-04-15 08:30');
    expect(w.posts.length).toBe(1);
    expect(JSON.parse(w.posts[0].body).reserveDateTime).toBe('2031-04-15 08:30');
    expect(out.dispatch?.status).toBe('scheduled_confirmed');
  });

  test('a modified payload reservation refuses the original approval with 0 POSTs', async () => {
    const w = world(); const runtime = rt(w, []);
    const p = await runAlimtalkSend(runtime, { dryRun: true, reportDate: DATE, targetReportSeqs: ['551001'], reserveDateTime: '2031-04-15 08:30' });
    const dir = mkdtempSync(join(tmpdir(), 'send-spec-'));
    try {
      const path = join(dir, 'plan.json');
      writeFileSync(path, JSON.stringify({ ...p.plan, sendPayload: { ...p.plan!.sendPayload, reserveDateTime: 'invalid' } }));
      expect(await code(runAlimtalkSend(runtime, { planPath: path, approve: p.planSha256 }))).toContain('approval_plan_mismatch');
      expect(w.posts.length).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('editing expiresAt forward in an alimtalk plan refuses approval_plan_mismatch with 0 HTTP calls and 0 StudyReport POSTs', async () => {
    const w = world();
    const runtimeAtPlan = rt(w, []);
    const p = await runAlimtalkSend(runtimeAtPlan, { dryRun: true, reportDate: DATE, targetReportSeqs: ['551001'] });
    const runtimeLater = { ...rt(w, []), now: () => NOW + 20 * 60 * 1000 };
    const pLater = await runAlimtalkSend(runtimeLater, { dryRun: true, reportDate: DATE, targetReportSeqs: ['551001'] });
    expect(pLater.planSha256).not.toBe(p.planSha256);

    const getsAfterPlan = w.gets.length;
    const dir = mkdtempSync(join(tmpdir(), 'send-exp-'));
    try {
      const planPath = join(dir, 'extended.json');
      writeFileSync(
        planPath,
        JSON.stringify({ ...p.plan, expiresAt: new Date(NOW + 2 * 60 * 60 * 1000).toISOString() }),
      );
      const formPath = join(dir, 'form.json');
      writeFileSync(
        formPath,
        JSON.stringify({
          tutor_pri_no: '99001',
          the_date: DATE,
          report_seq: '0',
          stu_pri_no: '9000001',
          record_seq: '5501',
          cm_seq: '3101',
          clg_name_out: 'Synthetic Academy Branch',
          progress_class: '- Synthetic progress',
          homework_rate: 'A',
          daily_test: '미실시',
          today_homework: '',
          word_delivere: '',
          total_eval: '2',
        }),
      );
      expect(
        await code(runAlimtalkSend(runtimeLater, { planPath, reportInputPath: formPath, approve: p.planSha256 })),
      ).toContain('approval_plan_mismatch');
      expect(w.gets.length).toBe(getsAfterPlan);
      expect(w.postForms.length).toBe(0);
      expect(w.posts.length).toBe(0);
      expect(w.authChecks).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('live alimtalk send without --plan refuses alimtalk_plan_invalid with 0 HTTP calls', async () => {
    const w = world();
    const runtime = rt(w, []);
    const p = await runAlimtalkSend(runtime, { dryRun: true, reportDate: DATE, targetReportSeqs: ['551001'] });
    const getsAfterDryRun = w.gets.length;
    expect(
      await code(
        runAlimtalkSend(runtime, { reportDate: DATE, targetReportSeqs: ['551001'], approve: p.planSha256 }),
      ),
    ).toContain('alimtalk_plan_invalid');
    expect(w.gets.length).toBe(getsAfterDryRun);
    expect(w.posts.length).toBe(0);
    expect(w.authChecks).toBe(0);
  });

  test('a malformed reserve time refuses with 0 POSTs', async () => {
    const w = world();
    const c = await code(sendWith(w, [], '2031-04-15T08:30'));
    expect(c).toContain('alimtalk_reserve_datetime_invalid');
    expect(w.posts.length).toBe(0);
  });

  test('fail_message leaves the attempt open without retry', async () => {
    const w = world(); const log: string[] = [];
    w.sendReply = () => JSON.stringify({ fail_message: 'x' });
    const out = await sendWith(w, log);
    expect(out.dispatch?.status).toBe('uncertain');
    expect(out.dispatch?.automaticRetryAllowed).toBe(false);
    expect(w.posts.length).toBe(1);
    expect(log.some(l => l.startsWith('uncertain:'))).toBe(true);
    expect(log.some(l => l.startsWith('settle:'))).toBe(false);
  });

  test('a transport failure leaves the attempt open without retry', async () => {
    const w = world(); const log: string[] = [];
    w.sendThrows = true;
    const out = await sendWith(w, log);
    expect(out.dispatch?.status).toBe('uncertain');
    expect((out.dispatch as any)?.reasonCode).toBe('transport_uncertain');
    expect(out.dispatch?.automaticRetryAllowed).toBe(false);
    expect(w.posts.length).toBe(1);
    expect(log).toContain('uncertain:transport_uncertain');
  });
});

// spec: specs/edu-ops/dailyrecord-alimtalk.md#R8
// The spec says `dailyrecord cancel-send`; the CLI spells it `alimtalk cancel`.
describe('dailyrecord_alimtalk_r8_cancel_scheduled_alimtalk_only', () => {
  async function plan(w: World) {
    return runAlimtalkCancel(rt(w, []), { alimKey: '9101', reportDate: DATE, allReportSeqs: ['551001'], targetReportSeqs: ['551001'], dryRun: true });
  }
  test('a scheduled dispatch is cancelled with one POST {alim_key} and confirmed by readback', async () => {
    const w = world();
    w.sentKey = 9101; w.reserve = 'Y'; w.rows = [{ alimKey: 9101, status: '예약발송' }];
    const p = await plan(w);
    expect(w.posts.length).toBe(0);
    const out = await runAlimtalkCancel(rt(w, []), { alimKey: '9101', reportDate: DATE, allReportSeqs: ['551001'], targetReportSeqs: ['551001'], approve: p.planSha256 });
    expect(w.posts.length).toBe(1);
    expect(w.posts[0].path).toContain(CANCEL);
    expect(JSON.parse(w.posts[0].body)).toEqual({ alim_key: 9101 });
    expect(out.cancel?.status).toBe('cancelled_confirmed');
  });
  test('an already-delivered dispatch refuses alimtalk_not_cancellable with 0 POSTs', async () => {
    const w = world();
    w.sentKey = 9101; w.reserve = 'N'; w.rows = [{ alimKey: 9101, status: '발송완료' }];
    const p = await plan(w);
    const c = await code(runAlimtalkCancel(rt(w, []), { alimKey: '9101', reportDate: DATE, allReportSeqs: ['551001'], targetReportSeqs: ['551001'], approve: p.planSha256 }));
    expect(c).toContain('alimtalk_not_cancellable');
    expect(w.posts.length).toBe(0);
  });
  test('a delivered readback does not confirm cancellation', async () => {
    const w = world(); w.rows = [{ alimKey: 9101, status: '예약발송' }]; w.cancelReadbackStatus = '발송완료';
    const p = await runAlimtalkCancel(rt(w, []), { alimKey: '9101', dryRun: true });
    const result = await runAlimtalkCancel(rt(w, []), { alimKey: '9101', approve: p.planSha256 });
    expect(w.posts.length).toBe(1);
    expect(result.cancel?.status).toBe('unverified');
    expect((result.cancel as any)?.reasonCode).toBe('readback_unconfirmed');
  });
  test('without the plan digest nothing is sent', async () => {
    const w = world();
    const c = await code(runAlimtalkCancel(rt(w, []), { alimKey: '9101' }));
    expect(c).toContain('user_approval_required');
    expect(w.posts.length).toBe(0);
  });
});
