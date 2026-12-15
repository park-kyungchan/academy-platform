import {describe,expect,test} from 'bun:test';
import {
  ALIMTALK_CANCEL_PATH,
  ALIMTALK_LIST_PATH,
  ALIMTALK_SEND_PATH,
  COURSE_COMMON_SERVLET_PATH,
  DAILY_REPORT_FORM_FIELDS,
  DailyReportAlimtalkRefusal,
  buildDailyReportForm,
  buildDailyReportViewUrl,
  buildSendStudyReportPagePath,
  cancelScheduledAlimtalk,
  encodeDailyReportFormBody,
  executeAlimtalkDispatch,
  parseAlimtalkListHtml,
  parseSendStudyReportAlimtalkPage,
  parseSetDailyReportDataResponse,
  planAlimtalkDispatch,
  planCancelAlimtalk,
  saveDailyReport,
  type DailyReportAlimtalkTransport,
  type DailyReportFormInput,
  type HttpResponseLike,
} from '../src/lms/dailyReportAlimtalkProtocol';

const BASE_TIME = Date.UTC(2031, 2, 3, 12, 0, 0);

function validDailyReportInput(overrides: Partial<DailyReportFormInput> = {}): DailyReportFormInput {
  return {
    tutor_pri_no: '800001',
    the_date: '2031-03-03',
    report_seq: '',
    stu_pri_no: '9000001',
    record_seq: '7000101',
    cm_seq: '6000201',
    clg_name_out: 'Academy Branch Alpha',
    progress_class: 'Unit 2 Rational Numbers',
    homework_rate: 'A',
    daily_test: '90',
    today_homework: 'Workbook p.12-15',
    word_delivere: 'Steady concentration in class',
    total_eval: 'Good mastery of core concepts',
    ...overrides,
  };
}

function buildSendPageHtml(options: {
  schoolKey?: string;
  sendUserKey?: string;
  reportDate?: string;
  allList: Record<string, unknown>[];
  useJsonParse?: boolean;
}): string {
  const schoolKey = options.schoolKey ?? '4100';
  const sendUserKey = options.sendUserKey ?? '800001';
  const reportDate = options.reportDate ?? '2031-03-03';
  const listExpr = options.useJsonParse
    ? `JSON.parse(${JSON.stringify(JSON.stringify(options.allList))})`
    : JSON.stringify(options.allList);
  return `<!doctype html><html><body><script>
    var schoolKey = "${schoolKey}";
    var sendUserKey = "${sendUserKey}";
    var reportDate = "${reportDate}";
    var allList = ${listExpr};
  </script></body></html>`;
}

function buildAlimtalkListHtml(rows: {
  alimKey?: number;
  reportSeq?: string;
  studentKey?: string;
  sentAt: string;
  studentName: string;
  templateTitle: string;
  status: string;
  sender: string;
}[]): string {
  const trs = rows.map(r => {
    const attrs = [
      r.alimKey ? `data-alim-key="${r.alimKey}"` : '',
      r.reportSeq ? `data-report-seq="${r.reportSeq}"` : '',
      r.studentKey ? `data-stu-pri-no="${r.studentKey}"` : '',
    ].filter(Boolean).join(' ');
    const cancelBtn = r.alimKey ? `<button onclick="cancelAlimtalk(${r.alimKey})">cancel</button>` : '';
    return `<tr ${attrs}><td>${r.sentAt}</td><td>${r.studentName}</td><td>${r.templateTitle}</td><td>${r.status} ${cancelBtn}</td><td>${r.sender}</td></tr>`;
  }).join('\n');
  return `<!doctype html><html><body><table>
    <thead><tr><th>일시</th><th>학생</th><th>템플릿</th><th>상태</th><th>발신자</th></tr></thead>
    <tbody>${trs || '<tr><td colspan="5">조회된 데이터가 없습니다.</td></tr>'}</tbody>
  </table></body></html>`;
}

interface RecordedCall {
  kind: 'auth' | 'get' | 'postForm' | 'postJson';
  path?: string;
  body?: string;
  headers?: Readonly<Record<string, string>>;
}

function createMockTransport(handlers: {
  requireFreshAuth?: () => Promise<void>;
  get?: (path: string, callIndex: number) => Promise<HttpResponseLike>;
  postForm?: (path: string, body: string, headers: Readonly<Record<string, string>>) => Promise<HttpResponseLike>;
  postJson?: (path: string, body: string, headers: Readonly<Record<string, string>>) => Promise<HttpResponseLike>;
}) {
  const calls: RecordedCall[] = [];
  let getIdx = 0;
  const transport: DailyReportAlimtalkTransport = {
    async requireFreshAuth() {
      calls.push({kind: 'auth'});
      if (handlers.requireFreshAuth) await handlers.requireFreshAuth();
    },
    async get(path) {
      const idx = getIdx++;
      calls.push({kind: 'get', path});
      if (!handlers.get) throw new Error(`unexpected GET ${path}`);
      return handlers.get(path, idx);
    },
    async postForm(path, body, headers) {
      calls.push({kind: 'postForm', path, body, headers});
      if (!handlers.postForm) throw new Error(`unexpected postForm ${path}`);
      return handlers.postForm(path, body, headers);
    },
    async postJson(path, body, headers) {
      calls.push({kind: 'postJson', path, body, headers});
      if (!handlers.postJson) throw new Error(`unexpected postJson ${path}`);
      return handlers.postJson(path, body, headers);
    },
  };
  return {transport, calls};
}

describe('dailyReportAlimtalkProtocol — StudyReport Save (SetDailyReportData)', () => {
  test('validates all 14 #dailyForm fields, encodes canonical form body, and builds DailyReportView URL', () => {
    const form = buildDailyReportForm(validDailyReportInput());
    expect(Object.keys(form)).toEqual([...DAILY_REPORT_FORM_FIELDS]);
    expect(Object.keys(form).length).toBe(14);
    expect(form.reqCmd).toBe('SetDailyReportData');

    const encoded = encodeDailyReportFormBody(form);
    const params = new URLSearchParams(encoded);
    expect([...params.keys()]).toEqual([...DAILY_REPORT_FORM_FIELDS]);
    expect(params.get('stu_pri_no')).toBe('9000001');
    expect(params.get('word_delivere')).toBe('Steady concentration in class');

    const viewUrl = buildDailyReportViewUrl({reportSeq: '551234', clgNameOut: 'Academy Branch Alpha'});
    expect(viewUrl).toBe(
      '/servlet/controller.cct.common.CourseCommonServlet?reqCmd=DailyReportView&report_seq=551234&clg_name_out=Academy+Branch+Alpha',
    );
  });

  test('refuses invalid #dailyForm inputs and non-OK SetDailyReportData responses with 0 retries', async () => {
    expect(() => buildDailyReportForm({...validDailyReportInput(), the_date: '2031-02-30'})).toThrow(DailyReportAlimtalkRefusal);
    expect(() => buildDailyReportForm({...validDailyReportInput(), stu_pri_no: '0'})).toThrow(DailyReportAlimtalkRefusal);
    expect(() => buildDailyReportForm({...validDailyReportInput(), extra_field: 'x'} as DailyReportFormInput)).toThrow(DailyReportAlimtalkRefusal);

    expect(() => parseSetDailyReportDataResponse('{"result":"FAIL","report_seq":0}')).toThrow('daily_report_save_failed');
    expect(() => parseSetDailyReportDataResponse('{"result":"OK","report_seq":0}')).toThrow('daily_report_response_unreadable');
    expect(() => parseSetDailyReportDataResponse('<html>error</html>')).toThrow('daily_report_response_unreadable');

    const {transport, calls} = createMockTransport({
      async postForm() {
        return {status: 200, body: JSON.stringify({result: 'OK', report_seq: 551234})};
      },
      async get() {
        return {status: 200, body: '<html><body><div>StudyReport Preview</div></body></html>'};
      },
    });
    const res = await saveDailyReport(transport, validDailyReportInput());
    expect(res.status).toBe('saved');
    if (res.status === 'saved') {
      expect(res.reportSeq).toBe('551234');
      expect(res.viewVerified).toBe(true);
      expect(res.writesAttempted).toBe(1);
      expect(res.automaticRetryAllowed).toBe(false);
    }
    expect(calls.map(c => c.kind)).toEqual(['auth', 'postForm', 'get']);
    expect(calls[1]!.path).toBe(COURSE_COMMON_SERVLET_PATH);
  });

  test('SetDailyReportData marks effectStatus uncertain with 0 auto-retries on transport error', async () => {
    const {transport, calls} = createMockTransport({
      async postForm() {
        throw new Error('ECONNRESET');
      },
    });
    const res = await saveDailyReport(transport, validDailyReportInput());
    expect(res.status).toBe('uncertain');
    expect(res.effectStatus).toBe('uncertain');
    expect(res.automaticRetryAllowed).toBe(false);
    expect(calls.filter(c => c.kind === 'postForm').length).toBe(1);
  });
});

describe('dailyReportAlimtalkProtocol — Target Discovery, Dedup, Send/Schedule, Cancel', () => {
  test('parses send_studyreport_alimtalk.jsp (array literal and JSON.parse forms) and AlimtalkList HTML', () => {
    const html1 = buildSendPageHtml({
      schoolKey: '4100',
      sendUserKey: '800001',
      reportDate: '2031-03-03',
      allList: [
        {
          report_seq: 551001,
          stu_pri_no: '9000001',
          student_name: 'Student A',
          sent_alim_key: 0,
          sent_is_reserve: 'N',
          sent_datetime: '',
          clg_name_out: 'Academy Branch Alpha',
        },
        {
          report_seq: 551002,
          stu_pri_no: '9000002',
          student_name: 'Student B',
          sent_alim_key: 778899,
          sent_is_reserve: 'Y',
          sent_datetime: '2031-03-03 21:00',
        },
      ],
    });
    const parsed1 = parseSendStudyReportAlimtalkPage(html1);
    expect(parsed1.schoolKey).toBe('4100');
    expect(parsed1.sendUserKey).toBe('800001');
    expect(parsed1.reportDate).toBe('2031-03-03');
    expect(parsed1.allList.length).toBe(2);
    expect(parsed1.allList[0]!.sent_alim_key).toBe(0);
    expect(parsed1.allList[0]!.sent_is_reserve).toBe(false);
    expect(parsed1.allList[1]!.sent_alim_key).toBe(778899);
    expect(parsed1.allList[1]!.sent_is_reserve).toBe(true);

    const html2 = buildSendPageHtml({
      allList: [{report_seq: '551001', stu_pri_no: '9000001', student_name: 'Student A', sent_alim_key: 0}],
      useJsonParse: true,
    });
    const parsed2 = parseSendStudyReportAlimtalkPage(html2);
    expect(parsed2.allList[0]!.report_seq).toBe('551001');

    const rows = parseAlimtalkListHtml(buildAlimtalkListHtml([
      {
        alimKey: 778899,
        reportSeq: '551002',
        studentKey: '9000002',
        sentAt: '2031-03-03 21:00',
        studentName: 'Student B',
        templateTitle: '학습리포트',
        status: '예약대기',
        sender: 'Teacher T1',
      },
    ]));
    expect(rows.length).toBe(1);
    expect(rows[0]!.alimKey).toBe(778899);
    expect(rows[0]!.isReserved).toBe(true);
    expect(rows[0]!.isCancelled).toBe(false);
  });

  test('blocks duplicate dispatch with alimtalk_already_sent when sent_alim_key > 0 (0 write calls)', async () => {
    const pageHtml = buildSendPageHtml({
      allList: [
        {
          report_seq: 551001,
          stu_pri_no: '9000001',
          student_name: 'Student A',
          sent_alim_key: 880011,
          sent_is_reserve: 'N',
          sent_datetime: '2031-03-03 18:05',
        },
      ],
    });
    const {transport, calls} = createMockTransport({
      async get(path) {
        if (path.startsWith('/alimtalk/')) return {status: 200, body: pageHtml};
        return {status: 200, body: buildAlimtalkListHtml([])};
      },
    });
    await expect(
      planAlimtalkDispatch(transport, {
        allReportSeqList: ['551001'],
        targetReportSeqList: ['551001'],
        reportDate: '2031-03-03',
        now: BASE_TIME,
      }),
    ).rejects.toThrow('alimtalk_already_sent');
    expect(calls.filter(c => c.kind === 'postJson').length).toBe(0);
  });

  test('blocks duplicate dispatch when AlimtalkList has an active send for the same target+date, ignores cancelled rows', async () => {
    const pageHtml = buildSendPageHtml({
      allList: [
        {report_seq: 551001, stu_pri_no: '9000001', student_name: 'Student A', sent_alim_key: 0, sent_is_reserve: 'N'},
      ],
    });
    const activeListHtml = buildAlimtalkListHtml([
      {
        alimKey: 880012,
        studentKey: '9000001',
        sentAt: '2031-03-03 18:10',
        studentName: 'Student A',
        templateTitle: '학습리포트',
        status: '발송완료',
        sender: 'Teacher T1',
      },
    ]);
    const {transport} = createMockTransport({
      async get(path) {
        return {status: 200, body: path.startsWith('/alimtalk/') ? pageHtml : activeListHtml};
      },
    });
    await expect(
      planAlimtalkDispatch(transport, {
        allReportSeqList: ['551001'],
        targetReportSeqList: ['551001'],
        reportDate: '2031-03-03',
        now: BASE_TIME,
      }),
    ).rejects.toThrow('alimtalk_already_sent');

    // Cancelled row in AlimtalkList does NOT block a fresh send
    const cancelledListHtml = buildAlimtalkListHtml([
      {
        alimKey: 880013,
        studentKey: '9000001',
        sentAt: '2031-03-03 18:10',
        studentName: 'Student A',
        templateTitle: '학습리포트',
        status: '예약취소',
        sender: 'Teacher T1',
      },
    ]);
    const {transport: transport2} = createMockTransport({
      async get(path) {
        return {status: 200, body: path.startsWith('/alimtalk/') ? pageHtml : cancelledListHtml};
      },
    });
    const plan = await planAlimtalkDispatch(transport2, {
      allReportSeqList: ['551001'],
      targetReportSeqList: ['551001'],
      reportDate: '2031-03-03',
      now: BASE_TIME,
    });
    expect(plan.writesAttempted).toBe(0);
    expect(plan.planSha256).toMatch(/^[a-f0-9]{64}$/);
    // Zero PII in targetSummary
    expect(JSON.stringify(plan.targetSummary)).not.toContain('Student A');
  });

  test('allowResend: true override permits re-dispatch and changes planSha256', async () => {
    const beforePage = buildSendPageHtml({
      allList: [
        {report_seq: 551001, stu_pri_no: '9000001', student_name: 'Student A', sent_alim_key: 880011, sent_is_reserve: 'N'},
      ],
    });
    const afterPage = buildSendPageHtml({
      allList: [
        {report_seq: 551001, stu_pri_no: '9000001', student_name: 'Student A', sent_alim_key: 880099, sent_is_reserve: 'N'},
      ],
    });
    let sent = false;
    const {transport, calls} = createMockTransport({
      async get(path) {
        if (path.startsWith('/alimtalk/')) return {status: 200, body: sent ? afterPage : beforePage};
        return {
          status: 200,
          body: buildAlimtalkListHtml(
            sent
              ? [{alimKey: 880099, reportSeq: '551001', studentKey: '9000001', sentAt: '2031-03-03 19:00', studentName: 'Student A', templateTitle: '학습리포트', status: '발송완료', sender: 'Teacher T1'}]
              : [],
          ),
        };
      },
      async postJson() {
        sent = true;
        return {status: 200, body: JSON.stringify({result: 'OK'})};
      },
    });

    const plan = await planAlimtalkDispatch(transport, {
      allReportSeqList: ['551001'],
      targetReportSeqList: ['551001'],
      reportDate: '2031-03-03',
      allowResend: true,
      now: BASE_TIME,
    });
    expect(plan.allowResend).toBe(true);

    const exec = await executeAlimtalkDispatch(transport, {
      plan,
      approvedPlanSha256: plan.planSha256,
      now: BASE_TIME + 1000,
    });
    expect(exec.status).toBe('sent_confirmed');
    expect(exec.effectStatus).toBe('confirmed');
    expect(exec.sentAlimKeys).toEqual([880099]);
    expect(calls.filter(c => c.kind === 'postJson').length).toBe(1);
  });

  test('executes immediate and scheduled sendMultiStudyReport with exact JSON UTF-8 body and post-send readback', async () => {
    for (const reserveDateTime of ['', '2031-03-03 21:00']) {
      let sent = false;
      const beforePage = buildSendPageHtml({
        schoolKey: '4100',
        sendUserKey: '800001',
        reportDate: '2031-03-03',
        allList: [
          {
            report_seq: 551001,
            stu_pri_no: '9000001',
            student_name: 'Student A',
            sent_alim_key: 0,
            sent_is_reserve: 'N',
            clg_name_out: 'Academy Branch Alpha',
          },
        ],
      });
      const afterPage = buildSendPageHtml({
        schoolKey: '4100',
        sendUserKey: '800001',
        reportDate: '2031-03-03',
        allList: [
          {
            report_seq: 551001,
            stu_pri_no: '9000001',
            student_name: 'Student A',
            sent_alim_key: 990101,
            sent_is_reserve: reserveDateTime ? 'Y' : 'N',
            sent_datetime: reserveDateTime || '2031-03-03 18:30',
            clg_name_out: 'Academy Branch Alpha',
          },
        ],
      });
      const {transport, calls} = createMockTransport({
        async get(path) {
          if (path.startsWith('/alimtalk/')) return {status: 200, body: sent ? afterPage : beforePage};
          return {
            status: 200,
            body: buildAlimtalkListHtml(
              sent
                ? [{
                  alimKey: 990101,
                  reportSeq: '551001',
                  studentKey: '9000001',
                  sentAt: reserveDateTime || '2031-03-03 18:30',
                  studentName: 'Student A',
                  templateTitle: '학습리포트',
                  status: reserveDateTime ? '예약대기' : '발송완료',
                  sender: 'Teacher T1',
                }]
                : [],
            ),
          };
        },
        async postJson() {
          sent = true;
          return {status: 200, body: JSON.stringify({result: 'OK'})};
        },
      });

      const plan = await planAlimtalkDispatch(transport, {
        allReportSeqList: ['551001'],
        targetReportSeqList: ['551001'],
        reportDate: '2031-03-03',
        reserveDateTime,
        now: BASE_TIME,
      });
      expect(plan.mode).toBe(reserveDateTime ? 'scheduled' : 'immediate');

      const result = await executeAlimtalkDispatch(transport, {
        plan,
        approvedPlanSha256: plan.planSha256,
        now: BASE_TIME + 5000,
      });
      expect(result.status).toBe(reserveDateTime ? 'scheduled_confirmed' : 'sent_confirmed');
      expect(result.effectStatus).toBe('confirmed');
      expect(result.sentAlimKeys).toEqual([990101]);
      expect(result.readbackVerified).toBe(true);
      expect(result.writesAttempted).toBe(1);
      expect(result.automaticRetryAllowed).toBe(false);

      const post = calls.find(c => c.kind === 'postJson')!;
      expect(post.path).toBe(ALIMTALK_SEND_PATH);
      expect(post.headers?.['Content-Type']).toBe('application/json; charset=utf-8');
      const sentJson = JSON.parse(post.body!);
      expect(sentJson.schoolKey).toBe('4100');
      expect(sentJson.sendUserKey).toBe('800001');
      expect(sentJson.reportDate).toBe('2031-03-03');
      expect(sentJson.reserveDateTime).toBe(reserveDateTime);
      expect(sentJson.targetData.length).toBe(1);
      expect(sentJson.targetData[0].report_seq).toBe(551001);
    }
  });

  test('refuses missing, mismatched, or expired planSha256 with 0 HTTP requests', async () => {
    const pageHtml = buildSendPageHtml({
      allList: [{report_seq: 551001, stu_pri_no: '9000001', student_name: 'Student A', sent_alim_key: 0}],
    });
    const {transport: planTransport} = createMockTransport({
      async get(path) {
        return {status: 200, body: path.startsWith('/alimtalk/') ? pageHtml : buildAlimtalkListHtml([])};
      },
    });
    const plan = await planAlimtalkDispatch(planTransport, {
      allReportSeqList: ['551001'],
      targetReportSeqList: ['551001'],
      reportDate: '2031-03-03',
      now: BASE_TIME,
    });

    const planLater = await planAlimtalkDispatch(planTransport, {
      allReportSeqList: ['551001'],
      targetReportSeqList: ['551001'],
      reportDate: '2031-03-03',
      now: BASE_TIME + 60_000,
    });
    expect(planLater.planSha256).not.toBe(plan.planSha256);

    const {transport: execTransport, calls} = createMockTransport({});
    await expect(executeAlimtalkDispatch(execTransport, {plan, now: BASE_TIME})).rejects.toThrow('user_approval_required');
    await expect(
      executeAlimtalkDispatch(execTransport, {plan, approvedPlanSha256: '0'.repeat(64), now: BASE_TIME}),
    ).rejects.toThrow('approval_plan_mismatch');
    await expect(
      executeAlimtalkDispatch(execTransport, {plan, approvedPlanSha256: plan.planSha256, now: BASE_TIME + 20 * 60 * 1000}),
    ).rejects.toThrow('approval_expired');
    // Editing expiresAt forward in an expired plan invalidates planSha256 (0 HTTP calls).
    const extendedPlan = {...plan, expiresAt: new Date(BASE_TIME + 2 * 60 * 60 * 1000).toISOString()};
    await expect(
      executeAlimtalkDispatch(execTransport, {
        plan: extendedPlan,
        approvedPlanSha256: plan.planSha256,
        now: BASE_TIME + 20 * 60 * 1000,
      }),
    ).rejects.toThrow('approval_plan_mismatch');
    expect(calls.length).toBe(0);
  });

  test('marks effectStatus uncertain with 0 auto-retries when sendMultiStudyReport transport throws', async () => {
    const pageHtml = buildSendPageHtml({
      allList: [{report_seq: 551001, stu_pri_no: '9000001', student_name: 'Student A', sent_alim_key: 0}],
    });
    let uncertainNotified = false;
    const {transport, calls} = createMockTransport({
      async get(path) {
        return {status: 200, body: path.startsWith('/alimtalk/') ? pageHtml : buildAlimtalkListHtml([])};
      },
      async postJson() {
        throw new Error('ETIMEDOUT');
      },
    });
    const plan = await planAlimtalkDispatch(transport, {
      allReportSeqList: ['551001'],
      targetReportSeqList: ['551001'],
      reportDate: '2031-03-03',
      now: BASE_TIME,
    });
    const result = await executeAlimtalkDispatch(transport, {
      plan,
      approvedPlanSha256: plan.planSha256,
      now: BASE_TIME + 1000,
      ledgerFence: {
        async beginDispatch() {},
        async markUncertain() {
          uncertainNotified = true;
        },
      },
    });
    expect(result.status).toBe('uncertain');
    expect(result.effectStatus).toBe('uncertain');
    expect(result.automaticRetryAllowed).toBe(false);
    expect(uncertainNotified).toBe(true);
    expect(calls.filter(c => c.kind === 'postJson').length).toBe(1);
  });

  test('cancelScheduledAlimtalk cancels reserved Alimtalk and refuses already-delivered Alimtalk with 0 POSTs', async () => {
    let cancelled = false;
    const {transport, calls} = createMockTransport({
      async get(path) {
        expect(path).toBe(ALIMTALK_LIST_PATH);
        return {
          status: 200,
          body: buildAlimtalkListHtml([
            {
              alimKey: 778899,
              reportSeq: '551002',
              studentKey: '9000002',
              sentAt: '2031-03-03 21:00',
              studentName: 'Student B',
              templateTitle: '학습리포트',
              status: cancelled ? '예약취소' : '예약대기',
              sender: 'Teacher T1',
            },
          ]),
        };
      },
      async postJson(path, body) {
        expect(path).toBe(ALIMTALK_CANCEL_PATH);
        expect(JSON.parse(body)).toEqual({alim_key: 778899});
        cancelled = true;
        return {status: 200, body: JSON.stringify({result: 'OK'})};
      },
    });

    const cancelPlan = planCancelAlimtalk({alimKey: 778899});
    const cancelRes = await cancelScheduledAlimtalk(transport, {
      alimKey: 778899,
      approvedPlanSha256: cancelPlan.planSha256,
    });
    expect(cancelRes.status).toBe('cancelled_confirmed');
    expect(cancelRes.effectStatus).toBe('confirmed');
    expect(cancelRes.readbackVerified).toBe(true);
    expect(calls.filter(c => c.kind === 'postJson').length).toBe(1);

    // Already delivered -> refused with alimtalk_not_cancellable and 0 POSTs
    const {transport: deliveredTransport, calls: deliveredCalls} = createMockTransport({
      async get() {
        return {
          status: 200,
          body: buildAlimtalkListHtml([
            {
              alimKey: 778900,
              reportSeq: '551003',
              studentKey: '9000003',
              sentAt: '2031-03-03 18:00',
              studentName: 'Student C',
              templateTitle: '학습리포트',
              status: '발송완료',
              sender: 'Teacher T1',
            },
          ]),
        };
      },
    });
    const deliveredPlan = planCancelAlimtalk({alimKey: 778900});
    await expect(
      cancelScheduledAlimtalk(deliveredTransport, {
        alimKey: 778900,
        approvedPlanSha256: deliveredPlan.planSha256,
      }),
    ).rejects.toThrow('alimtalk_not_cancellable');
    expect(deliveredCalls.filter(c => c.kind === 'postJson').length).toBe(0);
  });

  test('buildSendStudyReportPagePath builds exact query parameters', () => {
    const path = buildSendStudyReportPagePath({
      allReportSeqList: ['551001', '551002'],
      targetReportSeqList: ['551001'],
      reportDate: '2031-03-03',
    });
    expect(path).toBe('/alimtalk/send_studyreport_alimtalk.jsp?all_report_seq_list=551001%2C551002&target_report_seq_list=551001&report_date=2031-03-03');
  });

  test('errform /error/error.jsp check is bounded to <= 512 bytes so full pages are not misclassified as login', () => {
    const shortErrForm = "<html><body onload='document.errform.submit()'><form name=errform action='/error/error.jsp' method=post></form></body></html>";
    expect(shortErrForm.length).toBeLessThanOrEqual(512);
    expect(() => parseSendStudyReportAlimtalkPage(shortErrForm)).toThrow('authentication_required');

    // A full valid page (>512 bytes) that happens to contain a form posting to /error/error.jsp parses normally.
    const fullPage = buildSendPageHtml({
      allList: [{report_seq: '551001', stu_pri_no: '9000001', student_name: 'Student A', sent_alim_key: 0}],
    }) + '<!-- ' + 'x'.repeat(600) + ' --><form action="/error/error.jsp" method="post"></form>';
    expect(fullPage.length).toBeGreaterThan(512);
    const parsed = parseSendStudyReportAlimtalkPage(fullPage);
    expect(parsed.allList).toHaveLength(1);
    expect(parsed.allList[0]!.report_seq).toBe('551001');
  });
});
