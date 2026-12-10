import {afterAll,expect,setSystemTime,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {chmodSync,copyFileSync,existsSync,linkSync,mkdirSync,readFileSync,readdirSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {ACADEMY_ORIGIN,AcademyHttpClient,AcademyHttpFailure,OwnerSessionCache,StaleSessionError,executeWithOwnerSession,isStaleSessionResponse,runInRequestMode} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {ALLOWLIST_SCHEMA,DirectProbeRefusal,MOBILE_REDIRECT_PATH,NON_MCP_ENDPOINTS,PROBE_BASE_URL,ProbeTransport,REPORT_LINE_MEMBERS,RUN_LINE_MEMBERS,
 WRITE_PREFIXES,collegeKeyOfLogin,entryForToolRead,ownerProbeLogin,parseAllowlist,runProbe,servletPathOf,type AllowlistEntry} from '../src/direct-reads.ts';
import {NativeDailyRecordBackend} from '../src/native-dailyrecord-backend.ts';
import {explicitRouteRole,lmsRequestRole} from './network-deny.ts';
import {CANARY,FIXTURE_PRINCIPAL,LOGIN_PAGE,OFF_ROSTER,ROSTER,json,type FixtureAnswer,type FixtureRequest} from './direct-reads-fixture.ts';

// specs/academy-mcp/direct-reads.md R1-R13, R15 (R14's parity tests belong to the unit that moves a read; R16's
// install tests are in scripts/test-academy-mcp-install.sh). The LMS is the synthetic fixture of
// tests/direct-reads-fixture.ts, which fails on any request off the allowlist: in process through the probe's transport,
// and as a local HTTP server for the runs of the installed caller. Invented keys and canary values only; no test
// contacts an Academy endpoint.
const MODULE=resolve(import.meta.dir,'..');
const ALLOWLIST_PATH=join(MODULE,'release/direct-reads-allowlist.json');
const committed=JSON.parse(readFileSync(ALLOWLIST_PATH,'utf8'));
const entries:AllowlistEntry[]=parseAllowlist(committed);
const allowedOf=(list:{entries:AllowlistEntry[]})=>list.entries.map(e=>e.servlet+' '+e.name);
const entry=(name:string)=>entries.find(e=>e.name===name)!;
const call=(name:string,params:Record<string,string|number>={},over:Record<string,unknown>={})=>{
 const e=entry(name);return {servlet:e.servlet,nameParam:e.nameParam,name:e.name,method:e.method,params,...over};
};
const clone=<T,>(value:T):T=>JSON.parse(JSON.stringify(value));
const withEntries=(list:unknown[])=>({schemaVersion:ALLOWLIST_SCHEMA,entries:list});
const appEntry=(over:Partial<AllowlistEntry>={})=>({...clone(entry('getUserWorkBookList')),...over});
const siteEntry=(over:Partial<AllowlistEntry>={})=>({...clone(entry('getUserWorkBookList')),via:null,servlet:'/servlet/controller.coursemanage.TextBookManageServlet',
 nameParam:'reqCmd',name:'getTextBookProgress',params:['student_name'],studentKeyParams:[],teacherKeyParams:[],collegeKeyParams:[],studentKeyField:null,
 caller:'site page TextBookManageServlet getTextBookMain, script function invented',...over});
const refusalOf=(fn:()=>unknown)=>{try{fn();}catch(error){return error instanceof DirectProbeRefusal?error.code:'other:'+String(error);}return null;};

const PRINCIPAL_PAGE='<a href="/logout">Invented Teacher- [로그아웃]</a><form name="userForm"><input name="pri_no" value="99001"></form><form name="form1"><input name="g_pri_no" value="99001"><input name="g_clg_no" value="88001"><input name="g_mem_type" value="teacher"></form>';
const xJson=(value:unknown,init:ResponseInit={})=>new Response(JSON.stringify(value),{...init,headers:{'content-type':'text/x-json; charset=UTF-8',...init.headers as Record<string,string>}});
const xRosterAnswer=(keys:readonly (string|number)[]=ROSTER)=>xJson({result:'OK',student_list:keys.map(k=>({user_key:k,user_name:CANARY.answer}))});

/** Direct-servlet synthetic LMS (DR-R1..R4): accepts direct `/servlet/controller.<pkg>.<Class>` routes only and rejects `MobileRedirectServlet`. */
function directFixtureLms(options:{allowed:Iterable<string>;answers?:Record<string,FixtureAnswer>;roster?:FixtureAnswer;
 login?:()=>Response|Promise<Response>;studyCourse?:()=>Response;onRequest?:(request:FixtureRequest)=>void}){
 const allowed=new Set(options.allowed),requests:FixtureRequest[]=[];
 const handler=async(request:Request):Promise<Response>=>{
  const url=new URL(request.url),body=request.method==='POST'?await request.text():'';
  const form=new URLSearchParams(body),params:Record<string,string>={};
  for(const [k,v] of form)params[k]=v;
  for(const [k,v] of url.searchParams)if(!(k in params))params[k]=v;
  const session=(request.headers.get('cookie')??'').includes('JSESSIONID='+CANARY.cookie);
  const record=(role:FixtureRequest['role'],callName:string|null=null)=>{const r={role,method:request.method,path:url.pathname,call:callName,params,session};requests.push(r);options.onRequest?.(r);};
  if(url.pathname==='/c_login.jsp'&&request.method==='GET'){
   record('login');
   return new Response(LOGIN_PAGE,{headers:{'content-type':'text/html','set-cookie':'JSESSIONID='+CANARY.cookie+'; Path=/; HttpOnly'}});
  }
  if(url.pathname==='/servlet/controller.login.LoginServlet'&&request.method==='POST'){
   record('login');
   return options.login?options.login():new Response(PRINCIPAL_PAGE,{headers:{'content-type':'text/html'}});
  }
  if(url.pathname==='/servlet/controller.coursemanage.CourseManageServlet'&&url.searchParams.get('reqCmd')==='StudyCourse'){
   record('login');
   return options.studyCourse?options.studyCourse():new Response(PRINCIPAL_PAGE,{headers:{'content-type':'text/html'}});
  }
  if(url.pathname!==MOBILE_REDIRECT_PATH){
   const op=params.reqCmd??params.p_process??'';
   const callName=url.pathname+' '+op;
   if(op&&allowed.has(callName)){
    record('call',callName);
    if(callName==='/servlet/controller.first.RegAppCommandServlet getStudentList')return options.roster?options.roster(params):xRosterAnswer();
    return options.answers?.[callName]?.(params)??xJson({result:'OK'});
   }
  }
  record('unexpected');
  return new Response('unexpected request',{status:500});
 };
 return {handler,requests,
  unexpected:()=>requests.filter(r=>r.role==='unexpected'),
  calls:()=>requests.filter(r=>r.role==='call'),
  logins:()=>requests.filter(r=>r.path==='/servlet/controller.login.LoginServlet')};
}

/** Rows on and off the roster, with canary values. */
const todayClass=()=>xJson({result:'OK',total_today_student_list:[{group_name:CANARY.answer,today_class_student_list:[
 {student_pri_no:ROSTER[0],student_name:CANARY.answer,reserved_count:CANARY.number},
 {student_pri_no:Number(ROSTER[1]),student_name:CANARY.answer,reserved_count:1},
 {student_pri_no:OFF_ROSTER,student_name:CANARY.answer,reserved_count:2}]}]});
const courseList=()=>xJson({result:'OK',data:{teacher_list:[{teacher_pri_no:CANARY.number,teacher_name:CANARY.answer}],course_list:[{course_name:CANARY.answer,course_key:CANARY.key}]}});
const defaultAnswers:Record<string,FixtureAnswer>={
 '/servlet/controller.coursemanage.CourseDManageServlet GetTodayClassStudentList':todayClass,
 '/servlet/controller.coursemanage.CourseDManageServlet GetMyCourseList':courseList,
 '/servlet/controller.first.RegAppCommandServlet getUserWorkBookList':()=>xJson({result:'OK',workbook_list:[{book_code:CANARY.key,book_name:CANARY.answer},{book_code:'x',book_name:'y'}],empty:null,flag:true,count:CANARY.number}),
};

/** One probe run in process: the real AcademyHttpClient and its login, on the probe's transport, against the fixture.
 * The college key is the one the client's login returns after its g_clg_no check, as src/direct-probe-server.ts reads
 * it; `loginAnswer` stands in for that answer. */
async function probe(options:{calls:unknown;allowlist?:unknown;baseUrl?:string;answers?:Record<string,FixtureAnswer>;roster?:FixtureAnswer;
 login?:()=>Response|Promise<Response>;studyCourse?:()=>Response;classesWrite?:(path:string,name:string,method:string)=>boolean;onRequest?:(r:FixtureRequest)=>void;
 loginAnswer?:(answer:unknown)=>unknown}){
 const allowlist=options.allowlist??committed;
 const allowed=(allowlist as any)?.entries?.map?.((e:any)=>e.servlet+' '+e.name)??[];
 const lms=directFixtureLms({allowed,answers:{...defaultAnswers,...options.answers},roster:options.roster,login:options.login,studyCourse:options.studyCourse,onRequest:options.onRequest});
 const transport=new ProbeTransport(options.baseUrl??PROBE_BASE_URL,(url,init)=>lms.handler(new Request(url,init)));
 const lines:any[]=[];let opened=0,logins=0;
 const code=await runProbe({allowlist,callList:options.calls,transport,classesWrite:options.classesWrite,emit:line=>{lines.push(line);},open:async fetchFn=>{
  opened++;
  const client=new AcademyHttpClient(FIXTURE_PRINCIPAL,fetchFn);
  let collegeKey='';
  return {login:async()=>{
   logins++;let answer:unknown=await client.authenticate({username:CANARY.user,password:CANARY.password});
   if(options.loginAnswer)answer=options.loginAnswer(answer);
   collegeKey=collegeKeyOfLogin(answer);return answer;
  },teacherKey:()=>FIXTURE_PRINCIPAL.teacherKey,collegeKey:()=>collegeKey,close:()=>client.close()};
 }});
 return {code,lines,lms,opened,logins,run:lines.at(-1),reports:lines.slice(0,-1)};
}
const canariesIn=(text:string)=>[CANARY.password,CANARY.user,CANARY.cookie,CANARY.param,CANARY.answer,String(CANARY.number),CANARY.key,
 FIXTURE_PRINCIPAL.teacherKey,FIXTURE_PRINCIPAL.collegeKey,...ROSTER,OFF_ROSTER].filter(c=>text.includes(c));

// The installed caller: a scratch release whose `direct_probe` endpoint runs tests/direct-probe-fixture-endpoint.ts
// under the account lock prefix and tests/direct-probe-fake-native.ts, against a local HTTP server of the fixture.
const roots:string[]=[];
afterAll(async()=>{for(const root of roots)await rm(root,{recursive:true,force:true});server?.stop(true);});
let current:ReturnType<typeof directFixtureLms>|null=null;
let server:ReturnType<typeof Bun.serve>|null=null;
const serverUrl=()=>{
 server??=Bun.serve({hostname:'127.0.0.1',port:0,fetch:request=>current?current.handler(request):new Response('no fixture',{status:500})});
 return server.url.href.replace(/\/$/,'');
};
let callerBytes:Promise<Uint8Array>|null=null;
const builtCaller=()=>callerBytes??=(async()=>{
 const out=await mkdtemp(join(tmpdir(),'direct-probe-build-'));roots.push(out);
 const result=await Bun.build({entrypoints:[join(MODULE,'scripts/direct-probe.ts')],target:'bun',outdir:out});
 if(!result.success)throw Error('caller build failed: '+result.logs.map(String).join('\n'));
 return new Uint8Array(readFileSync(result.outputs[0]!.path));
})();
const FLOCK=Bun.which('flock')??'/usr/bin/flock';
const sha=(path:string)=>createHash('sha256').update(readFileSync(path)).digest('hex');
async function stage(options:{allowlist?:unknown;probeEndpoint?:boolean;bundle?:string;gitDir?:boolean;lock?:string}={}){
 const root=await mkdtemp(join(tmpdir(),'direct-probe-'));roots.push(root);
 const top=options.gitDir?join(root,'checkout'):root;
 if(options.gitDir)mkdirSync(join(top,'.git'),{recursive:true});
 const base=join(top,'base'),rel=join(base,'releases','g1'),arts=join(root,'arts');
 mkdirSync(rel,{recursive:true});mkdirSync(arts);
 const lock=options.lock??join(root,'account.lock');if(!options.lock)writeFileSync(lock,'');
 const allowlistFile=join(root,'allowlist.json');writeFileSync(allowlistFile,JSON.stringify(options.allowlist??committed));
 const bundle=join(arts,'direct_probe-server.mjs');
 writeFileSync(bundle,options.bundle??`await import(${JSON.stringify(join(import.meta.dir,'direct-probe-fixture-endpoint.ts'))});\n`);
 const marker=join(root,'launched');
 const spec={argv:[process.execPath,bundle,'--fixture',serverUrl(),'--allowlist',allowlistFile],pins:{[bundle]:sha(bundle)},marker};
 const endpoints:Record<string,unknown>={dailyrecord:{command:'/bin/false',args:[]}};
 if(options.probeEndpoint!==false)endpoints.direct_probe={command:FLOCK,args:['--wait','45','--conflict-exit-code','75',lock,process.execPath,join(import.meta.dir,'direct-probe-fake-native.ts'),JSON.stringify(spec)]};
 const files:Record<string,string>={routing:'{}',registry:'[]',endpoints:JSON.stringify(endpoints)};
 const pointer:Record<string,unknown>={schemaVersion:'academy.mcp-release/1',generation:'g1'};
 for(const [k,v] of Object.entries(files)){writeFileSync(join(rel,k+'.json'),v);pointer[k]={path:join(rel,k+'.json'),sha256:sha(join(rel,k+'.json'))};}
 writeFileSync(join(rel,'release.json'),JSON.stringify(pointer));copyFileSync(join(rel,'release.json'),join(base,'release.json'));
 const caller=join(rel,'direct-probe.mjs');writeFileSync(caller,await builtCaller());
 return {root,base,rel,caller,lock,bundle,marker,allowlistFile,callsFile:join(root,'calls.json')};
}
type Staged=Awaited<ReturnType<typeof stage>>;
/** Saturday 2040-01-07 10:00 in Seoul: outside the lesson window when no day file of that date is open. */
const OUTSIDE='2040-01-07T01:00:00.000Z',INSIDE='2040-01-06T05:00:00.000Z';
async function runCaller(s:Staged,calls:unknown,options:{clock?:string;env?:Record<string,string>;script?:string}={}){
 writeFileSync(s.callsFile,JSON.stringify(calls));
 // A report directory of its own per run.
 const report=await mkdtemp(join(s.root,'report-'));
 const proc=Bun.spawn([process.execPath,'--preload',join(import.meta.dir,'eval-clock-preload.ts'),options.script??s.caller,'--calls',s.callsFile,'--report',report],
  {env:{PATH:process.env.PATH??'/usr/bin:/bin',HOME:s.root,EVAL_CLOCK:options.clock??OUTSIDE,...options.env},stdout:'pipe',stderr:'pipe',stdin:'ignore'});
 const [stdout,stderr,exitCode]=await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited]);
 const reports=readdirSync(report);
 const lines=reports.length===1?readFileSync(join(report,reports[0]!),'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l)):[];
 return {stdout,stderr,exitCode,reports,report:lines,reportDir:report,launched:existsSync(s.marker)};
}
const lockHeld=(lock:string)=>Bun.spawnSync([FLOCK,'--nonblock',lock,'true']).exitCode!==0;

// R1
test('direct_reads_r1_an_entry_names_its_decompiled_caller',()=>{
 // The caller readings of docs/academy-mcp/app-call-inventory.md: every row classed read is an entry on its direct
 // servlet path (via: null), and the row classed not_read is not.
 const doc=readFileSync(resolve(MODULE,'../../../../docs/academy-mcp/app-call-inventory.md'),'utf8');
 const rows=doc.split('\n').filter(l=>/^\| (coursemanage|first)\./.test(l)).map(l=>l.split('|').slice(1,-1).map(c=>c.trim()));
 expect(rows).toHaveLength(15);
 const read=rows.filter(r=>r[7]==='read'),notRead=rows.filter(r=>r[7]==='not_read');
 expect(notRead.map(r=>r[1])).toEqual(['appTestingUserAnswerResult']);
 for(const [servlet,name,method,,params,,callers] of read){
  const directServlet='/servlet/controller.'+servlet;
  const e=entries.find(x=>x.servlet===directServlet&&x.name===name)!;
  expect(e).toBeDefined();
  for(const locator of callers!.split(', '))expect({name,has:e.caller.includes(locator)}).toEqual({name,has:true});
  expect(e.caller).toContain('com.otwoline.ganga 7.7');
  expect({via:e.via,nameParam:e.nameParam,method:e.method as string,contentType:e.contentType}).toEqual({via:null,nameParam:'reqCmd',method:method,contentType:'text/x-json'});
  expect(e.confirmed).toMatchObject({httpStatus:200,contentType:'text/x-json'});
  const listed=params!.match(/[a-z][a-z_]*/g)!.filter(t=>!['selection','and'].includes(t)).sort();
  expect({name,params:[...e.params,...e.teacherKeyParams,...e.collegeKeyParams].sort()}).toEqual({name,params:listed});
 }
 // The key parameters of the caller readings (specs/academy-mcp/direct-reads.md DR-R3, Interface "Allowlist").
 const keys:Record<string,[string[],string[]]>={GetStudentClassStatusList:[['student_pri_no'],[]],getStudentExamResult:[['student_pri_no'],['teacher_pri_no']],
  GetMyCourseList:[['student_pri_no'],[]],GetMyCourseUnitList:[['student_pri_no'],[]],appTestingList:[['pri_no'],[]],getUserWorkBookList:[['pri_no'],[]],
  actTestingSearchList:[[],['pri_no']],GetMyPreStudyList:[['user_key'],[]],GetTodayClassStudentList:[[],['teacher_pri_no']],
  GetCtPreStudyListInfo:[[],['teacher_pri_no']],GetUnPreStudyListInfo:[[],['teacher_pri_no']],getStudentList:[[],['pri_no']]};
 for(const [name,[student,teacher]] of Object.entries(keys))expect({name,student:entry(name).studentKeyParams,teacher:entry(name).teacherKeyParams}).toEqual({name,student,teacher});
});
test('direct_reads_r1_an_entry_without_a_caller_refuses_the_file',async()=>{
 for(const caller of [undefined,'','   ']){
  const list=clone(committed);
  if(caller===undefined)delete list.entries[3].caller;else list.entries[3].caller=caller;
  expect(refusalOf(()=>parseAllowlist(list))).toBe('direct_allowlist_invalid');
  const run=await probe({allowlist:list,calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!})]});
  expect({code:run.code,requests:run.run.requests,lms:run.lms.requests.length,opened:run.opened,lines:run.lines.length}).toEqual({code:'direct_allowlist_invalid',requests:0,lms:0,opened:0,lines:1});
 }
 // A member off its table, a missing or an extra member, non-null via, or a duplicate entry refuses the file as well.
 for(const bad of [{via:'MobileRedirectServlet'},{nameParam:'cmd'},{contentType:'text/plain'},{params:['request_servlet']},{teacherKeyParams:['pri_no']},{studentKeyParams:['other']},{extra:1}]){
  expect(refusalOf(()=>parseAllowlist(withEntries([appEntry(bad as Partial<AllowlistEntry>)])))).toBe('direct_allowlist_invalid');
 }
 expect(refusalOf(()=>parseAllowlist(withEntries([appEntry(),appEntry()])))).toBe('direct_allowlist_invalid');
 expect(refusalOf(()=>parseAllowlist({...committed,schemaVersion:'academy.direct-reads-allowlist/1'}))).toBe('direct_allowlist_invalid');
 expect(refusalOf(()=>parseAllowlist(withEntries([appEntry(),siteEntry()])))).toBeNull();
});

// R2
test('direct_reads_r2_each_write_prefix_refuses_the_file_in_any_case',()=>{
 expect([...WRITE_PREFIXES]).toEqual(['set','add','remove','update','delete','forced','call','complete','reserve','marking','save','insert','send','modify','upload','cancel','regist']);
 for(const prefix of WRITE_PREFIXES){
  for(const word of [prefix,prefix[0]!.toUpperCase()+prefix.slice(1),prefix.toUpperCase()]){
   expect({word,code:refusalOf(()=>parseAllowlist(withEntries([appEntry({name:word+'InventedList'})])))}).toEqual({word,code:'direct_allowlist_invalid'});
   const cls=word[0]!.toUpperCase()+word.slice(1)+'InventedServlet';
   expect({cls,code:refusalOf(()=>parseAllowlist(withEntries([appEntry({servlet:'/servlet/controller.first.'+cls})])))}).toEqual({cls,code:'direct_allowlist_invalid'});
   expect({cls,code:refusalOf(()=>parseAllowlist(withEntries([siteEntry({servlet:'/servlet/controller.coursemanage.'+cls})])))}).toEqual({cls,code:'direct_allowlist_invalid'});
  }
 }
});
test('direct_reads_r2_a_name_the_registry_classes_write_refuses_the_file',()=>{
 // lmsRouteRegistry.ts (its exam write routes, and the reads it names of TestpageSelectExServlet and ReportViewServlet)
 // and endpointCandidates.ts (its write rows) class these write; none begins with a write prefix.
 const writes=[
  siteEntry({servlet:'/servlet/controller.tutor.fa.TestPageRegServlet',nameParam:'p_process',name:'Auto',method:'GET'}),
  appEntry({servlet:'/servlet/controller.tutor.da.TestPageRegServlet',name:'Auto'}),
  appEntry({servlet:'/servlet/controller.first.RegAppCommandServlet',name:'appTestingUserAnswerResult'}),
  siteEntry({servlet:'/servlet/controller.common.TestpageSelectExServlet',nameParam:'p_process',name:'getStudyResultSingleTestingSingleUser',method:'POST'}),
  siteEntry({servlet:'/servlet/controller.common.ReportViewServlet',nameParam:'p_process',name:'InventedView',method:'POST'}),
  siteEntry({servlet:'/servlet/controller.common.ReportViewServlet',nameParam:'p_process',name:'FaView',method:'GET'}),
  siteEntry({servlet:'/servlet/controller.tutor.base.UserClsManageServlet',nameParam:'p_process',name:'Main',method:'GET'}),
  siteEntry({servlet:'/servlet/controller.tutor.na.TestPageRegServlet',nameParam:'p_process',name:'NonePaper',method:'GET'}),
 ];
 for(const e of writes)expect({e:e.servlet+' '+e.name,code:refusalOf(()=>parseAllowlist(withEntries([e])))}).toEqual({e:e.servlet+' '+e.name,code:'direct_allowlist_invalid'});
 // The reads they name stay loadable.
 for(const e of [siteEntry({servlet:'/servlet/controller.common.ReportViewServlet',nameParam:'p_process',name:'FaView',method:'POST'}),
  siteEntry({servlet:'/servlet/controller.common.TestpageSelectExServlet',nameParam:'p_process',name:'getTestExamList',method:'POST'})])
  expect(refusalOf(()=>parseAllowlist(withEntries([e])))).toBeNull();
});
test('direct_reads_r2_a_prefix_inside_a_name_is_not_a_prefix',()=>{
 for(const name of ['getSaveList','GetUpdateInfo','getStudentSetList','actTestingSearchList','CalendarList','GetCallList','readSendHistory'])
  expect({name,code:refusalOf(()=>parseAllowlist(withEntries([appEntry({name})])))}).toEqual({name,code:null});
 for(const servlet of ['/servlet/controller.first.RegAppCommandServlet','/servlet/controller.coursemanage.CourseDManageServlet','/servlet/controller.first.GetSaveServlet'])
  expect({servlet,code:refusalOf(()=>parseAllowlist(withEntries([appEntry({servlet})])))}).toEqual({servlet,code:null});
 expect(refusalOf(()=>parseAllowlist(withEntries([appEntry({name:'CallbackList'})])))).toBe('direct_allowlist_invalid');
});
test('direct_reads_r2_a_write_prefix_entry_refuses_even_with_a_read_caller',()=>{
 const reading='com.otwoline.ganga 7.7, jadx MainActivity.java:1825; read: the caller only shows the answer';
 for(const name of ['setQRTest','updateInventedList','ForcedDeleteReservedStudent','RegistInventedCourse'])
  expect({name,code:refusalOf(()=>parseAllowlist(withEntries([appEntry({name,caller:reading,confirmed:{reportAt:'2040-01-07T01:00:00Z',httpStatus:200,contentType:'text/x-json'}})])))})
   .toEqual({name,code:'direct_allowlist_invalid'});
});
test('direct_reads_r2_classes_write_is_an_explicit_write_row_checked_against_the_committed_allowlist',async()=>{
 const explicitWrite=(path:string,name:string)=>explicitRouteRole(path,name)==='write';
 // The committed allowlist: no entry matches an explicit write row by servlet path and name.
 for(const e of entries)expect({call:e.servlet+' '+e.name,write:explicitWrite(servletPathOf(e),e.name)}).toEqual({call:e.servlet+' '+e.name,write:false});
 expect(refusalOf(()=>parseAllowlist(committed,explicitWrite))).toBeNull();
 // A fixture: an explicit write row refuses the file (udtPrg begins with no write prefix and is no registry write).
 const dayRecordWrite=siteEntry({servlet:'/servlet/controller.cct.tutor.DayRecordServlet',nameParam:'p_process',name:'udtPrg',method:'GET'});
 expect(refusalOf(()=>parseAllowlist(withEntries([dayRecordWrite])))).toBeNull();
 expect(refusalOf(()=>parseAllowlist(withEntries([dayRecordWrite]),explicitWrite))).toBe('direct_allowlist_invalid');
 const run=await probe({allowlist:withEntries([...committed.entries,dayRecordWrite]),classesWrite:explicitWrite,calls:[]});
 expect({code:run.code,requests:run.run.requests}).toEqual({code:'direct_allowlist_invalid',requests:0});
 // An unclassed route is no row: the classifier's default write is not one, and the entry loads.
 const unclassed=appEntry({name:'getInventedList'});
 expect(lmsRequestRole('https://lms.invalid'+MOBILE_REDIRECT_PATH,'request_servlet=first.RegAppCommandServlet&reqCmd=getInventedList','POST')).toBe('write');
 expect(explicitRouteRole(servletPathOf(unclassed),'getInventedList')).toBeUndefined();
 expect(refusalOf(()=>parseAllowlist(withEntries([unclassed]),explicitWrite))).toBeNull();
});

// R3
test('direct_reads_r3_a_call_off_the_allowlist_refuses_the_run_with_0_requests',async()=>{
 const off=[
  call('getUserWorkBookList',{pri_no:ROSTER[0]!},{name:'getInventedList'}),
  call('getUserWorkBookList',{pri_no:ROSTER[0]!},{servlet:'/servlet/controller.first.OtherInventedServlet'}),
  call('getUserWorkBookList',{pri_no:ROSTER[0]!},{name:'appTestingUserAnswerResult'}),
  // A name of the entry's teacherKeyParams, request_servlet or the name parameter is not that entry.
  call('GetTodayClassStudentList',{teacher_pri_no:'99001'}),
  call('getUserWorkBookList',{request_servlet:'first.OtherInventedServlet'}),
  call('getUserWorkBookList',{reqCmd:'getInventedList'}),
  call('getUserWorkBookList',{pri_no:ROSTER[0]!},{extra:true}),
  call('getUserWorkBookList',{pri_no:{nested:true}} as any),
 ];
 for(const bad of off){
  const run=await probe({calls:[call('GetMyCourseList',{student_pri_no:ROSTER[0]!}),bad]});
  expect({bad,code:run.code,requests:run.run.requests,lms:run.lms.requests.length,opened:run.opened,lines:run.lines.length})
   .toEqual({bad,code:'direct_call_not_allowlisted',requests:0,lms:0,opened:0,lines:1});
 }
 for(const list of [{not:'an array'},Array.from({length:201},()=>call('GetMyCourseList',{student_pri_no:ROSTER[0]!}))]){
  const run=await probe({calls:list});
  expect({code:run.code,requests:run.run.requests,lms:run.lms.requests.length}).toEqual({code:'direct_call_list_invalid',requests:0,lms:0});
 }
});
test('direct_reads_r3_another_method_or_name_parameter_of_an_entry_is_off_the_list',async()=>{
 for(const over of [{method:'GET'},{nameParam:'p_process'},{method:'post'}]){
  const run=await probe({calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!},over)]});
  expect({over,code:run.code,requests:run.run.requests,lms:run.lms.requests.length}).toEqual({over,code:'direct_call_not_allowlisted',requests:0,lms:0});
 }
 const run=await probe({calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!})]});
 expect(run.code).toBe('ok');
});

// R4
test('direct_reads_r4_the_probe_never_writes_the_allowlist',async()=>{
 const before={committed:sha(ALLOWLIST_PATH),mtime:statSync(ALLOWLIST_PATH).mtimeMs};
 const s=await stage();
 const fixtureBefore={sha:sha(s.allowlistFile),mtime:statSync(s.allowlistFile).mtimeMs};
 current=directFixtureLms({allowed:allowedOf(committed),answers:defaultAnswers});
 const run=await runCaller(s,[call('getUserWorkBookList',{pri_no:ROSTER[0]!})]);
 expect({exitCode:run.exitCode,stderr:run.stderr}).toEqual({exitCode:0,stderr:''});
 expect({sha:sha(s.allowlistFile),mtime:statSync(s.allowlistFile).mtimeMs}).toEqual(fixtureBefore);
 expect({committed:sha(ALLOWLIST_PATH),mtime:statSync(ALLOWLIST_PATH).mtimeMs}).toEqual(before);
 // The endpoint embeds the committed file in its bundle; no source of the probe names it for writing.
 expect(readFileSync(join(MODULE,'src/direct-probe-server.ts'),'utf8')).toContain("import allowlist from '../release/direct-reads-allowlist.json';");
 for(const file of ['src/direct-reads.ts','src/direct-probe-endpoint.ts','src/direct-probe-server.ts','scripts/direct-probe.ts']){
  const text=readFileSync(join(MODULE,file),'utf8');
  expect({file,writes:/writeFile|appendFile|createWriteStream/.test(text)}).toEqual({file,writes:false});
  expect({file,names:text.split('\n').filter(l=>l.includes('direct-reads-allowlist.json')&&!l.startsWith('import ')&&!l.trimStart().startsWith('//')&&!l.trimStart().startsWith('*')&&!l.trimStart().startsWith('/**')).length}).toEqual({file,names:0});
 }
},60000);
test('direct_reads_r4_an_unconfirmed_entry_is_refused_to_a_tool_read',()=>{
 for(const e of entries){
  expect(e.confirmed).not.toBeNull();
  expect(entryForToolRead(entries,e.servlet,e.name).name).toBe(e.name);
 }
 const unconfirmed=parseAllowlist(withEntries([appEntry({confirmed:null})]));
 expect(refusalOf(()=>entryForToolRead(unconfirmed,'/servlet/controller.first.RegAppCommandServlet','getUserWorkBookList'))).toBe('direct_call_not_allowlisted');
 expect(refusalOf(()=>entryForToolRead(entries,'/servlet/controller.first.RegAppCommandServlet','getInventedList'))).toBe('direct_call_not_allowlisted');
});

// R5
test('direct_reads_r5_one_line_per_call_with_its_members',async()=>{
 const calls=[call('GetMyCourseList',{student_pri_no:ROSTER[0]!}),call('getUserWorkBookList',{pri_no:ROSTER[1]!}),
  call('GetPreStudyInfo',{prestudy_key:'5001'}),call('GetMyCourseList',{student_pri_no:ROSTER[1]!})];
 const run=await probe({calls,answers:{'/servlet/controller.coursemanage.CourseDManageServlet GetPreStudyInfo':()=>new Response('<html>invented</html>',{headers:{'content-type':'text/html;charset=EUC-KR'}})}});
 expect(run.code).toBe('ok');
 expect(run.lines).toHaveLength(5);
 for(const line of run.reports)expect(Object.keys(line)).toEqual([...REPORT_LINE_MEMBERS]);
 expect(run.reports.map(l=>l.call)).toEqual(['/servlet/controller.coursemanage.CourseDManageServlet GetMyCourseList','/servlet/controller.first.RegAppCommandServlet getUserWorkBookList',
  '/servlet/controller.coursemanage.CourseDManageServlet GetPreStudyInfo','/servlet/controller.coursemanage.CourseDManageServlet GetMyCourseList']);
 const {wallMs,...first}=run.reports[0];
 expect(wallMs).toBeGreaterThanOrEqual(0);
 expect(first).toEqual({call:'/servlet/controller.coursemanage.CourseDManageServlet GetMyCourseList',httpStatus:200,contentType:'text/x-json',json:true,
  fields:[{name:'result',type:'string'},{name:'data',type:'object'}],opaqueFieldCount:0,rowCount:0,outOfScopeRows:0,bytes:(await courseList().arrayBuffer()).byteLength});
 expect(run.reports[1]).toMatchObject({json:true,rowCount:2,fields:[{name:'result',type:'string'},{name:'workbook_list',type:'array'},{name:'empty',type:'null'},{name:'flag',type:'boolean'},{name:'count',type:'number'}]});
 expect(run.reports[2]).toMatchObject({httpStatus:200,contentType:'text/html',json:false,fields:[],rowCount:0,bytes:21});
 // The calls are sent in call-list order, on the session, directly to the target servlet (never MobileRedirectServlet).
 expect(run.lms.calls().map(r=>r.call)).toEqual(['/servlet/controller.first.RegAppCommandServlet getStudentList',...run.reports.map(l=>l.call)]);
 expect(run.lms.calls()[1]!.params).toEqual({reqCmd:'GetMyCourseList',student_pri_no:ROSTER[0],clg_no:FIXTURE_PRINCIPAL.collegeKey});
 expect(run.lms.unexpected()).toEqual([]);
});
test('direct_reads_r5_the_run_line_holds_the_login_time',async()=>{
 setSystemTime(new Date('2040-01-07T01:02:03.000Z'));
 let run;
 try{
  run=await probe({calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!}),call('GetMyCourseList',{student_pri_no:ROSTER[0]!})],
   login:async()=>{await Bun.sleep(80);return new Response('<a>[로그아웃]</a><form name="userForm"><input name="pri_no" value="99001"></form><form name="form1"><input name="g_pri_no" value="99001"><input name="g_clg_no" value="88001"><input name="g_mem_type" value="teacher"></form>',{headers:{'content-type':'text/html'}});}});
 }finally{setSystemTime();}
 expect(Object.keys(run.run)).toEqual([...RUN_LINE_MEMBERS]);
 const {loginMs,rosterMs,...rest}=run.run;
 const {startedAt,...counts}=rest;
 expect(counts).toEqual({run:true,generation:null,rosterRows:2,rosterShape:null,calls:2,requests:6,code:'ok'});
 // startedAt is read from the clock.
 expect(startedAt.startsWith('2040-01-07T01:02:0')).toBe(true);
 expect(loginMs).toBeGreaterThanOrEqual(75);expect(rosterMs).toBeGreaterThanOrEqual(0);
 expect(rosterMs).toBeLessThan(loginMs);
});

// R6
test('direct_reads_r6_no_canary_value_of_the_answer_or_the_call_is_in_the_report_or_the_output',async()=>{
 const calls=[call('GetTodayClassStudentList',{user_id:CANARY.user}),call('getUserWorkBookList',{pri_no:ROSTER[0]!}),
  call('GetMyCourseList',{student_pri_no:ROSTER[1]!})];
 const inProcess=await probe({calls});
 expect(inProcess.code).toBe('ok');
 expect(canariesIn(JSON.stringify(inProcess.lines))).toEqual([]);
 // The values did reach the fixture: the teacher key filled, the call's own values sent.
 expect(inProcess.lms.calls()[1]!.params).toMatchObject({teacher_pri_no:FIXTURE_PRINCIPAL.teacherKey,user_id:CANARY.user,clg_no:FIXTURE_PRINCIPAL.collegeKey});
 // And through the installed caller: its report file, standard output and standard error.
 const s=await stage();
 current=directFixtureLms({allowed:allowedOf(committed),answers:defaultAnswers});
 const run=await runCaller(s,calls);
 expect({exitCode:run.exitCode,stderr:run.stderr,calls:run.report.length}).toEqual({exitCode:0,stderr:'',calls:4});
 const out=JSON.parse(run.stdout);
 expect(out).toEqual({report:run.reports[0],code:'ok',calls:3});
 expect(canariesIn(run.stdout+run.stderr+readFileSync(join(run.reportDir,run.reports[0]!),'utf8'))).toEqual([]);
 expect(statSync(join(run.reportDir,run.reports[0]!)).mode&0o777).toBe(0o600);
 expect(run.reports[0]).toMatch(/^probe-\d{8}T\d{6}\.\d{3}Z(-\d+)?\.jsonl$/);
 // A refused run's message is its code alone.
 const refused=await runCaller(s,[call('getUserWorkBookList',{pri_no:CANARY.param})]);
 expect({exitCode:refused.exitCode,stderr:refused.stderr}).toEqual({exitCode:1,stderr:'direct_scope_refused\n'});
 expect(canariesIn(refused.stdout+refused.stderr)).toEqual([]);
},60000);
test('direct_reads_r6_a_field_name_that_is_a_value_is_counted_not_written',async()=>{
 const answer=()=>xJson({result:'OK',[ROSTER[0]!]:{name:CANARY.answer},[CANARY.answer]:1,['x'.repeat(65)]:2,'학생':3,'a-b':4,_ok:5});
 const run=await probe({calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!})],answers:{'/servlet/controller.first.RegAppCommandServlet getUserWorkBookList':answer}});
 expect(run.reports[0]).toMatchObject({fields:[{name:'result',type:'string'},{name:'_ok',type:'number'}],opaqueFieldCount:5});
 expect(canariesIn(JSON.stringify(run.lines))).toEqual([]);
 // For a JSON array, the fields of its first element.
 const array=await probe({calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!})],answers:{'/servlet/controller.first.RegAppCommandServlet getUserWorkBookList':()=>xJson([{[ROSTER[1]!]:1,book:'x'},{other:1}])}});
 expect(array.reports[0]).toMatchObject({fields:[{name:'book',type:'string'}],opaqueFieldCount:1,rowCount:2});
});

// R7
test('direct_reads_r7_a_plain_http_base_url_refuses_before_any_request',async()=>{
 expect(PROBE_BASE_URL).toBe(ACADEMY_ORIGIN);
 for(const baseUrl of ['http://dc.gang-a.kr','ftp://dc.gang-a.kr','https://dc.gang-a.kr/sub','https://user:pw@dc.gang-a.kr','not a url']){
  const run=await probe({baseUrl,calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!})]});
  expect({baseUrl,code:run.code,requests:run.run.requests,lms:run.lms.requests.length,opened:run.opened}).toEqual({baseUrl,code:'direct_transport_refused',requests:0,lms:0,opened:0});
 }
});
test('direct_reads_r7_a_redirect_off_https_or_off_host_ends_the_run',async()=>{
 for(const location of ['http://dc.gang-a.kr/servlet/controller.first.RegAppCommandServlet','https://other.invalid/servlet/x','//other.invalid/x']){
  const run=await probe({calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!}),call('GetMyCourseList',{student_pri_no:ROSTER[0]!}),call('getUserWorkBookList',{pri_no:ROSTER[1]!})],
   answers:{'/servlet/controller.coursemanage.CourseDManageServlet GetMyCourseList':()=>new Response(null,{status:302,headers:{location}})}});
  expect({location,code:run.code,lines:run.reports.map(l=>l.call),calls:run.lms.calls().map(r=>r.call),requests:run.run.requests}).toEqual({location,code:'direct_transport_refused',
   lines:['/servlet/controller.first.RegAppCommandServlet getUserWorkBookList'],calls:['/servlet/controller.first.RegAppCommandServlet getStudentList','/servlet/controller.first.RegAppCommandServlet getUserWorkBookList','/servlet/controller.coursemanage.CourseDManageServlet GetMyCourseList'],requests:6});
  expect(run.lms.unexpected()).toEqual([]);
 }
 // At the login exchange too: the client never follows it.
 const login=await probe({calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!})],login:()=>new Response(null,{status:302,headers:{location:'https://other.invalid/home'}})});
 expect({code:login.code,requests:login.run.requests,paths:login.lms.requests.map(r=>r.path)}).toEqual({code:'direct_transport_refused',requests:2,paths:['/c_login.jsp','/servlet/controller.login.LoginServlet']});
});

// R8
test('direct_reads_r8_a_lock_held_past_45_s_ends_with_owner_account_busy_and_0_requests',async()=>{
 const s=await stage();
 current=directFixtureLms({allowed:allowedOf(committed),answers:defaultAnswers});
 const holder=Bun.spawn([FLOCK,s.lock,'sleep','90'],{stdout:'ignore',stderr:'ignore'});
 try{
  for(let i=0;i<200&&!lockHeld(s.lock);i++)await Bun.sleep(25);
  expect(lockHeld(s.lock)).toBe(true);
  const started=performance.now();
  const run=await runCaller(s,[call('getUserWorkBookList',{pri_no:ROSTER[0]!})]);
  expect(performance.now()-started).toBeGreaterThanOrEqual(44000);
  expect({exitCode:run.exitCode,stderr:run.stderr,launched:run.launched,lms:current.requests.length}).toEqual({exitCode:1,stderr:'owner_account_busy\n',launched:false,lms:0});
  expect(run.report).toEqual([{run:true,generation:'g1',startedAt:expect.any(String),loginMs:null,rosterMs:null,rosterRows:null,rosterShape:null,calls:0,requests:0,code:'owner_account_busy'}]);
 }finally{holder.kill('SIGKILL');await holder.exited;}
},90000);
test('direct_reads_r8_the_lock_is_held_from_before_the_login_to_after_the_last_request',async()=>{
 const s=await stage();
 const held:boolean[]=[];
 current=directFixtureLms({allowed:allowedOf(committed),answers:defaultAnswers,onRequest:()=>held.push(lockHeld(s.lock))});
 const run=await runCaller(s,[call('getUserWorkBookList',{pri_no:ROSTER[0]!}),call('GetMyCourseList',{student_pri_no:ROSTER[1]!})]);
 expect({exitCode:run.exitCode,stderr:run.stderr}).toEqual({exitCode:0,stderr:''});
 // Every request, the login's first and the last call included, met the lock held; after the run it is free.
 expect(current.requests.map(r=>r.path)[0]).toBe('/c_login.jsp');
 expect(held).toEqual(Array(6).fill(true));
 expect(lockHeld(s.lock)).toBe(false);
 // The release's endpoint command starts with the account lock prefix of docs/academy-account-lock.md.
 const spec=JSON.parse(readFileSync(join(s.rel,'endpoints.json'),'utf8')).direct_probe;
 expect([spec.command,...spec.args.slice(0,5)]).toEqual([FLOCK,'--wait','45','--conflict-exit-code','75',s.lock]);
},60000);
test('direct_reads_r8_an_exit_other_than_75_is_not_busy',async()=>{
 for(const exit of [1,2]){
  const s=await stage({bundle:`process.exit(${exit});\n`});
  current=directFixtureLms({allowed:allowedOf(committed)});
  const run=await runCaller(s,[call('getUserWorkBookList',{pri_no:ROSTER[0]!})]);
  expect({exit,exitCode:run.exitCode,stderr:run.stderr,launched:run.launched}).toEqual({exit,exitCode:1,stderr:'direct_probe_endpoint_failed\n',launched:true});
  expect(run.report.at(-1)).toMatchObject({run:true,code:'direct_probe_endpoint_failed'});
 }
 // flock's own failure (a lock file it cannot open) is not busy either.
 const s=await stage({lock:'/nonexistent-direct-probe-dir/account.lock'});
 current=directFixtureLms({allowed:allowedOf(committed)});
 const run=await runCaller(s,[call('getUserWorkBookList',{pri_no:ROSTER[0]!})]);
 expect({exitCode:run.exitCode,stderr:run.stderr,launched:run.launched,lms:current.requests.length}).toEqual({exitCode:1,stderr:'direct_probe_endpoint_failed\n',launched:false,lms:0});
},60000);

// R9
test('direct_reads_r9_a_run_of_many_calls_sends_one_login',async()=>{
 const calls=Array.from({length:12},(_,i)=>i%2?call('getUserWorkBookList',{pri_no:ROSTER[i%2]!}):call('GetMyCourseList',{student_pri_no:ROSTER[0]!}));
 const run=await probe({calls});
 expect({code:run.code,logins:run.logins,posts:run.lms.logins().length,loginPages:run.lms.requests.filter(r=>r.path==='/c_login.jsp').length}).toEqual({code:'ok',logins:1,posts:1,loginPages:1});
 expect(run.reports).toHaveLength(12);
 expect(run.lms.calls().every(r=>r.session)).toBe(true);
 expect(run.lms.requests.findIndex(r=>r.role==='call')).toBe(3);
 expect(run.run.requests).toBe(3+1+12);
});
test('direct_reads_r9_a_session_page_mid_run_ends_it_with_0_login_retries',async()=>{
 const pages:[string,FixtureAnswer][]=[
  ['login page',()=>new Response(LOGIN_PAGE,{headers:{'content-type':'text/html'}})],
  ['session error',()=>new Response('<script>location.href="/common/normal_session_error.jsp"</script>세션이 만료되었습니다',{headers:{'content-type':'text/html'}})],
  ['password input',()=>new Response('<form><input type=password name=p></form>',{headers:{'content-type':'text/html'}})],
  ['redirect to the login page',()=>new Response(null,{status:302,headers:{location:'/c_login.jsp'}})],
  ['redirect to a session page',()=>new Response(null,{status:302,headers:{location:'https://dc.gang-a.kr/common/popup_session_error.jsp'}})],
 ];
 for(const [label,page] of pages){
  const run=await probe({calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!}),call('GetMyCourseList',{student_pri_no:ROSTER[0]!}),call('getUserWorkBookList',{pri_no:ROSTER[1]!})],
   answers:{'/servlet/controller.coursemanage.CourseDManageServlet GetMyCourseList':page}});
  expect({label,code:run.code,lines:run.reports.length,logins:run.lms.logins().length,calls:run.lms.calls().length,last:run.lms.requests.at(-1)!.call})
   .toEqual({label,code:'authentication_required',lines:2,logins:1,calls:3,last:'/servlet/controller.coursemanage.CourseDManageServlet GetMyCourseList'});
 }
 // A session page at the login ends the run before the roster.
 const atLogin=await probe({calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!})],studyCourse:()=>new Response(LOGIN_PAGE,{headers:{'content-type':'text/html'}})});
 expect({code:atLogin.code,calls:atLogin.lms.calls().length,logins:atLogin.lms.logins().length,lines:atLogin.lines.length}).toEqual({code:'authentication_required',calls:0,logins:1,lines:1});
});

// R10
test('direct_reads_r10_a_release_without_the_probe_endpoint_refuses_before_any_launch',async()=>{
 const calls=[call('getUserWorkBookList',{pri_no:ROSTER[0]!})];
 const without=await stage({probeEndpoint:false});
 current=directFixtureLms({allowed:allowedOf(committed)});
 const a=await runCaller(without,calls);
 expect({exitCode:a.exitCode,stderr:a.stderr,launched:a.launched,reports:a.reports,lms:current.requests.length}).toEqual({exitCode:1,stderr:'direct_probe_not_installed\n',launched:false,reports:[],lms:0});
 // A bundle that is not its pin.
 const changed=await stage();
 writeFileSync(changed.bundle,'// changed\n',{flag:'a'});
 const b=await runCaller(changed,calls);
 expect({exitCode:b.exitCode,stderr:b.stderr,launched:b.launched,reports:b.reports}).toEqual({exitCode:1,stderr:'release_endpoint_identity_mismatch\n',launched:false,reports:[]});
 // A caller of a generation that is not the active one.
 const other=await stage();
 mkdirSync(join(other.base,'releases','g0'));copyFileSync(other.caller,join(other.base,'releases','g0','direct-probe.mjs'));
 const c=await runCaller(other,calls,{script:join(other.base,'releases','g0','direct-probe.mjs')});
 expect({exitCode:c.exitCode,stderr:c.stderr,launched:c.launched}).toEqual({exitCode:1,stderr:'direct_probe_not_installed\n',launched:false});
 expect(current.requests).toEqual([]);
},60000);
test('direct_reads_r10_a_run_from_a_work_tree_refuses',async()=>{
 const calls=[call('getUserWorkBookList',{pri_no:ROSTER[0]!})];
 current=directFixtureLms({allowed:allowedOf(committed)});
 const inTree=await stage({gitDir:true});
 const a=await runCaller(inTree,calls);
 expect({exitCode:a.exitCode,stderr:a.stderr,launched:a.launched,reports:a.reports}).toEqual({exitCode:1,stderr:'direct_probe_not_installed\n',launched:false,reports:[]});
 // The source checkout's script.
 const s=await stage();
 const b=await runCaller(s,calls,{script:join(MODULE,'scripts/direct-probe.ts')});
 expect({exitCode:b.exitCode,stderr:b.stderr,launched:b.launched,reports:b.reports}).toEqual({exitCode:1,stderr:'direct_probe_not_installed\n',launched:false,reports:[]});
 expect(current.requests).toEqual([]);
},60000);

// R11
test('direct_reads_r11_tools_list_names_no_probe_and_the_surface_sha256_is_unchanged',async()=>{
 // release/surface.json carries no direct_probe tool (its sha256 matches the current committed surface; U7b: unitCode and sectionKind were added to two inputs; textbook structure: academy_textbook_catalog_get names structure and 2-4-5; P6: academy_paper_print_pdf_get adds attemptId for clinic reprint; savedClinic for a saved clinic paper by its source attempt; the reprint copy is kept permanently).
 expect(sha(join(MODULE,'release/surface.json'))).toBe('f36279678ba76bc60c400c4d1005faabc8a3183eb3842499b5c0240d728afe07');
 const surface=JSON.parse(readFileSync(join(MODULE,'release/surface.json'),'utf8'));
 expect(surface.tools.filter((t:any)=>/probe|direct_read/i.test(t.name+' '+t.description))).toEqual([]);
 expect([...NON_MCP_ENDPOINTS]).toEqual(['direct_probe','pc_render']);
 // The bridge's discovery lists the tools of every endpoint but the probe, which it never starts.
 const base=await mkdtemp(join(tmpdir(),'direct-probe-discovery-'));roots.push(base);
 const events=join(base,'events.txt'),deny=join(import.meta.dir,'network-deny.ts'),started=join(base,'probe-started');
 writeFileSync(join(base,'routing.json'),'{}');
 writeFileSync(join(base,'endpoints.json'),JSON.stringify({dailyrecord:{command:process.execPath,args:['--preload',deny,join(import.meta.dir,'neutral-upstream-fixture.ts'),events]},
  direct_probe:{command:'/bin/sh',args:['-c','echo started > "$0"; exit 1',started]}}));
 const discovery=Bun.spawn([process.execPath,'--preload',deny,join(MODULE,'src/neutral-server.ts'),'--discover'],
  {env:{PATH:process.env.PATH??'/usr/bin:/bin',ACADEMY_MCP_INSTALL_DIR:base},stdout:'pipe',stderr:'pipe'});
 expect(await discovery.exited).toBe(0);
 expect(existsSync(started)).toBe(false);
 const registry=JSON.parse(readFileSync(join(base,'registry.json'),'utf8'));
 expect(registry.length).toBeGreaterThan(0);
 expect(registry.filter((r:any)=>r.endpoint==='direct_probe'||/probe/i.test(r.tool.name))).toEqual([]);
},60000);

// R12
test('direct_reads_r12_the_probe_operation_reads_no_credential_and_no_canary_leaves_it',async()=>{
 // The probe's own code opens no credential file and reads no credential variable.
 for(const file of ['src/direct-reads.ts','src/direct-probe-endpoint.ts','scripts/direct-probe.ts']){
  const text=readFileSync(join(MODULE,file),'utf8');
  expect({file,hits:text.match(/DC_ACADEMY|_PASSWORD|owner\.json|readFileSync\([^)]*([Ss]ecret|[Cc]redential|[Pp]assword)/g)??[]}).toEqual({file,hits:[]});
  const envReads=[...text.matchAll(/process\.env(?:\.([A-Za-z_]+)|\[([^\]]+)\])/g)].map(m=>m[1]??m[2]);
  expect({file,envReads:envReads.filter(n=>!['ACADEMY_DIRECT_PROBE_EXTRA_EDU_LESSONS','key'].includes(n!))}).toEqual({file,envReads:[]});
 }
 expect(readFileSync(join(MODULE,'scripts/direct-probe.ts'),'utf8')).toContain("const ENV_KEYS=['HOME','LOGNAME','PATH','SHELL','TERM','USER'];");
 // The caller passes no credential of its environment on: the fixture endpoint refuses to run when it gets one.
 const s=await stage();
 let loginForm:Record<string,string>={};
 current=directFixtureLms({allowed:allowedOf(committed),answers:defaultAnswers,onRequest:r=>{if(r.path==='/servlet/controller.login.LoginServlet')loginForm=r.params;}});
 const run=await runCaller(s,[call('getUserWorkBookList',{pri_no:ROSTER[0]!})],{env:{DC_ACADEMY_HTTP_PASSWORD:CANARY.password,INVENTED_SECRET:CANARY.password}});
 expect({exitCode:run.exitCode,stderr:run.stderr,code:run.report.at(-1)?.code}).toEqual({exitCode:0,stderr:'',code:'ok'});
 // The login is the client's own exchange, with the endpoint's credential; none of it is in the report or the output.
 expect(Buffer.from(loginForm.userpwd!,'base64').toString('utf8').startsWith(CANARY.password+'  ')).toBe(true);
 expect(canariesIn(run.stdout+run.stderr+readFileSync(join(run.reportDir,run.reports[0]!),'utf8'))).toEqual([]);
},60000);

// R13
test('direct_reads_r13_a_call_of_a_student_off_the_roster_refuses_the_run_before_any_call',async()=>{
 const run=await probe({calls:[call('GetMyCourseList',{student_pri_no:ROSTER[0]!}),call('GetMyCourseList',{student_pri_no:OFF_ROSTER})]});
 expect({code:run.code,lines:run.lines.length,calls:run.lms.calls().map(r=>r.call),requests:run.run.requests,logins:run.lms.logins().length})
  .toEqual({code:'direct_scope_refused',lines:1,calls:['/servlet/controller.first.RegAppCommandServlet getStudentList'],requests:4,logins:1});
});
test('direct_reads_r13_rows_of_other_students_are_counted_not_kept',async()=>{
 const run=await probe({calls:[call('GetTodayClassStudentList'),call('GetMyCourseList',{student_pri_no:ROSTER[0]!})]});
 expect(run.code).toBe('ok');
 expect(run.lms.calls()[1]!.params).toEqual({reqCmd:'GetTodayClassStudentList',
  teacher_pri_no:FIXTURE_PRINCIPAL.teacherKey,clg_no:FIXTURE_PRINCIPAL.collegeKey});
 expect(entry('GetTodayClassStudentList').studentKeyField).toBe('student_pri_no');
 expect(run.reports[0]).toMatchObject({outOfScopeRows:1,rowCount:1,fields:[{name:'result',type:'string'},{name:'total_today_student_list',type:'array'}]});
 // An entry without a studentKeyField counts none.
 expect(run.reports[1]).toMatchObject({outOfScopeRows:0});
 expect(JSON.stringify(run.lines)).not.toContain(OFF_ROSTER);
});
test('direct_reads_r13_the_roster_is_the_user_keys_of_get_student_list',async()=>{
 const run=await probe({roster:()=>xRosterAnswer(['770011',770013]),calls:[call('GetMyCourseList',{student_pri_no:'770013'}),call('GetMyCourseList',{student_pri_no:770011})]});
 expect(run.code).toBe('ok');
 const roster=run.lms.calls()[0]!;
 expect({call:roster.call,params:roster.params,session:roster.session}).toEqual({call:'/servlet/controller.first.RegAppCommandServlet getStudentList',
  params:{reqCmd:'getStudentList',pri_no:FIXTURE_PRINCIPAL.teacherKey,clg_no:FIXTURE_PRINCIPAL.collegeKey,search_type:'0'},session:true});
 // The roster read is counted in the run line, not as a call.
 expect({calls:run.run.calls,requests:run.run.requests,lines:run.reports.map(l=>l.call)}).toEqual({calls:2,requests:6,lines:Array(2).fill('/servlet/controller.coursemanage.CourseDManageServlet GetMyCourseList')});
 const off=await probe({roster:()=>xRosterAnswer(['770011',770013]),calls:[call('GetMyCourseList',{student_pri_no:'770012'})]});
 expect(off.code).toBe('direct_scope_refused');
});
test('direct_reads_r13_every_student_key_param_of_a_call_is_checked',async()=>{
 for(const e of entries.filter(x=>x.studentKeyParams.length)){
  const name=e.studentKeyParams[0]!;
  const ok=await probe({calls:[call(e.name,{[name]:ROSTER[1]!})]});
  expect({call:e.name,code:ok.code}).toEqual({call:e.name,code:'ok'});
  const off=await probe({calls:[call('GetMyCourseList',{student_pri_no:ROSTER[0]!}),call(e.name,{[name]:OFF_ROSTER})]});
  expect({call:e.name,code:off.code,calls:off.lms.calls().length,lines:off.lines.length}).toEqual({call:e.name,code:'direct_scope_refused',calls:1,lines:1});
 }
 // A name that is no student key is not checked against the roster.
 const notKey=await probe({calls:[call('GetPreStudyInfo',{prestudy_key:OFF_ROSTER})]});
 expect(notKey.code).toBe('ok');
});
test('direct_reads_r13_no_roster_entry_or_a_malformed_roster_refuses',async()=>{
 const without=withEntries(committed.entries.filter((e:any)=>!(e.servlet==='/servlet/controller.first.RegAppCommandServlet'&&e.name==='getStudentList')));
 const none=await probe({allowlist:without,calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!})]});
 expect({code:none.code,requests:none.run.requests,lms:none.lms.requests.length,opened:none.opened}).toEqual({code:'direct_scope_refused',requests:0,lms:0,opened:0});
 const malformed:FixtureAnswer[]=[()=>xJson({result:'OK'}),()=>xJson({student_list:{}}),()=>xJson({student_list:[{user_name:'x'}]}),()=>xJson({student_list:[{user_key:1.5}]}),
  ()=>xJson({student_list:[{user_key:null}]}),()=>xJson([{user_key:'770011'}]),()=>new Response('<html>invented</html>',{headers:{'content-type':'text/html'}}),()=>xJson({student_list:['770011']})];
 for(const [i,roster] of malformed.entries()){
  const run=await probe({roster,calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!})]});
  expect({i,code:run.code,calls:run.lms.calls().length,lines:run.lines.length}).toEqual({i,code:'direct_scope_refused',calls:1,lines:1});
 }
 // An empty roster is a roster: a call with no student key runs.
 const empty=await probe({roster:()=>xRosterAnswer([]),calls:[call('GetPreStudyInfo',{prestudy_key:'5001'})]});
 expect(empty.code).toBe('ok');
});

test('direct_reads_r13_the_roster_read_sends_the_college_key',async()=>{
 // The committed roster entry: the teacher's key in pri_no, the college key in clg_no (exam/ExamResultActivity.java:384).
 const rosterEntry=entry('getStudentList');
 expect({params:rosterEntry.params,teacher:rosterEntry.teacherKeyParams,college:rosterEntry.collegeKeyParams}).toEqual({params:['search_type'],teacher:['pri_no'],college:['clg_no']});
 // A fixture that answers the roster only when the college key is sent, as the first live run suggested the server does.
 const strict:FixtureAnswer=params=>params.clg_no===FIXTURE_PRINCIPAL.collegeKey?xRosterAnswer():xJson({result:'FAIL'});
 const run=await probe({roster:strict,calls:[call('GetMyCourseList',{student_pri_no:ROSTER[0]!})]});
 expect(run.code).toBe('ok');
 const roster=run.lms.calls()[0]!;
 expect({call:roster.call,params:roster.params,session:roster.session}).toEqual({call:'/servlet/controller.first.RegAppCommandServlet getStudentList',params:{
  reqCmd:'getStudentList',search_type:'0',pri_no:FIXTURE_PRINCIPAL.teacherKey,clg_no:FIXTURE_PRINCIPAL.collegeKey},session:true});
 // The run line carries the roster's rows: 2 here, 0 for an empty list, null when no roster read was sent.
 expect({rosterRows:run.run.rosterRows,rosterShape:run.run.rosterShape}).toEqual({rosterRows:2,rosterShape:null});
 const empty=await probe({roster:()=>xRosterAnswer([]),calls:[call('GetPreStudyInfo',{prestudy_key:'5001'})]});
 expect({code:empty.code,rosterRows:empty.run.rosterRows,rosterShape:empty.run.rosterShape}).toEqual({code:'ok',rosterRows:0,rosterShape:null});
 const none=await probe({allowlist:withEntries(committed.entries.filter((e:any)=>!(e.servlet==='/servlet/controller.first.RegAppCommandServlet'&&e.name==='getStudentList'))),calls:[]});
 expect({code:none.code,rosterRows:none.run.rosterRows,rosterShape:none.run.rosterShape}).toEqual({code:'direct_scope_refused',rosterRows:null,rosterShape:null});
 // A call of a student off the roster is no refusal of the roster answer: its rows are counted and it has no shape.
 const off=await probe({calls:[call('GetMyCourseList',{student_pri_no:OFF_ROSTER})]});
 expect({code:off.code,rosterRows:off.run.rosterRows,rosterShape:off.run.rosterShape}).toEqual({code:'direct_scope_refused',rosterRows:2,rosterShape:null});
 // Through the installed caller: the run line of the report holds rosterRows.
 const s=await stage();
 current=directFixtureLms({allowed:allowedOf(committed),answers:defaultAnswers,roster:strict});
 const caller=await runCaller(s,[call('GetMyCourseList',{student_pri_no:ROSTER[0]!})]);
 expect({exitCode:caller.exitCode,stderr:caller.stderr}).toEqual({exitCode:0,stderr:''});
 expect(caller.report.at(-1)).toMatchObject({run:true,generation:'g1',rosterRows:2,rosterShape:null,code:'ok'});
 expect(Object.keys(caller.report.at(-1))).toEqual([...RUN_LINE_MEMBERS]);
 expect(current.calls()[0]!.params.clg_no).toBe(FIXTURE_PRINCIPAL.collegeKey);
},60000);
test('direct_reads_r13_a_refused_roster_answer_reports_its_shape_without_values',async()=>{
 const bytesOf=async(answer:()=>Response)=>(await answer().arrayBuffer()).byteLength;
 const valued=()=>xJson({result:CANARY.answer,message:CANARY.param,[ROSTER[0]!]:CANARY.number,'학생':CANARY.key});
 const cases:{label:string;answer:()=>Response;shape:Record<string,unknown>;rows:number|null}[]=[
  {label:'object without a list',answer:valued,shape:{contentType:'text/x-json',json:true,memberNames:['result','message'],opaqueFieldCount:2},rows:null},
  {label:'rows without a key',answer:()=>xJson({result:'OK',student_list:[{user_name:CANARY.answer},{user_key:1.5}]}),
   shape:{contentType:'text/x-json',json:true,memberNames:['result','student_list'],opaqueFieldCount:0},rows:2},
  {label:'list not an array',answer:()=>xJson({student_list:{[ROSTER[0]!]:CANARY.answer}}),shape:{contentType:'text/x-json',json:true,memberNames:['student_list'],opaqueFieldCount:0},rows:null},
  {label:'array',answer:()=>xJson([{user_key:ROSTER[0]}]),shape:{contentType:'text/x-json',json:true,memberNames:[],opaqueFieldCount:0},rows:null},
  {label:'page',answer:()=>new Response('<html>'+CANARY.answer+'</html>',{headers:{'content-type':'text/html;charset=EUC-KR'}}),
   shape:{contentType:'text/html',json:false,memberNames:[],opaqueFieldCount:0},rows:null},
 ];
 for(const c of cases){
  const run=await probe({roster:c.answer,calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!})]});
  expect({label:c.label,code:run.code,calls:run.lms.calls().length,lines:run.lines.length,rosterRows:run.run.rosterRows,rosterShape:run.run.rosterShape})
   .toEqual({label:c.label,code:'direct_scope_refused',calls:1,lines:1,rosterRows:c.rows,rosterShape:{...c.shape,bytes:await bytesOf(c.answer)}});
  expect(Object.keys(run.run.rosterShape)).toEqual(['contentType','json','memberNames','opaqueFieldCount','bytes']);
  expect({label:c.label,canaries:canariesIn(JSON.stringify(run.lines))}).toEqual({label:c.label,canaries:[]});
 }
 // Through the installed caller: the report's run line holds the shape, and no value is in the report or the output.
 const s=await stage();
 current=directFixtureLms({allowed:allowedOf(committed),answers:defaultAnswers,roster:valued});
 const run=await runCaller(s,[call('getUserWorkBookList',{pri_no:ROSTER[0]!})]);
 expect({exitCode:run.exitCode,stderr:run.stderr,lines:run.report.length}).toEqual({exitCode:1,stderr:'direct_scope_refused\n',lines:1});
 expect(run.report[0]).toMatchObject({run:true,generation:'g1',code:'direct_scope_refused',rosterRows:null,
  rosterShape:{contentType:'text/x-json',json:true,memberNames:['result','message'],opaqueFieldCount:2,bytes:await bytesOf(valued)}});
 expect(canariesIn(run.stdout+run.stderr+readFileSync(join(run.reportDir,run.reports[0]!),'utf8'))).toEqual([]);
 // The caller checks the run line's rosterShape and rosterRows: a member name that R6 leaves out, a member off the
 // table or a count that is not one ends the run as an endpoint failure, and the line is not written.
 const runLine={run:true,generation:null,startedAt:'2040-01-07T01:00:00.000Z',loginMs:1,rosterMs:1,rosterRows:null,
  rosterShape:{contentType:'text/x-json',json:true,memberNames:['result'],opaqueFieldCount:0,bytes:10},calls:0,requests:4,code:'direct_scope_refused'};
 const printing=(line:unknown)=>`process.stdout.write(${JSON.stringify(JSON.stringify(line)+'\n')});process.exitCode=1;\n`;
 const good=await runCaller(await stage({bundle:printing(runLine)}),[]);
 expect({stderr:good.stderr,line:good.report.at(-1)}).toEqual({stderr:'direct_scope_refused\n',line:{...runLine,generation:'g1'}});
 const bad=[{rosterShape:{...runLine.rosterShape,memberNames:[CANARY.answer]}},{rosterShape:{...runLine.rosterShape,memberNames:['학생']}},
  {rosterShape:{...runLine.rosterShape,extra:1}},{rosterShape:{...runLine.rosterShape,bytes:-1}},{rosterShape:'shape'},{rosterRows:-1},{rosterRows:'2'},{rosterRows:1.5}];
 for(const over of bad){
  const r=await runCaller(await stage({bundle:printing({...runLine,...over})}),[]);
  expect({over,stderr:r.stderr,code:r.report.at(-1)?.code,shape:r.report.at(-1)?.rosterShape,rows:r.report.at(-1)?.rosterRows})
   .toEqual({over,stderr:'direct_probe_endpoint_failed\n',code:'direct_probe_endpoint_failed',shape:null,rows:null});
  expect(canariesIn(r.stdout+r.stderr+(r.reports[0]?readFileSync(join(r.reportDir,r.reports[0]),'utf8'):''))).toEqual([]);
 }
},120000);
test('direct_reads_r13_an_xml_roster_answer_reports_its_element_names_without_values',async()=>{
 const xml=(body:string,type='text/xml;charset=UTF-8')=>()=>new Response(body,{headers:{'content-type':type}});
 const bytesOf=async(answer:()=>Response)=>(await answer().arrayBuffer()).byteLength;
 // The canaries are a text and attribute values; a child repeated, a grandchild and a name R6 leaves out.
 const valued=xml('<?xml version="1.0" encoding="UTF-8"?>\n<response result="'+CANARY.answer+"\" code='"+CANARY.param+"'>"
  +'<result>'+CANARY.answer+'</result>\n <student_list count="'+CANARY.number+'"><user_key>'+ROSTER[0]+'</user_key><row/></student_list>'
  +'<result kind="'+CANARY.key+'"/><학생>'+CANARY.answer+'</학생><code>&amp;'+CANARY.param+'&gt;</code></response>\n');
 const cases:{label:string;answer:()=>Response;shape:Record<string,unknown>}[]=[
  {label:'names without values',answer:valued,
   shape:{contentType:'text/xml',json:false,memberNames:['response','result','code','student_list'],opaqueFieldCount:1}},
  {label:'application/xml, no declaration, an empty root',answer:xml(' <error reason=\''+CANARY.answer+'\' />','application/xml'),
   shape:{contentType:'application/xml',json:false,memberNames:['error','reason'],opaqueFieldCount:0}},
  {label:'a 26-byte answer',answer:xml('<result>'+'0'.repeat(9)+'</result>'),shape:{contentType:'text/xml',json:false,memberNames:['result'],opaqueFieldCount:0}},
  // Outside the subset: no name.
  {label:'doctype',answer:xml('<?xml version="1.0"?><!DOCTYPE r [<!ENTITY x "'+CANARY.answer+'">]><r><a>&x;</a></r>'),
   shape:{contentType:'text/xml',json:false,memberNames:[],opaqueFieldCount:0}},
  {label:'doctype without declaration',answer:xml('<!DOCTYPE r SYSTEM "file:///etc/'+CANARY.key+'"><r/>'),
   shape:{contentType:'text/xml',json:false,memberNames:[],opaqueFieldCount:0}},
  {label:'comment',answer:xml('<?xml version="1.0"?><!-- '+CANARY.answer+' --><r/>'),shape:{contentType:'text/xml',json:false,memberNames:[],opaqueFieldCount:0}},
  {label:'cdata',answer:xml('<r><a/><![CDATA['+CANARY.answer+']]></r>'),shape:{contentType:'text/xml',json:false,memberNames:[],opaqueFieldCount:0}},
  {label:'processing instruction',answer:xml('<r><?pi '+CANARY.answer+'?><a/></r>'),shape:{contentType:'text/xml',json:false,memberNames:[],opaqueFieldCount:0}},
  {label:'unclosed',answer:xml('<r><a>'+CANARY.answer),shape:{contentType:'text/xml',json:false,memberNames:[],opaqueFieldCount:0}},
  {label:'mismatched end',answer:xml('<r><a></b></r>'),shape:{contentType:'text/xml',json:false,memberNames:[],opaqueFieldCount:0}},
  {label:'after the root',answer:xml('<r/>'+CANARY.answer),shape:{contentType:'text/xml',json:false,memberNames:[],opaqueFieldCount:0}},
  {label:'json as xml',answer:xml(JSON.stringify({result:CANARY.answer})),shape:{contentType:'text/xml',json:true,memberNames:[],opaqueFieldCount:0}},
  // A page keeps the names of R13 before XML: none.
  {label:'xml as a page',answer:xml('<r a="1"><b/></r>','text/html;charset=EUC-KR'),shape:{contentType:'text/html',json:false,memberNames:[],opaqueFieldCount:0}},
 ];
 for(const c of cases){
  const run=await probe({roster:c.answer,calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!})]});
  expect({label:c.label,code:run.code,calls:run.lms.calls().length,lines:run.lines.length,rosterRows:run.run.rosterRows,rosterShape:run.run.rosterShape})
   .toEqual({label:c.label,code:'direct_scope_refused',calls:1,lines:1,rosterRows:null,rosterShape:{...c.shape,bytes:await bytesOf(c.answer)}});
  expect({label:c.label,canaries:canariesIn(JSON.stringify(run.lines))}).toEqual({label:c.label,canaries:[]});
 }
 expect(await bytesOf(cases[2]!.answer)).toBe(26);
 // Through the installed caller: the report's run line holds the names, and no value is in the report or the output.
 const s=await stage();
 current=directFixtureLms({allowed:allowedOf(committed),answers:defaultAnswers,roster:valued});
 const run=await runCaller(s,[call('getUserWorkBookList',{pri_no:ROSTER[0]!})]);
 expect({exitCode:run.exitCode,stderr:run.stderr,lines:run.report.length}).toEqual({exitCode:1,stderr:'direct_scope_refused\n',lines:1});
 expect(run.report[0]).toMatchObject({run:true,generation:'g1',code:'direct_scope_refused',rosterRows:null,
  rosterShape:{contentType:'text/xml',json:false,memberNames:['response','result','code','student_list'],opaqueFieldCount:1,bytes:await bytesOf(valued)}});
 expect(canariesIn(run.stdout+run.stderr+readFileSync(join(run.reportDir,run.reports[0]!),'utf8'))).toEqual([]);
},120000);
test('direct_reads_college_key_params_are_filled_from_the_verified_login',async()=>{
 // The caller readings (specs/academy-mcp/direct-reads.md, Interface "Allowlist", Example): the names whose caller value
 // is CommDefine.getUserSchoolKey, out of params.
 const college:Record<string,string[]>={
  '/servlet/controller.coursemanage.CourseDManageServlet GetTodayClassStudentList':['clg_no'],
  '/servlet/controller.coursemanage.CourseDManageServlet GetStudentClassStatusList':['clg_no'],
  '/servlet/controller.first.RegAppCommandServlet getStudentList':['clg_no'],
  '/servlet/controller.first.RegAppCommandServlet getStudentExamResult':['clg_no'],
  '/servlet/controller.first.RegAppCommandServlet actTestingSearchList':['clg_no'],
  '/servlet/controller.first.RegAppCommandServlet actTestingResultDetail':[],
  '/servlet/controller.first.RegAppCommandServlet appTestingList':[],
  '/servlet/controller.coursemanage.CourseDManageServlet GetMyPreStudyList':['school_key'],
  '/servlet/controller.coursemanage.CourseDManageServlet GetCtPreStudyListInfo':[],
  '/servlet/controller.coursemanage.CourseDManageServlet GetUnPreStudyListInfo':[],
  '/servlet/controller.coursemanage.CourseDManageServlet GetPreStudyInfo':[],
  '/servlet/controller.first.RegAppCommandServlet getUserWorkBookList':['clg_no'],
  '/servlet/controller.coursemanage.CourseDManageServlet GetMyCourseList':['clg_no'],
  '/servlet/controller.coursemanage.CourseDManageServlet GetMyCourseUnitList':['clg_no'],
  '/servlet/controller.first.RegAppCommandServlet actTestTypeList':[],
  '/servlet/controller.first.RegAppCommandServlet actExamofScoreList':[],
  '/servlet/controller.first.RegAppCommandServlet getCourseLastInfo':[],
  '/servlet/controller.coursemanage.CourseDManageServlet GetReservedStudentList':[],
  '/servlet/controller.coursemanage.CourseDManageServlet getGradeInfo':[],
  '/servlet/controller.common.TestpageSelectExServlet getWrongAnswerNoteResult':[],
  '/servlet/controller.common.TestpageSelectExServlet getTestExamList':[],
  '/servlet/controller.common.TestpageSelectExServlet getTestOption':[],
  '/servlet/controller.coursemanage.TextBookManageServlet getCourseBookReport':[],
  '/servlet/controller.common.ObjectSelectServlet getStudentList':[],
  '/servlet/controller.first.RegAppCommandServlet appTestingAnswerInfo':[],
 };
 expect(Object.fromEntries(entries.map(e=>[e.servlet+' '+e.name,e.collegeKeyParams]))).toEqual(college);
 for(const e of entries)expect({name:e.name,inParams:e.params.filter(n=>['clg_no','school_key'].includes(n))}).toEqual({name:e.name,inParams:[]});
 // Each is filled with the college key of the verified login, on every call of its entry.
 for(const e of entries.filter(x=>x.collegeKeyParams.length)){
  const params=e.studentKeyParams.length?{[e.studentKeyParams[0]!]:ROSTER[0]!}:{};
  const run=await probe({calls:[call(e.name,params)]});
  const sent=run.lms.calls().at(-1)!;
  expect({name:e.name,code:run.code,call:sent.call,keys:e.collegeKeyParams.map(n=>sent.params[n])})
   .toEqual({name:e.name,code:'ok',call:e.servlet+' '+e.name,keys:e.collegeKeyParams.map(()=>FIXTURE_PRINCIPAL.collegeKey)});
 }
 const noKey=await probe({calls:[call('GetPreStudyInfo',{prestudy_key:'5001'})]});
 expect(Object.keys(noKey.lms.calls().at(-1)!.params).sort()).toEqual(['prestudy_key','reqCmd']);
 // A call never carries one: it is not that entry, and the run sends nothing.
 for(const bad of [call('getUserWorkBookList',{pri_no:ROSTER[0]!,clg_no:FIXTURE_PRINCIPAL.collegeKey}),call('GetMyPreStudyList',{user_key:ROSTER[0]!,school_key:'88001'}),
  call('getStudentList',{search_type:'0',clg_no:'88001'})]){
  const run=await probe({calls:[bad]});
  expect({code:run.code,requests:run.run.requests,lms:run.lms.requests.length,opened:run.opened}).toEqual({code:'direct_call_not_allowlisted',requests:0,lms:0,opened:0});
 }
 // The allowlist refuses a collegeKeyParams member that is missing, not a list of names, or shares a name with params,
 // teacherKeyParams, request_servlet or the name parameter.
 const missing=appEntry();delete (missing as any).collegeKeyParams;
 for(const bad of [missing,appEntry({collegeKeyParams:['pri_no']}),appEntry({teacherKeyParams:['clg_no']}),appEntry({collegeKeyParams:['request_servlet']}),
  appEntry({collegeKeyParams:['reqCmd']}),appEntry({collegeKeyParams:['clg_no','clg_no']}),appEntry({collegeKeyParams:'clg_no' as any}),appEntry({collegeKeyParams:['clg no']})]){
  expect(refusalOf(()=>parseAllowlist(withEntries([bad])))).toBe('direct_allowlist_invalid');
 }
 expect(refusalOf(()=>parseAllowlist(withEntries([appEntry({collegeKeyParams:[]})])))).toBeNull();
 // The value is the login's: the login refuses a page of another college (AcademyHttpClient's g_clg_no check) before
 // the roster read, and the key the login answers is the one sent.
 const otherCollege='<a>[로그아웃]</a><form name="userForm"><input name="pri_no" value="99001"></form><form name="form1"><input name="g_pri_no" value="99001"><input name="g_clg_no" value="88002"><input name="g_mem_type" value="teacher"></form>';
 const conflict=await probe({calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!})],studyCourse:()=>new Response(otherCollege,{headers:{'content-type':'text/html'}})});
 expect({code:conflict.code,calls:conflict.lms.calls().length,lines:conflict.lines.length}).toEqual({code:'authentication_required',calls:0,lines:1});
 const answered=await probe({calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!})],loginAnswer:answer=>({...(answer as object),collegeKey:'88003'})});
 expect({code:answered.code,keys:answered.lms.calls().map(r=>r.params.clg_no)}).toEqual({code:'ok',keys:['88003','88003']});
 // A login answer with no verified college key refuses before any call, and its value is not reported.
 for(const answer of [{state:'authenticated'},{state:'authenticated',collegeKey:'0'},{state:'authenticated',collegeKey:CANARY.param},
  {state:'authenticated',collegeKey:88001},{state:'pending',collegeKey:'88001'},null,'88001']){
  const run=await probe({calls:[call('getUserWorkBookList',{pri_no:ROSTER[0]!})],loginAnswer:()=>answer});
  expect({answer,code:run.code,calls:run.lms.calls().length,lines:run.lines.length,canaries:canariesIn(JSON.stringify(run.lines))})
   .toEqual({answer,code:'authentication_required',calls:0,lines:1,canaries:[]});
 }
 expect(collegeKeyOfLogin({state:'authenticated',principalKey:'99001',collegeKey:'88001',transport:'direct_http_api'})).toBe('88001');
 // The endpoint's own login (src/direct-probe-server.ts): the owner backend's authenticateOwner() passes back the
 // client's answer, so the college key is the one its login verified.
 expect(readFileSync(join(MODULE,'src/direct-probe-server.ts'),'utf8')).toContain('return ownerProbeLogin(native);');
 for(const page of [undefined,otherCollege]){
  const lms=directFixtureLms({allowed:allowedOf(committed),studyCourse:page?()=>new Response(page,{headers:{'content-type':'text/html'}}):undefined});
  const client=new AcademyHttpClient(FIXTURE_PRINCIPAL,(url,init)=>lms.handler(new Request(url,init)));
  const backend=new NativeDailyRecordBackend(client as never,{teacherId:FIXTURE_PRINCIPAL.teacherKey,teacherLabel:FIXTURE_PRINCIPAL.teacherLabel,students:[],sourceBundleSha256:''},
   ()=>({username:CANARY.user,password:CANARY.password}));
  const login=ownerProbeLogin({backend,close:()=>client.close()});
  const outcome=await login.login().then(()=>'ok',()=>'refused');
  expect({page:page?'other college':'own college',outcome,teacherKey:login.teacherKey(),collegeKey:login.collegeKey()})
   .toEqual(page?{page:'other college',outcome:'refused',teacherKey:FIXTURE_PRINCIPAL.teacherKey,collegeKey:''}
    :{page:'own college',outcome:'ok',teacherKey:FIXTURE_PRINCIPAL.teacherKey,collegeKey:FIXTURE_PRINCIPAL.collegeKey});
  login.close();
 }
});

// R15
test('direct_reads_r15_the_window_refuses_before_each_launch',async()=>{
 const s=await stage();
 current=directFixtureLms({allowed:allowedOf(committed),answers:defaultAnswers});
 // Friday 2040-01-06 14:00 in Seoul.
 const run=await runCaller(s,[call('getUserWorkBookList',{pri_no:ROSTER[0]!})],{clock:INSIDE});
 expect({exitCode:run.exitCode,stderr:run.stderr,launched:run.launched,reports:run.reports,lms:current.requests.length}).toEqual({exitCode:1,stderr:'lesson_window\n',launched:false,reports:[],lms:0});
 // Each launch checks it: the next run, outside the window, launches.
 const next=await runCaller(s,[call('getUserWorkBookList',{pri_no:ROSTER[0]!})]);
 expect({exitCode:next.exitCode,launched:next.launched}).toEqual({exitCode:0,launched:true});
 expect(readFileSync(join(MODULE,'scripts/direct-probe.ts'),'utf8')).toContain('const roots=[realEduLessons,');
},60000);
test('direct_reads_r15_an_open_day_file_refuses_and_a_closed_one_outside_the_hours_does_not',async()=>{
 const s=await stage();
 const tree=join(s.root,'edu-lessons'),day=join(tree,'days','20400107');mkdirSync(day,{recursive:true});
 const env={ACADEMY_DIRECT_PROBE_EXTRA_EDU_LESSONS:tree};
 current=directFixtureLms({allowed:allowedOf(committed),answers:defaultAnswers});
 for(const status of ['PLANNED','ACTIVE']){
  writeFileSync(join(day,'STATE.md'),`---\nstatus: ${status}\n---\n`);
  const run=await runCaller(s,[call('getUserWorkBookList',{pri_no:ROSTER[0]!})],{env});
  expect({status,exitCode:run.exitCode,stderr:run.stderr,launched:run.launched}).toEqual({status,exitCode:1,stderr:'lesson_window\n',launched:false});
 }
 expect(current.requests).toEqual([]);
 writeFileSync(join(day,'STATE.md'),'---\nstatus: CLOSED\n---\n');
 const closed=await runCaller(s,[call('getUserWorkBookList',{pri_no:ROSTER[0]!})],{env});
 expect({exitCode:closed.exitCode,stderr:closed.stderr,launched:closed.launched,code:closed.report.at(-1)?.code}).toEqual({exitCode:0,stderr:'',launched:true,code:'ok'});
 // A closed day file inside the weekday hours still refuses (Friday 2040-01-06, its own day file closed).
 const friday=join(tree,'days','20400106');mkdirSync(friday);writeFileSync(join(friday,'STATE.md'),'---\nstatus: CLOSED\n---\n');
 const hours=await runCaller(s,[call('getUserWorkBookList',{pri_no:ROSTER[0]!})],{env,clock:INSIDE});
 expect({exitCode:hours.exitCode,stderr:hours.stderr}).toEqual({exitCode:1,stderr:'lesson_window\n'});
},60000);

// DR-R1..DR-R6 (rebuild-direct-transport verification hooks)
test('direct_reads_dr1_direct_servlets_bypass_mobile_redirect',async()=>{
 const seen:{url:string;method:string;contentType:string|null;body:string|null}[]=[];
 const client=new AcademyHttpClient(FIXTURE_PRINCIPAL,async(url,init)=>{
  seen.push({url,method:(init.method??'GET').toUpperCase(),contentType:new Headers(init.headers).get('content-type'),body:typeof init.body==='string'?init.body:null});
  return xJson({result:'OK',data:{course_list:[]}});
 });
 client.hydrateSession({jsessionId:CANARY.cookie,path:'/'},FIXTURE_PRINCIPAL);
 const out=await client.callDirectServlet({
  servletPath:'/servlet/controller.coursemanage.CourseDManageServlet',
  nameParam:'reqCmd',
  name:'GetMyCourseList',
  params:{student_pri_no:ROSTER[0]!,clg_no:FIXTURE_PRINCIPAL.collegeKey},
 });
 expect(out).toEqual({result:'OK',data:{course_list:[]}});
 expect(seen).toHaveLength(1);
 expect(seen[0]!.url).toBe('https://dc.gang-a.kr/servlet/controller.coursemanage.CourseDManageServlet');
 expect(seen[0]!.method).toBe('POST');
 expect(seen[0]!.contentType).toBe('application/x-www-form-urlencoded; charset=UTF-8');
 expect(new URLSearchParams(seen[0]!.body!).get('request_servlet')).toBeNull();
 // Direct calls refuse MobileRedirectServlet and any mutating/unknown operation before sending any request.
 await expect(client.callDirectServlet({servletPath:MOBILE_REDIRECT_PATH,nameParam:'reqCmd',name:'GetMyCourseList'})).rejects.toThrow('direct_mobile_redirect_forbidden');
 await expect(client.callDirectServlet({servletPath:'/servlet/controller.first.RegAppCommandServlet',nameParam:'reqCmd',name:'appTestingUserAnswerResult'})).rejects.toThrow('write_forbidden_direct_read');
 expect(seen).toHaveLength(1);
 client.close();
});

test('direct_reads_dr2_accepts_text_x_json_and_enveloped_json',async()=>{
 const client=new AcademyHttpClient(FIXTURE_PRINCIPAL,async(url,init)=>{
  const body=typeof init?.body==='string'?init.body:'';
  if(url.includes('TextBookManageServlet')){
   return new Response('<body>SERVER_RET = OK<BR>{"block1":[{"1":"Book Title","4":"Student"}],"bunit_list":[]}<END_DATA></body>',{headers:{'content-type':'text/html; charset=UTF-8'}});
  }
  if(body.includes('getStudentExamResult')){
   return new Response('{"result":"OK","exam_result_list":[]}',{headers:{'content-type':'application/json; charset=UTF-8'}});
  }
  return xJson({result:'OK',student_list:[{user_key:ROSTER[0],user_name:'Student'}]});
 });
 client.hydrateSession({jsessionId:CANARY.cookie,path:'/'},FIXTURE_PRINCIPAL);
 const a=await client.callDirectServlet({servletPath:'/servlet/controller.first.RegAppCommandServlet',nameParam:'reqCmd',name:'getStudentList',params:{search_type:'0'}});
 const b=await client.callDirectServlet({servletPath:'/servlet/controller.first.RegAppCommandServlet',nameParam:'reqCmd',name:'getStudentExamResult',params:{student_pri_no:ROSTER[0]!}});
 const c=await client.callDirectServlet({servletPath:'/servlet/controller.coursemanage.TextBookManageServlet',nameParam:'reqCmd',name:'getCourseBookReport',expectedFormat:'enveloped_json',params:{course_key:'1',book_no:'2',student_pri_no:ROSTER[0]!}});
 expect(a).toMatchObject({result:'OK',student_list:[{user_key:ROSTER[0]}]});
 expect(b).toEqual({result:'OK',exam_result_list:[]});
 expect(c).toMatchObject({block1:[{'1':'Book Title'}]});
 client.close();
});

test('direct_reads_dr3_act_testing_search_list_uses_teacher_key',async()=>{
 const e=entry('actTestingSearchList');
 expect(e.servlet).toBe('/servlet/controller.first.RegAppCommandServlet');
 expect(e.via).toBeNull();
 expect(e.teacherKeyParams).toEqual(['pri_no']);
 expect(e.collegeKeyParams).toEqual(['clg_no']);
 expect(e.studentKeyParams).toEqual([]);
 const run=await probe({calls:[call('actTestingSearchList',{ass_no:'1000',test_type:'0',grade_no:'0',start_date:'2040-01-01',end_date:'2040-01-07',test_name:''})]});
 expect(run.code).toBe('ok');
 expect(run.lms.calls().at(-1)!.params).toMatchObject({reqCmd:'actTestingSearchList',pri_no:FIXTURE_PRINCIPAL.teacherKey,clg_no:FIXTURE_PRINCIPAL.collegeKey});
});

test('direct_reads_dr4_confirmed_entries_loaded',()=>{
 expect(committed.schemaVersion).toBe('academy.direct-reads-allowlist/2');
 expect(entries.length).toBe(25);
 for(const name of ['actTestTypeList','actExamofScoreList','getCourseLastInfo','GetReservedStudentList','getGradeInfo',
  'getWrongAnswerNoteResult','getTestExamList','getTestOption','getCourseBookReport','appTestingAnswerInfo']){
  const e=entries.find(x=>x.name===name);
  expect(e).toBeDefined();
  expect(e!.confirmed).not.toBeNull();
  expect(e!.confirmed!.httpStatus).toBe(200);
 }
 expect(entries.filter(x=>x.name==='getStudentList').map(x=>x.servlet).sort()).toEqual([
  '/servlet/controller.common.ObjectSelectServlet',
  '/servlet/controller.first.RegAppCommandServlet',
 ]);
});

test('direct_reads_dr5_warm_session_skips_login',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'owner-session-warm-'));roots.push(dir);
 const sessionDir=join(dir,'session');mkdirSync(sessionDir,{mode:0o700});
 const cache=new OwnerSessionCache({sessionPath:join(sessionDir,'lms-session.json'),now:()=>Date.parse('2040-01-07T01:00:00.000Z')});
 let logins=0,reads=0;
 const lms=directFixtureLms({allowed:allowedOf(committed),onRequest:r=>{if(r.path==='/servlet/controller.login.LoginServlet')logins++;if(r.role==='call')reads++;}});
 // 1) Cold read authenticates once and populates 0600 lms-session.json.
 const first=await executeWithOwnerSession({
  mode:'read',principal:FIXTURE_PRINCIPAL,credential:()=>({username:CANARY.user,password:CANARY.password}),
  transport:(url,init)=>lms.handler(new Request(url,init)),sessionCache:cache,
  run:client=>client.callDirectServlet({servletPath:'/servlet/controller.coursemanage.CourseDManageServlet',nameParam:'reqCmd',name:'GetMyCourseList',params:{student_pri_no:ROSTER[0]!}}),
 });
 expect(first).toEqual({result:'OK'});
 expect({logins,reads}).toEqual({logins:1,reads:1});
 expect(statSync(cache.sessionPath).mode&0o777).toBe(0o600);
 const rawFile=readFileSync(cache.sessionPath,'utf8');
 expect(rawFile).not.toContain(CANARY.user);
 expect(rawFile).not.toContain(CANARY.password);
 // 2) Warm read within 20 min hydrates session and skips login completely.
 const warmCache=new OwnerSessionCache({sessionPath:join(sessionDir,'lms-session.json'),now:()=>Date.parse('2040-01-07T01:10:00.000Z')});
 const second=await executeWithOwnerSession({
  mode:'review',principal:FIXTURE_PRINCIPAL,credential:()=>({username:CANARY.user,password:CANARY.password}),
  transport:(url,init)=>lms.handler(new Request(url,init)),sessionCache:warmCache,
  run:async client=>{
   expect(client.authenticated).toBe(true);
   expect(client.loginAttempted).toBe(false);
   return client.callDirectServlet({servletPath:'/servlet/controller.coursemanage.CourseDManageServlet',nameParam:'reqCmd',name:'GetMyCourseList',params:{student_pri_no:ROSTER[0]!}});
  },
 });
 expect(second).toEqual({result:'OK'});
 expect({logins,reads}).toEqual({logins:1,reads:2});
 // 3) Expired (> 20 min) cache triggers fresh login.
 const expiredCache=new OwnerSessionCache({sessionPath:join(sessionDir,'lms-session.json'),now:()=>Date.parse('2040-01-07T01:35:00.000Z')});
 await executeWithOwnerSession({
  mode:'read',principal:FIXTURE_PRINCIPAL,credential:()=>({username:CANARY.user,password:CANARY.password}),
  transport:(url,init)=>lms.handler(new Request(url,init)),sessionCache:expiredCache,
  run:client=>client.callDirectServlet({servletPath:'/servlet/controller.coursemanage.CourseDManageServlet',nameParam:'reqCmd',name:'GetMyCourseList',params:{student_pri_no:ROSTER[0]!}}),
 });
 expect(logins).toBe(2);
});

test('direct_reads_dr5_stale_js_redirect_and_zero_byte_reauth_once',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'owner-session-stale-'));roots.push(dir);
 const sessionDir=join(dir,'session');mkdirSync(sessionDir,{mode:0o700});
 const cache=new OwnerSessionCache({sessionPath:join(sessionDir,'lms-session.json'),now:()=>Date.parse('2040-01-07T01:00:00.000Z')});
 // Case A: ObjectSelectServlet 162 B inline JS redirect (text/html on JSON route) triggers 1 re-auth and 1 retry.
 cache.write(FIXTURE_PRINCIPAL,'STALE-COOKIE-1');
 let logins=0,objectCalls=0;
 const jsRedirect162="<script>alert('세션이 만료되었습니다.');top.location.href='/c_login.jsp';</script>".padEnd(162,' ');
 const resA=await executeWithOwnerSession({
  mode:'read',principal:FIXTURE_PRINCIPAL,credential:()=>({username:CANARY.user,password:CANARY.password}),sessionCache:cache,
  transport:async(url)=>{
   const u=new URL(url);
   if(u.pathname==='/c_login.jsp')return new Response(LOGIN_PAGE,{headers:{'content-type':'text/html','set-cookie':'JSESSIONID=FRESH-1; Path=/'}});
   if(u.pathname==='/servlet/controller.login.LoginServlet'){logins++;return new Response(PRINCIPAL_PAGE,{headers:{'content-type':'text/html'}});}
   if(u.searchParams.get('reqCmd')==='StudyCourse')return new Response(PRINCIPAL_PAGE,{headers:{'content-type':'text/html'}});
   objectCalls++;
   if(objectCalls===1)return new Response(jsRedirect162,{status:200,headers:{'content-type':'text/html; charset=UTF-8'}});
   return xJson({result:'OK',student_list:[{pri_no:770011,student_name:'Invented'}]});
  },
  run:client=>client.callDirectServlet({servletPath:'/servlet/controller.common.ObjectSelectServlet',nameParam:'reqCmd',name:'getStudentList',params:{studentName:'Invented'},cookieRequired:true}),
 });
 expect(resA).toMatchObject({result:'OK'});
 expect({logins,objectCalls}).toEqual({logins:1,objectCalls:2});
 expect(cache.read(FIXTURE_PRINCIPAL)?.jsessionId).toBe('FRESH-1');

 // Case B: 0 B HTML on cookie-required getTextBookProgress triggers 1 re-auth and 1 retry.
 cache.write(FIXTURE_PRINCIPAL,'STALE-COOKIE-2');
 logins=0;let progressCalls=0;
 const resB=await executeWithOwnerSession({
  mode:'read',principal:FIXTURE_PRINCIPAL,credential:()=>({username:CANARY.user,password:CANARY.password}),sessionCache:cache,
  transport:async(url)=>{
   const u=new URL(url);
   if(u.pathname==='/c_login.jsp')return new Response(LOGIN_PAGE,{headers:{'content-type':'text/html','set-cookie':'JSESSIONID=FRESH-2; Path=/'}});
   if(u.pathname==='/servlet/controller.login.LoginServlet'){logins++;return new Response(PRINCIPAL_PAGE,{headers:{'content-type':'text/html'}});}
   if(u.searchParams.get('reqCmd')==='StudyCourse')return new Response(PRINCIPAL_PAGE,{headers:{'content-type':'text/html'}});
   progressCalls++;
   if(progressCalls===1)return new Response('',{status:200,headers:{'content-type':'text/html; charset=UTF-8'}});
   return new Response('<table></table>',{status:200,headers:{'content-type':'text/html; charset=UTF-8'}});
  },
  run:client=>client.callDirectServlet({servletPath:'/servlet/controller.coursemanage.TextBookManageServlet',nameParam:'reqCmd',name:'getTextBookProgress',expectedFormat:'html',cookieRequired:true,params:{student_name:'Invented'}}),
 });
 expect(resB).toBe('<table></table>');
 expect({logins,progressCalls}).toEqual({logins:1,progressCalls:2});

 // Case C: Persistent stale response after fresh login fails closed with authentication_required and unlinks cache (<= 1 login).
 cache.write(FIXTURE_PRINCIPAL,'STALE-COOKIE-3');
 logins=0;let persistentCalls=0;
 await expect(executeWithOwnerSession({
  mode:'read',principal:FIXTURE_PRINCIPAL,credential:()=>({username:CANARY.user,password:CANARY.password}),sessionCache:cache,
  transport:async(url)=>{
   const u=new URL(url);
   if(u.pathname==='/c_login.jsp')return new Response(LOGIN_PAGE,{headers:{'content-type':'text/html','set-cookie':'JSESSIONID=FRESH-3; Path=/'}});
   if(u.pathname==='/servlet/controller.login.LoginServlet'){logins++;return new Response(PRINCIPAL_PAGE,{headers:{'content-type':'text/html'}});}
   if(u.searchParams.get('reqCmd')==='StudyCourse')return new Response(PRINCIPAL_PAGE,{headers:{'content-type':'text/html'}});
   persistentCalls++;
   return new Response('',{status:401});
  },
  run:client=>client.callDirectServlet({servletPath:'/servlet/controller.coursemanage.CourseDManageServlet',nameParam:'reqCmd',name:'GetMyCourseList',params:{student_pri_no:ROSTER[0]!}}),
 })).rejects.toThrow('authentication_required');
 expect({logins,persistentCalls,cacheExists:existsSync(cache.sessionPath)}).toEqual({logins:1,persistentCalls:2,cacheExists:false});
});

test('direct_reads_dr5_writes_always_fresh_auth_never_retry',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'owner-session-write-'));roots.push(dir);
 const sessionDir=join(dir,'session');mkdirSync(sessionDir,{mode:0o700});
 const cache=new OwnerSessionCache({sessionPath:join(sessionDir,'lms-session.json'),now:()=>Date.parse('2040-01-07T01:00:00.000Z')});
 cache.write(FIXTURE_PRINCIPAL,'CACHED-SHOULD-NOT-BE-USED');
 let logins=0,writeCalls=0;const seenCookies:string[]=[];
 await expect(executeWithOwnerSession({
  mode:'write',principal:FIXTURE_PRINCIPAL,credential:()=>({username:CANARY.user,password:CANARY.password}),sessionCache:cache,
  transport:async(url,init)=>{
   const u=new URL(url);
   if(u.pathname==='/c_login.jsp')return new Response(LOGIN_PAGE,{headers:{'content-type':'text/html','set-cookie':'JSESSIONID=FRESH-WRITE-COOKIE; Path=/'}});
   if(u.pathname==='/servlet/controller.login.LoginServlet'){logins++;return new Response(PRINCIPAL_PAGE,{headers:{'content-type':'text/html'}});}
   if(u.searchParams.get('reqCmd')==='StudyCourse')return new Response(PRINCIPAL_PAGE,{headers:{'content-type':'text/html'}});
   writeCalls++;
   seenCookies.push(new Headers(init?.headers).get('cookie')??'');
   return new Response(LOGIN_PAGE,{status:200,headers:{'content-type':'text/html'}});
  },
  run:async client=>{
   expect(client.loginAttempted).toBe(true);
   return client.postTestpageSelectEx({p_process:'getStudyResultSingleTestingSingleUser',condition:'{}'});
  },
 })).rejects.toThrow('authentication_required');
 expect({logins,writeCalls,seenCookies}).toEqual({logins:1,writeCalls:1,seenCookies:['JSESSIONID=FRESH-WRITE-COOKIE']});
});

test('direct_reads_dr5_session_cache_o_nofollow_and_lstat',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'owner-session-sec-'));roots.push(dir);
 const sessionDir=join(dir,'session');mkdirSync(sessionDir,{mode:0o700});
 const path=join(sessionDir,'lms-session.json');
 const cache=new OwnerSessionCache({sessionPath:path,now:()=>Date.parse('2040-01-07T01:00:00.000Z')});
 // 1) Symlink at sessionPath is refused and unlinked via O_NOFOLLOW + lstat.
 const target=join(dir,'evil.json');writeFileSync(target,JSON.stringify({schemaVersion:'academy.owner-session/1'}));
 symlinkSync(target,path);
 expect(cache.read(FIXTURE_PRINCIPAL)).toBeNull();
 expect(existsSync(path)).toBe(false);
 expect(existsSync(target)).toBe(true);
 // 2) Mode 0644 is refused and unlinked.
 cache.write(FIXTURE_PRINCIPAL,'GOOD-COOKIE');
 chmodSync(path,0o644);
 expect(cache.read(FIXTURE_PRINCIPAL)).toBeNull();
 expect(existsSync(path)).toBe(false);
 // 3) Hardlink (nlink === 2) is refused and unlinked.
 cache.write(FIXTURE_PRINCIPAL,'GOOD-COOKIE-2');
 const hardlink=join(dir,'hardlink.json');
 linkSync(path,hardlink);
 expect(cache.read(FIXTURE_PRINCIPAL)).toBeNull();
 expect(existsSync(path)).toBe(false);
 // 4) Wrong principalHash is refused and unlinked.
 cache.write(FIXTURE_PRINCIPAL,'GOOD-COOKIE-3');
 expect(cache.read({teacherKey:'99999',collegeKey:FIXTURE_PRINCIPAL.collegeKey})).toBeNull();
 expect(existsSync(path)).toBe(false);
 // 5) Unqualified directory permissions (0755) refuse write and refuse read.
 chmodSync(sessionDir,0o755);
 expect(cache.read(FIXTURE_PRINCIPAL)).toBeNull();
 expect(()=>cache.write(FIXTURE_PRINCIPAL,'GOOD-COOKIE-4')).toThrow('owner_session_dir_unqualified');
});

test('direct_reads_dr6_teacher_reads_do_not_require_mobile_redirect_roster_gate',async()=>{
 const requests:string[]=[];
 const client=new AcademyHttpClient(FIXTURE_PRINCIPAL,async(url)=>{
  requests.push(new URL(url).pathname);
  return xJson({result:'OK',data:{teacher_list:[{teacher_pri_no:99002,teacher_name:'Prior'}],course_list:[{course_key:657,course_name:'Gauss'}]}});
 });
 client.hydrateSession({jsessionId:CANARY.cookie,path:'/'},FIXTURE_PRINCIPAL);
 const out=await client.callDirectServlet({
  servletPath:'/servlet/controller.coursemanage.CourseDManageServlet',
  nameParam:'reqCmd',
  name:'GetMyCourseList',
  params:{student_pri_no:ROSTER[0]!,clg_no:FIXTURE_PRINCIPAL.collegeKey},
 });
 expect(out).toMatchObject({result:'OK',data:{course_list:[{course_key:657}]}});
 expect(requests).toEqual(['/servlet/controller.coursemanage.CourseDManageServlet']);
 expect(requests).not.toContain(MOBILE_REDIRECT_PATH);
 expect(isStaleSessionResponse(new Response('',{status:200,headers:{'content-type':'text/html'}}),'',{expectedFormat:'html',cookieRequired:true})).toBe(true);
 expect(isStaleSessionResponse(new Response('',{status:200,headers:{'content-type':'text/html'}}),"<html><body onload='javascript:document.errform.submit()'><form name=errform action='/error/error.jsp' method=post></body></html>",{expectedFormat:'html',cookieRequired:true})).toBe(true);
 // HTTP 500 HttpSession.getAttribute null is treated as stale ONLY when allowHttp500Stale is true (never by default on writes).
 expect(isStaleSessionResponse(new Response('',{status:500,headers:{'content-type':'text/html'}}),'java.lang.NullPointerException: Cannot invoke "Object.toString()" because the return value of "javax.servlet.http.HttpSession.getAttribute(String)" is null',{expectedFormat:'html',cookieRequired:true})).toBe(false);
 expect(isStaleSessionResponse(new Response('',{status:500,headers:{'content-type':'text/html'}}),'java.lang.NullPointerException: Cannot invoke "Object.toString()" because the return value of "javax.servlet.http.HttpSession.getAttribute(String)" is null',{expectedFormat:'html',cookieRequired:true,allowHttp500Stale:true})).toBe(true);
 expect(new StaleSessionError('custom_reason').message).toBe('authentication_required');
 client.close();
});

test('direct_reads_stale_session_detects_tomcat_500_session_npe_only_in_read_mode_and_zero_byte_wire_page',async()=>{
 const npeHtml='<html><title>에러 발생 안내</title><body>java.lang.NullPointerException: Cannot invoke "Object.toString()" because the return value of "javax.servlet.http.HttpSession.getAttribute(String)" is null</body></html>';
 // Read mode + read route: HTTP 500 HttpSession.getAttribute null -> StaleSessionError.
 const client1=new AcademyHttpClient(FIXTURE_PRINCIPAL,async()=>new Response(npeHtml,{status:500,headers:{'content-type':'text/html;charset=utf-8'}}));
 client1.hydrateSession({jsessionId:CANARY.cookie,path:'/'},FIXTURE_PRINCIPAL);
 await expect(runInRequestMode('read',()=>client1.readClinicWirePage('/servlet/controller.tutor.fa.TestPageListGrpServlet?p_process=Main'))).rejects.toBeInstanceOf(StaleSessionError);
 expect(client1.authenticated).toBe(false);

 // Write mode (or write route): HTTP 500 HttpSession.getAttribute null MUST stay AcademyHttpFailure(500) with sessionAttributeNull=true (never StaleSessionError!).
 const clientWriteMode=new AcademyHttpClient(FIXTURE_PRINCIPAL,async()=>new Response(npeHtml,{status:500,headers:{'content-type':'text/html;charset=utf-8'}}));
 clientWriteMode.hydrateSession({jsessionId:CANARY.cookie,path:'/'},FIXTURE_PRINCIPAL);
 const writeModeErr=await runInRequestMode('write',()=>clientWriteMode.readClinicWirePage('/servlet/controller.tutor.fa.TestPageListGrpServlet?p_process=Main')).catch(e=>e);
 expect(writeModeErr).toBeInstanceOf(AcademyHttpFailure);
 expect(writeModeErr).not.toBeInstanceOf(StaleSessionError);
 expect({httpStatus:writeModeErr.httpStatus,sessionAttributeNull:writeModeErr.sessionAttributeNull}).toEqual({httpStatus:500,sessionAttributeNull:true});

 const clientWriteRoute=new AcademyHttpClient(FIXTURE_PRINCIPAL,async()=>new Response(npeHtml,{status:500,headers:{'content-type':'text/html;charset=utf-8'}}));
 clientWriteRoute.hydrateSession({jsessionId:CANARY.cookie,path:'/'},FIXTURE_PRINCIPAL);
 const writeRouteErr=await runInRequestMode('write',()=>clientWriteRoute.postTestpageSelectEx({
   p_process:'getStudyResultSingleTestingSingleUser',
   condition:JSON.stringify({testing_no:1,pri_no:1,student_name:'',score:{create:0},incorrect:{create:1},similar:{create:0},advance:{create:0},report:{create:0}}),
 })).catch(e=>e);
 expect(writeRouteErr).toBeInstanceOf(AcademyHttpFailure);
 expect({httpStatus:writeRouteErr.httpStatus,sessionAttributeNull:writeRouteErr.sessionAttributeNull}).toEqual({httpStatus:500,sessionAttributeNull:true});

 // Default mode (not 'read'): also stays AcademyHttpFailure(500).
 const clientDefaultMode=new AcademyHttpClient(FIXTURE_PRINCIPAL,async()=>new Response(npeHtml,{status:500,headers:{'content-type':'text/html;charset=utf-8'}}));
 clientDefaultMode.hydrateSession({jsessionId:CANARY.cookie,path:'/'},FIXTURE_PRINCIPAL);
 const defaultModeErr=await clientDefaultMode.readClinicWirePage('/servlet/controller.tutor.fa.TestPageListGrpServlet?p_process=Main').catch(e=>e);
 expect(defaultModeErr).toBeInstanceOf(AcademyHttpFailure);
 expect(defaultModeErr.sessionAttributeNull).toBe(true);

 const client2=new AcademyHttpClient(FIXTURE_PRINCIPAL,async()=>new Response('',{status:200,headers:{'content-type':'text/html;charset=utf-8'}}));
 client2.hydrateSession({jsessionId:CANARY.cookie,path:'/'},FIXTURE_PRINCIPAL);
 await expect(client2.readClinicWirePage('/servlet/controller.coursemanage.TextBookManageServlet?reqCmd=getTextBookMain')).rejects.toBeInstanceOf(StaleSessionError);
 expect(client2.authenticated).toBe(false);

 const client3=new AcademyHttpClient(FIXTURE_PRINCIPAL,async()=>new Response("<html><body onload='javascript:document.errform.submit()'><form name=errform action='/error/error.jsp' method=post></body></html>",{status:200,headers:{'content-type':'text/html;charset=utf-8'}}));
 client3.hydrateSession({jsessionId:CANARY.cookie,path:'/'},FIXTURE_PRINCIPAL);
 await expect(client3.fetchReadPage({path:'/servlet/controller.cct.tutor.DayRecordServlet',method:'POST',body:'p_process=Main&std_ymd=20400116'})).rejects.toBeInstanceOf(StaleSessionError);
 expect(client3.authenticated).toBe(false);

 // A genuine HTTP 500 without HttpSession.getAttribute still throws AcademyHttpFailure ('source_http_failed') with sessionAttributeNull=false.
 const client4=new AcademyHttpClient(FIXTURE_PRINCIPAL,async()=>new Response('<html>500 database timeout</html>',{status:500,headers:{'content-type':'text/html'}}));
 client4.hydrateSession({jsessionId:CANARY.cookie,path:'/'},FIXTURE_PRINCIPAL);
 const err4=await runInRequestMode('read',()=>client4.readClinicWirePage('/servlet/controller.tutor.fa.TestPageListGrpServlet?p_process=Main')).catch(e=>e);
 expect(err4).toBeInstanceOf(AcademyHttpFailure);
 expect({message:err4.message,httpStatus:err4.httpStatus,sessionAttributeNull:err4.sessionAttributeNull}).toEqual({message:'source_http_failed',httpStatus:500,sessionAttributeNull:false});
});

test('direct_reads_dr5_sessionless_endpoint_does_not_touch_owner_session_cache',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'owner-session-touch-'));roots.push(dir);
 const sessionDir=join(dir,'session');mkdirSync(sessionDir,{mode:0o700});
 const path=join(sessionDir,'lms-session.json');
 let clock=Date.parse('2040-01-07T01:00:00.000Z');
 const cache=new OwnerSessionCache({sessionPath:path,now:()=>clock});
 cache.write(FIXTURE_PRINCIPAL,'CACHED-COOKIE');
 const initialLastUsed=cache.read(FIXTURE_PRINCIPAL)!.lastUsedAt;
 clock+=5*60*1000;
 // Sessionless endpoint (TestpageSelectExServlet) succeeding must NOT extend lms-session.json TTL.
 await executeWithOwnerSession({
  mode:'read',
  principal:FIXTURE_PRINCIPAL,
  credential:()=>({username:'invented',password:'invented'}),
  sessionCache:cache,
  transport:async()=>new Response(JSON.stringify({result:'ok',noteResultList:[]}),{status:200,headers:{'content-type':'application/json'}}),
  run:async client=>client.postTestpageSelectEx({p_process:'getWrongAnswerNoteResult',answerNoteResult:'{}'}),
 });
 expect(cache.read(FIXTURE_PRINCIPAL)!.lastUsedAt).toBe(initialLastUsed);
 // A session-checking read endpoint (CourseDManageServlet) succeeding DOES touch lms-session.json TTL.
 await executeWithOwnerSession({
  mode:'read',
  principal:FIXTURE_PRINCIPAL,
  credential:()=>({username:'invented',password:'invented'}),
  sessionCache:cache,
  transport:async()=>xJson({result:'OK',data:{course_list:[]}}),
  run:async client=>client.callDirectServlet({servletPath:'/servlet/controller.coursemanage.CourseDManageServlet',nameParam:'reqCmd',name:'GetMyCourseList',params:{student_pri_no:ROSTER[0]!,clg_no:FIXTURE_PRINCIPAL.collegeKey}}),
 });
 expect(cache.read(FIXTURE_PRINCIPAL)!.lastUsedAt).toBe(new Date(clock).toISOString());
});
