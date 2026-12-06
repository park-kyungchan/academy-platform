import {expect,test} from 'bun:test';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {lookupTextbookToc} from '../src/textbook-toc.ts';
import {textbookCatalogGet} from '../src/html-read-tools.ts';

// TASK-TOC-1. The TOC of every catalog sample book as pinned data, served by academy_textbook_catalog_get (book, unit)
// with no LMS request, no network, no PDF download and no image read.
const deny=resolve(import.meta.dir,'network-deny.ts'),endpoint=resolve(import.meta.dir,'../src/dailyrecord-server.ts');
const dataPath=resolve(import.meta.dir,'../data/textbook-structure.json'),script=resolve(import.meta.dir,'../scripts/build-textbook-structure.ts');
// The 147 sample PDF file names of the catalog (elementary, middle and high school), 2026-11-17.
const catalogSamples='g10_high_davinci_sample_1 g10_high_davinci_sample_2 g10_high_davinci_sample_3 g10_high_gauss_sample_1 g10_high_gauss_sample_2 g10_high_gauss_sample_3 g10_high_sigma_sample_1 g10_low_davinci_sample_1 g10_low_davinci_sample_2 g10_low_davinci_sample_3 g10_low_gauss_sample_1 g10_low_gauss_sample_2 g10_low_sigma_sample_1 g10_one_gauss_sample_1 g10_one_gauss_sample_2 g10_one_gauss_sample_3 g10_one_sigma_sample_1 g10_two_gauss_sample_1 g10_two_gauss_sample_2 g10_two_gauss_sample_3 g10_two_sigma_sample_1 g11_algebra_gauss_sample_1 g11_algebra_gauss_sample_2 g11_algebra_gauss_sample_3 g11_algebra_sigma_sample_1 g11_calculus1_gauss_sample_1 g11_calculus1_gauss_sample_2 g11_calculus1_gauss_sample_3 g11_calculus1_sigma_sample_1 g11_calculus2_gauss_sample_1 g11_calculus2_gauss_sample_2 g11_calculus2_gauss_sample_3 g11_calculus2_gauss_sample_4 g11_calculus_gauss_sample_1 g11_calculus_gauss_sample_2 g11_calculus_gauss_sample_3 g11_calculus_gauss_sample_4 g11_geometry_gauss_sample_1 g11_geometry_gauss_sample_2 g11_geometry_gauss_sample_3 g11_one_davinci_sample_1 g11_one_davinci_sample_2 g11_one_davinci_sample_3 g11_one_gauss_sample_1 g11_one_gauss_sample_2 g11_one_gauss_sample_3 g11_one_sigma_sample_1 g11_statistics_davinci_sample_1 g11_statistics_davinci_sample_2 g11_statistics_davinci_sample_3 g11_statistics_gauss_sample_1 g11_statistics_gauss_sample_2 g11_statistics_gauss_sample_3 g11_stats_gauss_sample_1 g11_stats_gauss_sample_2 g11_stats_gauss_sample_3 g11_two_davinci_sample_1 g11_two_davinci_sample_2 g11_two_davinci_sample_3 g11_two_gauss_sample_1 g11_two_gauss_sample_2 g11_two_gauss_sample_3 g11_two_sigma_sample_1 g2_basic_sample_1_1 g2_basic_sample_2_1 g3_basic_sample_1_1 g3_basic_sample_1_2 g3_basic_sample_2_1 g3_basic_sample_2_2 g4_ability_sample_1_1 g4_ability_sample_1_2 g4_ability_sample_2_1 g4_ability_sample_2_2 g4_develop_sample_1_1 g4_develop_sample_1_2 g4_develop_sample_2_1 g4_develop_sample_2_2 g4_highest_sample_1_1 g4_highest_sample_2_1 g4_sigma_sample_1_1 g4_sigma_sample_1_2 g4_sigma_sample_2_1 g4_sigma_sample_2_2 g5_ability_sample_1_1 g5_ability_sample_1_2 g5_ability_sample_2_1 g5_ability_sample_2_2 g5_develop_sample_1_1 g5_develop_sample_1_2 g5_develop_sample_2_1 g5_develop_sample_2_2 g5_highest_sample_1_1 g5_highest_sample_2_1 g5_sigma_sample_1_1 g5_sigma_sample_1_2 g5_sigma_sample_2_1 g5_sigma_sample_2_2 g6_ability_sample_1_1 g6_ability_sample_1_2 g6_ability_sample_2_1 g6_ability_sample_2_2 g6_develop_sample_1_1 g6_develop_sample_1_2 g6_develop_sample_2_1 g6_develop_sample_2_2 g6_highest_sample_1_1 g6_highest_sample_2_1 g6_sigma_sample_1_1 g6_sigma_sample_1_2 g6_sigma_sample_2_1 g6_sigma_sample_2_2 g7_davinci_sample_1_1 g7_davinci_sample_2_3 g7_euler_sample_1_1 g7_euler_sample_2_3 g7_gauss_sample_1_1 g7_gauss_sample_1_2 g7_gauss_sample_2_3 g7_gauss_sample_2_4 g7_pascal_sample_1_1 g7_pascal_sample_2_3 g7_sigma_sample_1_1 g7_sigma_sample_2_3 g8_davinci_sample_1_1 g8_davinci_sample_2_3 g8_euler_sample_1_1 g8_euler_sample_2_3 g8_gauss_sample_1_1 g8_gauss_sample_1_2 g8_gauss_sample_2_3 g8_gauss_sample_2_4 g8_pascal_sample_1_1 g8_pascal_sample_2_3 g8_sigma_sample_1_1 g8_sigma_sample_2_3 g9_davinci_sample_1_1 g9_davinci_sample_2_3 g9_euler_sample_1_1 g9_euler_sample_2_3 g9_gauss_sample_1_1 g9_gauss_sample_1_2 g9_gauss_sample_2_3 g9_gauss_sample_2_4 g9_pascal_sample_1_1 g9_pascal_sample_2_3 g9_sigma_sample_1_1 g9_sigma_sample_2_3'.split(' ').map(stem=>stem+'.pdf');
const lmsLabel='(22개정) 초5-1 가우스 2권 초5-1 발전 2권(2022개정)';

async function connect(command:string[],env:Record<string,string>={PATH:process.env.PATH??'/usr/bin:/bin'}){
  const client=new Client({name:'fictional-toc-client',version:'1.0.0'});
  const transport=new StdioClientTransport({command:command[0]!,args:command.slice(1),env,stderr:'pipe'});
  await client.connect(transport);
  return {client,close:async()=>{await client.close();await transport.close();}};
}
// The pinned-TOC lookup is a pure module function; the flat tool academy_textbook_catalog_get serves it (check 5).
const call=(args:{book:string;unit?:string})=>lookupTextbookToc(args.book,args.unit) as any;

test('check 1: a canonical name, an LMS bound-book label, a name without volume and a unit filter, over the committed data',async()=>{
  {
    const byName=await call({book:'가우스 5-1-2'});
    expect(byName).toMatchObject({status:'observed'});
    expect(byName.records).toHaveLength(1);
    const [book]=byName.records;
    expect(book).toMatchObject({book:'가우스 5-1-2',filename:'g5_develop_sample_1_2.pdf',schoolLevel:'elementary'});
    expect(book.units).toContainEqual({chapter:'6',chapterTitle:'다각형의 둘레와 넓이',code:'6-5',title:'마름모와 사다리꼴의 넓이',pages:'158'});
    expect(book.units).toContainEqual({chapter:'6',chapterTitle:'다각형의 둘레와 넓이',code:null,title:'대단원 총괄평가',pages:'178'});
    expect(book.toc).toMatch(/5\. 마름모와 사다리꼴의 넓이\s+158/);
    expect(book.toc).toMatch(/§ 대단원 총괄평가\s+178/);
    const byLabel=await call({book:lmsLabel});
    expect(byLabel.status).toBe('observed');
    expect(byLabel.records).toEqual(byName.records);
    const bothVolumes=await call({book:'가우스 5-1'});
    expect(bothVolumes.records.map((r:any)=>r.book)).toEqual(['가우스 5-1-1','가우스 5-1-2']);
    const chapter=await call({book:'가우스 5-1-2',unit:'6'});
    const units=chapter.records[0].units;
    expect(units.map((u:any)=>u.code)).toEqual(['6-1','6-2','6-3','6-4','6-5',null]);
    expect(chapter.records[0].toc).toContain('158');
    expect(chapter.records[0].toc).not.toContain('진분수의 덧셈');
    expect((await call({book:'가우스 5-1-2',unit:'6-5'})).records[0].units).toEqual(units);
    expect((await call({book:'g5_develop_sample_1_2.pdf'})).records).toEqual(byName.records);
  }
});

test('check 2: a name that no record has answers not_found with canonical suggestions of the same brand or grade',async()=>{
  {
    const missing=await call({book:'가우스 5-3-9'});
    expect(missing).toMatchObject({status:'not_found'});
    expect(missing.suggestions.length).toBeGreaterThan(0);
    expect(missing.suggestions.length).toBeLessThanOrEqual(20);
    expect(missing.suggestions).toContain('가우스 5-1-2');
    const unknown=await call({book:'없는 교재'});
    expect(unknown.status).toBe('not_found');
    expect(Array.isArray(unknown.suggestions)).toBe(true);
  }
});

test('check 3: every catalog sample has a record with TOC text or outline units, no body page and a unique book name',()=>{
  const data=JSON.parse(readFileSync(dataPath,'utf8'));
  expect(data.schemaVersion).toBe('academy.textbook-structure/2');
  expect(catalogSamples).toHaveLength(147);
  const byFile=new Map<string,any>(data.records.map((r:any)=>[r.filename,r]));
  for(const filename of catalogSamples)expect(byFile.has(filename)).toBe(true);
  expect(data.records).toHaveLength(147);
  for(const record of data.records){
    expect('tocUnits' in record).toBe(true);
    if(record.noTextToc===true)expect(record.toc).toBeNull();
    else expect(record.toc!==null||record.outline.length>0).toBe(true);
    if(record.toc!==null){
      // Exercise wording appears on body pages, never on a TOC page.
      expect(record.toc).not.toMatch(/써넣으시오|구하시오|구하여라|고르시오/);
      expect(record.toc).not.toMatch(/ +$/m);
      expect(record.toc).not.toMatch(/월\s+일\s*$/m);
      expect(record.outline).toEqual([]);
    }
    for(const item of record.outline)expect(item).not.toMatch(/^(책갈피|EXAM_AREA|OBJ_AREA|정답)|_시작$|_끝$/);
    expect(record.sourceSha256).toMatch(/^[a-f0-9]{64}$/);
  }
  const books=data.records.map((r:any)=>r.book);
  expect(new Set(books).size).toBe(books.length);
  expect(readFileSync(dataPath,'utf8')).not.toMatch(/https?:|storage\.studyq/);
});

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

test('check 5: the catalog tool answers a book from pinned data without any LMS request; endpoint and bridge list and route it',async()=>{
  const refuse=()=>{throw Error('lms_request_made');};
  const answer:any=await textbookCatalogGet({book:lmsLabel},{principal:{teacherKey:'99001'},direct:refuse,html:refuse} as never);
  expect(answer).toMatchObject({status:'observed',sourceRequests:0});
  expect(answer.coverage.omissions).toContain('toc_served_by_bridge');
  expect(answer.toc).toBeUndefined();
  const direct=await connect([process.execPath,'--preload',deny,endpoint]);
  try{
    const tools=(await direct.client.listTools()).tools;
    const catalog=tools.find(t=>t.name==='academy_textbook_catalog_get')!;
    expect(catalog.annotations?.readOnlyHint).toBe(true);
    expect(catalog.description).toMatch(/no LMS request/i);
    for(const retired of ['academy_textbook_toc_get','academy_textbook_units_get','academy_textbook_pdf','academy_textbook_catalog'])expect(tools.find(t=>t.name===retired)).toBeUndefined();
  }finally{await direct.close();}
  const base=await mkdtemp(resolve(tmpdir(),'toc-bridge-'));
  try{
    await writeFile(resolve(base,'endpoints.json'),JSON.stringify({dailyrecord:{command:process.execPath,args:['--preload',deny,endpoint]}}));
    await writeFile(resolve(base,'routing.json'),'{}');
    const env={PATH:process.env.PATH??'/usr/bin:/bin',ACADEMY_MCP_INSTALL_DIR:base},bridgeEntry=resolve(import.meta.dir,'../src/neutral-server.ts');
    const discovery=Bun.spawn([process.execPath,'--preload',deny,bridgeEntry,'--discover'],{env,stdout:'pipe',stderr:'pipe'});
    expect(await discovery.exited).toBe(0);
    const registry=JSON.parse(await readFile(resolve(base,'registry.json'),'utf8'));
    expect(registry.find((r:any)=>r.tool.name==='academy_textbook_catalog_get')).toMatchObject({endpoint:'dailyrecord',upstreamName:'academy_textbook_catalog_get'});
    const bridge=await connect([process.execPath,'--preload',deny,bridgeEntry],env);
    try{
      const listed=(await bridge.client.listTools()).tools;
      expect(listed.map(t=>t.name)).toContain('academy_textbook_catalog_get');
      // Book-only calls are served directly inside the bridge with 0 upstream spawns, even when no LMS backend is configured.
      const routed=(await bridge.client.callTool({name:'academy_textbook_catalog_get',arguments:{book:lmsLabel}})).structuredContent as any;
      expect(routed).toMatchObject({status:'observed',sourceRequests:0,toc:{status:'observed'}});
      expect(routed.toc.records[0].book).toBe('가우스 5-1-2');
    }finally{await bridge.close();}
  }finally{await rm(base,{recursive:true,force:true});}
},60000);

// TASK-TOC-1R. Every book whose PDF prints a TOC among pages 1-16 keeps it as text; a plan grid (`1회차 15`:
// a count per session, not a page) is not TOC text; natural grade and term names find the book.
test('repair check 1: books that kept outline items only answer with their TOC text, pages and chapter assessments',async()=>{
  {
    const one=async(book:string)=>{const answer=await call({book});expect(answer.status).toBe('observed');
      expect(answer.records).toHaveLength(1);expect(answer.records[0].noTextToc).toBe(false);return answer.records[0];};
    const algebra=await one('가우스 대수 2권');
    expect(algebra.toc).toMatch(/5-1 일반각과 호도법\s+8/);
    expect(algebra.toc).toMatch(/02\. 삼각함수\(대단원 총괄평가\)\s+196/);
    const second=await one('가우스 2-1');
    expect(second.toc).toMatch(/6\. 곱셈\s+122/);
    expect(second.toc).not.toContain('써넣으시오');
    const sigma=await one('시그마 수학Ⅰ');
    for(const page of ['66','122','174'])expect(sigma.toc).toMatch(new RegExp('대단원 총괄평가\\s+'+page+'(?:\\s|$)'));
    expect(sigma.toc).toMatch(/1-1 거듭제곱과 거듭제곱근\s+8/);
    const euler=await one('오일러 4-2');
    expect(euler.toc).toMatch(/6\. 다각형\s+122/);
    expect(euler.toc).not.toContain('회차');
  }
});

test('repair check 2: every record has TOC text, or noTextToc and no TOC text',()=>{
  const data=JSON.parse(readFileSync(dataPath,'utf8'));
  for(const record of data.records){
    expect(typeof record.noTextToc).toBe('boolean');
    if(record.noTextToc)expect(record.toc).toBeNull();
    else{expect(typeof record.toc).toBe('string');expect(record.toc.trim().length).toBeGreaterThan(0);}
  }
});

test('repair check 3: a plan grid by 회차 is not TOC text, so 다빈치 중3-2 parses into units',()=>{
  const data=JSON.parse(readFileSync(dataPath,'utf8'));
  for(const record of data.records)if(record.toc!==null)expect(record.toc).not.toContain('회차');
  const book=data.records.find((r:any)=>r.book==='다빈치 중3-2');
  expect(book.tocUnits).not.toBeNull();
  expect(book.tocUnits.find((u:any)=>u.code==='5-1')).toMatchObject({chapter:'5',title:'삼각비',pages:'11'});
  expect(book.tocUnits.find((u:any)=>u.code==='7-2')).toMatchObject({chapter:'7',title:'상관관계',pages:'116'});
  expect(book.tocUnits.filter((u:any)=>u.code===null).map((u:any)=>u.pages)).toEqual(['49','99','126']);
});

test('repair check 4: natural grade and term names find exactly the book',async()=>{
  {
    const books=async(book:string)=>{const answer=await call({book});expect(answer.status).toBe('observed');return answer.records.map((r:any)=>r.book);};
    expect(await books('가우스 5학년 1학기 2권')).toEqual(['가우스 5-1-2']);
    expect(await books('초5-1 가우스 2권')).toEqual(['가우스 5-1-2']);
    expect(await books('초등 5학년 1학기 가우스 2권')).toEqual(['가우스 5-1-2']);
    expect(await books('가우스 중1 1학기 2권')).toEqual(['가우스 중1-1-2']);
    expect(await books('중1-1 가우스 2권')).toEqual(['가우스 중1-1-2']);
    expect(await books('가우스 중학교 1학년 1학기 2권')).toEqual(['가우스 중1-1-2']);
    expect(await books('가우스 중1 1학기')).toEqual(['가우스 중1-1-1','가우스 중1-1-2']);
  }
});

test('grade without term: 중1 가우스 and 가우스 5학년 2권 find every term of that grade; a near miss suggests that grade first',async()=>{
  {
    const books=async(book:string)=>{const answer=await call({book});expect(answer.status).toBe('observed');return answer.records.map((r:any)=>r.book).sort();};
    expect(await books('중1 가우스')).toEqual(['가우스 중1-1-1','가우스 중1-1-2','가우스 중1-2-3','가우스 중1-2-4']);
    expect(await books('가우스 중학교 1학년')).toEqual(['가우스 중1-1-1','가우스 중1-1-2','가우스 중1-2-3','가우스 중1-2-4']);
    expect(await books('가우스 5학년 2권')).toEqual(['가우스 5-1-2','가우스 5-2-2']);
    expect(await books('초5 가우스')).toEqual(['가우스 5-1-1','가우스 5-1-2','가우스 5-2-1','가우스 5-2-2']);
    expect(await books('중1 다빈치')).toEqual(['다빈치 중1-1','다빈치 중1-2']);
    // A term still narrows, and a unit-like number is not a grade.
    expect(await books('가우스 중1 1학기')).toEqual(['가우스 중1-1-1','가우스 중1-1-2']);
    const all=await call({book:'중1'});
    expect(all.matchCount).toBe(12);expect(all.otherBooks.length).toBe(8);
    const miss=await call({book:'가우스플러스 중1'});
    expect(miss.status).toBe('not_found');expect(miss.suggestions[0]).toStartWith('가우스 중1');
  }
});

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
