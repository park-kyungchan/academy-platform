import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FA_FORM_MEMBERS,
  examPageSha256,
} from '../../../../../apps/academy/dc-gang-a/src/lms/examPaperWrite.ts';
import { GatedWriteRefusal } from '../../../../../apps/academy/dc-gang-a/src/lms/gatedWriteLedger.ts';
import type {
  CandidateExamItem,
  MonthlyExamAssignLedgerFence,
  MonthlyExamAssignTransport,
  MonthlyExamSaveLedgerFence,
  MonthlyExamSaveTransport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/monthlyExamCuration.ts';
import { runCli, type CliRuntimeOverrides } from '../src/cli.ts';
import { EXIT_OK, EXIT_REFUSED, EXIT_UNAVAILABLE } from '../src/types.ts';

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
    const begun: string[] = [];
    const fence: MonthlyExamSaveLedgerFence = {
      async beginSaveAB(ctx) {
        begun.push(`${ctx.testgubunNo}:${ctx.itemsSha256}`);
        // the attempt is recorded before the allocating GET
        expect(calls.some((c) => c.includes('p_process=Auto'))).toBe(false);
      },
    };
    const overrides: CliRuntimeOverrides = {
      examSaveTransport: makeSaveTransport(keys, calls),
      examSaveLedgerFence: fence,
      expectedExamWireHashes: SYNTHETIC_WIRE_HASHES,
      now: () => BASE_TIME,
    };
    const planPath = join(dir, 'save-plan.json');

    const dry = await runCli(['exam', 'save', '--draft', draftPath, '--dry-run', '--plan-out', planPath], overrides);
    expect(dry.exitCode).toBe(EXIT_OK);
    const dryData = JSON.parse(dry.stdout).data;
    expect(dryData.planSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(dryData)).toMatch(/[a-f0-9]{64}/);
    expect(calls).toHaveLength(0);
    expect(begun).toHaveLength(0);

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
    expect(begun).toHaveLength(1);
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
    const begun: string[] = [];
    const fence: MonthlyExamAssignLedgerFence = {
      async beginAssignC(ctx) {
        begun.push(ctx.paperNo);
      },
    };
    const overrides: CliRuntimeOverrides = {
      examAssignTransport: makeAssignTransport(calls),
      examAssignLedgerFence: fence,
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
    expect(begun).toEqual([PAPER_NO]);
    expect(calls.filter((c) => c.includes('TestPageRegServlet'))).toHaveLength(0);
    expect(calls.filter((c) => c.startsWith('WRITE:'))).toHaveLength(1);
  });
});

type Attempt = { phase: 'save_ab' | 'assign_c'; status: string; paperNo: string | null };

/** In-memory stand-in for the `academy` v2 attempt ledger: unresolved attempts block new ones. */
function makeLedger() {
  const attempts: Attempt[] = [];
  const unresolved = () =>
    attempts.some((a) => a.status === 'allocating_or_staging' || a.status === 'dispatch_outcome_unknown');
  const save: MonthlyExamSaveLedgerFence = {
    async beginSaveAB() {
      if (unresolved()) throw new GatedWriteRefusal('reconcile_blocks_retry');
      attempts.push({ phase: 'save_ab', status: 'allocating_or_staging', paperNo: null });
    },
    async markUncertain(ctx) {
      const a = attempts[attempts.length - 1]!;
      a.status = 'dispatch_outcome_unknown';
      a.paperNo = ctx.paperNo;
    },
    async settleSavedUnassigned(ctx) {
      const a = attempts[attempts.length - 1]!;
      a.status = 'saved_unassigned';
      a.paperNo = ctx.paperNo;
    },
  };
  const assign: MonthlyExamAssignLedgerFence = {
    async beginAssignC(ctx) {
      if (unresolved()) throw new GatedWriteRefusal('reconcile_blocks_retry');
      attempts.push({ phase: 'assign_c', status: 'allocating_or_staging', paperNo: ctx.paperNo });
    },
    async markUncertain() {
      attempts[attempts.length - 1]!.status = 'dispatch_outcome_unknown';
    },
    async settleAssigned() {
      attempts[attempts.length - 1]!.status = 'assigned_confirmed';
    },
  };
  return { attempts, save, assign };
}

describe('monthly_exam_r5_crash_reconciliation_resumes_at_step_c', () => {
  // spec: specs/edu-ops/monthly-exam-and-pdf.md#R5
  test('unknown save outcome blocks retry; after read-only reconciliation the paper is assigned without a second creation', async () => {
    const dir = makeTempDir();
    const { draftPath, keys } = await makeDraft(dir);
    const ledger = makeLedger();
    const saveCalls: string[] = [];
    const assignCalls: string[] = [];
    const planPath = join(dir, 'save-plan.json');
    const base: CliRuntimeOverrides = {
      examSaveLedgerFence: ledger.save,
      examAssignLedgerFence: ledger.assign,
      expectedExamWireHashes: SYNTHETIC_WIRE_HASHES,
      now: () => BASE_TIME,
    };
    const crashing: CliRuntimeOverrides = { ...base, examSaveTransport: makeSaveTransport(keys, saveCalls, true) };

    const dry = await runCli(['exam', 'save', '--draft', draftPath, '--dry-run', '--plan-out', planPath], crashing);
    const sha = JSON.parse(dry.stdout).data.planSha256 as string;
    const saveArgs = ['exam', 'save', '--draft', draftPath, '--plan', planPath, '--approve', sha];

    // The allocating GET fails: outcome unknown, exit non-zero, one write attempted.
    const first = await runCli(saveArgs, crashing);
    expect(first.exitCode).toBe(EXIT_UNAVAILABLE);
    expect(ledger.attempts).toEqual([{ phase: 'save_ab', status: 'dispatch_outcome_unknown', paperNo: null }]);
    const writesAfterCrash = saveCalls.length;
    expect(writesAfterCrash).toBe(1);

    // A retry and an overlapping assignment are refused before any request.
    const healthy: CliRuntimeOverrides = { ...base, examSaveTransport: makeSaveTransport(keys, saveCalls) };
    const retry = await runCli(saveArgs, healthy);
    expect(retry.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(retry.stdout).reasonCode).toBe('reconcile_blocks_retry');
    expect(saveCalls).toHaveLength(writesAfterCrash);

    const withAssign: CliRuntimeOverrides = { ...base, examAssignTransport: makeAssignTransport(assignCalls) };
    const { planPath: assignPlan, sha: assignSha } = await planAssign(dir, draftPath, withAssign);
    const blockedAssign = await runCli(['exam', 'assign', '--plan', assignPlan, '--approve', assignSha], withAssign);
    expect(blockedAssign.exitCode).toBe(EXIT_REFUSED);
    expect(JSON.parse(blockedAssign.stdout).reasonCode).toBe('reconcile_blocks_retry');
    expect(assignCalls.filter((c) => c.startsWith('WRITE:'))).toHaveLength(0);

    // Read-only readback (CheckMunhang / AutoModify) finds the saved paper: reconciled_saved_unassigned.
    const probe = makeSaveTransport(keys, []);
    const check = await probe.readRoute('TestPageRegServlet?reqCmd=CheckMunhang');
    const modify = await probe.readRoute('TestPageRegServlet?p_process=AutoModify');
    expect(check).toContain(`<count>${keys.length}</count>`);
    expect(modify).toContain(PAPER_NO);
    ledger.attempts[0]!.status = 'reconciled_saved_unassigned';
    ledger.attempts[0]!.paperNo = PAPER_NO;

    // Resume at Step C: assignment goes through; no second paper is created.
    const resumed = await runCli(['exam', 'assign', '--plan', assignPlan, '--approve', assignSha], withAssign);
    expect(resumed.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(resumed.stdout).data.result.status).toBe('assigned_confirmed');
    expect(JSON.parse(resumed.stdout).data.result.testPageRegCalls).toBe(0);
    expect(assignCalls.filter((c) => c.includes('TestPageRegServlet'))).toHaveLength(0);
    expect(saveCalls.filter((c) => c.includes('p_process=Auto&') || c.endsWith('p_process=Auto'))).toHaveLength(1);
  });
});
