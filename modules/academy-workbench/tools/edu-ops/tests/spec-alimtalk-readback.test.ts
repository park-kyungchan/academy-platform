import { test, expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../src/cli.ts';
import { AcademyReadCache } from '../src/cache.ts';
import type { DailyReportAlimtalkTransport, AlimtalkLedgerFence } from '../../../../../apps/academy/dc-gang-a/src/lms/dailyReportAlimtalkProtocol.ts';

// spec: specs/edu-ops/dailyrecord-alimtalk.md#R9
test('dailyrecord_alimtalk_r9_post_send_readback_settles_or_stays_unverified', async () => {
  for (const scenario of ['sent', 'scheduled', 'missing-list', 'wrong-key', 'wrong-state', 'http-error'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'alim-readback-'));
    try {
      const date = '2031-03-10';
      const scheduled = scenario === 'scheduled' || scenario === 'wrong-state';
      let posted = false;
      const calls: string[] = [];
      const settled: string[] = [];
      const transport: DailyReportAlimtalkTransport = {
        async requireFreshAuth() { calls.push('auth'); },
        async get(path) {
          const page = path.startsWith('/alimtalk/');
          calls.push(page ? 'page' : 'list');
          if (posted && scenario === 'http-error' && page) return { status: 500, body: '' };
          if (page) return { status: 200, body: `<script>var schoolKey = "88001"; var sendUserKey = "99001"; var reportDate = "${date}"; var allList = ${JSON.stringify([{ report_seq: '501', stu_pri_no: '77001', sent_alim_key: posted ? 9001 : 0, sent_is_reserve: posted && scheduled ? 'Y' : 'N', sent_datetime: '' }])};</script>` };
          const show = posted && scenario !== 'missing-list';
          const key = scenario === 'wrong-key' ? 9002 : 9001;
          const status = scheduled && scenario !== 'wrong-state' ? '예약발송' : '발송완료';
          const row = show ? `<tr data-alim-key="${key}" data-report-seq="501" data-stu-pri-no="77001" data-report-date="${date}"><td>${date}</td><td>-</td><td>-</td><td>${status}</td><td>-</td></tr>` : '<tr><td colspan="5">no data</td></tr>';
          return { status: 200, body: `<table><thead><tr><th>Date</th><th>Student</th><th>Title</th><th>Status</th><th>Sender</th></tr></thead><tbody>${row}</tbody></table>` };
        },
        async postForm() { throw new Error('unexpected'); },
        async postJson() { calls.push('post'); posted = true; return { status: 200, body: '{"result":"OK"}' }; },
      };
      const fence: AlimtalkLedgerFence = {
        async beginDispatch() { calls.push('begin'); },
        async settleDispatch(ctx) { settled.push(ctx.outcome); },
      };
      const now = () => Date.UTC(2031, 2, 10);
      const opts = { storeDir: dir, alimtalkTransport: transport, alimtalkLedgerFence: fence, now };
      const path = join(dir, 'plan.json');
      const args = ['alimtalk', 'plan', '--date', date, '--target', '501', '--out', path];
      if (scheduled) args.push('--reserve', '2031-03-10 21:00');
      const planned = await runCli(args, opts);
      expect(planned.exitCode).toBe(0);
      const sha = JSON.parse(planned.stdout).data.planSha256;
      calls.length = 0;
      const result = await runCli(['alimtalk', 'send', '--plan', path, '--approve', sha], opts);
      const dispatch = JSON.parse(result.stdout).data.dispatch;
      const confirmed = scenario === 'sent' || scenario === 'scheduled';
      expect(dispatch.status).toBe(confirmed ? `${scenario}_confirmed` : 'unverified');
      expect(dispatch.automaticRetryAllowed).toBe(false);
      expect(dispatch.writesAttempted).toBe(1);
      if (!confirmed) expect(JSON.parse(result.stdout).reasonCode).toBe('readback_unconfirmed');
      expect(settled).toEqual(confirmed ? [`${scenario}_confirmed`] : []);
      expect(calls.filter(c => c === 'post')).toHaveLength(1);
      expect(calls.filter(c => c === 'page')).toHaveLength(2);
      expect(calls.filter(c => c === 'list')).toHaveLength(2);
      expect(calls.indexOf('begin')).toBeLessThan(calls.indexOf('post'));
      const cache = new AcademyReadCache({ storeDir: dir, now });
      try {
        const rows = cache.queryAlimtalkDispatches({ studentId: '77001' });
        expect(rows).toHaveLength(confirmed ? 1 : 0);
        if (confirmed) expect(rows[0]).toMatchObject({ alim_key: '9001', report_seq: '501', is_reserve: scheduled });
      } finally { cache.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
