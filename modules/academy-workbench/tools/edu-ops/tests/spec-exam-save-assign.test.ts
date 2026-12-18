import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FA_FORM_MEMBERS,
  examPageSha256,
} from '../../../../../apps/academy/dc-gang-a/src/lms/examPaperWrite.ts';
import type {
  CandidateExamItem,
  MonthlyExamAssignTransport,
  MonthlyExamSaveTransport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/monthlyExamCuration.ts';
import { runCli, type CliRuntimeOverrides } from '../src/cli.ts';
import { EXIT_OK, EXIT_REFUSED, EXIT_UNAVAILABLE } from '../src/types.ts';
import { ReusableTestPoolCreateFailure } from '../../../../../apps/academy/dc-gang-a/src/lms/reusableTestPoolProtocol.ts';

// All values are invented.
const BASE_TIME = Date.UTC(2031, 2, 10, 10, 0, 0);
const PAPER_NO = '881234';
const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'edu-ops-exam-save-assign-'));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

// ---- Synthetic Monthly Exam HTML fixtures (zero real PII) ---------------------------------------

function makeCreationHtml(paperNo: string): string {
  const inputs = FA_FORM_MEMBERS.filter((n) => n !== 'testgubun' && n !== 'makecollege')
    .map((n) => {
      if (n === 'p_original_testno') return `<input name="p_original_testno" value="${paperNo}" />`;
      if (n === 'objectviews') return `<input name="objectviews" value="1" />`;
      return `<input name="${n}" value="" />`;
    })
    .join('\n');
  return `<!doctype html><html><body>
    <form name="form1">
      ${inputs}
      <select name="testgubun">
        <option value="1161">월말평가</option>
        <option value="1260">월말평가(선행)</option>
        <option value="1180">단원평가</option>
      </select>
      <select name="makecollege">
        <option value="301" selected>Branch Alpha</option>
      </select>
    </form>
    <script>
      function validationTestInfo() { return true; }
      function requestSave() { return true; }
      function onSaveButtonClick() { return true; }
    </script>
  </body></html>`;
}

const SYNTHETIC_ASSIGNMENT_HTML = `<!doctype html><html><body>
  <script>
    function validate() { return true; }
    function onSave() { return true; }
    function showSaveResult() { return true; }
  </script>
</body></html>`;

const SYNTHETIC_WIRE_HASHES = {
  fa: {
    creation: examPageSha256('creation', makeCreationHtml('881234'))!,
    assignment: examPageSha256('assignment', SYNTHETIC_ASSIGNMENT_HTML)!,
  },
};

function makeCandidates(count: number, startKey = 200001): CandidateExamItem[] {
  const units = ['Unit 1 Numbers', 'Unit 2 Equations', 'Unit 3 Functions', 'Unit 4 Geometry'];
  const diffs = ['1', '2', '3', '4'];
  const out: CandidateExamItem[] = [];
  for (let i = 0; i < count; i++) {
    const type = i < Math.floor(count * 0.6) ? 'obj' : i < Math.floor(count * 0.85) ? 'sbj' : 'des';
    out.push({
      key: String(startKey + i),
      type,
      unitName: units[i % units.length]!,
      patNo: String(500 + (i % 5)),
      difficulty: diffs[i % diffs.length]!,
      sourceFields: { [`${type}_option`]: 'Y' },
    });
  }
  return out;
}

const TARGET = [{ studentName: 'Synthetic Learner', studentKey: '77001', gradeNo: '8', clsNo: '1', iden: 1 }];
const INTERVAL = ['--start', '2031-03-10T15:00', '--end', '2031-03-11T23:00', '--minutes', '50'];

async function makeDraft(dir: string): Promise<{ draftPath: string; keys: string[] }> {
  const candidatesPath = join(dir, 'candidates.json');
  const draftPath = join(dir, 'draft.json');
  writeFileSync(candidatesPath, JSON.stringify({ candidates: makeCandidates(8, 300001) }));
  const draft = await runCli([
    'exam', 'draft', '--test-name', 'Synthetic Exam', '--test-gubun', '1161',
    '--target-count', '4', '--candidates', candidatesPath, '--out', draftPath,
  ]);
  expect(draft.exitCode).toBe(EXIT_OK);
  const keys = (JSON.parse(readFileSync(draftPath, 'utf8')).items as { key: string }[]).map((i) => i.key);
  return { draftPath, keys };
}

function makeSaveTransport(keys: string[], calls: string[], failAuto = false): MonthlyExamSaveTransport {
  return {
    async requireFreshAuth() {},
    async readRoute(path: string) {
      calls.push(`READ:${path}`);
      if (path.includes('CheckMunhang')) return `<root><count>${keys.length}</count></root>`;
      if (path.includes('AutoModify')) {
        return `<form name="form1"><input name="p_original_testno" value="${PAPER_NO}" /><input name="testname" value="Synthetic Exam" /></form>`;
      }
      return '';
    },
    async readPaperExamList() {
      return keys.map((k) => ({ outerLectureKey: Number(k), selType: 'obj' }));
    },
    async writeGet(path: string) {
      calls.push(`WGET:${path}`);
      if (path.includes('p_process=Auto')) {
        if (failAuto) throw new Error('connection reset');
        return makeCreationHtml(PAPER_NO);
      }
      if (path.includes('reqCmd=SaveMunhang')) {
        return '<root><result>result_ok</result><start_bunit_no>1</start_bunit_no><start_munit_no>1</start_munit_no><end_bunit_no>2</end_bunit_no><end_munit_no>2</end_munit_no><total_cnt>4</total_cnt><total_object>3</total_object><total_subject>1</total_subject><total_descript>0</total_descript><book_no>701</book_no><subject_no>2</subject_no><grade_no>8</grade_no></root>';
      }
      return '';
    },
    async writeMultipart(path: string) {
      calls.push(`WPOST:${path}`);
      return '<script>alert("UPLOAD_OK");</script>';
    },
  };
}

function makeAssignTransport(calls: string[]): MonthlyExamAssignTransport {
  let assigned = false;
  return {
    async requireFreshAuth() {},
    async readHangRoute(path: string) {
      calls.push(`READ:${path}`);
      if (path.includes('p_process=Main')) return SYNTHETIC_ASSIGNMENT_HTML;
      if (path.includes('reqCmd=Validate')) {
        return assigned ? '<root><result>Synthetic Learner</result></root>' : '<root><result>success</result></root>';
      }
      return '';
    },
    async writeHangGet(path: string) {
      calls.push(`WRITE:${path}`);
      assigned = true;
      return '<root><result>success</result></root>';
    },
  };
}

async function planAssign(dir: string, draftPath: string, overrides: CliRuntimeOverrides): Promise<{ planPath: string; sha: string }> {
  const targetsPath = join(dir, 'targets.json');
  const planPath = join(dir, 'assign-plan.json');
  writeFileSync(targetsPath, JSON.stringify(TARGET));
  const dry = await runCli(
    ['exam', 'assign', '--paper-no', PAPER_NO, '--draft', draftPath, '--targets', targetsPath, ...INTERVAL, '--dry-run', '--plan-out', planPath],
    overrides,
  );
  expect(dry.exitCode).toBe(EXIT_OK);
  return { planPath, sha: JSON.parse(dry.stdout).data.planSha256 as string };
}

describe('monthly_exam_r3_decoupled_save_ab_zero_assign_calls', () => {
  // spec: specs/edu-ops/monthly-exam-and-pdf.md#R3
  test('dry-run plans with 0 requests; live save needs approval, runs A+B and sends 0 requests to TestHangServlet', async () => {
    const dir = makeTempDir();
    const { draftPath, keys } = await makeDraft(dir);
    const calls: string[] = [];
    const overrides: CliRuntimeOverrides = {
      examSaveTransport: makeSaveTransport(keys, calls),
      expectedExamWireHashes: SYNTHETIC_WIRE_HASHES,
      now: () => BASE_TIME,
    };
    const planPath = join(dir, 'save-plan.json');

    const dry = await runCli(['exam', 'save', '--draft', draftPath, '--dry-run', '--plan-out', planPath], overrides);
    expect(dry.exitCode).toBe(EXIT_OK);
    const dryData = JSON.parse(dry.stdout).data;
    expect(dryData.planSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(dryData.plan.itemsSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(calls).toHaveLength(0);

    const noApprove = await runCli(['exam', 'save', '--draft', draftPath], overrides);
    expect(noApprove.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(noApprove.stdout).reasonCode).toBe('user_approval_required');
    expect(calls).toHaveLength(0);

    const live = await runCli(
      ['exam', 'save', '--draft', draftPath, '--plan', planPath, '--approve', dryData.planSha256],
      overrides,
    );
    expect(live.exitCode).toBe(EXIT_OK);
    const result = JSON.parse(live.stdout).data.result;
    expect(result.status).toBe('saved_unassigned');
    expect(result.paperNo).toBe(PAPER_NO);
    expect(result.assigned).toBe(false);
    expect(result.testHangCalls).toBe(0);
    expect(calls.filter((c) => c.includes('TestHangServlet'))).toHaveLength(0);
    expect(calls.filter((c) => c.startsWith('WGET:') && c.includes('p_process=Auto'))).toHaveLength(1);
    expect(calls.filter((c) => c.includes('reqCmd=SaveMunhang'))).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith('WPOST:'))).toHaveLength(1);
  });
});

describe('monthly_exam_r4_decoupled_assign_c_student_only_zero_create_calls', () => {
  // spec: specs/edu-ops/monthly-exam-and-pdf.md#R4
  test('class and public targets refuse with 0 requests; student target assigns with 0 requests to TestPageRegServlet', async () => {
    const dir = makeTempDir();
    const { draftPath } = await makeDraft(dir);
    const calls: string[] = [];
    const overrides: CliRuntimeOverrides = {
      examAssignTransport: makeAssignTransport(calls),
      expectedExamWireHashes: SYNTHETIC_WIRE_HASHES,
      now: () => BASE_TIME,
    };
    const withTarget = (iden: number) => [
      'exam', 'assign', '--paper-no', PAPER_NO, '--draft', draftPath,
      '--target-json', JSON.stringify({ ...TARGET[0], iden }), ...INTERVAL, '--dry-run',
    ];

    const cls = await runCli(withTarget(2), overrides);
    expect(cls.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(cls.stdout).reasonCode).toBe('class_target_deferred');
    const pub = await runCli(withTarget(3), overrides);
    expect(pub.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(pub.stdout).reasonCode).toBe('public_scope_forbidden');
    expect(calls).toHaveLength(0);

    const { planPath, sha } = await planAssign(dir, draftPath, overrides);
    expect(calls).toHaveLength(0);

    const noApprove = await runCli(['exam', 'assign', '--plan', planPath], overrides);
    expect(noApprove.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(noApprove.stdout).reasonCode).toBe('user_approval_required');
    expect(calls).toHaveLength(0);

    const live = await runCli(['exam', 'assign', '--plan', planPath, '--approve', sha], overrides);
    expect(live.exitCode).toBe(EXIT_OK);
    const result = JSON.parse(live.stdout).data.result;
    expect(result.status).toBe('assigned_confirmed');
    expect(result.assignedStudentKeys).toEqual(['77001']);
    expect(result.testPageRegCalls).toBe(0);
    expect(calls.filter((c) => c.includes('TestPageRegServlet'))).toHaveLength(0);
    expect(calls.filter((c) => c.startsWith('WRITE:'))).toHaveLength(1);
  });
});

describe('exam_pool_save_reusable_etest_pool', () => {
  test('dry-run validates 24 sbj/des rows with outerLectureKey; live save requires approval, writes dispatch journal before POST, and handles uncertain failure', async () => {
    const dir = makeTempDir();
    const candidates: CandidateExamItem[] = Array.from({ length: 24 }, (_, idx) => ({
      key: String(1300001 + idx),
      outerLectureKey: String(501300001 + idx),
      type: idx < 19 ? 'sbj' : 'des',
      unitName: `Unit ${(idx % 3) + 1}`,
      difficulty: idx < 8 ? '2' : idx < 19 ? '3' : '4',
      points: idx < 8 ? 3 : idx < 17 ? 4 : idx < 19 ? 6 : idx < 21 ? 5 : 6,
    }));
    const candPath = join(dir, 'pool-candidates.json');
    const draftPath = join(dir, 'pool-blueprint.json');
    const planPath = join(dir, 'pool-plan.json');
    const dispatchPath = join(dir, 'pool-dispatch.json');
    writeFileSync(candPath, JSON.stringify(candidates));

    const draft = await runCli([
      'exam', 'draft',
      '--test-name', '2031년 12월 3학년 월말평가',
      '--test-gubun', '1161',
      '--candidates', candPath,
      '--preserve-order',
      '--out', draftPath,
    ]);
    expect(draft.exitCode).toBe(EXIT_OK);

    let runnerCalls = 0;
    const overrides: CliRuntimeOverrides = {
      now: () => BASE_TIME,
      poolSaveRunner: async (input, beforeDispatch) => {
        runnerCalls += 1;
        expect(input.rows).toHaveLength(24);
        expect(input.rows[0]).toEqual({ lectureKey: '1300001', outerLectureKey: '501300001', variant: 'sbj' });
        await beforeDispatch({
          schemaVersion: 'academy.reusable-test-pool-dispatch/1',
          method: 'POST',
          path: '/servlet/controller.common.TestpageSelectServlet',
          bodySha256: 'a'.repeat(64),
          selectionSha256: 'b'.repeat(64),
          tabSourceSha256: 'c'.repeat(64),
          mainSourceSha256: 'd'.repeat(64),
          automaticRetryAllowed: false,
        });
        expect(existsSync(dispatchPath)).toBe(true);
        return { status: 'created_readback_verified', poolNo: '345678', saveRequestsSubmitted: 1 };
      },
    };

    const dry = await runCli([
      'exam', 'pool-save',
      '--draft', draftPath,
      '--title2', '4. 분수 / 5. 들이와 무게 / 6. 그림그래프',
      '--dry-run',
      '--plan-out', planPath,
    ], overrides);
    expect(dry.exitCode).toBe(EXIT_OK);
    expect(runnerCalls).toBe(0);
    const dryBody = JSON.parse(dry.stdout);
    const sha = dryBody.data.planSha256 as string;
    expect(sha).toMatch(/^[a-f0-9]{64}$/);
    expect(dryBody.data.plan.itemCount).toBe(24);

    // Without approval -> refused with 0 runner calls
    const noApprove = await runCli([
      'exam', 'pool-save',
      '--draft', draftPath,
      '--title2', '4. 분수 / 5. 들이와 무게 / 6. 그림그래프',
      '--plan', planPath,
    ], overrides);
    expect(noApprove.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(noApprove.stdout).reasonCode).toBe('user_approval_required');
    expect(runnerCalls).toBe(0);

    // Approved live save -> confirmed with poolNo and dispatch journal written before POST
    const live = await runCli([
      'exam', 'pool-save',
      '--draft', draftPath,
      '--title2', '4. 분수 / 5. 들이와 무게 / 6. 그림그래프',
      '--plan', planPath,
      '--dispatch-out', dispatchPath,
      '--approve', sha,
    ], overrides);
    expect(live.exitCode).toBe(EXIT_OK);
    expect(runnerCalls).toBe(1);
    const liveBody = JSON.parse(live.stdout);
    expect(liveBody.data.result.status).toBe('created_readback_verified');
    expect(liveBody.data.result.poolNo).toBe('345678');

    // Uncertain failure after dispatch -> exit 3 (EXIT_UNAVAILABLE), effectStatus uncertain
    const uncertainOverrides: CliRuntimeOverrides = {
      now: () => BASE_TIME,
      poolSaveRunner: async () => {
        throw new ReusableTestPoolCreateFailure('reusable_pool_save_response_invalid', 'save_response', true, null, undefined, false, 200, 'e'.repeat(64));
      },
    };
    const uncertain = await runCli([
      'exam', 'pool-save',
      '--draft', draftPath,
      '--title2', '4. 분수 / 5. 들이와 무게 / 6. 그림그래프',
      '--plan', planPath,
      '--dispatch-out', dispatchPath,
      '--approve', sha,
    ], uncertainOverrides);
    expect(uncertain.exitCode).toBe(EXIT_UNAVAILABLE);
    const uncBody = JSON.parse(uncertain.stdout);
    expect(uncBody.status).toBe('unverified');
    expect(uncBody.reasonCode).toBe('reusable_pool_save_response_invalid');
  });
});
