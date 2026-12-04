import {expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {digest} from '../../src/learning/model';
import {parentInternalLanguage} from '../../src/contracts/parentInternalLanguage';
import {validateTeacherWorkspace,validateTeacherWorkspaceWrite,type TeacherParentDraft} from '../../src/academy/teacherWorkspace';
import {appendOwnerWorkspace,ownerWorkspaceVersionFrom} from '../../src/academy/ownerWorkspaceStore';
import {workspaceEntityId} from '../../src/academy/teacherWorkspace';

const binding={studentId:'fictional-student',sourceStudent:{namespace:'academy_student',literalKey:'77001'}};
function legacyRow(text='가우스 시리즈2 v1(1SAG) 준비'){
 const payload:TeacherParentDraft={kind:'teacher_parent_draft',studentBinding:binding,sourceStudent:binding.sourceStudent,reportedAt:'2025-01-02T01:00:00.000Z',evidenceRevisionIds:['fictional-basis'],date:'2025-01-02',state:'draft',progress:[{text,evidenceRevisionIds:['fictional-basis']}],homework:[],memo:[],internalNote:'',teacherReviewed:false,officialSaved:false,parentSent:false,deliveryReceipt:'unobserved'};
 const body={ownerId:'fictional-owner',entityId:workspaceEntityId(payload),sequence:1,revisionId:'fictional-legacy-revision',previousRevisionId:null,previousDigest:null,payload,contentDigest:digest(payload),recordedAt:'2025-01-02T01:00:00.000Z',actorId:'fictional-teacher',idempotencyKey:'fictional-old-command',commandDigest:'a'.repeat(64)};
 return {owner_id:body.ownerId,entity_id:body.entityId,sequence:body.sequence,revision_id:body.revisionId,previous_revision_id:null,previous_digest:null,payload,content_digest:body.contentDigest,integrity_digest:digest(body),recorded_at:body.recordedAt,actor_id:body.actorId,idempotency_key:body.idempotencyKey,command_digest:body.commandDigest};
}

test('stored legacy draft remains readable with exact text and integrity checks',()=>{
 for(const text of ['가우스 시리즈2 v1(1SAG) 준비','가우스 1-1-2 (1P6A) 준비','가우스 (1U0T) 준비','가우스 5-1-2 [1P6A] 준비']){
 const row=legacyRow(text),before=structuredClone(row);
 const stored=ownerWorkspaceVersionFrom(row);
 expect(stored.payload).toEqual(before.payload);expect(row).toEqual(before);
 expect(()=>validateTeacherWorkspace(row.payload)).not.toThrow();
 expect(()=>validateTeacherWorkspaceWrite(row.payload)).toThrow('parent_internal_language_excluded');
 const corrupt=structuredClone(row);corrupt.payload.progress[0]!.text='Changed historical text';
 expect(()=>ownerWorkspaceVersionFrom(corrupt)).toThrow('stored_owner_workspace_integrity');
 expect(()=>ownerWorkspaceVersionFrom({...row,integrity_digest:'0'.repeat(64)})).toThrow('stored_owner_workspace_integrity');
 }
});

test('direct append refuses excluded new wording before entering the storage transaction',async()=>{
 const row=legacyRow();let transactions=0;
 const db={begin:()=>{transactions++;throw Error('must not open storage');}};
 await expect(appendOwnerWorkspace(db as never,{ownerId:'fictional-owner',actorId:'fictional-teacher',idempotencyKey:'fictional-new-command',expectedRevisionId:row.revision_id,payload:row.payload})).rejects.toThrow('parent_internal_language_excluded');
 expect(transactions).toBe(0);
});

test('a compliant revision can append over a stored legacy draft without rewriting it',async()=>{
 const row=legacyRow(),before=JSON.stringify(row),payload=structuredClone(row.payload);
 payload.reportedAt='2025-01-03T01:00:00.000Z';payload.progress[0]!.text='가우스 5-1-2 준비';
 let inserts=0;
 const tx=async(strings:TemplateStringsArray)=>{
  const query=strings.join('?');
  if(query.includes('SELECT source_namespace,source_key'))return [{source_namespace:'academy_student',source_key:'77001'}];
  if(query.includes('SELECT v.revision_id'))return [{revision_id:'fictional-basis'}];
  if(query.includes('SELECT v.* FROM academy.owner_workspace_heads'))return [row];
  if(query.includes('INSERT INTO academy.owner_workspace_versions'))inserts++;
  return [];
 };
 const db={begin:(run:(tx:unknown)=>unknown)=>run(tx)};
 const result=await appendOwnerWorkspace(db as never,{ownerId:'fictional-owner',actorId:'fictional-teacher',idempotencyKey:'fictional-corrected-command',expectedRevisionId:row.revision_id,payload});
 expect(result.status).toBe('saved');expect(result.sequence).toBe(2);expect(inserts).toBe(1);
 expect(JSON.stringify(row)).toBe(before);
});

test('parent guard covers both catalogs, policy and retained textbook codes',()=>{
 const codes=new Set<string>();
 for(const version of ['v1','v2']){
  const catalog=JSON.parse(readFileSync(new URL(`../../research/textbooks/edition-catalog-20261028-${version}.json`,import.meta.url),'utf8'));
  for(const book of catalog.books){
   codes.add(book.identity.printedCoverCode);
   expect(parentInternalLanguage.test(`- ${book.identity.brand} ${book.identity.printedCoverCode} 준비`)).toBe(true);
  }
 }
 const policy=readFileSync(new URL('../../docs/daily-record-authoring-policy.md',import.meta.url),'utf8');
 for(const code of policy.match(/(?<![A-Za-z0-9])[1-9][A-Z][0-9][A-Z](?![A-Za-z0-9])/g)??[])codes.add(code);
 // Code-only evidence retained in textbook source assets 1b7ca85d… and 4731eee0….
 // Keep tests independent of the archived assets' unrelated private payloads.
 for(const code of ['1P6A','1U0T'])codes.add(code);
 expect(codes.size).toBe(10);
 for(const code of codes)for(const value of [code,code.toLowerCase(),code[0]+code[1]!.toLowerCase()+code.slice(2)]){
  expect(parentInternalLanguage.test(`- 가우스 5-1-2 (${value}) 준비`)).toBe(true);
  expect(parentInternalLanguage.test(`- 가우스 ${value} 준비`)).toBe(true);
 }
 expect(parentInternalLanguage.test('- 가우스 1-1-2 (1P6A) 준비')).toBe(true);
 for(const text of ['- 다빈치 1SJ2 준비','- 가우스플러스 (1U0T) 준비','- 교재 1P6A 준비','- 가우스 초5-1 1SAG 준비','- 교과서:1U0T 준비','- 시리즈 (1P6A) 준비','- 교재v3(1P6A) 준비'])expect(parentInternalLanguage.test(text)).toBe(true);
});

test('unknown publisher shapes require metadata contexts and ordinary algebra stays allowed',()=>{
 for(const code of ['2Q4Z','9Z0Q','2X3Y']){
  expect(parentInternalLanguage.test(`- 가우스 (${code}) 준비`)).toBe(true);
  expect(parentInternalLanguage.test(`- 가우스 ${code} 준비`)).toBe(true);
 }
 for(const text of ['- 단항식 2x3y를 간단히 하기','- 2x3y의 계산 연습','- (2x3y)의 계산 연습','- 다항식 3abc 계산','- x2y3를 간단히 하기','- 단항식 2X3Y를 간단히 하기','- 가우스 5-1-2 준비','- 2026-11-02까지 12문항 풀기'])expect(parentInternalLanguage.test(text)).toBe(false);
 for(const text of ['Teacher REVIEW','Ungraded','NOT COMPLETED','Insufficient TIME','VERSION:3','V 3','(1p6A)'])expect(parentInternalLanguage.test(text)).toBe(true);
});


test('known publisher codes cannot bypass admission through alternate delimiters',()=>{
 const codes=['1MHL','1N82','1N87','1N88','1P6A','1SAG','1SJ2','1U0T','1U0U','1UFJ'];
 const wrappers=[['',''],['(',')'],['[',']'],['{','}'],['「','」'],['（','）'],['"','"'],["'","'"],['<','>'],['【','】']];
 for(const code of codes)for(const value of [code,code.toLowerCase()])for(const [open,close] of wrappers){
  expect(parentInternalLanguage.test(`- 가우스 5-1-2 ${open}${value}${close} 준비`)).toBe(true);
  expect(parentInternalLanguage.test(`- ${open}${value}${close} 준비`)).toBe(true);
 }
 for(const value of ['2x3y','3abc','x2y3','[2x3y]','(2x3y)','단항식 2X3Y'])expect(parentInternalLanguage.test(`- ${value}를 간단히 하기`)).toBe(false);
});

test('the DailyRecord book form "(시리즈 N)" is allowed; other series and version labels stay excluded',()=>{
 for(const text of ['- 가우스 중학교 1학년 1학기(시리즈 1), 대단원2.정수와 유리수 > 중단원04.유리수의 계산 > 소단원5.유리수의 나눗셈 기본문제 풀이','- 가우스 초등학교 5학년 2학기(시리즈 2), 대단원4.소수의 곱셈 > 소단원7.곱의 소수점의 위치 예습'])expect(parentInternalLanguage.test(text)).toBe(false);
 for(const text of ['- 가우스 시리즈2 준비','- 가우스 시리즈 2 준비','- 시리즈: 2','- (시리즈 2 준비','- (시리즈 0) 준비','- 가우스 (시리즈 1) v3 준비','- 가우스(시리즈 1) (1P6A) 준비'])expect(parentInternalLanguage.test(text)).toBe(true);
});
