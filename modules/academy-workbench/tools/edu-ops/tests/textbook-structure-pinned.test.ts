import {expect,test} from 'bun:test';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {lookupTextbookToc} from '../src/textbook-toc.ts';

// Build determinism and the structure mapping of the pinned textbook data (data/textbook-structure.json), ported from the
// retired academy-mcp tests/textbook-toc.test.ts (TASK-TOC-1 check 4 and repair check 5, TASK-TOC-2). The unit labels that
// DailyRecord drafts write come from this mapping, so these tests pin them.
const script=resolve(import.meta.dir,'../scripts/build-textbook-structure.ts');
// The 147 sample PDF file names of the catalog (elementary, middle and high school), 2026-11-17.
const catalogSamples='g10_high_davinci_sample_1 g10_high_davinci_sample_2 g10_high_davinci_sample_3 g10_high_gauss_sample_1 g10_high_gauss_sample_2 g10_high_gauss_sample_3 g10_high_sigma_sample_1 g10_low_davinci_sample_1 g10_low_davinci_sample_2 g10_low_davinci_sample_3 g10_low_gauss_sample_1 g10_low_gauss_sample_2 g10_low_sigma_sample_1 g10_one_gauss_sample_1 g10_one_gauss_sample_2 g10_one_gauss_sample_3 g10_one_sigma_sample_1 g10_two_gauss_sample_1 g10_two_gauss_sample_2 g10_two_gauss_sample_3 g10_two_sigma_sample_1 g11_algebra_gauss_sample_1 g11_algebra_gauss_sample_2 g11_algebra_gauss_sample_3 g11_algebra_sigma_sample_1 g11_calculus1_gauss_sample_1 g11_calculus1_gauss_sample_2 g11_calculus1_gauss_sample_3 g11_calculus1_sigma_sample_1 g11_calculus2_gauss_sample_1 g11_calculus2_gauss_sample_2 g11_calculus2_gauss_sample_3 g11_calculus2_gauss_sample_4 g11_calculus_gauss_sample_1 g11_calculus_gauss_sample_2 g11_calculus_gauss_sample_3 g11_calculus_gauss_sample_4 g11_geometry_gauss_sample_1 g11_geometry_gauss_sample_2 g11_geometry_gauss_sample_3 g11_one_davinci_sample_1 g11_one_davinci_sample_2 g11_one_davinci_sample_3 g11_one_gauss_sample_1 g11_one_gauss_sample_2 g11_one_gauss_sample_3 g11_one_sigma_sample_1 g11_statistics_davinci_sample_1 g11_statistics_davinci_sample_2 g11_statistics_davinci_sample_3 g11_statistics_gauss_sample_1 g11_statistics_gauss_sample_2 g11_statistics_gauss_sample_3 g11_stats_gauss_sample_1 g11_stats_gauss_sample_2 g11_stats_gauss_sample_3 g11_two_davinci_sample_1 g11_two_davinci_sample_2 g11_two_davinci_sample_3 g11_two_gauss_sample_1 g11_two_gauss_sample_2 g11_two_gauss_sample_3 g11_two_sigma_sample_1 g2_basic_sample_1_1 g2_basic_sample_2_1 g3_basic_sample_1_1 g3_basic_sample_1_2 g3_basic_sample_2_1 g3_basic_sample_2_2 g4_ability_sample_1_1 g4_ability_sample_1_2 g4_ability_sample_2_1 g4_ability_sample_2_2 g4_develop_sample_1_1 g4_develop_sample_1_2 g4_develop_sample_2_1 g4_develop_sample_2_2 g4_highest_sample_1_1 g4_highest_sample_2_1 g4_sigma_sample_1_1 g4_sigma_sample_1_2 g4_sigma_sample_2_1 g4_sigma_sample_2_2 g5_ability_sample_1_1 g5_ability_sample_1_2 g5_ability_sample_2_1 g5_ability_sample_2_2 g5_develop_sample_1_1 g5_develop_sample_1_2 g5_develop_sample_2_1 g5_develop_sample_2_2 g5_highest_sample_1_1 g5_highest_sample_2_1 g5_sigma_sample_1_1 g5_sigma_sample_1_2 g5_sigma_sample_2_1 g5_sigma_sample_2_2 g6_ability_sample_1_1 g6_ability_sample_1_2 g6_ability_sample_2_1 g6_ability_sample_2_2 g6_develop_sample_1_1 g6_develop_sample_1_2 g6_develop_sample_2_1 g6_develop_sample_2_2 g6_highest_sample_1_1 g6_highest_sample_2_1 g6_sigma_sample_1_1 g6_sigma_sample_1_2 g6_sigma_sample_2_1 g6_sigma_sample_2_2 g7_davinci_sample_1_1 g7_davinci_sample_2_3 g7_euler_sample_1_1 g7_euler_sample_2_3 g7_gauss_sample_1_1 g7_gauss_sample_1_2 g7_gauss_sample_2_3 g7_gauss_sample_2_4 g7_pascal_sample_1_1 g7_pascal_sample_2_3 g7_sigma_sample_1_1 g7_sigma_sample_2_3 g8_davinci_sample_1_1 g8_davinci_sample_2_3 g8_euler_sample_1_1 g8_euler_sample_2_3 g8_gauss_sample_1_1 g8_gauss_sample_1_2 g8_gauss_sample_2_3 g8_gauss_sample_2_4 g8_pascal_sample_1_1 g8_pascal_sample_2_3 g8_sigma_sample_1_1 g8_sigma_sample_2_3 g9_davinci_sample_1_1 g9_davinci_sample_2_3 g9_euler_sample_1_1 g9_euler_sample_2_3 g9_gauss_sample_1_1 g9_gauss_sample_1_2 g9_gauss_sample_2_3 g9_gauss_sample_2_4 g9_pascal_sample_1_1 g9_pascal_sample_2_3 g9_sigma_sample_1_1 g9_sigma_sample_2_3'.split(' ').map(stem=>stem+'.pdf');

test('check 4: the build script gives the same bytes on two runs over the same raw extraction',async()=>{
  const dir=await mkdtemp(resolve(tmpdir(),'toc-build-'));
  try{
    const raw=resolve(import.meta.dir,'textbook-toc-raw'),outs=[resolve(dir,'a.json'),resolve(dir,'b.json')];
    for(const out of outs){
      const run=Bun.spawn([process.execPath,script,'--toc-only','--raw',raw,'--out',out],{stdout:'pipe',stderr:'pipe'});
      expect(await run.exited).toBe(0);
    }
    const [a,b]=await Promise.all(outs.map(out=>readFile(out)));
    expect(createHash('sha256').update(a!).digest('hex')).toBe(createHash('sha256').update(b!).digest('hex'));
    const parsedOut=JSON.parse(a!.toString());
    expect(parsedOut.schemaVersion).toBe('academy.textbook-structure/2');
    const records=parsedOut.records;
    expect(records.map((r:any)=>r.book)).toEqual(['가우스 5-1-2','시그마 중1-1']);
    // The plan table: the body page that the loose extraction matched (page 18) is not in the TOC.
    expect(records[0].toc).not.toContain('써넣으시오');
    expect(records[0].tocUnits.find((u:any)=>u.code==='6-5')).toMatchObject({title:'마름모와 사다리꼴의 넓이',pages:'158'});
    // A coded list without the plan-table words is a TOC page as well.
    expect(records[1].tocUnits.slice(0,2)).toEqual([{chapter:'1',chapterTitle:null,code:'1-1',title:'소인수분해',pages:'6'},{chapter:'1',chapterTitle:null,code:'1-2',title:'최대공약수',pages:'15'}]);
  }finally{await rm(dir,{recursive:true,force:true});}
},30000);

test('repair check 5: the build over raw pages 1-16 keeps the TOC page, drops the plan grid and body pages, and repeats its bytes',async()=>{
  const dir=await mkdtemp(resolve(tmpdir(),'toc-build-1r-'));
  try{
    const raw=resolve(import.meta.dir,'textbook-toc-raw-1r'),outs=[resolve(dir,'a.json'),resolve(dir,'b.json')];
    for(const out of outs){
      const run=Bun.spawn([process.execPath,script,'--toc-only','--toc-raw',raw,'--out',out],{stdout:'pipe',stderr:'pipe'});
      expect(await run.exited).toBe(0);
    }
    const [a,b]=await Promise.all(outs.map(out=>readFile(out)));
    expect(a!.equals(b!)).toBe(true);
    const records=JSON.parse(a!.toString()).records;
    expect(records.map((r:any)=>r.book)).toEqual(['가우스 2-1','다빈치 중3-2']);
    expect(records[0]).toMatchObject({noTextToc:false,outline:[]});
    expect(records[0].toc).toMatch(/^초2 - 1\n/);
    expect(records[0].toc).not.toContain('써넣으시오');
    expect(records[1].toc).toMatch(/^중3-2\n/);
    expect(records[1].toc).not.toContain('회차');
    expect(records[1].tocUnits.map((u:any)=>u.code)).toEqual(['5-1','5-2',null,'6-1','6-2','6-3',null,'7-1','7-2',null]);
  }finally{await rm(dir,{recursive:true,force:true});}
},30000);

// TASK-TOC-2. The structure of every catalog sample book: 대단원-중단원-소단원 with the code of each source (2026-12-04).
test('structure: every catalog sample book has its hierarchy and per-source codes', () => {
  const data = JSON.parse(readFileSync(resolve(import.meta.dir, '../data/textbook-structure.json'), 'utf8'));
  expect(data.schemaVersion).toBe('academy.textbook-structure/2');
  expect(data.records.map((r: {filename: string}) => r.filename).sort()).toEqual([...catalogSamples].sort());
  for (const r of data.records) { expect(r.sourceSha256).toMatch(/^[a-f0-9]{64}$/); expect(r.units.length).toBeGreaterThan(0); }
});
test('structure: middle-school Gauss 2-4-5 is 정수와 유리수 > 유리수의 계산 > 유리수의 나눗셈; LMS and DailyTest say 2-5', () => {
  const out: any = lookupTextbookToc('가우스 중1-1-1', '2-4-5');
  const units = out.records[0].structure.units;
  expect(units.length).toBe(1);
  expect(units[0].names).toEqual(['정수와 유리수', '유리수의 계산', '유리수의 나눗셈']);
  expect(units[0].codes.dailyRecord).toEqual({code: '2-4-5', basis: 'teacher_confirmed'});
  expect(units[0].codes.lms.code).toBe('2-5');
  expect(out.records[0].structure.bookDisplay).toEqual({text: '가우스 중학교 1학년 1학기(시리즈 1)', basis: 'teacher_confirmed'});
  const four: any = lookupTextbookToc('가우스 중1-1-1', '2-4-4');
  expect(four.records[0].structure.units.find((u: any) => u.codes.dailyRecord.code === '2-4-4').recordLabel).toMatchObject({text: '대단원2.정수와 유리수 > 중단원04.유리수의 계산 > 소단원4.유리수의 곱셈', basis: 'teacher_confirmed'});
  const dt: any = lookupTextbookToc('가우스 5-2-2', '2-4-5');
  expect(dt.records[0].structure.units.find((u: any) => u.matchedBy.includes('dailyTest')).recordLabel.text).toBe('대단원4.소수의 곱셈 > 소단원5.(1보다 작은 소수)×(1보다 작은 소수)의 계산');
  // A two-part code names a minor for the LMS and a middle unit for the DailyRecord path: matchedBy keeps them apart.
  const two: any = lookupTextbookToc('가우스 중1-1-1', '2-4');
  const by = two.records[0].structure.units.map((u: any) => [u.minor.title, u.matchedBy.join(',')]);
  expect(by).toEqual([['유리수의 덧셈과 뺄셈', 'middle'], ['유리수의 곱셈', 'minor,middle,lms,dailyTest'], ['유리수의 나눗셈', 'middle']]);
});
test('structure: elementary Gauss 4-7 is 소수의 곱셈 > 곱의 소수점의 위치 and its DailyTest code carries the term', () => {
  const out: any = lookupTextbookToc('가우스 5-2-2', '4-7');
  const u = out.records[0].structure.units[0];
  expect(u.names).toEqual(['소수의 곱셈', '곱의 소수점의 위치']);
  expect(u.codes.dailyTest).toEqual({code: '2-4-7', basis: 'teacher_confirmed'});
  expect(u.middle).toBeNull();
});
test('structure: elementary Davinci keeps the study group (1-2 분수의 나눗셈 (2)) as the LMS unit', () => {
  const out: any = lookupTextbookToc('다빈치 6-2-1', '1-2');
  const units = out.records[0].structure.units.filter((u: any) => u.matchedBy.includes('lms'));
  expect(units.length).toBeGreaterThan(0);
  for (const u of units) expect(u.names.slice(0, 2)).toEqual(['분수의 나눗셈', '분수의 나눗셈 (2)']);
});