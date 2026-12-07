import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {NativeDailyRecordBackend,nativeDailyRecordConfigSchema,nativeDailyRecordConfiguration} from '../src/native-dailyrecord-backend.ts';
import {DailyRecordService} from '../src/dailyrecord.ts';
import {readItemInfo} from '../src/entity-read-tools.ts';

const scope={sourceNamespace:'academy.lms.dayrecord',teacherId:'99001',studentId:'77001',lessonDate:'2040-01-04'};
const admission={teacherId:scope.teacherId,teacherLabel:'Invented Teacher',date:scope.lessonDate,
  students:[{studentId:scope.studentId,displayName:'Invented Student'}],sourceBundleSha256:'b'.repeat(64)};
const target={studentName:'Invented Student',date:scope.lessonDate,groupId:'3',teacherKey:scope.teacherId,studentKey:scope.studentId,courseKey:'5',recordKey:'13',membershipKey:'8'};
const row={...target,fields:{progress:'Current progress',homework:'Current homework',lessonMemo:'Current memo',attendance:'Y',persistentMemo:'Unselected private note'}};
const prior={...row,date:'2040-01-02',recordKey:'12',fields:{...row.fields,progress:'Previous teacher wording'}};
function fixture(){
 const calls:{auth:number;requests:any[]}={auth:0,requests:[]};
 const port={authenticate:async(_:unknown)=>{calls.auth++;},discoverDayRecordGroups:async()=>({groups:[{groupId:'3'}]}),
  execute:async(input:any)=>{calls.requests.push(input);return {dayRecords:[input.date===target.date?row:prior]};},
  journalState:async()=>({target,fields:{...row.fields,dailyTestAssessment:'0',previousHomeworkAssessment:'3'},previousRecordKey:'12',previousDate:prior.date,wireDigest:'a'.repeat(64)}),close:()=>{}};
 return {calls,port,backend:new NativeDailyRecordBackend(port,admission,()=>({username:'fictional',password:'fictional'}))};
}

test('the native textbook PDF read authenticates and uses the admitted principal',async()=>{
 const {calls,port}=fixture();
 const bytes=new TextEncoder().encode('%PDF-1.7\nsynthetic transport fixture\n%%EOF\n');
 const documentRef='a'.repeat(64);
 const observation={
  schoolLevel:'middle' as const,kind:'sample' as const,documentRef,
  filename:'invented_sample.pdf',sourceUrl:'https://example.invalid/invented_sample.pdf',
  sourceLabels:['Invented Textbook'],catalogSha256:'b'.repeat(64),observedAt:'2040-01-01T00:00:00Z',
  sha256:createHash('sha256').update(bytes).digest('hex'),bytes,byteLength:bytes.length,sourceRequests:2 as const,
 };
 const backend=new NativeDailyRecordBackend({...port,readTextbookPdf:async input=>{
  expect(calls.auth).toBe(1);
  calls.requests.push(input);
  return observation;
 }},admission,()=>({username:'fictional',password:'fictional'}));

 await expect(backend.readTextbookPdf('middle','bad')).rejects.toThrow('textbook_pdf_input_rejected');
 expect(calls).toEqual({auth:0,requests:[]});
 expect(await backend.readTextbookPdf('middle',documentRef)).toEqual(observation);
 await expect(backend.readTextbookPdf('middle','bad')).rejects.toThrow('textbook_pdf_input_rejected');
 expect(calls).toEqual({auth:1,requests:[{teacherLabel:admission.teacherLabel,schoolLevel:'middle',documentRef}]});
});

test('the item entity port validates labels before authenticating and sends the admitted batch',async()=>{
 const {calls,port}=fixture();
 const backend=new NativeDailyRecordBackend({...port,execute:async input=>{
  calls.requests.push(input);
  return {dayRecords:[],itemAnswers:[{
   identity:{lectureKey:'9007199254740991',outerLectureKey:'1'},answerLiteral:'42',
  }]};
 }},admission,()=>({username:'fictional',password:'fictional'}));
 const {entity}=backend.entityPorts();
 const {items}=entity;
 for(const labels of [[],['1','1'],['01'],['9007199254740992'],Array.from({length:33},(_,i)=>String(i+1))]){
  await expect(items.lectureList(labels)).rejects.toThrow();
 }
 expect(await readItemInfo(entity,{labels:['9007199254740992']})).toMatchObject({
  status:'unavailable',causeClass:'system_error',reasonCode:'source_read_unavailable',
 });
 expect(calls).toEqual({auth:0,requests:[]});
 const labels=['9007199254740991',...Array.from({length:31},(_,i)=>String(i+1))];
 expect(await items.lectureList(labels)).toMatchObject({result:'OK',rows:[
  {lecture_key:'9007199254740991',outer_lecture_key:'1',answer:'42'},
 ]});
 expect(calls).toEqual({auth:1,requests:[{family:'item_answer',teacherLabel:admission.teacherLabel,
  teacherKey:admission.teacherId,lectureKeys:labels,answerReadAdmission:true}]});
});

test('any valid date reaches the source while namespace, teacher and a name for the key stay required',async()=>{
 const f=fixture();
 expect(f.backend.teacherScope()).toEqual({sourceNamespace:'academy.lms.dayrecord',teacherId:'99001'});
 // A date other than the launch date reaches the source; a foreign returned date still fails identity qualification.
 await expect(f.backend.readDailyRecord({...scope,lessonDate:'2040-01-05'})).rejects.toThrow('native_dailyrecord_identity_conflict');
 expect(f.calls.auth).toBe(1);expect(f.calls.requests[0].date).toBe('2040-01-05');
 const historical=fixture();
 await expect(historical.backend.readDailyRecord({...scope,lessonDate:'2031-01-01'})).rejects.toThrow('native_dailyrecord_identity_conflict');
 expect(historical.calls.requests[0].date).toBe('2031-01-01');
});
test('the native source port rereads current/prior occurrences, exports only six selected fields and keeps source revision independent of read time',async()=>{
 const {backend,calls}=fixture();const a=await backend.readDailyRecord(scope),b=await backend.readDailyRecord(scope);
 expect(calls.auth).toBe(1);expect(calls.requests).toHaveLength(4);
 expect(a.observation.target.recordId).toBe('13');expect(a.observation.previousTarget?.recordId).toBe('12');
 expect(Object.keys(a.observation.fields).sort()).toEqual(['attendance','dailyTestAssessment','homework','lessonMemo','previousHomeworkAssessment','progress']);
 expect(JSON.stringify(a)).not.toContain('Unselected private note');expect(JSON.stringify(a)).not.toContain('password');
 expect(a.observation.toneSamples[0]!.text).toContain('Previous teacher wording');
 expect(a.observation.sourceRevision).toBe(b.observation.sourceRevision);
 expect(a.observation.fields.progress).toMatchObject({state:'known',value:'Current progress'});
});
test('foreign namespace and teacher, an invalid date and a key with no known name are refused before authentication',async()=>{
 for(const changed of [{sourceNamespace:'foreign'},{teacherId:'99002'},{studentId:'77002'},{lessonDate:'2040-02-30'}]){
  const {backend,calls}=fixture();await expect(backend.readDailyRecord({...scope,...changed})).rejects.toThrow('native_dailyrecord_scope_refused');expect(calls.auth).toBe(0);
 }
});
test('a matching name cannot substitute for current native student identity',async()=>{
 const f=fixture();f.port.execute=async()=>({dayRecords:[{...row,studentKey:'77002'}]});
 await expect(f.backend.readDailyRecord(scope)).rejects.toThrow('native_dailyrecord_identity_conflict');
});
test('a source-resolved student outside the launch list is read by the same request, by exact name only',async()=>{
 const f=fixture(),newTarget={...target,studentName:'Second Invented Student',studentKey:'77002'};
 const newRow={...row,...newTarget},newPrior={...newRow,date:'2040-01-02',recordKey:'12'};
 const port={...f.port,searchStudentsByName:async()=>[{studentName:newTarget.studentName,studentKey:newTarget.studentKey}],
  execute:async(input:any)=>({dayRecords:[input.date===newTarget.date?newRow:newPrior]}),
  journalState:async()=>({target:newTarget,fields:{...row.fields,dailyTestAssessment:'0',previousHomeworkAssessment:'3'},previousRecordKey:'12',previousDate:newPrior.date,wireDigest:'a'.repeat(64)})};
 const backend=new NativeDailyRecordBackend(port,admission,()=>({username:'fictional',password:'fictional'}));
 await backend.searchStudentsByName(newTarget.studentName,'same-request');
 const newScope={...scope,studentId:'77002'};
 await expect(backend.readDailyRecord(newScope,'other-request')).rejects.toThrow('native_dailyrecord_scope_refused');
 expect((await backend.readDailyRecord(newScope,'same-request')).status).toBe('observed');
 const service=new DailyRecordService(new NativeDailyRecordBackend(port,admission,()=>({username:'fictional',password:'fictional'})));
 expect(await service.get({displayName:newTarget.studentName,lessonDate:scope.lessonDate,purpose:'Synthetic lesson read',currentRequestRef:'composed-request'}))
  .toMatchObject({status:'observed',sourceAvailability:'observed',academyWrites:0,parentSends:0});
 const ambiguous=new NativeDailyRecordBackend({...port,searchStudentsByName:async()=>[
  {studentName:newTarget.studentName,studentKey:'77002'},{studentName:newTarget.studentName,studentKey:'77003'}]},admission,()=>({username:'fictional',password:'fictional'}));
 await ambiguous.searchStudentsByName(newTarget.studentName,'same-request');
 await expect(ambiguous.readDailyRecord(newScope,'same-request')).rejects.toThrow('native_dailyrecord_scope_refused');
});
test('date-qualified lookup uses the exact dated lesson row instead of a recent-test search',async()=>{
 const f=fixture(),events:string[]=[];
 const port={...f.port,searchStudentsByName:async()=>{events.push('recent-test');return [];},
  discoverDayRecordGroups:async(input:any)=>{events.push('groups:'+input.date);return {groups:[{groupId:'3'}]};},
  execute:async(input:any)=>{events.push('day:'+input.date);return {dayRecords:[input.date===target.date?row:prior]};}};
 const service=new DailyRecordService(new NativeDailyRecordBackend(port,admission,()=>({username:'fictional',password:'fictional'})));
 const result=await service.get({displayName:'Invented Student',lessonDate:scope.lessonDate,purpose:'Synthetic dated read',currentRequestRef:'dated-request'});
 expect(result).toMatchObject({status:'observed',sourceAvailability:'observed'});
 expect(events).toEqual(['groups:2040-01-04','day:2040-01-04','groups:2040-01-04','day:2040-01-04','day:2040-01-02']);
 expect(events).not.toContain('recent-test');
});
test('date-qualified lookup never substitutes a foreign source row or falls back after a miss',async()=>{
 for(const rows of [[],[{...row,teacherKey:'99002'}],[row,{...row,recordKey:'14'}]]){
  let recent=0;const f=fixture(),port={...f.port,searchStudentsByName:async()=>{recent++;return [];},execute:async()=>({dayRecords:rows})};
  const service=new DailyRecordService(new NativeDailyRecordBackend(port,admission,()=>({username:'fictional',password:'fictional'})));
  const result=await service.get({displayName:'Invented Student',lessonDate:scope.lessonDate,purpose:'Synthetic dated read',currentRequestRef:'dated-request'});
  expect(result.status).toBe('unavailable');expect(recent).toBe(0);
 }
});
test('a foreign previous occurrence cannot supply homework assessment or a tone sample',async()=>{
 const f=fixture();f.port.execute=async(input:any)=>({dayRecords:[input.date===target.date?row:{...prior,recordKey:'11'}]});
 await expect(f.backend.readDailyRecord(scope)).rejects.toThrow('native_dailyrecord_previous_conflict');
});
test('authentication failure is retained, without automatically issuing another login',async()=>{
 const f=fixture();f.port.authenticate=async()=>{f.calls.auth++;throw Error('source_login_challenge');};
 await expect(f.backend.readDailyRecord(scope)).rejects.toThrow('source_authentication_failed');
 await expect(f.backend.readDailyRecord(scope)).rejects.toThrow('source_authentication_failed');expect(f.calls.auth).toBe(1);
});
test('native configuration rejects caller authority fields, duplicates and non-native launch',async()=>{
 const v={schemaVersion:'academy.native-dailyrecord-read/1',sourceBundlePath:'/explicit/bundle.mjs',sourceBundleSha256:'b'.repeat(64),date:scope.lessonDate,students:admission.students};
 expect(nativeDailyRecordConfigSchema.parse(v).students).toHaveLength(1);
 expect(()=>nativeDailyRecordConfigSchema.parse({...v,approved:true})).toThrow();
 expect(()=>nativeDailyRecordConfigSchema.parse({...v,students:[...v.students,...v.students]})).toThrow();
 await expect(nativeDailyRecordConfiguration(['--dailyrecord-native','/missing/config.json','b'.repeat(64)])).rejects.toThrow('native_dailyrecord_owner_required');
});

test('a dated source proof is request/date bound and expires before a dynamic student read',async()=>{
 const f=fixture(),newRow={...row,studentName:'Second Invented Student',studentKey:'77002'};
 const backend=new NativeDailyRecordBackend({...f.port,execute:async()=>({dayRecords:[newRow]})},admission,()=>({username:'fictional',password:'fictional'}));
 await backend.searchStudentsByName(newRow.studentName,'dated-proof',scope.lessonDate);
 await expect(backend.readDailyRecord({...scope,studentId:'77002',lessonDate:'2040-01-05'},'dated-proof')).rejects.toThrow('native_dailyrecord_scope_refused');
 const realNow=Date.now;try{const later=realNow()+300001;Date.now=()=>later;
  await expect(backend.readDailyRecord({...scope,studentId:'77002'},'dated-proof')).rejects.toThrow('native_dailyrecord_scope_refused');
 }finally{Date.now=realNow;}
});

// A first lesson: the day row has no previous-lesson homework handler or control,
// so the client state carries no previous record and no previous homework assessment.
function firstLessonFixture(){
 const f=fixture(),days:string[]=[];
 const port={...f.port,execute:async(input:any)=>{days.push(input.date);return {dayRecords:input.date===target.date?[row]:[prior]};},
  journalState:async()=>({target,fields:{...row.fields,dailyTestAssessment:'0'},previousRecordKey:null,previousDate:null,wireDigest:'a'.repeat(64)})};
 return {days,port};
}
test('a first lesson reads as observed without a previous day-record request',async()=>{
 const {days,port}=firstLessonFixture();
 const result=await new NativeDailyRecordBackend(port,admission,()=>({username:'fictional',password:'fictional'})).readDailyRecord(scope);
 expect(result.status).toBe('observed');expect(days).toEqual([scope.lessonDate]);
 expect(result.observation.fields.previousHomeworkAssessment).toEqual({state:'unknown',reasonCode:'first_lesson_no_previous_record'});
 expect(result.observation.previousTarget).toBeNull();expect(result.observation.toneSamples).toEqual([]);
 expect(result.observation.fields.progress).toMatchObject({state:'known',value:'Current progress'});
 expect(result.observation.fields.dailyTestAssessment).toMatchObject({state:'known',value:'0'});
});
test('academy_dailyrecord_get of a first lesson is observed with no blocker and no previous homework interview',async()=>{
 const {port}=firstLessonFixture();
 const service=new DailyRecordService(new NativeDailyRecordBackend(port,admission,()=>({username:'fictional',password:'fictional'})));
 const result=await service.get({displayName:'Invented Student',lessonDate:scope.lessonDate,purpose:'Synthetic first lesson read',currentRequestRef:'first-lesson-request'}) as any;
 expect(result).toMatchObject({status:'observed',sourceAvailability:'observed'});
 expect(result.reasonCode).toBeUndefined();
 expect(result.preparation.interviews.map((i:any)=>i.field)).not.toContain('previousHomeworkAssessment');
 const previous=result.fields.find((f:any)=>f.field==='previousHomeworkAssessment');
 expect(previous).toMatchObject({before:{state:'unknown',reasonCode:'first_lesson_no_previous_record'},target:null});
 const intake=await service.intake({context:{schemaVersion:'academy.dailyrecord-user-context/1',purpose:'Synthetic first lesson intake',currentRequestRef:'first-lesson-intake',
  scope,selectedFields:['progress','homework','lessonMemo','attendance','dailyTestAssessment','previousHomeworkAssessment'],memoAnswer:{kind:'not_supplied'},facts:[]}}) as any;
 expect(intake.sourceAvailability).toBe('observed');expect(intake.blockers).toEqual([]);
 expect(intake.interviews.map((i:any)=>i.field)).not.toContain('previousHomeworkAssessment');
 // The other five fields keep the dispositions of a lesson with an earlier lesson.
 const earlierService=new DailyRecordService(new NativeDailyRecordBackend(fixture().port,admission,()=>({username:'fictional',password:'fictional'})));
 const earlier=await earlierService.intake({context:{schemaVersion:'academy.dailyrecord-user-context/1',purpose:'Synthetic earlier lesson intake',currentRequestRef:'earlier-lesson-intake',
  scope,selectedFields:['progress','homework','lessonMemo','attendance','dailyTestAssessment','previousHomeworkAssessment'],memoAnswer:{kind:'not_supplied'},facts:[]}}) as any;
 const others=(r:any)=>r.fields.filter((f:any)=>f.field!=='previousHomeworkAssessment').map((f:any)=>[f.field,f.disposition]);
 expect(others(intake)).toEqual(others(earlier));
});
