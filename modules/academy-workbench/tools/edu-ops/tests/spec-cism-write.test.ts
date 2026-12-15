import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AcademyCredential, AcademyPrincipal } from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {
  CISM_NARRATIVES,
  CISM_WIRE_SHA256,
  cismHash,
  cismWeek,
  type CismField,
  type CismReport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/cismWeeklyProtocol.ts';
import { runCli, type CliRuntimeOverrides } from '../src/cli.ts';
import type { CismBackend, CismWritePlan } from '../src/cism.ts';
import { EXIT_OK, EXIT_REFUSED, EXIT_UNAVAILABLE } from '../src/types.ts';

// Synthetic values only: invented keys, placeholder names, invented CISM notes; 0 live LMS calls.
const PRINCIPAL: AcademyPrincipal = { teacherLabel: 'Synthetic Teacher', teacherKey: '99001', collegeKey: '88001' };
const credential = (): AcademyCredential => ({ username: 'synthetic-teacher', password: ['syn', 'pw'].join('-') });
const DATE = '2031-03-11'; // Tuesday in week 2031-03-09..2031-03-15
const WEEK = cismWeek(DATE);
const BASE_NOW = Date.parse('2031-03-11T09:00:00Z');
const CISM_HANDLERS_JS = readFileSync(
  resolve(import.meta.dir, '../../../../../apps/academy/dc-gang-a/tests/lms/fixtures/cism-handlers.js.txt'),
  'utf8',
);

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'edu-ops-cism-'));
  chmodSync(d, 0o700);
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeFields(values: Record<string, string> = {}): CismField[] {
  const fields: CismField[] = CISM_NARRATIVES.map((name) => {
    const source = { fieldName: name };
    return {
      fieldRef: cismHash(['narrative', source]),
      kind: 'narrative',
      label: name.toUpperCase(),
      value: values[name] ?? '',
      studentName: null,
      groupName: null,
      source,
    };
  });
  const classSource = { fieldName: 'class_mode', studentKey: '77001', membershipKey: '50001', groupKey: '30001' };
  const noteSource = { fieldName: 'think_note', studentKey: '77001', membershipKey: '50001', groupKey: '30001' };
  const testSource = { fieldName: 'week_test', studentKey: '77001', membershipKey: '50001', groupKey: '30001' };
  fields.push(
    {
      fieldRef: cismHash(['class_mode', classSource]),
      kind: 'class_mode',
      label: '이번주 반 수업 분위기',
      value: values.class_mode ?? '0',
      studentName: null,
      groupName: 'Synthetic Class A',
      source: classSource,
    },
    {
      fieldRef: cismHash(['think_note', noteSource]),
      kind: 'think_note',
      label: '풀이노트작성',
      value: values.think_note ?? '',
      studentName: 'Synthetic Student',
      groupName: 'Synthetic Class A',
      source: noteSource,
    },
    {
      fieldRef: cismHash(['week_test', testSource]),
      kind: 'week_test',
      label: '주간테스트',
      value: values.week_test ?? '',
      studentName: 'Synthetic Student',
      groupName: 'Synthetic Class A',
      source: testSource,
    },
  );
  return fields;
}

function makeReport(values: Record<string, string> = {}, wireSha256 = CISM_WIRE_SHA256): CismReport {
  const fields = makeFields(values);
  return {
    date: DATE,
    periodStart: WEEK.periodStart,
    periodEnd: WEEK.periodEnd,
    weekLabel: '2031-11 주차 (3월9일~3월15일)',
    teacherLabel: PRINCIPAL.teacherLabel,
    teacherKey: PRINCIPAL.teacherKey,
    wireSha256,
    reportSha256: cismHash([WEEK, PRINCIPAL.teacherKey, wireSha256, fields]),
    observedAt: '2031-03-11T09:00:00.000Z',
    fields,
    sourceMode: 'live_source',
    pdfGenerated: false,
  };
}

function makeFakeBackend(initialValues: Record<string, string> = {}) {
  const state = { ...initialValues };
  const calls: string[] = [];
  const posts: { fieldRef: string; after: string }[] = [];
  let wireSha256 = CISM_WIRE_SHA256;
  let mode: 'ok' | 'throw_after_auth' | 'fail_ack' | 'readback_mismatch' = 'ok';
  let failOnPostIndex = -1;

  const backend: CismBackend = {
    async readCismReport(date) {
      calls.push(`read:${date}`);
      return makeReport(state, wireSha256);
    },
    async applyCismField(input, authorize, recordAck) {
      calls.push(`apply:${input.fieldRef}`);
      const ok = await authorize();
      if (!ok) throw new Error('cism_review_required');
      const idx = posts.length;
      posts.push({ fieldRef: input.fieldRef, after: input.after });
      if (failOnPostIndex === idx || (failOnPostIndex === -1 && mode !== 'ok')) {
        if (mode === 'throw_after_auth') throw new Error('network_reset_after_post');
        if (mode === 'fail_ack') {
          await recordAck?.({ contentType: 'application/json', raw: new TextEncoder().encode('{"result":"FAIL"}'), sha256: 'a'.repeat(64) });
          throw new Error('cism_ack_rejected');
        }
        if (mode === 'readback_mismatch') {
          await recordAck?.({ contentType: 'application/json', raw: new TextEncoder().encode('{"result":"OK"}'), sha256: 'b'.repeat(64) });
          return { status: 'persisted', fieldRef: input.fieldRef, report: makeReport(state, wireSha256) };
        }
      }
      const field = makeReport(state, wireSha256).fields.find((f) => f.fieldRef === input.fieldRef)!;
      state[field.source.fieldName] = input.after;
      await recordAck?.({ contentType: 'application/json', raw: new TextEncoder().encode('{"result":"OK"}'), sha256: 'c'.repeat(64) });
      return { status: 'persisted', fieldRef: input.fieldRef, report: makeReport(state, wireSha256) };
    },
  };
  return {
    backend,
    state,
    calls,
    posts,
    setWire: (w: string) => {
      wireSha256 = w;
    },
    setMode: (m: typeof mode, idx = -1) => {
      mode = m;
      failOnPostIndex = idx;
    },
  };
}

function makeOverrides(base: string, backend: CismBackend, clock: () => number = () => BASE_NOW): CliRuntimeOverrides {
  return {
    storeDir: join(base, 'store'),
    principal: PRINCIPAL,
    credential,
    now: clock,
    cism: {
      storeRoot: join(base, 'cism-weekly'),
      backend,
    },
  };
}

function makeCismHtml(values: Record<string, string>): string {
  const narrs = CISM_NARRATIVES.map(
    (n) =>
      `<label>${n}</label><textarea id="${n}" name="${n}" onfocusout="javascript:onTextareaFocusOut(this,'${n}');">${values[n] ?? ''}</textarea>`,
  ).join('\n');
  return `<!doctype html><html><body>
<h1>주간 교무회의 CISM 작성</h1>
<form id="theDateForm">
  <input type="hidden" name="reqCmd" value="CismChartMain">
  <input id="the_date" value="${DATE}">
  <input id="tutor_pri_no" value="${PRINCIPAL.teacherKey}">
  <input id="teacher_name" value="${PRINCIPAL.teacherLabel}">
  <label>2031-11 주차 (3월9일~3월15일)</label>
</form>
<div id="root_0">
  <span id="grp_name_0">Synthetic Class A</span>
  <span id="class_mode_tag_0"><select id="class_mode_0" onchange="setCismData('class_mode',0,77001,50001,30001);">
    <option value="0" ${(values.class_mode ?? '0') === '0' ? 'selected' : ''}>선택</option>
    <option value="3" ${values.class_mode === '3' ? 'selected' : ''}>상</option>
    <option value="2" ${values.class_mode === '2' ? 'selected' : ''}>중</option>
    <option value="1" ${values.class_mode === '1' ? 'selected' : ''}>하</option>
  </select></span>
  <table><tr><td>Synthetic Student</td><td><input id="think_note_0" value="${values.think_note ?? ''}" onfocusout="setCismData('think_note',0,77001,50001,30001);"></td></tr></table>
</div>
${narrs}
<script>${CISM_HANDLERS_JS}</script>
</body></html>`;
}

describe('edu-ops cism plan|save|reconcile (specs/edu-ops/cism-weekly.md)', () => {
  test('edu_ops_cism_r1_plan_zero_writes_validation_and_legacy_guard', async () => {
    const base = tmp();
    const fake = makeFakeBackend({ i_2: 'Existing narrative text', think_note: '90' });
    const o = makeOverrides(base, fake.backend);
    const rpt = makeReport(fake.state);
    const i1Ref = rpt.fields.find((f) => f.source.fieldName === 'i_1')!.fieldRef;
    const i2Ref = rpt.fields.find((f) => f.source.fieldName === 'i_2')!.fieldRef;
    const classRef = rpt.fields.find((f) => f.source.fieldName === 'class_mode')!.fieldRef;
    const noteRef = rpt.fields.find((f) => f.source.fieldName === 'think_note')!.fieldRef;

    // 1. Valid plan (narrative by fieldName + class_mode by fieldRef + complete_existing_narrative on i_2)
    const inPath = join(base, 'in-ok.json');
    const planPath = join(base, 'plan-ok.json');
    writeFileSync(
      inPath,
      JSON.stringify({
        instruction: 'Update weekly summary and class mood',
        changes: [
          { fieldName: 'i_1', after: 'Synthetic weekly bullet 1', evidenceRefs: ['dailyrecord:2031-03-10'] },
          { fieldRef: i2Ref, after: 'Existing narrative text\nAdded note', edit: 'complete_existing_narrative', evidenceRefs: ['dailyrecord:2031-03-11'] },
          { fieldRef: classRef, after: '3', evidenceRefs: ['teacher:2031-03-11'] },
        ],
      }),
    );
    const ok = await runCli(['cism', 'plan', '--date', DATE, '--input', inPath, '--out', planPath], o);
    expect(ok.exitCode).toBe(EXIT_OK);
    expect(fake.posts).toHaveLength(0);
    const plan = JSON.parse(readFileSync(planPath, 'utf8')) as CismWritePlan;
    expect(plan.schema).toBe('edu-ops.cism-plan/1');
    expect(plan.planSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(plan.changes).toHaveLength(3);
    expect(plan.changes[0]!.fieldRef).toBe(i1Ref);
    expect(plan.changes[2]!.postedParameters.reqCmd).toBe('SetCismChartData');
    expect(statSync(planPath).mode & 0o777).toBe(0o600);

    // 2. Existing non-empty non-narrative field (think_note) is preserved even if edit='complete_existing_narrative'
    const inPreserved = join(base, 'in-preserved.json');
    writeFileSync(
      inPreserved,
      JSON.stringify({
        instruction: 'Overwrite think_note',
        changes: [{ fieldRef: noteRef, after: '95', edit: 'complete_existing_narrative', evidenceRefs: ['x'] }],
      }),
    );
    const preserved = await runCli(['cism', 'plan', '--date', DATE, '--input', inPreserved], o);
    expect(preserved.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(preserved.stdout).reasonCode).toBe('cism_existing_value_preserved');

    // 3. Existing narrative without edit='complete_existing_narrative' is preserved
    const inNarr = join(base, 'in-narr.json');
    writeFileSync(
      inNarr,
      JSON.stringify({
        instruction: 'Overwrite i_2 without complete_existing_narrative',
        changes: [{ fieldRef: i2Ref, after: 'New text', evidenceRefs: ['x'] }],
      }),
    );
    const narrRefused = await runCli(['cism', 'plan', '--date', DATE, '--input', inNarr], o);
    expect(narrRefused.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(narrRefused.stdout).reasonCode).toBe('cism_existing_value_preserved');

    // 4. Duplicate fieldRef refused
    const inDup = join(base, 'in-dup.json');
    writeFileSync(
      inDup,
      JSON.stringify({
        instruction: 'Dup',
        changes: [
          { fieldRef: i1Ref, after: 'A', evidenceRefs: ['x'] },
          { fieldName: 'i_1', after: 'B', evidenceRefs: ['x'] },
        ],
      }),
    );
    const dup = await runCli(['cism', 'plan', '--date', DATE, '--input', inDup], o);
    expect(dup.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(dup.stdout).reasonCode).toBe('cism_duplicate_field');

    // 5. Legacy MCP open dispatch (`<key>.dispatch.json`) blocks planning on that field
    const legacyKey = cismHash([PRINCIPAL.teacherKey, WEEK.periodStart, i1Ref]);
    writeFileSync(
      join(base, 'cism-weekly', `${legacyKey}.dispatch.json`),
      JSON.stringify({
        fieldRef: i1Ref,
        before: '',
        after: 'Legacy MCP pending text',
        requestRef: 'legacy-req-1',
        reviewDigest: 'd'.repeat(64),
        recordedAt: '2031-03-11T08:00:00Z',
      }) + '\n',
      { mode: 0o600 },
    );
    const blocked = await runCli(['cism', 'plan', '--date', DATE, '--input', inPath], o);
    expect(blocked.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(blocked.stdout).reasonCode).toBe('cism_uncertain_dispatch');
    expect(fake.posts).toHaveLength(0);
  });

  test('edu_ops_cism_r2_approval_expiry_single_use_and_drift_gates', async () => {
    const base = tmp();
    let now = BASE_NOW;
    const fake = makeFakeBackend();
    const o = makeOverrides(base, fake.backend, () => now);
    const inPath = join(base, 'in.json');
    const planPath = join(base, 'plan.json');
    writeFileSync(
      inPath,
      JSON.stringify({
        instruction: 'Add i_1',
        changes: [{ fieldName: 'i_1', after: 'Synthetic i_1 value', evidenceRefs: ['dailyrecord:2031-03-10'] }],
      }),
    );
    expect((await runCli(['cism', 'plan', '--date', DATE, '--input', inPath, '--out', planPath], o)).exitCode).toBe(EXIT_OK);
    const plan = JSON.parse(readFileSync(planPath, 'utf8')) as CismWritePlan;
    const readsBefore = fake.calls.length;

    // Missing / malformed approval -> 0 HTTP calls
    const noApprove = await runCli(['cism', 'save', '--plan', planPath], o);
    expect(noApprove.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(noApprove.stdout).reasonCode).toBe('user_approval_required');
    expect(fake.calls.length).toBe(readsBefore);

    // Tampered expiresAt -> approval_plan_mismatch, 0 HTTP calls
    const tamperedPath = join(base, 'plan-tampered.json');
    writeFileSync(tamperedPath, JSON.stringify({ ...plan, expiresAt: new Date(BASE_NOW + 99999999).toISOString() }));
    const tampered = await runCli(['cism', 'save', '--plan', tamperedPath, '--approve', plan.planSha256], o);
    expect(tampered.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(tampered.stdout).reasonCode).toBe('approval_plan_mismatch');
    expect(fake.calls.length).toBe(readsBefore);

    // Expired plan -> approval_expired, 0 HTTP calls
    now = BASE_NOW + 16 * 60 * 1000;
    const expired = await runCli(['cism', 'save', '--plan', planPath, '--approve', plan.planSha256], o);
    expect(expired.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(expired.stdout).reasonCode).toBe('approval_expired');
    expect(fake.calls.length).toBe(readsBefore);
    now = BASE_NOW + 1000;

    // Live drift before write -> cism_report_drift, 0 writes, approval released so fresh state or restored state works
    fake.state.i_2 = 'Someone edited i_2 in LMS';
    const drifted = await runCli(['cism', 'save', '--plan', planPath, '--approve', plan.planSha256], o);
    expect(drifted.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(drifted.stdout).reasonCode).toBe('cism_report_drift');
    expect(fake.posts).toHaveLength(0);
    expect(existsSync(join(base, 'cism-weekly', 'approvals', `${plan.planSha256}.json`))).toBe(false);

    // Restore live state -> save succeeds once, second save replays with 0 LMS calls/writes
    fake.state.i_2 = '';
    const saved = await runCli(['cism', 'save', '--plan', planPath, '--approve', plan.planSha256], o);
    expect(saved.exitCode).toBe(EXIT_OK);
    const savedJson = JSON.parse(saved.stdout);
    expect(savedJson.data).toMatchObject({ status: 'persisted', academyWrites: 1, parentSends: 0, pdfGenerated: false, automaticRetryAllowed: false });
    expect(fake.posts).toHaveLength(1);
    const ackDir = join(base, 'cism-weekly', 'http-ack');
    expect(readdirSync(ackDir)).toHaveLength(1);

    const callsBeforeReplay = fake.calls.length;
    const replay = await runCli(['cism', 'save', '--plan', planPath, '--approve', plan.planSha256], o);
    expect(replay.exitCode).toBe(EXIT_OK);
    const replayData = JSON.parse(replay.stdout).data;
    expect(replayData.approval.replay).toBe(true);
    expect(replayData.academyWrites).toBe(0);
    expect(fake.calls.length).toBe(callsBeforeReplay);
    expect(fake.posts).toHaveLength(1);
  });

  test('edu_ops_cism_r3_save_dispatch_readback_ack_and_unverified_stop', async () => {
    const base = tmp();
    const fake = makeFakeBackend();
    const o = makeOverrides(base, fake.backend);
    const inPath = join(base, 'in2.json');
    const planPath = join(base, 'plan2.json');
    writeFileSync(
      inPath,
      JSON.stringify({
        instruction: 'Update two narratives',
        changes: [
          { fieldName: 'i_1', after: 'First value', evidenceRefs: ['e1'] },
          { fieldName: 's_1', after: 'Second value', evidenceRefs: ['e2'] },
        ],
      }),
    );
    expect((await runCli(['cism', 'plan', '--date', DATE, '--input', inPath, '--out', planPath], o)).exitCode).toBe(EXIT_OK);
    const plan = JSON.parse(readFileSync(planPath, 'utf8')) as CismWritePlan;

    // Transport throws on first POST after dispatch -> stops immediately, s_1 not_attempted, exit 3 unverified, 0 auto-retries
    fake.setMode('throw_after_auth', 0);
    const unv = await runCli(['cism', 'save', '--plan', planPath, '--approve', plan.planSha256], o);
    expect(unv.exitCode).toBe(EXIT_UNAVAILABLE);
    const unvJson = JSON.parse(unv.stdout);
    expect(unvJson.data.status).toBe('unverified');
    expect(unvJson.data.effectStatus).toBe('uncertain');
    expect(unvJson.data.automaticRetryAllowed).toBe(false);
    expect(unvJson.data.results[0]!.status).toBe('unverified');
    expect(unvJson.data.results[1]!.status).toBe('not_attempted');
    expect(fake.posts).toHaveLength(1);

    // Re-running save with same approval refuses approval_already_used with 0 HTTP calls
    const callsBefore = fake.calls.length;
    const second = await runCli(['cism', 'save', '--plan', planPath, '--approve', plan.planSha256], o);
    expect(second.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(second.stdout).reasonCode).toBe('approval_already_used');
    expect(fake.calls.length).toBe(callsBefore);
  });

  test('edu_ops_cism_r4_reconcile_settles_legacy_and_v4_dispatches', async () => {
    const base = tmp();
    const fake = makeFakeBackend();
    const o = makeOverrides(base, fake.backend);
    const rpt = makeReport(fake.state);
    const i1Ref = rpt.fields.find((f) => f.source.fieldName === 'i_1')!.fieldRef;
    const s1Ref = rpt.fields.find((f) => f.source.fieldName === 's_1')!.fieldRef;

    // Seed an unsettled legacy dispatch on i_1 and a v4 dispatch on s_1
    const storeRoot = join(base, 'cism-weekly');
    await runCli(['cism', 'reconcile', '--date', DATE], o); // initializes store dir
    const k1 = cismHash([PRINCIPAL.teacherKey, WEEK.periodStart, i1Ref]);
    const k2 = cismHash([PRINCIPAL.teacherKey, WEEK.periodStart, s1Ref]);
    writeFileSync(
      join(storeRoot, `${k1}.dispatch.json`),
      JSON.stringify({ fieldRef: i1Ref, before: '', after: 'Legacy text', requestRef: 'legacy-1', recordedAt: '2031-03-11T08:00:00Z' }) + '\n',
      { mode: 0o600 },
    );
    writeFileSync(
      join(storeRoot, `${k2}.${'e'.repeat(64)}.dispatch.json`),
      JSON.stringify({ fieldRef: s1Ref, before: '', after: 'V4 text', planSha256: 'e'.repeat(64), recordedAt: '2031-03-11T08:30:00Z' }) + '\n',
      { mode: 0o600 },
    );

    // Live LMS has only i_1 matching; s_1 still blank -> i_1 settles, s_1 stays uncertain
    fake.state.i_1 = 'Legacy text';
    const rec1 = await runCli(['cism', 'reconcile', '--date', DATE], o);
    expect(rec1.exitCode).toBe(EXIT_OK);
    const d1 = JSON.parse(rec1.stdout).data;
    expect(d1.lmsWrites).toBe(0);
    expect(d1.uncertainCount).toBe(1);
    expect(d1.dispatches).toContainEqual(expect.objectContaining({ fieldName: 'i_1', status: 'persisted' }));
    expect(d1.dispatches).toContainEqual(expect.objectContaining({ fieldName: 's_1', status: 'uncertain' }));
    expect(existsSync(join(storeRoot, `${k1}.persisted.json`))).toBe(true);
    expect(existsSync(join(storeRoot, `${k2}.${'e'.repeat(64)}.persisted.json`))).toBe(false);

    // Once s_1 matches live LMS, reconcile settles it too
    fake.state.s_1 = 'V4 text';
    const rec2 = await runCli(['cism', 'reconcile', '--date', DATE], o);
    expect(rec2.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(rec2.stdout).data.uncertainCount).toBe(0);
    expect(existsSync(join(storeRoot, `${k2}.${'e'.repeat(64)}.persisted.json`))).toBe(true);
  });

  test('edu_ops_cism_r3_end_to_end_real_academy_http_client_over_synthetic_transport', async () => {
    const base = tmp();
    const state: Record<string, string> = {};
    const postBodies: string[] = [];
    const loginPage =
      '<form id="loginForm" name="loginForm" method="post"><input name="p_process"><input name="p_prino"><input name="p_groupno"><input name="userpwd" type="password"><input name="userid"><input name="cf_pc"><input name="cf_user"><input name="autoLoginCheck"><input name="autoLoginKey"></form><script>document.loginForm.action = "/servlet/controller.login.LoginServlet"; document.loginForm.p_process.value = "c_login";</script>';
    const principalHtml = `<a href="/logout">${PRINCIPAL.teacherLabel}- [로그아웃]</a><form name="userForm"><input name="pri_no" value="${PRINCIPAL.teacherKey}"></form><form name="form1"><input name="g_pri_no" value="${PRINCIPAL.teacherKey}"><input name="g_clg_no" value="${PRINCIPAL.collegeKey}"><input name="g_mem_type" value="teacher"></form>`;

    const transport = async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      if (u.pathname === '/c_login.jsp') {
        return new Response(loginPage, { headers: { 'Set-Cookie': 'JSESSIONID=syn-cism-999; Path=/' } });
      }
      if (u.pathname === '/servlet/controller.login.LoginServlet' || u.searchParams.get('reqCmd') === 'StudyCourse') {
        return new Response(principalHtml);
      }
      if (u.pathname === '/servlet/controller.cct.common.CourseCommonServlet' && (init?.method ?? 'GET').toUpperCase() === 'GET') {
        return new Response(makeCismHtml(state), { headers: { 'Content-Type': 'text/html; charset=UTF-8' } });
      }
      if (u.pathname === '/servlet/controller.cct.common.CourseCommonServlet' && (init?.method ?? 'GET').toUpperCase() === 'POST') {
        const body = String(init?.body ?? '');
        postBodies.push(body);
        const params = new URLSearchParams(body);
        const fn = params.get('field_name')!;
        const fv = params.get('field_value')!;
        state[fn] = fv;
        return new Response('{"result":"OK"}', { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    };

    const o: CliRuntimeOverrides = {
      storeDir: join(base, 'store'),
      principal: PRINCIPAL,
      credential,
      transport: transport as never,
      now: () => BASE_NOW,
      cism: { storeRoot: join(base, 'cism-weekly') },
    };

    const inPath = join(base, 'e2e-in.json');
    const planPath = join(base, 'e2e-plan.json');
    writeFileSync(
      inPath,
      JSON.stringify({
        instruction: 'Fill i_1 narrative over real AcademyHttpClient',
        changes: [{ fieldName: 'i_1', after: 'Real wire test narrative', evidenceRefs: ['dailyrecord:2031-03-11'] }],
      }),
    );

    const planRes = await runCli(['cism', 'plan', '--date', DATE, '--input', inPath, '--out', planPath], o);
    expect(planRes.exitCode).toBe(EXIT_OK);
    expect(postBodies).toHaveLength(0);
    const plan = JSON.parse(readFileSync(planPath, 'utf8')) as CismWritePlan;

    const saveRes = await runCli(['cism', 'save', '--plan', planPath, '--approve', plan.planSha256], o);
    expect(saveRes.exitCode).toBe(EXIT_OK);
    expect(postBodies).toHaveLength(1);
    const posted = new URLSearchParams(postBodies[0]!);
    expect(posted.get('reqCmd')).toBe('SetCismContentData');
    expect(posted.get('field_name')).toBe('i_1');
    expect(posted.get('field_value')).toBe('Real wire test narrative');
    expect(state.i_1).toBe('Real wire test narrative');
  });

  test('edu_ops_cism_r5_abandon_request_rebound_dispatch_after_plan_and_save_lock', async () => {
    const base = tmp();
    const fake = makeFakeBackend();
    const o = makeOverrides(base, fake.backend);
    const planOf = async (name: string, body: Record<string, unknown>) => {
      const inPath = join(base, `${name}-in.json`);
      const planPath = join(base, `${name}-plan.json`);
      writeFileSync(inPath, JSON.stringify(body));
      const r = await runCli(['cism', 'plan', '--date', DATE, '--input', inPath, '--out', planPath], o);
      return { r, planPath, plan: r.exitCode === EXIT_OK ? (JSON.parse(readFileSync(planPath, 'utf8')) as CismWritePlan) : null };
    };

    // 1. Two plans on the same field before any save; the first save leaves an uncertain dispatch.
    const p1 = await planOf('p1', { requestRef: 'rq-a', instruction: 'Fill i_1', changes: [{ fieldName: 'i_1', after: 'Value A', evidenceRefs: ['e1'] }] });
    const p2 = await planOf('p2', { requestRef: 'rq-b', instruction: 'Fill i_1 too', changes: [{ fieldName: 'i_1', after: 'Value B', evidenceRefs: ['e2'] }] });
    expect(p1.plan && p2.plan).toBeTruthy();
    fake.setMode('throw_after_auth', 0);
    expect((await runCli(['cism', 'save', '--plan', p1.planPath, '--approve', p1.plan!.planSha256], o)).exitCode).toBe(EXIT_UNAVAILABLE);
    fake.setMode('ok');
    // A dispatch that appeared after p2 was planned blocks p2's save before any POST (N12).
    const postsBefore = fake.posts.length;
    const blocked = await runCli(['cism', 'save', '--plan', p2.planPath, '--approve', p2.plan!.planSha256], o);
    expect(JSON.parse(blocked.stdout).reasonCode).toBe('cism_uncertain_dispatch');
    expect(fake.posts.length).toBe(postsBefore);

    // 2. Reconcile lists the uncertain dispatch with its abandonSha256; a wrong digest refuses, the right one closes it.
    const rec = JSON.parse((await runCli(['cism', 'reconcile', '--date', DATE], o)).stdout).data;
    const open = rec.dispatches.find((d: { status: string }) => d.status === 'uncertain');
    expect(open.abandonSha256).toMatch(/^[0-9a-f]{64}$/);
    const wrong = await runCli(['cism', 'reconcile', '--date', DATE, '--abandon', open.dispatchFile, '--approve', '0'.repeat(64)], o);
    expect(JSON.parse(wrong.stdout).reasonCode).toBe('cism_abandon_target_invalid');
    const half = await runCli(['cism', 'reconcile', '--date', DATE, '--abandon', open.dispatchFile], o);
    expect(JSON.parse(half.stdout).reasonCode).toBe('cism_abandon_target_invalid');
    const closed = JSON.parse((await runCli(['cism', 'reconcile', '--date', DATE, '--abandon', open.dispatchFile, '--approve', open.abandonSha256], o)).stdout).data;
    expect(closed).toMatchObject({ abandoned: open.dispatchFile, uncertainCount: 0, lmsWrites: 0 });
    expect(fake.posts.length).toBe(postsBefore);

    // 3. The field can be planned and saved again once the teacher closed it.
    const p3 = await planOf('p3', { requestRef: 'rq-c', instruction: 'Fill i_1 again', changes: [{ fieldName: 'i_1', after: 'Value C', evidenceRefs: ['e3'] }] });
    expect(p3.plan).toBeTruthy();
    expect((await runCli(['cism', 'save', '--plan', p3.planPath, '--approve', p3.plan!.planSha256], o)).exitCode).toBe(EXIT_OK);

    // 4. A requestRef reused for another instruction refuses before any POST (N3).
    const p4 = await planOf('p4', { requestRef: 'rq-c', instruction: 'Something else', changes: [{ fieldName: 's_1', after: 'Value D', evidenceRefs: ['e4'] }] });
    const postsAfterC = fake.posts.length;
    const rebound = await runCli(['cism', 'save', '--plan', p4.planPath, '--approve', p4.plan!.planSha256], o);
    expect(JSON.parse(rebound.stdout).reasonCode).toBe('cism_request_rebound');
    expect(fake.posts.length).toBe(postsAfterC);

    // 5. A save lock held by another process refuses cism_save_busy and keeps the approval; once that process is gone the
    // kernel has released it and the save runs (N4).
    const p5 = await planOf('p5', { requestRef: 'rq-e', instruction: 'Fill s_1', changes: [{ fieldName: 's_1', after: 'Value E', evidenceRefs: ['e5'] }] });
    const lockPath = join(base, 'cism-weekly', '.save.lock');
    // One process holds the lock on its own descriptor (exec keeps it in the same process), so killing it releases the lock.
    const holder = Bun.spawn(['sh', '-c', 'exec 9<>"$0"; flock -x 9; exec sleep 30', lockPath], { stdout: 'ignore', stderr: 'ignore' });
    for (let i = 0; i < 100; i++) {
      const probe = Bun.spawnSync(['flock', '-n', '-x', lockPath, 'true']);
      if (probe.exitCode !== 0) break;
      await Bun.sleep(20);
    }
    const busy = await runCli(['cism', 'save', '--plan', p5.planPath, '--approve', p5.plan!.planSha256], o);
    expect(JSON.parse(busy.stdout).reasonCode).toBe('cism_save_busy');
    expect(existsSync(join(base, 'cism-weekly', 'approvals', `${p5.plan!.planSha256}.json`))).toBe(false);
    holder.kill();
    await holder.exited;
    expect((await runCli(['cism', 'save', '--plan', p5.planPath, '--approve', p5.plan!.planSha256], o)).exitCode).toBe(EXIT_OK);
    expect(existsSync(lockPath)).toBe(true);
  });
});
