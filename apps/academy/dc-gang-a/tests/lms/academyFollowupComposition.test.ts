import {expect,test} from 'bun:test';
import {AcademyHttpClient} from '../../src/lms/academyHttpClient';
import {inspectAssessmentSearchMetadata} from '../../src/lms/assessmentReadProtocol';
import {sourceFixture,credential,principal,principalHtml,target,resultHtml,row} from './followupSyntheticFixtures';

// Direct-client cases establish AcademyHttpClient contracts (legacy academy-mcp boundary tests retired with academy-mcp).
// Native deployment/actual-use qualification is HELD; no account, configuration or source bundle is activated.
// Positive student-paper date-override wire requests remain unqualified; preserve the fixed pin.
const reads=[
  (client:AcademyHttpClient)=>client.searchDailyTestMetadata(target),
  (client:AcademyHttpClient)=>client.inspectDailyTestInventory(target),
  (client:AcademyHttpClient)=>client.readDailyTestHistory({...target,periods:['11','12']}),
];
test('C0/C1 direct client only: one login across the DT-family batch; fresh-client-per-read fails',async()=>{
  const f=sourceFixture();
  try{
    await f.client.authenticate(credential);
    for(const read of reads)await read(f.client);
    expect(f.authCounts()).toEqual({documents:1,submissions:1,principalChecks:1});
    expect(f.calls).toHaveLength(8); // 3 authentication + 1 + 1 + (qualification + 2 selectors).
    f.client.close();const before=f.calls.length;
    for(const read of reads)await expect(read(f.client)).rejects.toThrow('authentication_required');
    expect(f.calls).toHaveLength(before);
    await expect(f.client.authenticate(credential)).rejects.toThrow('fresh_authentication_attempt_required');
    expect(f.calls).toHaveLength(before);
  }finally{f.client.close();}
  const fresh=sourceFixture();
  for(const read of reads){
    const client=new AcademyHttpClient(principal,fresh.transport);
    try{await client.authenticate(credential);await read(client);}finally{client.close();}
  }
  expect(fresh.authCounts()).toEqual({documents:3,submissions:3,principalChecks:3});
  const requireOneLogin=()=>expect(fresh.authCounts()).toEqual({documents:1,submissions:1,principalChecks:1});
  expect(requireOneLogin).toThrow();
});

test('C2: foreign teacher and caller college overrides stop before transport; exact-student filtering persists across the batch',async()=>{
  const foreign={...row,priNo:77002,userName:'Foreign Invented Learner',testingNo:81002,testName:'Excluded foreign title'};
  const f=sourceFixture(()=>new Response(resultHtml([row,foreign])));
  try{
    await f.client.authenticate(credential);const before=f.calls.length;
    for(const method of ['searchDailyTestMetadata','inspectDailyTestInventory'] as const){
      await expect(f.client[method]({...target,teacherLabel:'Foreign Teacher'})).rejects.toThrow('daily_search_principal_conflict');
      await expect(f.client[method]({...target,collegeKey:'88002'} as any)).rejects.toThrow();
    }
    await expect(f.client.readDailyTestHistory({...target,teacherLabel:'Foreign Teacher',periods:['11']})).rejects.toThrow('daily_search_principal_conflict');
    expect(f.calls).toHaveLength(before);
    for(const read of reads){const result=await read(f.client);expect(JSON.stringify(result)).not.toContain('Foreign Invented');expect(JSON.stringify(result)).not.toContain('Excluded foreign title');}
  }finally{f.client.close();}
  const f2=sourceFixture();const mismatched=new AcademyHttpClient({...principal,collegeKey:'88002'},f2.transport);
  try{
    await expect(mismatched.authenticate(credential)).rejects.toThrow('teacher_college_conflict');
    await expect(mismatched.searchDailyTestMetadata(target)).rejects.toThrow('authentication_required');
    expect(f2.calls).toHaveLength(3);
  }finally{mismatched.close();}
});

for(const challenge of ['<input type="password">','webUserPass','세션이 만료']){
  test('C3: '+challenge+' fences the shared session without retry or replay',async()=>{
    for(const read of reads){
      const f=sourceFixture(()=>new Response(challenge));
      try{
        await f.client.authenticate(credential);await expect(read(f.client)).rejects.toThrow('authentication_required');
        expect(f.client.authenticated).toBe(false);expect(f.calls).toHaveLength(4);
        await expect(f.client.searchDailyTestMetadata(target)).rejects.toThrow('authentication_required');
        expect(f.calls).toHaveLength(4);expect(f.authCounts().submissions).toBe(1);
      }finally{f.client.close();}
    }
  });
}

test('C4: one observed DT page per requested selector; page-2 target is never traversed or called globally absent',async()=>{
  const f=sourceFixture((url,init)=>{
    expect(url.searchParams.get('reqCmd')).toBe('DtResultSearch');expect(init.method).toBe('POST');
    const body=new URLSearchParams(init.body as string);
    expect([...body.keys()].sort()).toEqual(['sort_date','stu_name']);expect(body.get('stu_name')).toBe(target.studentName);
    // The invented target would exist on page 2 if a caller tried to traverse it.
    return new Response(resultHtml(url.searchParams.get('page')==='2'?[row]:[]));
  });
  try{
    await f.client.authenticate(credential);
    const first=await f.client.searchDailyTestMetadata(target);
    expect(first.rows).toEqual([]);expect(first.page).toBe(1);expect(first.sourcePeriod).toBeNull();
    expect(first.coverage).toBe('one_observed_student_search_page_not_complete_history');expect(first.generatedMembership).toBe('unqualified');
    expect(first.fixedSourceFilter).toEqual({sort_date:'1'});expect(f.calls).toHaveLength(4);
    const inventory=await f.client.inspectDailyTestInventory(target);expect(inventory.expectedPaperDefinitions).toBe('not_observed');expect(inventory.rows).toEqual([]);
    const history=await f.client.readDailyTestHistory({...target,periods:['11','12']});
    expect(history.coverage).toBe('all_parsed_embedded_rows_on_each_observed_response_not_complete_history');
    expect(history.observations.every(o=>o.page===1&&o.rows.length===0)).toBe(true);
    expect(f.calls.slice(3).map(c=>new URLSearchParams(c.init.body as string).get('sort_date'))).toEqual(['1','1','1','11','12']);
    expect(f.calls).toHaveLength(8);
  }finally{f.client.close();}
});

test('invented UserByMain bytes cannot bypass the unchanged pinned student-paper wire guard',async()=>{
  const f=sourceFixture(url=>{
    expect(url.searchParams.get('p_process')).toBe('UserByMain');
    return new Response(principalHtml+'<form name="search" method="post"></form><script>function onSearchPage(){return "invented";}</script>');
  });
  try{
    await f.client.authenticate(credential);
    await expect(f.client.searchStudentPaperMetadata({...target,period:{from:'2098-09-01',through:'2099-01-05'}})).rejects.toThrow('student_paper_search_wire_drift');
    expect(f.calls).toHaveLength(4);expect(f.calls.some(c=>c.url.searchParams.get('p_process')==='UserBySearchTestResult')).toBe(false);
  }finally{f.client.close();}
});

test('admitted sourceRowId remains nullable, bounded and independent from paper/attempt identity',()=>{
  for(const id of ['row_1-A',123,'x'.repeat(64),'x'.repeat(65),'bad id','<script>',null,{}]){
    const result=inspectAssessmentSearchMetadata(resultHtml([{...row,_id:id}]),target).rows[0]!;
    const valid=(typeof id==='string'||typeof id==='number')&&/^[A-Za-z0-9_-]{1,64}$/.test(String(id));
    expect(result.sourceRowId).toBe(valid?String(id):null);expect(result.paperKey).toBe('82001');expect(result.attemptKey).toBe('81001');
  }
});
