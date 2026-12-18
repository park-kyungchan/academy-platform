import {describe,expect,test} from 'bun:test';
import {FA_FORM_MEMBERS,examPageSha256} from '../src/lms/examPaperWrite';
import {
  FA_TEST_GUBUN_CATALOG,
  MAX_MONTHLY_EXAM_ITEMS,
  MONTHLY_EXAM_ASS_NO,
  MONTHLY_EXAM_FAMILY,
  MONTHLY_EXAM_HANG_PATH,
  MONTHLY_EXAM_REG_PATH,
  assignMonthlyExamPaper,
  createMonthlyExamBlueprint,
  curateBlueprint,
  planMonthlyExamAssign,
  planMonthlyExamSave,
  saveMonthlyExamPaper,
  validateFaTestGubun,
  type CandidateExamItem,
  type MonthlyExamAssignTransport,
  type MonthlyExamSaveTransport,
} from '../src/lms/monthlyExamCuration';

const BASE_TIME = Date.UTC(2031, 2, 10, 10, 0, 0);

function makeCandidates(count: number, startKey = 100001): CandidateExamItem[] {
  const units = ['Unit 1 Numbers', 'Unit 2 Equations', 'Unit 3 Functions', 'Unit 4 Geometry'];
  const diffs = ['1', '2', '3', '4'];
  const out: CandidateExamItem[] = [];
  for (let i = 0; i < count; i++) {
    const type = i < Math.floor(count * 0.6) ? 'obj' : i < Math.floor(count * 0.85) ? 'sbj' : 'des';
    out.push({
      key: String(startKey + i),
      type,
      unitName: units[i % units.length]!,
      patNo: String(500 + (i % 10)),
      difficulty: diffs[i % diffs.length]!,
      sourceFields: {[`${type}_option`]: 'Y'},
    });
  }
  return out;
}

const SYNTHETIC_CREATION_HTML = (paperNo: string) => {
  const inputs = FA_FORM_MEMBERS
    .filter(n => n !== 'testgubun' && n !== 'makecollege')
    .map(n => {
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
};

const SYNTHETIC_ASSIGNMENT_HTML = `<!doctype html><html><body>
  <script>
    function validate() { return true; }
    function onSave() { return true; }
    function showSaveResult() { return true; }
  </script>
</body></html>`;

const SYNTHETIC_WIRE_HASHES = {
  fa: {
    creation: examPageSha256('creation', SYNTHETIC_CREATION_HTML('880101'))!,
    assignment: examPageSha256('assignment', SYNTHETIC_ASSIGNMENT_HTML)!,
  },
};

function stagedXml(total: number, obj: number, sbj: number, des: number): string {
  return `<root>
    <result>result_ok</result>
    <start_bunit_no>10</start_bunit_no>
    <start_munit_no>11</start_munit_no>
    <end_bunit_no>20</end_bunit_no>
    <end_munit_no>22</end_munit_no>
    <total_cnt>${total}</total_cnt>
    <total_object>${obj}</total_object>
    <total_subject>${sbj}</total_subject>
    <total_descript>${des}</total_descript>
    <book_no>701</book_no>
    <subject_no>2</subject_no>
    <grade_no>8</grade_no>
  </root>`;
}

describe('monthlyExamCuration — Pinned FA Constants & Validation', () => {
  test('pins family fa, ass_no 1001, and all 9 testgubun IDs including 1161 and 1260', () => {
    expect(MONTHLY_EXAM_FAMILY).toBe('fa');
    expect(MONTHLY_EXAM_ASS_NO).toBe('1001');
    expect(MONTHLY_EXAM_REG_PATH).toBe('/servlet/controller.tutor.fa.TestPageRegServlet');
    expect(MONTHLY_EXAM_HANG_PATH).toBe('/servlet/controller.tutor.fa.TestHangServlet');
    expect(MAX_MONTHLY_EXAM_ITEMS).toBe(60);

    expect(FA_TEST_GUBUN_CATALOG[1161].labelKo).toBe('월말평가');
    expect(FA_TEST_GUBUN_CATALOG[1260].labelKo).toBe('월말평가(선행)');
    expect(validateFaTestGubun(1161).isMonthly).toBe(true);
    expect(validateFaTestGubun('1260').isAdvance).toBe(true);
    expect(validateFaTestGubun(1180).labelKo).toBe('단원평가');
    expect(validateFaTestGubun(2030).labelKo).toBe('누적 테스트');

    expect(() => validateFaTestGubun(9999)).toThrow('invalid_test_gubun');
    expect(() => createMonthlyExamBlueprint({
      testName: 'Invalid Scope Exam',
      testgubunNo: 1161,
      candidates: makeCandidates(5),
      private_chk: 0,
    })).toThrow('public_scope_forbidden');
  });
});

describe('monthlyExamCuration — Interactive Blueprint Curation, Wrong-History Boosting, Balance & Preview URLs', () => {
  test('boosts wrong-history items, attaches storage.studyq.net PNG preview URLs, and balances points to 100', () => {
    const candidates = makeCandidates(10, 123456);
    const blueprint = createMonthlyExamBlueprint({
      testName: 'March Monthly Exam',
      testgubunNo: 1161,
      candidates,
      targetCount: 5,
      wrongHistory: [
        {itemKey: '123464', wrongCount: 3, lastWrongDate: '2031-03-01', tags: ['recent_wrong']},
        {itemKey: '123465', wrongCount: 2, lastWrongDate: '2031-02-28', tags: ['repeat_wrong']},
      ],
    });

    expect(blueprint.items.length).toBe(5);
    expect(blueprint.candidatePool.length).toBe(5);
    const keys = blueprint.items.map(i => i.key);
    expect(keys).toContain('123464');
    expect(keys).toContain('123465');
    expect(blueprint.balance.wrongHistoryMatchedCount).toBe(2);
    expect(blueprint.balance.omrOrderValid).toBe(true);
    expect(blueprint.balance.totalPoints).toBe(100);
    expect(blueprint.balance.pointsEqual100).toBe(true);

    // Direct storage.studyq.net PNG preview URL check via testPoolQuestionPreview.ts
    const sampleItem = blueprint.items.find(i => i.key === '123464')!;
    expect(sampleItem.previewUrls.length).toBe(1);
    expect(sampleItem.previewUrls[0]!.url).toBe(
      `https://storage.studyq.net/data/contents/exam/d6-000/d4-12/d2-34/ek-123464/123464-examcard-${sampleItem.type}.png`,
    );
    expect(sampleItem.previewUrls[0]!.contentFetched).toBe(false);
  });

  test('supports deterministic add, remove, swap, reorder, set_points, and OMR order validation', () => {
    const base = createMonthlyExamBlueprint({
      testName: 'Advance Monthly Exam',
      testgubunNo: 1260,
      candidates: [
        {key: '200001', type: 'obj', unitName: 'Unit A', difficulty: '2'},
        {key: '200002', type: 'obj', unitName: 'Unit A', difficulty: '3'},
        {key: '200003', type: 'sbj', unitName: 'Unit B', difficulty: '3'},
        {key: '200004', type: 'des', unitName: 'Unit B', difficulty: '4'},
      ],
    });

    // Swap 200002 with 200099 (preserves points)
    const swapped = curateBlueprint(base, [
      {op: 'swap', replaceKey: '200002', withItem: {key: '200099', type: 'obj', unitName: 'Unit C', difficulty: '4'}},
    ]);
    expect(base.items.map(i => i.key)).toEqual(['200001', '200002', '200003', '200004']); // immutable
    expect(swapped.items.map(i => i.key)).toEqual(['200001', '200099', '200003', '200004']);
    expect(swapped.balance.unitDistribution['Unit C']).toBe(1);
    expect(swapped.balance.totalPoints).toBe(100);

    // Reorder out of OMR order (`des` first) -> flags omrOrderValid = false and plan refuses invalid_item_order
    const outOfOrder = curateBlueprint(swapped, [
      {op: 'reorder', order: ['200004', '200001', '200099', '200003']},
    ]);
    expect(outOfOrder.balance.omrOrderValid).toBe(false);
    expect(outOfOrder.balance.omrViolations.length).toBe(1);
    expect(() => planMonthlyExamSave(outOfOrder)).toThrow('invalid_item_order');

    // Fix OMR order via strategy: 'omr', adjust points to != 100 then back to 100
    const fixedOmr = curateBlueprint(outOfOrder, [
      {op: 'reorder', strategy: 'omr'},
      {op: 'set_points', key: '200004', points: 30},
    ]);
    expect(fixedOmr.balance.omrOrderValid).toBe(true);
    expect(fixedOmr.balance.pointsEqual100).toBe(false);
    expect(fixedOmr.balance.totalPoints).toBe(105);
    expect(() => planMonthlyExamSave(fixedOmr)).toThrow('invalid_points_total');

    const balanced = curateBlueprint(fixedOmr, [
      {op: 'set_points', pointsByKey: {'200001': 20, '200099': 25, '200003': 25, '200004': 30}},
    ]);
    expect(balanced.balance.pointsEqual100).toBe(true);
    expect(balanced.balance.totalPoints).toBe(100);

    // Add + remove roundtrip
    const withAdded = curateBlueprint(balanced, [
      {op: 'add', item: {key: '200100', type: 'des', unitName: 'Unit D', difficulty: '5'}, points: 10},
      {op: 'remove', key: '200001'},
      {op: 'set_points', key: '200100', points: 20},
    ]);
    expect(withAdded.items.map(i => i.key)).toEqual(['200099', '200003', '200004', '200100']);
    expect(withAdded.balance.totalPoints).toBe(100);
  });

  test('supports 40-item Monthly Exam above old 30-item cap and refuses > 60 items', () => {
    const bp40 = createMonthlyExamBlueprint({
      testName: '40-Item Monthly Exam',
      testgubunNo: 1161,
      candidates: makeCandidates(40, 300001),
    });
    expect(bp40.items.length).toBe(40);
    expect(bp40.balance.withinItemCap).toBe(true);
    expect(bp40.balance.omrOrderValid).toBe(true);
    expect(bp40.balance.totalPoints).toBe(100);
    expect(bp40.balance.pointsEqual100).toBe(true);

    const savePlan = planMonthlyExamSave(bp40, {now: BASE_TIME, expectedWireHashes: SYNTHETIC_WIRE_HASHES});
    expect(savePlan.itemCount).toBe(40);
    expect(savePlan.writesAttempted).toBe(0);
    expect(savePlan.testHangCalls).toBe(0);

    expect(() => createMonthlyExamBlueprint({
      testName: 'Over-Cap Exam',
      testgubunNo: 1161,
      candidates: makeCandidates(61, 400001),
    })).toThrow('too_many_items');
  });
});

describe('monthlyExamCuration — Strictly Decoupled Save (Steps A+B) vs Assign (Step C)', () => {
  test('saveMonthlyExamPaper runs Steps A+B ONLY for 40-item Monthly Exam, returns paperNo, and makes 0 TestHangServlet calls', async () => {
    const bp40 = createMonthlyExamBlueprint({
      testName: 'March 40Q Monthly Exam',
      testgubunNo: 1161,
      candidates: makeCandidates(40, 500001),
    });
    const plan = planMonthlyExamSave(bp40, {now: BASE_TIME, expectedWireHashes: SYNTHETIC_WIRE_HASHES});
    const observedPaths: string[] = [];
    let postedMembers: readonly (readonly [string, string])[] = [];

    const transport: MonthlyExamSaveTransport = {
      async requireFreshAuth() {
        observedPaths.push('AUTH');
      },
      async writeGet(path) {
        observedPaths.push(`WRITE_GET:${path}`);
        if (path.includes('p_process=Auto')) return SYNTHETIC_CREATION_HTML('880101');
        if (path.includes('reqCmd=SaveMunhang')) {
          return stagedXml(40, bp40.balance.typeCounts.obj, bp40.balance.typeCounts.sbj, bp40.balance.typeCounts.des);
        }
        throw new Error(`unexpected writeGet ${path}`);
      },
      async readPaperExamList(paperNo) {
        observedPaths.push(`READ_LIST:${paperNo}`);
        return bp40.items.map(i => ({outerLectureKey: Number(i.key), selType: i.type}));
      },
      async readRoute(path) {
        observedPaths.push(`READ_GET:${path}`);
        if (path.includes('reqCmd=CheckMunhang')) return '<root><count>40</count></root>';
        if (path.includes('p_process=AutoModify')) {
          return `<form name="form1"><input name="p_original_testno" value="880101" /><input name="testname" value="March 40Q Monthly Exam" /></form>`;
        }
        throw new Error(`unexpected readRoute ${path}`);
      },
      async writeMultipart(path, members) {
        observedPaths.push(`WRITE_POST:${path}`);
        postedMembers = members;
        return '<html><body>UPLOAD_OK</body></html>';
      },
    };

    const result = await saveMonthlyExamPaper(transport, {
      blueprint: bp40,
      plan,
      approvedPlanSha256: plan.planSha256,
      now: BASE_TIME + 1000,
      expectedWireHashes: SYNTHETIC_WIRE_HASHES,
    });

    expect(result.status).toBe('saved_unassigned');
    expect(result.effectStatus).toBe('confirmed');
    expect(result.paperNo).toBe('880101');
    expect(result.assigned).toBe(false);
    expect(result.testHangCalls).toBe(0);
    if (result.status === 'saved_unassigned') {
      expect(result.itemCount).toBe(40);
      expect(result.testgubunNo).toBe(1161);
      expect(result.writesAttempted).toBe(3);
    }

    // Strictly ZERO TestHangServlet calls during Save A+B
    expect(observedPaths.some(p => p.includes('TestHangServlet'))).toBe(false);
    expect(observedPaths[0]).toBe('AUTH');
    expect(observedPaths.some(p => p.includes('/servlet/controller.tutor.fa.TestPageRegServlet?p_process=Auto'))).toBe(true);
    expect(observedPaths.some(p => p.includes('reqCmd=SaveMunhang'))).toBe(true);
    expect(observedPaths.some(p => p.includes('reqCmd=CheckMunhang'))).toBe(true);
    expect(observedPaths.some(p => p.includes('/servlet/controller.tutor.fa.TestPageRegServlet?reqCmd=Save'))).toBe(true);
    expect(observedPaths.some(p => p.includes('p_process=AutoModify'))).toBe(true);

    // Multipart form enforces private_chk=1 and testgubun=1161
    const memberMap = new Map(postedMembers);
    expect(memberMap.get('private_chk')).toBe('1');
    expect(memberMap.get('testgubun')).toBe('1161');
    expect(memberMap.get('total')).toBe('40');
  });

  test('saveMonthlyExamPaper refuses approval mismatch with 0 HTTP calls and marks uncertain with 0 retries on transport drop', async () => {
    const bp = createMonthlyExamBlueprint({
      testName: 'Refusal Test Exam',
      testgubunNo: 1260,
      candidates: makeCandidates(5, 600001),
    });
    const plan = planMonthlyExamSave(bp, {now: BASE_TIME, expectedWireHashes: SYNTHETIC_WIRE_HASHES});

    let calls = 0;
    const silentTransport: MonthlyExamSaveTransport = {
      async requireFreshAuth() { calls++; },
      async readRoute() { calls++; return ''; },
      async readPaperExamList() { calls++; return []; },
      async writeGet() { calls++; throw new Error('ECONNRESET'); },
      async writeMultipart() { calls++; return ''; },
    };

    await expect(
      saveMonthlyExamPaper(silentTransport, {blueprint: bp, plan, approvedPlanSha256: 'a'.repeat(64), now: BASE_TIME, expectedWireHashes: SYNTHETIC_WIRE_HASHES}),
    ).rejects.toThrow('approval_plan_mismatch');
    expect(calls).toBe(0);

    // Transport failure on Auto -> uncertain, 0 auto-retries
    const res = await saveMonthlyExamPaper(silentTransport, {
      blueprint: bp,
      plan,
      approvedPlanSha256: plan.planSha256,
      now: BASE_TIME,
      expectedWireHashes: SYNTHETIC_WIRE_HASHES,
    });
    expect(res.status).toBe('uncertain');
    expect(res.effectStatus).toBe('uncertain');
    expect(res.automaticRetryAllowed).toBe(false);
    expect(calls).toBe(2); // 1 auth + 1 writeGet (0 retries)
  });

  test('assignMonthlyExamPaper runs Step C ONLY (TestHangServlet), enforces iden=1 student targets, and makes 0 TestPageRegServlet calls', async () => {
    // Class target refused with 0 HTTP calls
    expect(() => planMonthlyExamAssign({
      paperNo: '880101',
      testName: 'March 40Q Monthly Exam',
      munhangCount: 40,
      targets: [{studentName: 'Student A', studentKey: '9000001', gradeNo: '8', clsNo: '12', iden: 2}],
      start: '2031-03-11T15:00',
      end: '2031-03-11T17:00',
      testingMinutes: 60,
    }, {now: BASE_TIME, expectedWireHashes: SYNTHETIC_WIRE_HASHES})).toThrow('class_target_deferred');

    // Grade/public target refused with 0 HTTP calls
    expect(() => planMonthlyExamAssign({
      paperNo: '880101',
      testName: 'March 40Q Monthly Exam',
      munhangCount: 40,
      targets: [{studentName: 'Student A', studentKey: '9000001', gradeNo: '8', clsNo: '12', iden: 3}],
      start: '2031-03-11T15:00',
      end: '2031-03-11T17:00',
      testingMinutes: 60,
    }, {now: BASE_TIME, expectedWireHashes: SYNTHETIC_WIRE_HASHES})).toThrow('public_scope_forbidden');

    const assignPlan = planMonthlyExamAssign({
      paperNo: '880101',
      testName: 'March 40Q Monthly Exam',
      munhangCount: 40,
      targets: [
        {studentName: 'Student A', studentKey: '9000001', gradeNo: '8', clsNo: '12'},
        {studentName: 'Student B', studentKey: '9000002', gradeNo: '8', clsNo: '12'},
      ],
      start: '2031-03-11T15:00',
      end: '2031-03-11T17:00',
      testingMinutes: 60,
    }, {now: BASE_TIME, expectedWireHashes: SYNTHETIC_WIRE_HASHES});

    const observedPaths: string[] = [];
    let assigned = false;
    const transport: MonthlyExamAssignTransport = {
      async requireFreshAuth() {
        observedPaths.push('AUTH');
      },
      async readHangRoute(path) {
        observedPaths.push(`READ_HANG:${path}`);
        if (path.includes('p_process=Main')) return SYNTHETIC_ASSIGNMENT_HTML;
        if (path.includes('reqCmd=Validate')) {
          return assigned ? '<root><result>Student A, Student B</result></root>' : '<root><result>success</result></root>';
        }
        throw new Error(`unexpected readHangRoute ${path}`);
      },
      async writeHangGet(path) {
        observedPaths.push(`WRITE_HANG:${path}`);
        assigned = true;
        return '<root><result>success</result></root>';
      },
    };

    const result = await assignMonthlyExamPaper(transport, {
      plan: assignPlan,
      approvedPlanSha256: assignPlan.planSha256,
      now: BASE_TIME + 2000,
      expectedWireHashes: SYNTHETIC_WIRE_HASHES,
    });

    expect(result.status).toBe('assigned_confirmed');
    expect(result.effectStatus).toBe('confirmed');
    expect(result.paperNo).toBe('880101');
    expect(result.testPageRegCalls).toBe(0);
    if (result.status === 'assigned_confirmed') {
      expect(result.assignedStudentKeys).toEqual(['9000001', '9000002']);
      expect(result.targetCount).toBe(2);
      expect(result.writesAttempted).toBe(1);
    }

    // Strictly ZERO TestPageRegServlet calls during Assign C
    expect(observedPaths.some(p => p.includes('TestPageRegServlet'))).toBe(false);
    expect(observedPaths.filter(p => p.includes(MONTHLY_EXAM_HANG_PATH)).length).toBe(4); // Main + Validate + Save + Validate
  });

  test('outerLectureKey from candidate or sourceFields is staged to SaveMunhang while previewUrls keep lecture_key', async () => {
    const bp = createMonthlyExamBlueprint({
      testName: 'Outer Key Monthly Exam',
      testgubunNo: 1161,
      candidates: [
        {key: '1325940', outerLectureKey: '501325940', type: 'sbj', unitName: 'U1', difficulty: '2', points: 50, sourceFields: {sbj_option: 'Y'}},
        {key: '1341502', type: 'des', unitName: 'U2', difficulty: '3', points: 50, sourceFields: {des_option: 'Y', outer_lecture_key: 501341502}},
      ],
      preserveInputOrder: true,
    });

    expect(bp.items[0]!.key).toBe('1325940');
    expect(bp.items[0]!.outerLectureKey).toBe('501325940');
    expect(bp.items[0]!.previewUrls[0]!.url).toContain('1325940-examcard-');
    expect(bp.items[1]!.outerLectureKey).toBe('501341502');

    const savePlan = planMonthlyExamSave(bp, {now: BASE_TIME, expectedWireHashes: SYNTHETIC_WIRE_HASHES});
    expect(savePlan.items).toEqual([
      {key: '501325940', type: 'sbj'},
      {key: '501341502', type: 'des'},
    ]);

    let saveMunhangUrl = '';
    const transport: MonthlyExamSaveTransport = {
      async requireFreshAuth() {},
      async readPaperExamList() {
        return [{outerLectureKey: 501325940, selType: 'sbj'}, {outerLectureKey: 501341502, selType: 'des'}];
      },
      async writeGet(path) {
        if (path.includes('p_process=Auto')) return SYNTHETIC_CREATION_HTML('880202');
        if (path.includes('reqCmd=SaveMunhang')) {
          saveMunhangUrl = path;
          return stagedXml(2, 0, 1, 1);
        }
        throw new Error(`unexpected writeGet ${path}`);
      },
      async readRoute(path) {
        if (path.includes('reqCmd=CheckMunhang')) return '<root><count>2</count></root>';
        if (path.includes('p_process=AutoModify')) {
          return `<form name="form1"><input name="p_original_testno" value="880202" /><input name="testname" value="Outer Key Monthly Exam" /></form>`;
        }
        throw new Error(`unexpected readRoute ${path}`);
      },
      async writeMultipart() {
        return '<script>alert("UPLOAD_OK");</script>';
      },
    };

    const saved = await saveMonthlyExamPaper(transport, {
      blueprint: bp,
      plan: savePlan,
      approvedPlanSha256: savePlan.planSha256,
      now: BASE_TIME + 1000,
      expectedWireHashes: SYNTHETIC_WIRE_HASHES,
    });
    expect(saved.status).toBe('saved_unassigned');
    expect(decodeURIComponent(saveMunhangUrl)).toContain('exam_list=501325940|_|2|,|501341502|_|3');
  });

  test('unreadable SaveMunhang response attaches sanitized stageDiagnostic without raw body', async () => {
    const bp = createMonthlyExamBlueprint({
      testName: 'Unreadable Stage Exam',
      testgubunNo: 1161,
      candidates: [{key: '1325940', outerLectureKey: '501325940', type: 'sbj', unitName: 'U1', difficulty: '2', points: 100}],
    });
    const savePlan = planMonthlyExamSave(bp, {now: BASE_TIME, expectedWireHashes: SYNTHETIC_WIRE_HASHES});

    const transport: MonthlyExamSaveTransport = {
      async requireFreshAuth() {},
      async readPaperExamList() { return []; },
      async writeGet(path) {
        if (path.includes('p_process=Auto')) return SYNTHETIC_CREATION_HTML('880203');
        if (path.includes('reqCmd=SaveMunhang')) return '<root><result>result_err</result></root>';
        throw new Error(`unexpected writeGet ${path}`);
      },
      async readRoute() { throw new Error('should not reach readRoute'); },
      async writeMultipart() { throw new Error('should not reach writeMultipart'); },
    };

    const res = await saveMonthlyExamPaper(transport, {
      blueprint: bp,
      plan: savePlan,
      approvedPlanSha256: savePlan.planSha256,
      now: BASE_TIME + 1000,
      expectedWireHashes: SYNTHETIC_WIRE_HASHES,
    });
    expect(res.status).toBe('uncertain');
    if (res.status !== 'saved_unassigned') {
      expect(res.reasonCode).toBe('exam_response_unverified');
      expect(res.stageDiagnostic).toEqual({
        xmlParsed: true,
        result: 'result_err',
        missingFields: [
          'start_bunit_no', 'start_munit_no', 'end_bunit_no', 'end_munit_no',
          'total_cnt', 'total_object', 'total_subject', 'total_descript',
          'book_no', 'subject_no', 'grade_no',
        ],
        bodyLength: '<root><result>result_err</result></root>'.length,
      });
    }
  });
});
