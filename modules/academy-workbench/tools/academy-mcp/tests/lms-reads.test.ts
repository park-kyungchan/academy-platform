import {describe,expect,spyOn,test} from 'bun:test';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {lmsRequestRole,writeForbiddenTransport} from './network-deny.ts';
import {AcademyHttpClient,sourceDomParser} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {lmsReadServletRoutes} from '../../../../../apps/academy/dc-gang-a/src/lms/lmsRouteRegistry.ts';
import {parsePrestudySearchForm} from '../../../../../apps/academy/dc-gang-a/src/lms/prestudyRead.ts';
import {decodeJsSingleQuotedString,lmsScheduleRequest,lmsScheduleRequestPath} from '../../../../../apps/academy/dc-gang-a/src/lms/lmsScheduleRead.ts';
import {DailyRecordService} from '../src/dailyrecord.ts';
import {NativeDailyRecordBackend} from '../src/native-dailyrecord-backend.ts';
import {LmsScheduleService,lmsScheduleGetSchema} from '../src/lms-schedule-tools.ts';
import {surfaceOrder} from '../src/consolidated-tools.ts';
import {attendanceGet,cismGet,htmlReadFailure,HTML_READ_ROUTES,isHtmlReadRoute,prestudyGet,textbookCatalogGet,type DirectReadCall,type HtmlPageRequest,type HtmlReadPort,type HtmlReadPrincipal} from '../src/html-read-tools.ts';
import {dailyRecordEntityGet} from '../src/dailyrecord-entity-read.ts';
import {lookupTextbookToc} from '../src/textbook-toc.ts';
import {cismMonthDates,cismWeek} from '../../../../../apps/academy/dc-gang-a/src/lms/cismWeeklyProtocol.ts';
import {attendanceWindows,RETIRED_LMS_HTML_ROUTES} from '../../../../../apps/academy/dc-gang-a/src/lms/lmsScheduleRead.ts';
import {parseDayRecordHistoryPage} from '../../../../../apps/academy/dc-gang-a/src/lms/dayRecordReadProtocol.ts';
import {createHash} from 'node:crypto';

// specs/academy-mcp/lms-reads.md R1-R9: academy_lms_schedule_get and academy_prestudy_get. Invented keys,
// names and synthetic pages only; 0 live LMS calls. The LMS is a recorded fixture transport that answers
// write_forbidden to every request whose route is classed write or is not in the table "Routes".
const TEACHER='99001',COLLEGE='88001',STUDENT='Invented Student',KEY='77001',WIRE_STUDENT='Invented Wire Student';
const admission={teacherId:TEACHER,teacherLabel:'Invented Teacher',students:[{studentId:KEY,displayName:STUDENT}],sourceBundleSha256:'b'.repeat(64)};
const credential=()=>({username:'fictional',password:'fictional'});
const SESSION='invented-session-token-4471';
const VIDEO_URL='https://cdn.example.invalid/prestudy/1_77001_1_prestudy.mp4';
const ATT='/servlet/controller.cct.tutor.AttendanceServlet',CM='/servlet/controller.coursemanage.CourseManageServlet';
const REPORT_JSP='/app-ui/solution_common/prestudy/prestudy_ai_report.jsp';

const loginPage='<form id="loginForm" name="loginForm" method="post"><input name="p_process"><input name="p_prino"><input name="p_groupno"><input name="userpwd" type="password"><input name="userid"><input name="cf_pc"><input name="cf_user"><input name="autoLoginCheck"><input name="autoLoginKey"></form><script>document.loginForm.action = "/servlet/controller.login.LoginServlet"; document.loginForm.p_process.value = "c_login";</script>';
const principal=`<a href="/logout">Invented Teacher- [로그아웃]</a><form name="userForm"><input name="pri_no" value="${TEACHER}"></form><form name="form1"><input name="g_pri_no" value="${TEACHER}"><input name="g_clg_no" value="${COLLEGE}"><input name="g_mem_type" value="teacher"></form>`;

// ---- synthetic pages -------------------------------------------------------------------------
const options=(items:[string,string][],selected?:string)=>'<option value="">전체</option>'+items.map(([k,l])=>`<option value="${k}"${k===selected?' selected':''}>${l}</option>`).join('');
const userForm=(teacher=TEACHER)=>`<form name="userForm"><input type="hidden" name="pri_no" value="${teacher}"></form>`;
const ATTENDANCE_HEADERS=['수업일','과정명','수업형태','출결사항','메모'];
const attendanceRows=[
  ['2040-01-14(일)','Invented Course A','정규','출석','Invented memo one'],
  ['2040-01-15(월)','Invented Course A','정규','지각','Invented memo two'],
  ['2040-01-16(화)','Invented Course B','보강','결석','Invented memo three'],
];
function attendancePage(o:{teacher?:string;ym?:string|null;sdate?:string|null;rows?:string[][];headers?:string[];table?:boolean;form?:boolean;tutorField?:boolean;pad?:string}={}){
  const teacher=o.teacher??TEACHER,ym=o.ym===undefined?'204001':o.ym,sdate=o.sdate===undefined?'2040-01':o.sdate;
  const rows=(o.rows??attendanceRows).map(r=>'<tr>'+r.map(c=>`<td>${c}</td>`).join('')+'</tr>').join('');
  return `<html><body>${userForm(teacher)}`+(o.form===false?'':`<form id="form1" name="form1" method="get"><input type="hidden" name="p_process" value="Main">`
    +(o.tutorField===false?'':`<input type="hidden" name="tutor_pri_no" value="${teacher}">`)
    +(ym===null?'':`<input type="hidden" name="ym" value="${ym}">`)+(sdate===null?'':`<input type="hidden" name="sdate" value="${sdate}">`)
    +`<select name="grp_seq">${options([['301','Invented Group A'],['302','Invented Group B']],'301')}</select>`
    +`<select name="stu_obj">${options([[KEY,STUDENT],['77002','Invented Other Student']])}</select></form>`)
    +(o.table===false?'':`<table class="content-table thin"><thead><tr>${(o.headers??ATTENDANCE_HEADERS).map(h=>`<th>${h}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>`)
    +(o.pad??'')+'</body></html>';
}
type ListSpec={command:'StudySchedule'|'CourseStudyManager';selects:string[]};
const LISTS:Record<string,ListSpec>={
  study_schedule:{command:'StudySchedule',selects:['grade_no','cls_no','student_no','course']},
  course_study_manager:{command:'CourseStudyManager',selects:['grade_no','semester_no','level_no','status']},
};
function listPage(view:'study_schedule'|'course_study_manager',o:{teacher?:string;dropSelect?:string;list?:boolean;table?:boolean;noCommand?:boolean;rows?:string[][];userForm?:boolean}={}){
  const spec=LISTS[view]!;
  const rows=(o.rows??[['Invented Course A','월 17:00','Invented Class 1'],['Invented Course B','수 18:00','Invented Class 2']]).map(r=>'<tr>'+r.map(c=>`<td>${c}</td>`).join('')+'</tr>').join('');
  return '<html><body>'+(o.userForm===false?'':userForm(o.teacher))+`<form id="form1" name="form1">${o.noCommand?'':'<input type="hidden" name="reqCmd" id="reqCmd" />'}`
    +spec.selects.filter(s=>s!==o.dropSelect).map(s=>`<select name="${s}">${options([['1',`Invented ${s} one`],['2',`Invented ${s} two`]],'2')}</select>`).join('')+'</form>'
    +(o.list===false?'':`<div class="content-list">`+(o.table===false?'':`<table class="content-table"><thead><tr><th>과정</th><th>시간</th><th>반</th></tr></thead><tbody>${rows}</tbody></table>`)+'</div>')+'</body></html>';
}
// The live structure of the two result pages (finding ama-live-schedule-views-drift): reqCmd without a value, the start and
// no-result images, the study schedule table of 13 columns with rowspan cells, and the course list with testListView handlers.
const FIRST_PAGE_IMG='<img src="/renwal/common/img/firstpage.png"/>',NO_RESULT_IMG='<img src="/renwal/common/img/no_result.png"/>';
function livePage(view:'study_schedule'|'course_study_manager',content:string,o:{teacher?:string}={}){
  const spec=LISTS[view]!;
  return '<html><body>'+userForm(o.teacher)+'<form id="form1" name="form1" method="post"><input type="hidden" name="reqCmd" id="reqCmd" />'
    +spec.selects.map(s=>`<select name="${s}" id="${s}">${options([['1',`Invented ${s} one`],['2',`Invented ${s} two`]],'2')}</select>`).join('')+'</form>'
    +`<div class="content-list">${content}</div></body></html>`;
}
const SCHEDULE_FOUR={view:'study_schedule',gradeNo:'5',groupKey:'301',studentKey:KEY,courseKey:'672'} as const;
const SCHEDULE_COLUMNS=['단원 분류','단원 분류#2','개념정복','필수예제','실력다지기','평가클리닉','실력올리기','만점도전','대단원총괄평가','평가클리닉#10','읽기와 쓰기','개념복습','오답재학습'];
const SCHEDULE_HEADER='<thead><tr><th colspan="2">단원 분류</th>'+['개념정복','필수예제','실력다지기','평가클리닉','실력올리기','만점도전','대단원총괄평가','평가클리닉','읽기와 쓰기','개념복습','오답재학습'].map(h=>`<th>${h}</th>`).join('')+'</tr></thead>';
/** Eleven step cells with the page's own handlers; the read never calls them. */
const stepCells=(tag:string)=>Array.from({length:11},(_,i)=>`<td onclick="${i%3===0?'editDate':i%3===1?'updateScore':'editState'}('${tag}',${i})">${tag}-${i+1}</td>`).join('');
const scheduleTable=(rows:string)=>`<table class="content-table thin txt-s-size">${SCHEDULE_HEADER}<tbody>${rows}</tbody></table>`;
const SCHEDULE_ROWS=`<tr><td rowspan="2">Invented Unit 1</td><td>Invented Section 1.1</td>${stepCells('a')}</tr><tr><td>Invented Section 1.2</td>${stepCells('b')}</tr>`
  +`<tr><td>Invented Unit 2</td><td>Invented Section 2.1</td>${stepCells('c')}</tr>`;
const MANAGER_COLUMNS=['학년-학기','레벨','북코드(버전)','과정명','상태','시험지'];
const managerRow=(sem:string,level:string,code:string,version:string,name:string,state:string)=>
  `<tr><td>${sem}</td><td>${level}</td><td>${code}(${version})</td><td>${name}</td><td>${state}</td><td><a href="#" onclick="testListView('${code}','${version}','${name}')">보기</a></td></tr>`;
const managerTable=`<table class="content-table thin"><thead><tr>${MANAGER_COLUMNS.map(h=>`<th>${h}</th>`).join('')}</tr></thead><tbody>`
  +managerRow('5-1','3','BK001','1','Invented Course A','ING')+managerRow('5-2','4','BK002','2','Invented Course B','END')+'</tbody></table>';

const prestudyForm=(cmd:string,teacher=TEACHER)=>`<form name="form1"><input type="hidden" name="reqCmd" value="${cmd}"><input type="hidden" name="g_clg_no" value="${COLLEGE}"><input type="hidden" name="g_mem_type" value="1"><input type="hidden" name="g_pri_no" value="${teacher}"><input type="text" name="student_name" value=""></form>`;
function prestudyList(cmd:'WebUnPreStudy'|'WebCtPreStudy',o:{student?:string;teacher?:string;extraRows?:number;pad?:string}={}){
  const student=o.student??STUDENT;
  const extra=Array.from({length:o.extraRows??0},(_,i)=>`<tr><td>Other Student ${i}</td><td>9-2 Other Unit</td><td>40.01.02 04:05</td><td>OK</td><td><button onclick="prestudy_main(${20000+i});">예습 검사</button></td></tr>`).join('');
  return `<html>${prestudyForm(cmd,o.teacher)}<table><tr><th>학생이름</th><th>단원명</th><th>날짜</th><th>영상 상태</th><th></th></tr>`
    +`<tr><td>${student}</td><td>9-1 Invented Unit (기본)</td><td>40.01.02 03:04</td><td>OK</td><td><button onclick="prestudy_main(${cmd==='WebUnPreStudy'?12345:12346});">예습 검사</button></td></tr>${extra}</table>${o.pad??''}</html>`;
}
function summaryPage(o:{student?:string;extraRows?:number;pad?:string}={}){
  const student=o.student??STUDENT;
  const extra=Array.from({length:o.extraRows??0},(_,i)=>`<tr><td>Other Student ${i}</td><td>9-2 Other Unit</td><td>40.01.02 04:05</td><td><span>70점</span> <button onclick="openReport(${900+i});">보고서</button></td><td>-</td><td><button onclick="playVideo('${VIDEO_URL}')">재생</button></td></tr>`).join('');
  return `<table><tr><th>학생</th><th>단원명</th><th>날짜</th><th>Ai총점</th><th>별점</th><th>action</th></tr>`
    +`<tr><td>${student}(초5)</td><td>9-1 Invented Unit</td><td>40.01.02 03:04</td><td><span>77점</span> <button onclick="openReport(777);">보고서</button></td><td>-</td><td><button onclick="playVideo('${VIDEO_URL}')">재생</button></td></tr>${extra}</table>${o.pad??''}`;
}
const detailPage=`<form name="form1"><input name="student_pri_no" value="${KEY}"><input name="prestudy_key" value="12346"><input name="sunit_name" value="9-1 Invented Unit"><input name="create_datetime" value="2040-01-02 03:04:05"><input name="encoding_result" value="success"></form><button onclick="viewAiReport('55501')">report</button><video src="${VIDEO_URL}"></video>`;
const reportPage='<div class="max-w-5xl rounded-2xl"><h1>개념 이해</h1><h3>reason</h3><div class="text-sm">Invented narrative</div></div>';

// The live structure of the test result pages (finding ama-live-report-keys-undiscoverable): the rows are inline, as
// `var EXTERN_DIALOG = { testResultList: JSON.parse('<JSON array>') };`, inside a JavaScript single-quoted string literal.
const TP='/servlet/controller.tutor.base.TestPageListServlet',DM='/servlet/controller.tutor.diag.DiagnostManageServlet';
/** The JSON text as the page writes it into the literal: the backslash, the single and the double quote escaped, every non-ASCII character as \uXXXX. */
const jsLiteral=(json:string)=>json.replace(/\\/g,'\\\\').replace(/'/g,"\\'").replace(/"/g,'\\"').replace(/[^\x00-\x7f]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
const attempt=(over:Record<string,unknown>)=>({pNo:'5510001',testingNo:'3300101',priNo:KEY,clsNo:'0',assNo:'1001',testingName:'Invented Test',applyDate:'01-10 15:30',score:85.5,gradeNo:'5',oQuestions:10,sQuestions:2,dQuestions:1,userName:STUDENT,...over});
const TITLE_WITH_QUOTES=`Invented "Quoted" Test's 단원평가`;
const ATTEMPTS=[attempt({}),attempt({pNo:'5510002',testingNo:'3300102',clsNo:0,testingName:TITLE_WITH_QUOTES,applyDate:'01-12 09:05',score:'70'}),
  attempt({pNo:'5510003',testingNo:'3300103',priNo:'77002',testingName:'Other Student Test',userName:STUDENT+' Longer'})];
const diagnosis=(over:Record<string,unknown>)=>({pNo:'6600001',applyCode:'9001001',testingNo:'1',priNo:'0',applyDate:'2040.01.05',testName:'Invented Diagnosis',pName:'Invented Parent',studentName:'Invented Applicant',score:71.0,gradeName:'초3',scoreFlg:'1',_id:'6600001:9001001',...over});
const DIAGNOSES=[diagnosis({}),diagnosis({pNo:'6600002',applyCode:'9001002',studentName:'Invented Other Applicant',_id:'6600002:9001002'})];
const testResultsPage=(rows:unknown[],o:{teacher?:string;literal?:string;noUserForm?:boolean;after?:string}={})=>
  `<html><body>${o.noUserForm?'':userForm(o.teacher)}<script>var EXTERN_DIALOG = { testResultList: JSON.parse('${o.literal??jsLiteral(JSON.stringify(rows))}')${o.after??''} };</script></body></html>`;
const FA_INPUT={view:'test_results',family:'fa',displayName:STUDENT,period:{from:'2040-01-01',through:'2040-03-31'}} as const;
const NEW_DIAG_INPUT={view:'test_results',family:'new_diag'} as const;

type Answer=string|Response|((body:URLSearchParams,u:URL)=>string|Response);
type Pages=Record<string,Answer>;
const opOf=(u:URL,body:URLSearchParams)=>u.pathname===REPORT_JSP?'prestudy_ai_report':u.searchParams.get('p_process')??u.searchParams.get('reqCmd')??body.get('reqCmd')??body.get('p_process')??'';
const defaults=(name=STUDENT):Pages=>({
  Main:attendancePage(),StudySchedule:listPage('study_schedule'),CourseStudyManager:listPage('course_study_manager'),
  UserSearch:listPage('study_schedule'),
  WebUnPreStudy:prestudyList('WebUnPreStudy',{student:name}),WebCtPreStudy:prestudyList('WebCtPreStudy',{student:name}),TeacherPrestudySummary:summaryPage({student:name}),
  WebPreStudy:detailPage,prestudy_ai_report:reportPage,DtResultSearch:'<html>invented search result</html>',
  UserBySearchTestResult:testResultsPage(ATTEMPTS),TestResultList:testResultsPage(DIAGNOSES),
});
/** The real LMS client over a recorded synthetic LMS: the login exchange, then the pages given by operation. */
function wire(over:Pages={},name=STUDENT){
  const pages={...defaults(name),...over};
  const seen:{method:string;op:string;url:string}[]=[];
  const guard=writeForbiddenTransport((url,init)=>{
    const u=new URL(url),body=new URLSearchParams(typeof init?.body==='string'?init.body:'');
    if(u.pathname==='/c_login.jsp')return new Response(loginPage,{headers:{'Set-Cookie':`JSESSIONID=${SESSION}; Path=/`}});
    if(u.pathname==='/servlet/controller.login.LoginServlet'||u.searchParams.get('reqCmd')==='StudyCourse')return new Response(principal);
    const op=opOf(u,body);
    seen.push({method:(init?.method??'GET').toUpperCase(),op,url:u.pathname+u.search});
    const answer=pages[op];
    if(answer===undefined)throw Error('unexpected_fixture_request:'+op);
    const out=typeof answer==='function'?answer(body,u):answer;
    return typeof out==='string'?new Response(out):out.clone();
  });
  const client=new AcademyHttpClient({teacherLabel:'Invented Teacher',teacherKey:TEACHER,collegeKey:COLLEGE},guard.transport as never);
  // The student name search of the table "Routes" is a recorded read of the same transport; the pairs are invented.
  (client as any).searchStudentsByName=async(input:{studentName:string})=>{
    await guard.transport('https://dc.gang-a.kr/servlet/controller.dailyzerotest.DailyZeroTestServlet?reqCmd=DtResultSearch',
      {method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded; charset=UTF-8'},body:new URLSearchParams({sort_date:'1',stu_name:input.studentName}).toString()});
    return [{studentKey:KEY,studentName:input.studentName}];
  };
  const backend=new NativeDailyRecordBackend(client as never,admission,credential);
  const logins=()=>guard.requests.filter(r=>r.role==='login'&&r.route.endsWith('c_login')).length;
  return {guard,backend,client,seen,logins,schedule:new LmsScheduleService(backend),prestudy:new DailyRecordService(backend),
    ops:()=>seen.map(s=>s.method+' '+s.op)};
}
const ask=(displayName=STUDENT,extra:Record<string,unknown>={})=>({displayName,purpose:'Read invented prestudy state',currentRequestRef:'lms-reads-synthetic',...extra});
const json=(value:unknown)=>JSON.stringify(value);

// ---- R1 ---------------------------------------------------------------------------------------
describe('lms-reads R1: each view sends only the requests of its own rows',()=>{
  test('lms_reads_r1_schedule_views_send_one_get_of_their_own_page',async()=>{
    // One request of the view's own row: a GET, or the POST of the study schedule's search with its four filters.
    const cases:[Record<string,unknown>,string,string][]=[
      [{view:'attendance'},'GET Main','observed'],
      [{view:'study_schedule'},'GET StudySchedule','filters_required'],
      [SCHEDULE_FOUR,'POST UserSearch','observed'],
      [{view:'course_study_manager'},'GET CourseStudyManager','observed'],
    ];
    for(const [input,op,status] of cases){
      const w=wire();
      const out:any=await w.schedule.get(input);
      expect({view:input.view,status:out.status,ops:w.ops()}).toEqual({view:input.view,status,ops:[op]});
      expect(out).toMatchObject({view:input.view,academyWrites:0,parentSends:0,execution:'read_only'});
      expect(w.logins()).toBe(1);
    }
  });
  test('lms_reads_r1_schedule_filters_use_the_pages_own_parameter_names',async()=>{
    const paths=[
      [{view:'attendance'},ATT+'?p_process=Main'],
      [{view:'attendance',date:'2040-01-15',groupKey:'301',studentKey:KEY},`${ATT}?p_process=Main&ym=204001&sdate=2040-01&grp_seq=301&stu_obj=${KEY}`],
      [{view:'attendance',period:{from:'2040-01-10',through:'2040-01-20'}},`${ATT}?p_process=Main&ym=204001&sdate=2040-01`],
      [{view:'study_schedule'},`${CM}?reqCmd=StudySchedule`],
      [{view:'study_schedule',gradeNo:'5',courseKey:'672'},`${CM}?reqCmd=StudySchedule&grade_no=5&course=672`],
      [SCHEDULE_FOUR,CM],
      [{view:'course_study_manager'},`${CM}?reqCmd=CourseStudyManager&grade_no=0&semester_no=0&level_no=0&status=-1&search=1`],
      [{view:'course_study_manager',gradeNo:'5',semesterNo:'1',levelNo:'3',status:'ING'},`${CM}?reqCmd=CourseStudyManager&grade_no=5&semester_no=1&level_no=3&status=ING&search=1`],
    ] as const;
    for(const [input,path] of paths)expect(lmsScheduleRequestPath(input as never)).toBe(path);
    expect(lmsScheduleRequest(SCHEDULE_FOUR)).toEqual({method:'POST',path:CM,body:`reqCmd=UserSearch&grade_no=5&cls_no=301&student_no=${KEY}&course=672`});
    const w=wire();
    await w.schedule.get({view:'attendance',date:'2040-01-15',groupKey:'301',studentKey:KEY});
    expect(w.seen.map(s=>s.url)).toEqual([paths[1]![1]]);
  });
  test('lms_reads_r1_schedule_rows_and_filter_options_are_parsed_from_the_pinned_shapes',async()=>{
    const w=wire();
    const all:any=await w.schedule.get({view:'attendance'});
    expect(all.rows).toEqual([
      {lessonDate:'2040-01-14',courseName:'Invented Course A',lessonType:'정규',attendanceStatus:'출석',memo:'Invented memo one'},
      {lessonDate:'2040-01-15',courseName:'Invented Course A',lessonType:'정규',attendanceStatus:'지각',memo:'Invented memo two'},
      {lessonDate:'2040-01-16',courseName:'Invented Course B',lessonType:'보강',attendanceStatus:'결석',memo:'Invented memo three'}]);
    expect(all.groups).toEqual([{key:'301',label:'Invented Group A',selected:true},{key:'302',label:'Invented Group B',selected:false}]);
    expect(all.students).toEqual([{key:KEY,label:STUDENT,selected:false},{key:'77002',label:'Invented Other Student',selected:false}]);
    // A date or a period filters the rows to that inclusive range.
    expect((await w.schedule.get({view:'attendance',date:'2040-01-15'}) as any).rows.map((r:any)=>r.lessonDate)).toEqual(['2040-01-15']);
    expect((await w.schedule.get({view:'attendance',period:{from:'2040-01-15',through:'2040-01-16'}}) as any).rows.map((r:any)=>r.lessonDate)).toEqual(['2040-01-15','2040-01-16']);
    expect((await w.schedule.get({view:'attendance',period:{from:'2040-01-17',through:'2040-01-20'}}) as any).rows).toEqual([]);
    const schedule:any=await w.schedule.get(SCHEDULE_FOUR);
    expect(schedule).toMatchObject({status:'observed',columns:['과정','시간','반'],rows:[{과정:'Invented Course A',시간:'월 17:00',반:'Invented Class 1'},{과정:'Invented Course B'}]});
    expect(schedule.grades).toEqual([{key:'1',label:'Invented grade_no one',selected:false},{key:'2',label:'Invented grade_no two',selected:true}]);
    expect(Object.keys(schedule).filter(k=>['grades','classes','students','courses'].includes(k))).toEqual(['grades','classes','students','courses']);
    const manager:any=await w.schedule.get({view:'course_study_manager'});
    expect(manager).toMatchObject({status:'observed',rows:[{과정:'Invented Course A'},{과정:'Invented Course B'}]});
    expect(Object.keys(manager).filter(k=>['grades','semesters','levels','statuses'].includes(k))).toEqual(['grades','semesters','levels','statuses']);
  });
  test('lms_reads_r1_prestudy_views_send_only_the_requests_of_their_own_rows',async()=>{
    const cases:[Record<string,unknown>,string[],string[]][]=[
      [{},['GET WebUnPreStudy','POST WebUnPreStudy','GET WebCtPreStudy','POST WebCtPreStudy','GET TeacherPrestudySummary'],['waiting','completed','summary']],
      [{view:'videos'},['GET WebUnPreStudy','POST WebUnPreStudy','GET WebCtPreStudy','POST WebCtPreStudy','GET TeacherPrestudySummary'],['waiting','completed','summary']],
      [{view:'incomplete'},['GET WebUnPreStudy','POST WebUnPreStudy'],['waiting']],
      [{view:'teacher_summary'},['GET TeacherPrestudySummary'],['summary']],
    ];
    for(const [extra,ops,lists] of cases){
      const w=wire();
      const out:any=await w.prestudy.prestudyGet(ask(STUDENT,extra));
      expect({extra,status:out.status,ops:w.ops()}).toEqual({extra,status:'observed',ops});
      expect({extra,lists:['waiting','completed','summary'].filter(k=>out[k]!==undefined)}).toEqual({extra,lists});
      expect(out.waiting===undefined||out.waiting[0]?.prestudyKey==='12345').toBe(true);
    }
  });
  test('lms_reads_r1_report_id_reads_the_report_row_once_for_that_key',async()=>{
    const w=wire();
    const out:any=await w.prestudy.prestudyReportGet({...ask(),prestudyKey:'12346'});
    expect(out).toMatchObject({status:'observed',prestudyKey:'12346',sections:[{title:'개념 이해'}]});
    expect(w.ops()).toEqual(['GET WebPreStudy','GET prestudy_ai_report']);
    expect(w.seen.map(s=>s.url)).toEqual([`${CM}?reqCmd=WebPreStudy&prestudy_key=12346`,`${REPORT_JSP}?analysis_key=55501`]);
  });
});

// ---- R2 ---------------------------------------------------------------------------------------
describe('lms-reads R2: no write request',()=>{
  const SEARCH_POSTS=new Set(['WebUnPreStudy','WebCtPreStudy','DtResultSearch','UserSearch']);
  test('lms_reads_r2_all_views_send_only_gets_and_the_named_search_posts_of_read_routes',async()=>{
    const w=wire({},WIRE_STUDENT);
    for(const input of [{view:'attendance'},SCHEDULE_FOUR,{view:'course_study_manager'}])expect((await w.schedule.get(input) as any).status).toBe('observed');
    expect((await w.schedule.get({view:'study_schedule'}) as any).status).toBe('filters_required');
    for(const extra of [{},{view:'incomplete'},{view:'teacher_summary'}])expect((await w.prestudy.prestudyGet(ask(WIRE_STUDENT,extra)) as any).status).toBe('observed');
    expect((await w.prestudy.prestudyReportGet({...ask(WIRE_STUDENT),prestudyKey:'12346'}) as any).status).toBe('observed');
    expect(w.guard.requests.every(r=>r.role==='login'||r.role==='read')).toBe(true);
    for(const s of w.seen)if(s.method!=='GET')expect({op:s.op,allowed:SEARCH_POSTS.has(s.op)}).toEqual({op:s.op,allowed:true});
    expect(w.seen.some(s=>s.op==='DtResultSearch')).toBe(true);
    // The only POSTs besides the login exchange are the named search forms; every other request is a GET.
    expect(new Set(w.seen.filter(s=>s.method==='POST').map(s=>s.op))).toEqual(SEARCH_POSTS);
  });
  test('lms_reads_r2_the_nine_read_routes_are_classed_read_and_a_neighbouring_route_is_write',()=>{
    const routes=lmsReadServletRoutes().slice(0,9);
    expect(routes.map(r=>r.operation+'|'+r.servletPath)).toEqual([
      `Main|${ATT}`,`StudySchedule|${CM}`,`UserSearch|${CM}`,`CourseStudyManager|${CM}`,`WebUnPreStudy|${CM}`,`WebCtPreStudy|${CM}`,`TeacherPrestudySummary|${CM}`,`WebPreStudy|${CM}`,
      `prestudy_ai_report|${REPORT_JSP}`]);
    for(const route of routes){
      expect({id:route.id,effect:route.semanticEffect,safe:route.safeToProbe}).toEqual({id:route.id,effect:'read',safe:true});
      expect({id:route.id,role:lmsRequestRole('https://dc.gang-a.kr'+route.routeTemplate)}).toEqual({id:route.id,role:'read'});
    }
    for(const url of [`${ATT}?p_process=Insert`,`${ATT}?p_process=Update`,`${CM}?reqCmd=StudyScheduleSave`,`${CM}?reqCmd=UserSearchSave`,`${CM}?reqCmd=CourseStudyManagerDelete`,`${CM}?reqCmd=WebPreStudyDelete`,'/app-ui/solution_common/prestudy/prestudy_ai_report_save.jsp'])
      expect({url,role:lmsRequestRole('https://dc.gang-a.kr'+url)}).toEqual({url,role:'write'});
  });
});

describe('lms-reads R2: the four read routes of view test_results',()=>{
  test('lms_reads_test_results_routes_are_classed_read_and_a_neighbouring_route_is_write',()=>{
    const routes=lmsReadServletRoutes().slice(9);
    expect(routes.map(r=>r.id+'|'+r.httpMethod+'|'+r.routeTemplate)).toEqual([
      `LMS_TEST_RESULTS_DA|POST|${TP}?p_process=UserBySearchTestResult&ass_no=1000`,`LMS_TEST_RESULTS_FA|POST|${TP}?p_process=UserBySearchTestResult&ass_no=1001`,
      `LMS_TEST_RESULTS_NA|POST|${TP}?p_process=UserBySearchTestResult&ass_no=1002`,`LMS_TEST_RESULTS_NEW_DIAG|GET|${DM}?reqCmd=TestResultList`]);
    for(const route of routes){
      expect({id:route.id,effect:route.semanticEffect,safe:route.safeToProbe}).toEqual({id:route.id,effect:'read',safe:true});
      expect({id:route.id,role:lmsRequestRole('https://dc.gang-a.kr'+route.routeTemplate)}).toEqual({id:route.id,role:'read'});
    }
    for(const url of [`${TP}?p_process=UserBySearchTestResultSave`,`${TP}?p_process=DeleteTestResult&ass_no=1001`,`${DM}?reqCmd=TestResultDelete`,`${DM}?reqCmd=TestResultSave`])
      expect({url,role:lmsRequestRole('https://dc.gang-a.kr'+url)}).toEqual({url,role:'write'});
  });
});

// ---- R3 ---------------------------------------------------------------------------------------
describe('lms-reads R3: the shared account lock',()=>{
  test('lms_reads_r3_a_held_account_lock_ends_each_call_with_owner_account_busy_and_sends_no_request',async()=>{
    // Through the bridge: an endpoint launched as `flock --wait 0 --conflict-exit-code 75 <lock> …` while the lock is held.
    const base=await mkdtemp(resolve(tmpdir(),'lms-reads-busy-'));
    const deny=resolve(import.meta.dir,'network-deny.ts'),fixture=resolve(import.meta.dir,'tool-surface-fixture.ts'),entry=resolve(import.meta.dir,'../src/neutral-server.ts');
    const lock=resolve(base,'account.lock'),events=resolve(base,'events.txt');
    let holder:ReturnType<typeof Bun.spawn>|undefined,client:Client|undefined,transport:StdioClientTransport|undefined;
    try{
      await writeFile(events,'');await writeFile(lock,'');
      await writeFile(resolve(base,'endpoints.json'),JSON.stringify({dailyrecord:{command:'/usr/bin/flock',
        args:['--wait','0','--conflict-exit-code','75',lock,process.execPath,'--preload',deny,fixture,'dailyrecord',events]}}),{mode:0o600});
      await writeFile(resolve(base,'routing.json'),'{}',{mode:0o600});
      const env={PATH:process.env.PATH??'/usr/bin:/bin',ACADEMY_MCP_INSTALL_DIR:base};
      const discovery=Bun.spawn([process.execPath,'--preload',deny,entry,'--discover'],{env,stdout:'pipe',stderr:'pipe'});
      expect(await discovery.exited).toBe(0);
      // The holder keeps the lock until its standard input closes.
      holder=Bun.spawn(['/usr/bin/flock',lock,'/bin/sh','-c','read held'],{stdin:'pipe',stdout:'ignore',stderr:'ignore'});
      for(let i=0;i<200&&Bun.spawnSync(['/usr/bin/flock','--nonblock',lock,'true']).exitCode===0;i++)await Bun.sleep(10);
      expect(Bun.spawnSync(['/usr/bin/flock','--nonblock',lock,'true']).exitCode).toBe(1);
      client=new Client({name:'fictional-busy-client',version:'1.0.0'});
      transport=new StdioClientTransport({command:process.execPath,args:['--preload',deny,entry],env,stderr:'pipe'});
      await client.connect(transport);
      for(const [name,args] of [['academy_attendance_get',{}],['academy_attendance_get',{date:'2040-01-16'}],
        ['academy_prestudy_get',{studentName:STUDENT}],['academy_prestudy_get',{studentName:STUDENT,status:'waiting'}]] as const){
        const result:any=await client.callTool({name,arguments:{...args}});
        expect({name,isError:result.isError}).toEqual({name,isError:true});
        expect(result.structuredContent).toMatchObject({status:'blocked',code:'owner_account_busy',academyWrites:0});
      }
      expect(await readFile(events,'utf8')).toBe('');
    }finally{
      await client?.close();await transport?.close();
      if(holder){(holder.stdin as {end():void}).end();await Promise.race([holder.exited,Bun.sleep(2000)]);holder.kill('SIGKILL');}
      await rm(base,{recursive:true,force:true});
    }
  },30000);
});

// ---- R4 ---------------------------------------------------------------------------------------
describe('lms-reads R4: a login or session page refuses and no login is retried',()=>{
  const refusals:[string,()=>string|Response][]=[
    ['a login page',()=>loginPage],
    ['normal_session_error.jsp',()=>'<script>location.href="/common/normal_session_error.jsp"</script>'],
    ['popup_session_error.jsp',()=>'<script>location.href="/common/popup_session_error.jsp"</script>'],
    ['a page with a password input',()=>'<html><form id="form1"><input type="password" name="p"></form></html>'],
    ['a login form without a password input',()=>'<html><form name="loginForm" method="post"></form></html>'],
    ['a script that sends the browser to the login page',()=>`<script>top.location.href='/c_login.jsp'</script>`],
    ['the login page marker of the password field',()=>'<html><div id="webUserPass"></div></html>'],
    ['a redirect to the login page',()=>new Response('',{status:302,headers:{location:'/c_login.jsp'}})],
    ['another 3xx redirect',()=>new Response('',{status:301,headers:{location:'/servlet/controller.coursemanage.CourseManageServlet?reqCmd=Other'}})],
    ['HTTP 401',()=>new Response('denied',{status:401})],
    ['HTTP 403',()=>new Response('denied',{status:403})],
  ];
  const scheduleOps:[Record<string,unknown>,string][]=[[{view:'attendance'},'Main'],[{view:'study_schedule'},'StudySchedule'],[SCHEDULE_FOUR,'UserSearch'],[{view:'course_study_manager'},'CourseStudyManager']];
  test('lms_reads_r4_schedule_views_refuse_with_authentication_required_and_0_login_retries',async()=>{
    for(const [label,page] of refusals)for(const [input,op] of scheduleOps){
      const w=wire({[op]:()=>page()});
      const out:any=await w.schedule.get(input);
      expect({label,view:input.view,status:out.status,reasonCode:out.reasonCode}).toEqual({label,view:input.view,status:'unavailable',reasonCode:'authentication_required'});
      expect(out.rows).toBeUndefined();
      expect(out.failure).toMatchObject({category:'authentication',code:'authentication_required',automaticRetryAllowed:false});
      const requests=w.guard.requests.length;
      expect(w.logins()).toBe(1);
      // The session is closed: the next call is refused before any request, and no login is sent again.
      const again:any=await w.schedule.get(input);
      expect({label,reasonCode:again.reasonCode}).toEqual({label,reasonCode:'authentication_required'});
      expect(w.guard.requests.length).toBe(requests);
      expect(w.logins()).toBe(1);
      expect(w.client.authenticated).toBe(false);
    }
  });
  test('lms_reads_r4_prestudy_views_refuse_with_authentication_required_and_0_login_retries',async()=>{
    for(const [label,page] of refusals)for(const [extra,op] of [[{},'WebUnPreStudy'],[{view:'incomplete'},'WebUnPreStudy'],[{view:'teacher_summary'},'TeacherPrestudySummary']] as const){
      const w=wire({[op]:()=>page()});
      const out:any=await w.prestudy.prestudyGet(ask(STUDENT,extra));
      expect({label,extra,status:out.status,reasonCode:out.reasonCode}).toEqual({label,extra,status:'unavailable',reasonCode:'authentication_required'});
      expect(out.waiting??out.completed??out.summary).toBeUndefined();
      const requests=w.guard.requests.length;
      expect(w.logins()).toBe(1);
      expect((await w.prestudy.prestudyGet(ask(STUDENT,extra)) as any).reasonCode).toBe('authentication_required');
      expect(w.guard.requests.length).toBe(requests);
      expect(w.logins()).toBe(1);
    }
    // The report row refuses the same way, at the detail page and at the report page.
    for(const op of ['WebPreStudy','prestudy_ai_report']){
      const w=wire({[op]:()=>loginPage});
      expect(await w.prestudy.prestudyReportGet({...ask(),prestudyKey:'12346'})).toMatchObject({status:'unavailable',reasonCode:'authentication_required'});
      expect(w.logins()).toBe(1);
    }
  });
  test('lms_reads_r4_a_session_page_after_the_search_form_post_refuses_too',async()=>{
    const w=wire({WebUnPreStudy:(body)=>body.has('student_name')?loginPage:prestudyList('WebUnPreStudy')});
    expect(await w.prestudy.prestudyGet(ask())).toMatchObject({status:'unavailable',reasonCode:'authentication_required'});
    expect(w.ops()).toEqual(['GET WebUnPreStudy','POST WebUnPreStudy']);
  });
  test('lms_reads_r4_the_parser_keeps_its_own_authentication_throw',()=>{
    expect(()=>parsePrestudySearchForm('<input type=password>'+prestudyList('WebUnPreStudy'),sourceDomParser.parseFromString,'WebUnPreStudy',TEACHER)).toThrow('prestudy_authentication_required');
  });
});

// ---- R5 ---------------------------------------------------------------------------------------
describe('lms-reads R5: scope_conflict and source_drift',()=>{
  const code=(out:any)=>({status:out.status,reasonCode:out.reasonCode,rows:out.rows});
  const refused=(reasonCode:string)=>({status:'unavailable',reasonCode,rows:undefined});
  test('lms_reads_r5_attendance_scope_fields_and_shape',async()=>{
    const cases:[string,Pages,Record<string,unknown>,string][]=[
      ['another teacher in tutor_pri_no',{Main:attendancePage({teacher:'99002'})},{view:'attendance'},'scope_conflict'],
      ['another teacher in the page user form',{Main:attendancePage().replace(`name="pri_no" value="${TEACHER}"`,'name="pri_no" value="99002"')},{view:'attendance'},'scope_conflict'],
      ['another month in ym',{Main:attendancePage({ym:'204002'})},{view:'attendance',date:'2040-01-15'},'scope_conflict'],
      ['another month in sdate',{Main:attendancePage({sdate:'2040-02'})},{view:'attendance',period:{from:'2040-01-15',through:'2040-01-16'}},'scope_conflict'],
      ['no month field to compare with the requested month',{Main:attendancePage({ym:null,sdate:null})},{view:'attendance',date:'2040-01-15'},'source_drift'],
      ['no teacher field at all',{Main:attendancePage({tutorField:false}).replace(userForm(),'')},{view:'attendance'},'source_drift'],
      ['no form1',{Main:attendancePage({form:false})},{view:'attendance'},'source_drift'],
      ['no content table',{Main:attendancePage({table:false})},{view:'attendance'},'source_drift'],
      ['another set of headers',{Main:attendancePage({headers:['수업일','과정명','수업형태','출결','메모']})},{view:'attendance'},'source_drift'],
      ['four headers',{Main:attendancePage({headers:ATTENDANCE_HEADERS.slice(0,4)})},{view:'attendance'},'source_drift'],
      ['a row of four cells',{Main:attendancePage({rows:[['2040-01-15','a','b','c']]})},{view:'attendance'},'source_drift'],
      ['a lesson date no filter can read',{Main:attendancePage({rows:[['someday','a','b','c','d']]})},{view:'attendance',date:'2040-01-15'},'source_drift'],
    ];
    for(const [label,pages,input,reasonCode] of cases){
      const out:any=await wire(pages).schedule.get(input);
      expect({label,...code(out)}).toEqual({label,...refused(reasonCode)});
    }
  });
  test('lms_reads_r5_study_schedule_and_course_study_manager_scope_fields_and_shape',async()=>{
    for(const view of ['study_schedule','course_study_manager'] as const){
      const op=view==='study_schedule'?'StudySchedule':'CourseStudyManager';
      const cases:[string,string,string][]=[
        ['another teacher',listPage(view,{teacher:'99002'}),'scope_conflict'],
        ['no user form',listPage(view,{userForm:false}),'source_drift'],
        ['no reqCmd input',listPage(view,{noCommand:true}),'source_drift'],
        ['a list of neither table nor image',livePage(view,'<p>Invented notice</p><img src="/renwal/common/img/other.png"/>'),'source_drift'],
        ['no content-list',listPage(view,{list:false}),'source_drift'],
        ['no content table',listPage(view,{table:false}),'source_drift'],
        ...LISTS[view]!.selects.map(select=>[`no select ${select}`,listPage(view,{dropSelect:select}),'source_drift'] as [string,string,string]),
      ];
      for(const [label,html,reasonCode] of cases){
        const input=view==='study_schedule'?SCHEDULE_FOUR:{view};
        const out:any=await wire({[view==='study_schedule'?'UserSearch':op]:html}).schedule.get(input);
        expect({view,label,...code(out)}).toEqual({view,label,...refused(reasonCode)});
      }
    }
  });
  test('lms_reads_r5_prestudy_summary_page_without_its_table_is_source_drift',async()=>{
    const pages:[string,string][]=[
      ['an empty body',''],['a maintenance page','<html><body>Invented maintenance notice</body></html>'],
      ['a table of other headers','<table><tr><th>Invented</th><th>Other</th></tr></table>'],
      ['rows without the header row',summaryPage().replace(/<tr><th>.*?<\/tr>/,'')],
      ['a shifted header row',summaryPage().replace('<th>학생</th>','<th>학생명</th>')],
    ];
    for(const [label,html] of pages)for(const extra of [{view:'teacher_summary'},{}]){
      const out:any=await wire({TeacherPrestudySummary:html}).prestudy.prestudyGet(ask(STUDENT,extra));
      expect({label,extra,status:out.status,reasonCode:out.reasonCode}).toEqual({label,extra,status:'unavailable',reasonCode:'source_drift'});
      expect(out.summary).toBeUndefined();
    }
    // A summary page with its table and no row of the student is an empty answer, not a refusal.
    const none:any=await wire({TeacherPrestudySummary:summaryPage({student:'Invented Other Name'})}).prestudy.prestudyGet(ask(STUDENT,{view:'teacher_summary'}));
    expect({status:none.status,summary:none.summary}).toEqual({status:'observed',summary:[]});
  });
  test('lms_reads_r5_prestudy_search_form_scope_and_shape',async()=>{
    const cases:[string,Pages,Record<string,unknown>,string][]=[
      ['another teacher in the search form',{WebUnPreStudy:prestudyList('WebUnPreStudy',{teacher:'99002'})},{},'scope_conflict'],
      ['no search form',{WebUnPreStudy:'<html><table></table></html>'},{},'source_drift'],
      ['the form of another command',{WebUnPreStudy:prestudyList('WebCtPreStudy')},{view:'incomplete'},'source_drift'],
      ['a completed list of another teacher',{WebCtPreStudy:prestudyList('WebCtPreStudy',{teacher:'99002'})},{},'scope_conflict'],
      ['a row that is not a row',{WebUnPreStudy:prestudyList('WebUnPreStudy').replace('<td>OK</td>','').replace('<td>40.01.02 03:04</td>','')},{view:'incomplete'},'source_drift'],
    ];
    for(const [label,pages,extra,reasonCode] of cases){
      const out:any=await wire(pages).prestudy.prestudyGet(ask(STUDENT,extra));
      expect({label,status:out.status,reasonCode:out.reasonCode}).toEqual({label,status:'unavailable',reasonCode});
      expect(out.waiting).toBeUndefined();
    }
  });
});

// ---- R6 ---------------------------------------------------------------------------------------
describe('lms-reads R6: I1 write_forbidden',()=>{
  test('lms_reads_r6_every_view_of_both_tools_completes_with_0_forbidden_requests',async()=>{
    const w=wire({},WIRE_STUDENT);
    const outs:any[]=[];
    // The test results views too: the POST search of a student whose name is looked up first (WIRE_STUDENT), and the GET of the diagnosis results.
    for(const input of [{view:'attendance'},{view:'attendance',date:'2040-01-15',groupKey:'301',studentKey:KEY},SCHEDULE_FOUR,{view:'study_schedule',gradeNo:'2'},{view:'course_study_manager',status:'ING'},
      {...FA_INPUT,displayName:WIRE_STUDENT},{...FA_INPUT,family:'da',displayName:WIRE_STUDENT},{...FA_INPUT,family:'na',displayName:WIRE_STUDENT},NEW_DIAG_INPUT])
      outs.push(await w.schedule.get(input));
    for(const extra of [{},{view:'videos'},{view:'incomplete'},{view:'teacher_summary'}])outs.push(await w.prestudy.prestudyGet(ask(WIRE_STUDENT,extra)));
    outs.push(await w.prestudy.prestudyReportGet({...ask(WIRE_STUDENT),prestudyKey:'12346'}));
    expect(outs.map(o=>o.status)).toEqual(['observed','observed','observed','filters_required','observed',...Array(outs.length-5).fill('observed')]);
    expect(w.guard.forbidden()).toEqual([]);
    expect(w.guard.requests.filter(r=>r.role==='write')).toHaveLength(0);
    expect(w.guard.requests.length).toBeGreaterThan(10);
  });
  test('lms_reads_r6_the_transport_answers_write_forbidden_outside_the_table',async()=>{
    const guard=writeForbiddenTransport(()=>new Response('page'));
    for(const url of [`https://dc.gang-a.kr${ATT}?p_process=Delete`,`https://dc.gang-a.kr${CM}?reqCmd=StudyScheduleSave`,'https://dc.gang-a.kr/servlet/controller.unknown.Servlet?p_process=Main']){
      const response=await guard.transport(url,{method:'GET'});
      expect({url,status:response.status,text:await response.text()}).toEqual({url,status:403,text:'write_forbidden'});
    }
    expect(guard.forbidden()).toHaveLength(3);
    expect((await guard.transport(`https://dc.gang-a.kr${ATT}?p_process=Main`,{method:'GET'})).status).toBe(200);
    expect(guard.forbidden()).toHaveLength(3);
  });
});

// ---- R7 ---------------------------------------------------------------------------------------
describe('lms-reads R7: invalid dates and periods refuse before any request',()=>{
  const invalid:[string,Record<string,unknown>][]=[
    ['a day that does not exist',{view:'attendance',date:'2040-02-30'}],
    ['29 February of a common year',{view:'attendance',date:'2039-02-29'}],
    ['month 13',{view:'attendance',date:'2040-13-01'}],
    ['a date without zero padding',{view:'attendance',date:'2040-1-5'}],
    ['a date without separators',{view:'attendance',date:'20400115'}],
    ['a word',{view:'attendance',date:'tomorrow'}],
    ['a date with a time',{view:'attendance',date:'2040-01-15T00:00:00'}],
    ['an invalid period start',{view:'attendance',period:{from:'2040-02-30',through:'2040-03-01'}}],
    ['an invalid period end',{view:'attendance',period:{from:'2040-01-01',through:'2040-01-32'}}],
    ['a period of 32 days',{view:'attendance',period:{from:'2040-01-01',through:'2040-02-01'}}],
    ['a period of 90 days',{view:'attendance',period:{from:'2040-01-01',through:'2040-03-30'}}],
    ['a period that ends before it starts',{view:'attendance',period:{from:'2040-01-16',through:'2040-01-15'}}],
    ['a period of at most 31 days across two months',{view:'attendance',period:{from:'2040-01-20',through:'2040-02-10'}}],
    ['a period across two years',{view:'attendance',period:{from:'2040-12-25',through:'2041-01-05'}}],
    ['a date and a period together',{view:'attendance',date:'2040-01-15',period:{from:'2040-01-15',through:'2040-01-16'}}],
    ['a period with another member',{view:'attendance',period:{from:'2040-01-15',through:'2040-01-16',extra:'x'}}],
    ['a period without its end',{view:'attendance',period:{from:'2040-01-15'}}],
    ['a date for study_schedule',{view:'study_schedule',date:'2040-01-15'}],
    ['a period for course_study_manager',{view:'course_study_manager',period:{from:'2040-01-15',through:'2040-01-16'}}],
    ['an unknown view',{view:'attendance_edit'}],
    ['no view',{date:'2040-01-15'}],
    ['an unknown member',{view:'attendance',date:'2040-01-15',write:true}],
    ['a group key that is not a key',{view:'attendance',groupKey:'abc'}],
    ['a student key with a path',{view:'attendance',studentKey:'1/../2'}],
    ['a grade with a query',{view:'study_schedule',gradeNo:'5&p_process=Save'}],
    ['a status with a query',{view:'course_study_manager',status:'ING&search=0'}],
    ['an empty status',{view:'course_study_manager',status:''}],
  ];
  test('lms_reads_r7_invalid_dates_and_periods_refuse_before_any_request',async()=>{
    const w=wire();
    for(const [label,input] of invalid){
      expect({label,parsed:lmsScheduleGetSchema.safeParse(input).success}).toEqual({label,parsed:false});
      let refusal:unknown;
      try{await w.schedule.get(input);}catch(error){refusal=error;}
      expect({label,refused:refusal!==undefined}).toEqual({label,refused:true});
    }
    // Not even the login exchange was sent.
    expect(w.guard.requests).toEqual([]);
    expect(w.seen).toEqual([]);
  });
  test('lms_reads_r7_a_real_calendar_date_and_a_period_of_31_days_in_one_month_are_accepted',async()=>{
    for(const input of [{view:'attendance',date:'2040-02-29'},{view:'attendance',period:{from:'2040-01-01',through:'2040-01-31'}},
      {view:'attendance',period:{from:'2040-01-15',through:'2040-01-15'}},{view:'attendance',period:{from:'2040-12-01',through:'2040-12-31'}}])
      expect({input,parsed:lmsScheduleGetSchema.safeParse(input).success}).toEqual({input,parsed:true});
  });
  test('lms_reads_r7_each_view_refuses_the_members_of_the_other_views',()=>{
    const members:Record<string,unknown>={date:'2040-01-15',period:{from:'2040-01-15',through:'2040-01-16'},groupKey:'301',studentKey:KEY,gradeNo:'5',semesterNo:'1',levelNo:'3',courseKey:'672',status:'ING'};
    const allowed:Record<string,string[]>={attendance:['date','period','groupKey','studentKey'],study_schedule:['gradeNo','groupKey','studentKey','courseKey'],course_study_manager:['gradeNo','semesterNo','levelNo','status']};
    for(const [view,list] of Object.entries(allowed))for(const [member,value] of Object.entries(members)){
      const parsed=lmsScheduleGetSchema.safeParse({view,[member]:value}).success;
      expect({view,member,parsed}).toEqual({view,member,parsed:list.includes(member)});
    }
    // The members of one view together.
    expect(lmsScheduleGetSchema.safeParse({view:'attendance',date:'2040-01-15',groupKey:'301',studentKey:KEY}).success).toBe(true);
    expect(lmsScheduleGetSchema.safeParse({view:'study_schedule',gradeNo:'5',groupKey:'301',studentKey:KEY,courseKey:'672'}).success).toBe(true);
    expect(lmsScheduleGetSchema.safeParse({view:'course_study_manager',gradeNo:'5',semesterNo:'1',levelNo:'3',status:'ING'}).success).toBe(true);
  });
  test('lms_reads_r7_the_client_refuses_the_same_input_before_a_request',async()=>{
    const w=wire();
    await w.backend.client.authenticate?.(credential());
    const before=w.guard.requests.length;
    for(const [,input] of invalid.slice(0,6))await expect((w.backend.client as any).readLmsSchedule({...input,teacherLabel:'Invented Teacher'})).rejects.toThrow('tool_input_invalid');
    expect(w.guard.requests.length).toBe(before);
  });
});

// ---- R8 ---------------------------------------------------------------------------------------
describe('lms-reads R8: a page over 2 MiB or over 1000 rows is source_rejected',()=>{
  const MiB2=2*1024*1024;
  /** A page whose UTF-8 size is over 2 MiB while its character count is under 2 MiB: bytes are measured, not characters. */
  const hangulPad='<!--'+'가'.repeat(750_000)+'-->';
  test('lms_reads_r8_schedule_pages_over_2_MiB_are_source_rejected',async()=>{
    expect(hangulPad.length).toBeLessThan(MiB2);expect(Buffer.byteLength(hangulPad,'utf8')).toBeGreaterThan(MiB2);
    const asciiPad='<!--'+'x'.repeat(MiB2)+'-->';
    const cases:[string,string,Record<string,unknown>][]=[
      ['attendance',attendancePage({pad:hangulPad}),{view:'attendance'}],['attendance ascii',attendancePage({pad:asciiPad}),{view:'attendance'}],
      ['study_schedule',listPage('study_schedule')+hangulPad,{view:'study_schedule'}],['course_study_manager',listPage('course_study_manager')+asciiPad,{view:'course_study_manager'}],
    ];
    for(const [label,html,input] of cases){
      const op=input.view==='attendance'?'Main':input.view==='study_schedule'?'StudySchedule':'CourseStudyManager';
      const out:any=await wire({[op]:html}).schedule.get(input);
      expect({label,status:out.status,reasonCode:out.reasonCode,rows:out.rows}).toEqual({label,status:'unavailable',reasonCode:'source_rejected',rows:undefined});
    }
    // A declared length over the limit is refused without reading the body.
    const declared:any=await wire({Main:()=>new Response(attendancePage(),{headers:{'Content-Length':String(MiB2+1)}})}).schedule.get({view:'attendance'});
    expect(declared).toMatchObject({status:'unavailable',reasonCode:'source_rejected'});
    // A page just under the limit is read.
    const underPad='<!--'+'x'.repeat(MiB2-Buffer.byteLength(attendancePage(),'utf8')-7)+'-->';
    const underPage=attendancePage({pad:underPad});expect(Buffer.byteLength(underPage,'utf8')).toBe(MiB2);
    const under:any=await wire({Main:underPage}).schedule.get({view:'attendance'});
    expect(under.status).toBe('observed');
  });
  test('lms_reads_r8_schedule_pages_over_1000_rows_are_source_rejected',async()=>{
    const row=(i:number)=>[`2040-01-${String(1+i%28).padStart(2,'0')}`,`Invented Course ${i}`,'정규','출석','m'];
    const many=(n:number)=>Array.from({length:n},(_,i)=>row(i));
    const at1000:any=await wire({Main:attendancePage({rows:many(1000)})}).schedule.get({view:'attendance'});
    expect({status:at1000.status,rows:at1000.rows?.length}).toEqual({status:'observed',rows:1000});
    const at1001:any=await wire({Main:attendancePage({rows:many(1001)})}).schedule.get({view:'attendance'});
    expect(at1001).toMatchObject({status:'unavailable',reasonCode:'source_rejected'});expect(at1001.rows).toBeUndefined();
    // The row limit is on the parsed rows, not on the rows of the requested date.
    expect(await wire({Main:attendancePage({rows:many(1001)})}).schedule.get({view:'attendance',date:'2040-01-02'})).toMatchObject({reasonCode:'source_rejected'});
    for(const view of ['study_schedule','course_study_manager'] as const){
      const op=view==='study_schedule'?'UserSearch':'CourseStudyManager',input=view==='study_schedule'?SCHEDULE_FOUR:{view};
      const rows=(n:number)=>Array.from({length:n},(_,i)=>[`Invented Course ${i}`,'월','c']);
      expect((await wire({[op]:listPage(view,{rows:rows(1000)})}).schedule.get(input) as any).rows).toHaveLength(1000);
      expect(await wire({[op]:listPage(view,{rows:rows(1001)})}).schedule.get(input)).toMatchObject({status:'unavailable',reasonCode:'source_rejected'});
    }
  });
  test('lms_reads_r8_prestudy_pages_over_2_MiB_or_1000_rows_are_source_rejected',async()=>{
    const asciiPad='<!--'+'x'.repeat(MiB2)+'-->';
    const cases:[string,Pages,Record<string,unknown>][]=[
      ['the waiting form page over 2 MiB',{WebUnPreStudy:prestudyList('WebUnPreStudy',{pad:hangulPad})},{view:'incomplete'}],
      ['the waiting result over 2 MiB',{WebUnPreStudy:(body)=>prestudyList('WebUnPreStudy',{pad:body.has('student_name')?asciiPad:''})},{view:'incomplete'}],
      ['the summary page over 2 MiB',{TeacherPrestudySummary:summaryPage({pad:hangulPad})},{view:'teacher_summary'}],
      ['the waiting list over 1000 rows',{WebUnPreStudy:prestudyList('WebUnPreStudy',{extraRows:1000})},{view:'incomplete'}],
      ['the completed list over 1000 rows',{WebCtPreStudy:prestudyList('WebCtPreStudy',{extraRows:1000})},{}],
      ['the summary over 1000 rows',{TeacherPrestudySummary:summaryPage({extraRows:1000})},{view:'teacher_summary'}],
    ];
    for(const [label,pages,extra] of cases){
      const out:any=await wire(pages).prestudy.prestudyGet(ask(STUDENT,extra));
      expect({label,status:out.status,reasonCode:out.reasonCode}).toEqual({label,status:'unavailable',reasonCode:'source_rejected'});
      expect(out.waiting??out.completed??out.summary).toBeUndefined();
    }
    // 1000 rows are still read.
    const ok:any=await wire({WebUnPreStudy:prestudyList('WebUnPreStudy',{extraRows:999})}).prestudy.prestudyGet(ask(STUDENT,{view:'incomplete'}));
    expect({status:ok.status,waiting:ok.waiting?.length}).toEqual({status:'observed',waiting:1});
    // The report row's pages are bounded the same way.
    for(const op of ['WebPreStudy','prestudy_ai_report']){
      const html=op==='WebPreStudy'?detailPage+asciiPad:reportPage+hangulPad;
      expect(await wire({[op]:html}).prestudy.prestudyReportGet({...ask(),prestudyKey:'12346'})).toMatchObject({status:'unavailable',reasonCode:'source_rejected'});
    }
  });
});

// ---- R9 ---------------------------------------------------------------------------------------
describe('lms-reads R9: no video URL and no cookie is answered or logged',()=>{
  test('lms_reads_r9_answers_and_failures_hold_no_video_url_and_no_cookie',async()=>{
    const logs:string[]=[];
    const spies=[spyOn(console,'log'),spyOn(console,'error'),spyOn(console,'warn'),spyOn(console,'info'),spyOn(console,'debug')];
    for(const spy of spies)spy.mockImplementation((...args:unknown[])=>{logs.push(args.map(String).join(' '));});
    const stderr=spyOn(process.stderr,'write').mockImplementation(((chunk:unknown)=>{logs.push(String(chunk));return true;}) as never);
    const stdout=spyOn(process.stdout,'write').mockImplementation(((chunk:unknown)=>{logs.push(String(chunk));return true;}) as never);
    const answers:unknown[]=[];
    try{
      const withUrls=(html:string)=>html.replace('Invented memo two',`Invented memo two ${VIDEO_URL}`).replace('Invented Course B',`<a href="${VIDEO_URL}" onclick="playVideo('${VIDEO_URL}')">Invented Course B</a>`);
      const w=wire({Main:withUrls(attendancePage()),UserSearch:listPage('study_schedule',{rows:[[`Invented Course ${VIDEO_URL}`,'월','//cdn.example.invalid/a.mp4']]}),
        CourseStudyManager:listPage('course_study_manager',{rows:[[`<a href="${VIDEO_URL}">Invented Course</a>`,'월','x']]})});
      for(const input of [{view:'attendance'},SCHEDULE_FOUR,{view:'course_study_manager'}])answers.push(await w.schedule.get(input));
      for(const extra of [{},{view:'incomplete'},{view:'teacher_summary'}])answers.push(await w.prestudy.prestudyGet(ask(STUDENT,extra)));
      answers.push(await w.prestudy.prestudyReportGet({...ask(),prestudyKey:'12346'}));
      // The cookie of the login is sent to the LMS, and only there.
      expect(w.guard.requests.length).toBeGreaterThan(5);
      // Refusals and failures carry codes only.
      for(const page of [()=>loginPage,()=>new Response('JSESSIONID='+SESSION,{status:500}),()=>new Response('',{status:302,headers:{location:VIDEO_URL}}),()=>`${VIDEO_URL} ${SESSION}`]){
        const bad=wire({Main:page,TeacherPrestudySummary:page,StudySchedule:page});
        answers.push(await bad.schedule.get({view:'attendance'}),await bad.schedule.get({view:'study_schedule'}),await bad.prestudy.prestudyGet(ask(STUDENT,{view:'teacher_summary'})));
      }
    }finally{
      for(const spy of [...spies,stderr,stdout])spy.mockRestore();
    }
    const all=json(answers)+logs.join('\n');
    for(const forbidden of ['cdn.example','.mp4','playVideo','JSESSIONID',SESSION,'Set-Cookie','prestudy/1_77001'])expect({forbidden,found:all.includes(forbidden)}).toEqual({forbidden,found:false});
    expect((answers[0] as any).rows[1].memo).toBe('Invented memo two');
    expect((answers[3] as any).summary).toEqual([{unitLabel:'9-1 Invented Unit',dateLiteral:'40.01.02 03:04',aiScoreLiteral:'77점 보고서',ratingLiteral:'-',reportAvailable:true,videoAvailable:true}]);
  });
});

// ---- the live search of the two list views (finding ama-live-schedule-views-drift) -----------------
describe('lms-reads: the study schedule and course study manager answer the result table of the live search',()=>{
  const optionKeys=(out:any,name:string)=>out[name].map((o:any)=>o.key);
  // The requests of the call itself: the login exchange and the session's principal page (StudyCourse) are not its own.
  const own=(w:ReturnType<typeof wire>)=>w.guard.requests.filter(r=>r.role!=='login'&&!r.route.endsWith(' StudyCourse'));
  test('lms_reads_study_schedule_search_posts_user_search_with_the_four_filters',async()=>{
    const bodies:string[]=[];
    const w=wire({UserSearch:(body)=>{bodies.push(body.toString());return livePage('study_schedule',scheduleTable(SCHEDULE_ROWS));}});
    const out:any=await w.schedule.get(SCHEDULE_FOUR);
    // Exactly the page's own onSearch POST: one request, the four filters in the form body, nothing in the query.
    expect(bodies).toEqual([`reqCmd=UserSearch&grade_no=5&cls_no=301&student_no=${KEY}&course=672`]);
    expect(w.seen).toEqual([{method:'POST',op:'UserSearch',url:CM}]);
    expect(own(w).map(r=>r.route+' '+r.role)).toEqual([`${CM} UserSearch read`]);
    expect(w.guard.forbidden()).toEqual([]);
    expect(out).toMatchObject({status:'observed',view:'study_schedule',academyWrites:0});
    expect(out.rows).toHaveLength(3);
    expect(optionKeys(out,'grades')).toEqual(['1','2']);
    expect(Object.keys(out).filter(k=>['grades','classes','students','courses'].includes(k))).toEqual(['grades','classes','students','courses']);
    // Another teacher's page is still refused.
    expect(await wire({UserSearch:livePage('study_schedule',scheduleTable(SCHEDULE_ROWS),{teacher:'99002'})}).schedule.get(SCHEDULE_FOUR)).toMatchObject({status:'unavailable',reasonCode:'scope_conflict'});
  });
  test('lms_reads_study_schedule_without_all_filters_answers_filters_required_with_options',async()=>{
    const filters={gradeNo:'5',groupKey:'301',studentKey:KEY,courseKey:'672'};
    const query={gradeNo:'grade_no',groupKey:'cls_no',studentKey:'student_no',courseKey:'course'} as const;
    const subsets:(keyof typeof filters)[][]=[[],['gradeNo'],['gradeNo','groupKey','studentKey'],['groupKey','studentKey','courseKey'],['gradeNo','groupKey','courseKey'],['gradeNo','studentKey','courseKey']];
    for(const keys of subsets){
      const given=Object.fromEntries(keys.map(k=>[k,filters[k]]));
      const w=wire({StudySchedule:livePage('study_schedule',FIRST_PAGE_IMG)});
      const out:any=await w.schedule.get({view:'study_schedule',...given});
      const q=keys.map(k=>`&${query[k]}=${filters[k]}`).join('');
      expect({keys,ops:w.ops(),urls:w.seen.map(x=>x.url)}).toEqual({keys,ops:['GET StudySchedule'],urls:[`${CM}?reqCmd=StudySchedule${q}`]});
      expect({keys,status:out.status,rows:out.rows,columns:out.columns}).toEqual({keys,status:'filters_required',rows:[],columns:[]});
      // The options of the four selects of the start page are answered.
      for(const name of ['grades','classes','students','courses'])expect({keys,name,options:optionKeys(out,name)}).toEqual({keys,name,options:['1','2']});
      expect(w.guard.forbidden()).toEqual([]);
    }
  });
  test('lms_reads_schedule_start_and_no_result_pages_answer_zero_rows',async()=>{
    const searched=[['start page',FIRST_PAGE_IMG],['no-result page',NO_RESULT_IMG]] as const;
    for(const [label,image] of searched){
      const study:any=await wire({UserSearch:livePage('study_schedule',image)}).schedule.get(SCHEDULE_FOUR);
      expect({label,view:'study_schedule',status:study.status,rows:study.rows,columns:study.columns}).toEqual({label,view:'study_schedule',status:'observed',rows:[],columns:[]});
      expect(optionKeys(study,'courses')).toEqual(['1','2']);
      const manager:any=await wire({CourseStudyManager:livePage('course_study_manager',image)}).schedule.get({view:'course_study_manager'});
      expect({label,view:'course_study_manager',status:manager.status,rows:manager.rows,columns:manager.columns}).toEqual({label,view:'course_study_manager',status:'observed',rows:[],columns:[]});
      for(const name of ['grades','semesters','levels','statuses'])expect({label,name,options:optionKeys(manager,name)}).toEqual({label,name,options:['1','2']});
    }
    // The reqCmd input exists without a value; its value is not compared. A list with neither image nor table is still source_drift.
    expect(livePage('study_schedule',FIRST_PAGE_IMG)).toContain('<input type="hidden" name="reqCmd" id="reqCmd" />');
    for(const content of ['','<p>Invented notice</p>','<img src="/renwal/common/img/other.png"/>']){
      expect(await wire({CourseStudyManager:livePage('course_study_manager',content)}).schedule.get({view:'course_study_manager'})).toMatchObject({status:'unavailable',reasonCode:'source_drift'});
      expect(await wire({UserSearch:livePage('study_schedule',content)}).schedule.get(SCHEDULE_FOUR)).toMatchObject({status:'unavailable',reasonCode:'source_drift'});
    }
  });
  test('lms_reads_study_schedule_rowspan_cells_fill_every_column',async()=>{
    const w=wire({UserSearch:livePage('study_schedule',scheduleTable(SCHEDULE_ROWS))});
    const out:any=await w.schedule.get(SCHEDULE_FOUR);
    // colspan is expanded in the header: the two 단원 분류 columns keep the unique naming; a full row has 13 columns.
    expect(out.columns).toEqual(SCHEDULE_COLUMNS);
    expect(out.columns).toHaveLength(13);
    expect(out.rows).toHaveLength(3);
    for(const row of out.rows)expect(Object.keys(row)).toEqual(SCHEDULE_COLUMNS);
    // The rowspan cell of the first row is carried into the second; the cells keep their labels only.
    expect(out.rows[0]).toMatchObject({'단원 분류':'Invented Unit 1','단원 분류#2':'Invented Section 1.1',개념정복:'a-1','평가클리닉':'a-4','평가클리닉#10':'a-8',오답재학습:'a-11'});
    expect(out.rows[1]).toMatchObject({'단원 분류':'Invented Unit 1','단원 분류#2':'Invented Section 1.2',개념정복:'b-1',오답재학습:'b-11'});
    expect(out.rows[2]).toMatchObject({'단원 분류':'Invented Unit 2','단원 분류#2':'Invented Section 2.1',개념정복:'c-1'});
    // No onclick handler (editDate, updateScore, editState) of the page is requested: one POST, nothing else.
    expect(w.seen).toEqual([{method:'POST',op:'UserSearch',url:CM}]);
    expect(JSON.stringify(out)).not.toMatch(/editDate|updateScore|editState/);
    // A colspan body cell and a row that ends early are filled to every column too.
    const spanned=scheduleTable(`<tr><td colspan="2">Invented Unit 3</td>${stepCells('d')}</tr><tr><td>Invented Unit 4</td><td>Invented Section 4.1</td><td>e-1</td></tr>`);
    const short:any=await wire({UserSearch:livePage('study_schedule',spanned)}).schedule.get(SCHEDULE_FOUR);
    expect(short.rows[0]).toMatchObject({'단원 분류':'Invented Unit 3','단원 분류#2':'Invented Unit 3',개념정복:'d-1'});
    for(const row of short.rows)expect(Object.keys(row)).toEqual(SCHEDULE_COLUMNS);
    expect(short.rows[1]).toMatchObject({개념정복:'e-1',필수예제:'',오답재학습:''});
  });
  test('lms_reads_course_study_manager_search_get_parses_course_rows',async()=>{
    const w=wire({CourseStudyManager:livePage('course_study_manager',managerTable)});
    const out:any=await w.schedule.get({view:'course_study_manager',gradeNo:'5',status:'-1'});
    // Always the search=1 GET; a filter not given is the page's own "all" value.
    expect(w.seen).toEqual([{method:'GET',op:'CourseStudyManager',url:`${CM}?reqCmd=CourseStudyManager&grade_no=5&semester_no=0&level_no=0&status=-1&search=1`}]);
    expect(out).toMatchObject({status:'observed',view:'course_study_manager',columns:MANAGER_COLUMNS});
    expect(out.rows).toEqual([
      {'학년-학기':'5-1','레벨':'3','북코드(버전)':'BK001(1)','과정명':'Invented Course A','상태':'ING','시험지':'보기'},
      {'학년-학기':'5-2','레벨':'4','북코드(버전)':'BK002(2)','과정명':'Invented Course B','상태':'END','시험지':'보기'}]);
    expect(Object.keys(out).filter(k=>['grades','semesters','levels','statuses'].includes(k))).toEqual(['grades','semesters','levels','statuses']);
    // testListView is not read: no request beyond the search.
    expect(own(w)).toHaveLength(1);
    expect(w.guard.forbidden()).toEqual([]);
    // With no filter the same GET carries every "all" value.
    const all=wire({CourseStudyManager:livePage('course_study_manager',managerTable)});
    await all.schedule.get({view:'course_study_manager'});
    expect(all.seen.map(x=>x.url)).toEqual([`${CM}?reqCmd=CourseStudyManager&grade_no=0&semester_no=0&level_no=0&status=-1&search=1`]);
  });
});

// ---- view test_results ------------------------------------------------------------------------
describe('lms-reads: view test_results lists the keys of the batch reports',()=>{
  const capture=(rows:unknown[])=>{
    const sent:{url:string;body:string}[]=[];
    return {sent,pages:{UserBySearchTestResult:(body:URLSearchParams,u:URL)=>{sent.push({url:u.pathname+u.search,body:body.toString()});return testResultsPage(rows);},
      TestResultList:(body:URLSearchParams,u:URL)=>{sent.push({url:u.pathname+u.search,body:body.toString()});return testResultsPage(rows);}} as Pages};
  };
  test('lms_reads_test_results_fa_posts_the_pages_search_and_reads_inline_rows',async()=>{
    const c=capture(ATTEMPTS);
    const w=wire(c.pages);
    const out:any=await w.schedule.get(FA_INPUT);
    // One request: the POST of the page's own search form, with the owner's college key, the name, page 1 and the period.
    expect(w.ops()).toEqual(['POST UserBySearchTestResult']);
    expect(c.sent).toEqual([{url:`${TP}?p_process=UserBySearchTestResult&ass_no=1001`,
      body:'clg_no=88001&cls_no=0&p_pageno=1&check_fa_test=1001&stu_name=Invented+Student&chioce_cls=0&sort_date1=2040-01-01&sort_date2=2040-03-31'}]);
    expect(out).toMatchObject({status:'observed',view:'test_results',family:'fa',page:1,academyWrites:0,parentSends:0,execution:'read_only',
      student:{studentId:KEY,displayName:STUDENT},period:{from:'2040-01-01',through:'2040-03-31'},pageRowCount:3,otherStudentRowsOmitted:1});
    expect(out.coverage).toContain('first_page');
    expect(out.rows).toEqual([
      {paperNo:'5510001',testingNo:'3300101',studentKey:KEY,classNo:'0',title:'Invented Test',applyDate:'01-10 15:30',score:85.5},
      {paperNo:'5510002',testingNo:'3300102',studentKey:KEY,classNo:'0',title:TITLE_WITH_QUOTES,applyDate:'01-12 09:05',score:70}]);
    // The da and na families send their own ass_no and check box.
    for(const [family,assNo,flag] of [['da','1000','check_da_test'],['na','1002','check_na_test']] as const){
      const d=capture(ATTEMPTS),x=wire(d.pages);
      expect((await x.schedule.get({...FA_INPUT,family}) as any).status).toBe('observed');
      expect(d.sent[0]!.url).toBe(`${TP}?p_process=UserBySearchTestResult&ass_no=${assNo}`);
      expect(new URLSearchParams(d.sent[0]!.body).get(flag)).toBe(assNo);
      expect(new URLSearchParams(d.sent[0]!.body).get('check_fa_test')).toBe(null);
    }
    // A name that is not the launch's own pair is resolved by the name search first, before the search of the page.
    const g=wire(capture(ATTEMPTS).pages,WIRE_STUDENT);
    expect((await g.schedule.get({...FA_INPUT,displayName:WIRE_STUDENT}) as any).student).toEqual({studentId:KEY,displayName:WIRE_STUDENT});
    expect(g.ops()).toEqual(['POST DtResultSearch','POST UserBySearchTestResult']);
    expect(g.guard.forbidden()).toEqual([]);
    // The name is required and the period at most 92 days, refused before any request; so are the other views' members.
    const refused=wire();
    for(const bad of [{view:'test_results',family:'fa',period:FA_INPUT.period},{view:'test_results',family:'fa',displayName:STUDENT},
      {...FA_INPUT,period:{from:'2040-01-01',through:'2040-04-02'}},{...FA_INPUT,period:{from:'2040-01-01',through:'2039-12-31'}},{...FA_INPUT,sortDate:'1'},
      {view:'test_results',displayName:STUDENT,period:FA_INPUT.period},{...FA_INPUT,family:'ga'},{...FA_INPUT,studentKey:KEY},{...FA_INPUT,date:'2040-01-01'},
      {...NEW_DIAG_INPUT,period:FA_INPUT.period},{...NEW_DIAG_INPUT,sortDate:'4'},{view:'attendance',family:'fa'},{view:'study_schedule',displayName:STUDENT}]){
      expect({bad,parsed:lmsScheduleGetSchema.safeParse(bad).success}).toEqual({bad,parsed:false});
      await expect(refused.schedule.get(bad)).rejects.toBeDefined();
    }
    expect(refused.guard.requests).toEqual([]);
    // 92 days (2040 is a leap year: 01-01 to 03-31 is 91 days; 01-01 to 04-01 is 92) are accepted, across months.
    expect(lmsScheduleGetSchema.safeParse({...FA_INPUT,period:{from:'2040-01-01',through:'2040-04-01'}}).success).toBe(true);
    expect(lmsScheduleGetSchema.safeParse({...FA_INPUT,period:{from:'2040-01-01',through:'2040-04-02'}}).success).toBe(false);
    // The 31 days of the other views stay.
    expect(lmsScheduleGetSchema.safeParse({view:'attendance',period:{from:'2040-01-01',through:'2040-02-01'}}).success).toBe(false);
    expect(lmsScheduleRequest(FA_INPUT as never,{collegeKey:COLLEGE}).method).toBe('POST');
  });
  test('lms_reads_test_results_decodes_the_js_string_literal_before_json',async()=>{
    // The page's literal escapes \' \" \\ and every non-ASCII character as \uXXXX; it is decoded as a JavaScript literal, then parsed as JSON.
    const html=testResultsPage(ATTEMPTS);
    expect(html).toContain("Test\\'s");
    expect(html).toContain('\\"testingName\\"');
    expect(html).toContain('\\\\\\"Quoted');
    expect(html).toContain('\\u');
    expect(html).not.toContain('단원평가');
    const w=wire();
    const out:any=await w.schedule.get(FA_INPUT);
    expect(out.rows[1].title).toBe(TITLE_WITH_QUOTES);
    expect(out.rows[1].title).toContain("'");expect(out.rows[1].title).toContain('"');
    expect(decodeJsSingleQuotedString("a\\'b\\\"c\\\\d\\ne\\u0041\\x42\\u{1F600}\\/")).toBe("a'b\"c\\d\neAB\u{1F600}/");
    for(const bad of ["a\\","\\u12","\\x4","\\u{110000}","\\1","\\00"])expect(()=>decodeJsSingleQuotedString(bad)).toThrow('source_drift');
    // A missing or malformed literal refuses with source_drift, never a guess; code in the page is not run.
    delete (globalThis as any).__lmsEvaluated;
    const cases:[string,string][]=[
      ['no dialog','<html>'+userForm()+'</html>'],
      ['no list','<html>'+userForm()+"<script>var EXTERN_DIALOG = { other: 1 };</script></html>"],
      ['an unterminated literal','<html>'+userForm()+"<script>var EXTERN_DIALOG = { testResultList: JSON.parse('[] };</script></html>"],
      ['json that does not parse',testResultsPage([],{literal:'[{bad'})],
      ['a literal that is not an array',testResultsPage([],{literal:'{}'})],
      ['a row that is not an object',testResultsPage([],{literal:'[1]'})],
      ['an escape that is unknown',testResultsPage([],{literal:'[\\1]'})],
      ['code after the literal',testResultsPage([],{literal:"[]'+(globalThis.__lmsEvaluated=1)+'"})],
      ['a row without its key',testResultsPage([attempt({priNo:undefined})])],
      ['a row with a key that is not a key',testResultsPage([attempt({testingNo:'12; DROP'})])],
    ];
    for(const [label,page] of cases){
      const v=wire({UserBySearchTestResult:page});
      expect({label,out:await v.schedule.get(FA_INPUT)}).toMatchObject({label,out:{status:'unavailable',reasonCode:'source_drift'}});
    }
    expect((globalThis as any).__lmsEvaluated).toBeUndefined();
    // An empty list is an empty answer, and a list over 1000 rows is source_rejected.
    const empty=wire({UserBySearchTestResult:testResultsPage([])});
    expect(await empty.schedule.get(FA_INPUT)).toMatchObject({status:'observed',rows:[],pageRowCount:0,otherStudentRowsOmitted:0});
    const many=wire({UserBySearchTestResult:testResultsPage(Array.from({length:1001},(_,i)=>attempt({pNo:String(i+1)})))});
    expect(await many.schedule.get(FA_INPUT)).toMatchObject({status:'unavailable',reasonCode:'source_rejected'});
    // The teacher key of the page's userForm is checked like the other schedule pages.
    expect(await wire({UserBySearchTestResult:testResultsPage(ATTEMPTS,{teacher:'99002'})}).schedule.get(FA_INPUT)).toMatchObject({status:'unavailable',reasonCode:'scope_conflict'});
    expect(await wire({UserBySearchTestResult:testResultsPage(ATTEMPTS,{noUserForm:true})}).schedule.get(FA_INPUT)).toMatchObject({status:'unavailable',reasonCode:'source_drift'});
    expect(await wire({UserBySearchTestResult:loginPage}).schedule.get(FA_INPUT)).toMatchObject({status:'unavailable',reasonCode:'authentication_required'});
  });
  test('lms_reads_test_results_omits_rows_of_another_student',async()=>{
    const w=wire();
    const out:any=await w.schedule.get(FA_INPUT);
    // stu_name is a name search: the page also lists a student whose name is longer. That row is counted and never answered.
    expect(out.otherStudentRowsOmitted).toBe(1);
    expect(out.rows.map((r:any)=>r.testingNo)).toEqual(['3300101','3300102']);
    expect(out.rows.every((r:any)=>r.studentKey===KEY)).toBe(true);
    const text=JSON.stringify(out);
    for(const leaked of ['3300103','5510003','Other Student Test','77002','Longer'])expect({leaked,found:text.includes(leaked)}).toEqual({leaked,found:false});
    // No row of the student at all: an empty answer that still counts the others.
    const none=wire({UserBySearchTestResult:testResultsPage(ATTEMPTS.slice(2))});
    expect(await none.schedule.get(FA_INPUT)).toMatchObject({status:'observed',rows:[],pageRowCount:1,otherStudentRowsOmitted:1});
  });
  test('lms_reads_test_results_new_diag_reads_paper_and_apply_code',async()=>{
    const c=capture(DIAGNOSES);
    const w=wire(c.pages);
    const all:any=await w.schedule.get(NEW_DIAG_INPUT);
    // One GET of the diagnosis result list; an applicant has no roster key, so no name search and no student key.
    expect(w.ops()).toEqual(['GET TestResultList']);
    expect(c.sent[0]!.url).toBe(`${DM}?reqCmd=TestResultList`);
    expect(all).toMatchObject({status:'observed',view:'test_results',family:'new_diag',page:1,pageRowCount:2,academyWrites:0});
    expect(all.coverage).toContain('first_page');
    expect(all.student).toBeUndefined();expect(all.rows.every((r:any)=>r.studentKey===undefined)).toBe(true);
    expect(all.rows).toEqual([
      {paperNo:'6600001',applyCode:'9001001',studentName:'Invented Applicant',applyDate:'2040.01.05',title:'Invented Diagnosis',score:71},
      {paperNo:'6600002',applyCode:'9001002',studentName:'Invented Other Applicant',applyDate:'2040.01.05',title:'Invented Diagnosis',score:71}]);
    // sortDate is the page's own select value; a displayName is a literal filter on studentName.
    const filtered=await w.schedule.get({...NEW_DIAG_INPUT,sortDate:'12',displayName:'Invented Applicant'}) as any;
    expect(c.sent[1]!.url).toBe(`${DM}?reqCmd=TestResultList&sortDate=12`);
    expect(filtered.sortDate).toBe('12');
    expect(filtered.rows.map((r:any)=>r.applyCode)).toEqual(['9001001']);
    expect((await w.schedule.get({...NEW_DIAG_INPUT,displayName:'Invented Nobody'}) as any).rows).toEqual([]);
    expect(w.ops()).toEqual(['GET TestResultList','GET TestResultList','GET TestResultList']);
    expect(w.guard.forbidden()).toEqual([]);
    // The keys are what academy_official_report_get takes for reportType new_diag.
    expect(filtered.rows[0]).toMatchObject({paperNo:'6600001',applyCode:'9001001'});
    for(const sortDate of ['1','2','3','11','12','13','14','15','16'])expect(lmsScheduleGetSchema.safeParse({...NEW_DIAG_INPUT,sortDate}).success).toBe(true);
    expect(await wire({TestResultList:testResultsPage(DIAGNOSES,{teacher:'99002'})}).schedule.get(NEW_DIAG_INPUT)).toMatchObject({status:'unavailable',reasonCode:'scope_conflict'});
    expect(await wire({TestResultList:testResultsPage([diagnosis({applyCode:''})])}).schedule.get(NEW_DIAG_INPUT)).toMatchObject({status:'unavailable',reasonCode:'source_drift'});
  });
});

// ---- the surface and the skill ----------------------------------------------------------------
describe('lms-reads: the tool surface and the lesson-day skill',()=>{
  const root=resolve(import.meta.dir,'..'),repo=resolve(root,'../../../..');
  const surface=JSON.parse(readFileSync(resolve(root,'release/surface.json'),'utf8')) as {tools:{name:string;title:string;description:string;inputSchema:any}[]};
  const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value),'utf8');
  test('lms_reads_surface_replaces_the_schedule_multiplexer_by_single_purpose_tools',()=>{
    // U4: the 4-view multiplexer is retired (TS-R3); attendance, CISM, prestudy, student and assessment reads are flat tools.
    expect(surface.tools.find(t=>t.name==='academy_lms_schedule_get')).toBeUndefined();
    expect(surface.tools).toHaveLength(24);
    expect(bytes(surface.tools)).toBeLessThanOrEqual(30000);
    const attendance=surface.tools.find(t=>t.name==='academy_attendance_get')!;
    expect(Object.keys(attendance.inputSchema.properties)).toEqual(['date','startDate','endDate','groupKey']);
    expect(attendance.inputSchema.required).toBeUndefined();
    for(const text of ['groups','31','Read'].slice(0,2))expect(attendance.description).toContain(text);
    expect(surfaceOrder).not.toContain('academy_lms_schedule_get');
    expect(surfaceOrder).toEqual(expect.arrayContaining(['academy_attendance_get','academy_cism_get','academy_prestudy_get']));
  });
  test('lms_reads_skill_names_the_flat_tools_and_no_retired_multiplexer',()=>{
    const skill=readFileSync(resolve(repo,'content/skills/academy-lesson-day/SKILL.md'),'utf8');
    for(const name of ['academy_attendance_get','academy_cism_get','academy_prestudy_get','academy_student_get','academy_assessment_results_get'])expect(skill).toContain(name);
    for(const retired of ['academy_lms_schedule_get','academy_runtime_inspect','academy_student_resolve','academy_dailytest_history','academy_student_history_get'])expect(skill).not.toContain(retired);
  });
});

// =====================================================================================================================
// U3b (specs/academy-mcp/lms-reads.md LR-R1 to LR-R2, student-history.md SH-R3 and SH-R4): the entity reads that stay on HTML,
// and the direct prestudy read. A recorded port stands in for the owner session: every request is classed by the
// route table of ./network-deny.ts and the test fails on any request that is not classed read. Invented values only.
// =====================================================================================================================
const U3B_TEACHER='99001',U3B_NOW=Date.parse('2040-01-16T03:00:00Z');
const U3B_PRINCIPAL:HtmlReadPrincipal={teacherKey:U3B_TEACHER,teacherLabel:'Invented Teacher',collegeKey:COLLEGE};
const OTHER_KEY='77002',PRIOR_TEACHER='88002';
const roster=(over:unknown[]=[{pri_no:Number(KEY),student_name:STUDENT,cls_no:1,cls_name:'Invented Class',mem_id:'invented',grade_no:5}])=>({result:'OK',student_list:over});
const prestudyRow=(key:number,over:Record<string,unknown>={})=>({prestudy_key:key,type:0,version:1,student_pri_no:Number(KEY),teacher_pri_no:Number(PRIOR_TEACHER),prestudy_name:'Invented Prestudy '+key,sunit_name:'Invented Unit',create_datetime:'2040-01-02 03:04:05',file_path:VIDEO_URL,...over});
const listRow=(key:number,name:string,over:Record<string,unknown>={})=>({prestudy_key:key,sunit_key:11,sunit_name:'Invented Unit',prestudy_name:'Invented Prestudy '+key,name,version:1,create_datetime:'2040-01-02 03:04:05',...over});
const DIRECT:Record<string,(call:DirectReadCall)=>unknown>={
  getStudentList:()=>roster(),
  GetMyPreStudyList:()=>({result:'OK',message:'',prestudy_list:[prestudyRow(12345),prestudyRow(12346)]}),
  GetUnPreStudyListInfo:()=>({result:'OK',message:'',unprestudy_list_info:[listRow(12345,STUDENT),listRow(99991,'Invented Other Student')]}),
  GetCtPreStudyListInfo:()=>({result:'OK',message:'',ctprestudy_list_info:[listRow(12346,STUDENT,{score:88,max_version_check:1,min_version_check:1}),listRow(99992,'Invented Other Student',{score:50})]}),
  GetPreStudyInfo:call=>({result:'OK',message:'',prestudy_key:Number(call.params!.prestudy_key),clg_no:Number(COLLEGE),student_pri_no:Number(KEY),student_name:STUDENT,teacher_pri_no:Number(PRIOR_TEACHER),
    course_key:672,sunit_key:11,sunit_name:'Invented Unit',prestudy_name:'Invented Prestudy',version:1,status:2,file_path:VIDEO_URL,encoding_result:'success',use_prestudy_ai_report:'Y',analysis_key:55501,score:77,
    create_datetime:'2040-01-02 03:04:05',prestudy_board_info:[]}),
};
const aiReportPage=reportPage+'<script>var scores = [70, 80, 90];</script>';
interface Sent {kind:'direct'|'html';name:string;method:string;path:string;body:string;role:string}
function u3bPort(o:{principal?:HtmlReadPrincipal;direct?:Record<string,(call:DirectReadCall)=>unknown>;html?:(request:HtmlPageRequest,url:URL,form:URLSearchParams)=>string;
  openAttempts?:HtmlReadPort['listOpenAttempts'];handle?:HtmlReadPort['issueObservationHandle'];download?:HtmlReadPort['downloadTextbookPdf']}={}){
  const sent:Sent[]=[];
  const direct={...DIRECT,...(o.direct??{})};
  const port:HtmlReadPort={
    principal:o.principal??U3B_PRINCIPAL,parseHtml:sourceDomParser.parseFromString,now:()=>U3B_NOW,
    async direct(call){
      const body=new URLSearchParams({[call.nameParam]:call.name,...(call.params??{})}).toString();
      sent.push({kind:'direct',name:call.name,method:call.method??'POST',path:call.servletPath,body,role:lmsRequestRole(call.servletPath+'?'+call.nameParam+'='+call.name,body,call.method??'POST')});
      const answer=direct[call.name];if(!answer)throw Error('unexpected_direct_call:'+call.name);
      return answer(call);
    },
    async html(request){
      const url=new URL(request.path,'https://dc.gang-a.kr'),form=new URLSearchParams(request.body??'');
      const name=url.searchParams.get('p_process')??url.searchParams.get('reqCmd')??form.get('p_process')??form.get('reqCmd')??'jsp';
      sent.push({kind:'html',name,method:request.method,path:url.pathname,body:url.search+'|'+(request.body??''),role:lmsRequestRole(request.path,request.body,request.method)});
      if(!o.html)throw Error('unexpected_html_request:'+name);
      return o.html(request,url,form);
    },
    ...(o.openAttempts?{listOpenAttempts:o.openAttempts}:{}),...(o.handle?{issueObservationHandle:o.handle}:{}),...(o.download?{downloadTextbookPdf:o.download}:{}),
  };
  return {port,sent,roles:()=>[...new Set(sent.map(s=>s.role))]};
}
const names=(sent:Sent[])=>sent.map(s=>s.name);

describe('lms-reads U3b: academy_prestudy_get over direct CourseDManageServlet (SH-R3)',()=>{
  test('student_history_sh3_prestudy_list_reads_direct_servlets_and_keeps_live_fields',async()=>{
    const f=u3bPort({html:(r,u)=>u.searchParams.get('reqCmd')==='TeacherPrestudySummary'?summaryPage():(()=>{throw Error('unexpected');})()});
    const out:any=await prestudyGet({studentName:STUDENT},f.port);
    expect(names(f.sent)).toEqual(['getStudentList','GetMyPreStudyList','GetUnPreStudyListInfo','GetCtPreStudyListInfo','TeacherPrestudySummary']);
    expect(out.status).toBe('observed');
    expect(out.student).toEqual({studentKey:KEY,displayName:STUDENT});
    // Only the rows of this student (by prestudy key or exact name), every live member kept, no video location.
    expect(out.waiting.map((r:any)=>r.prestudyKey)).toEqual(['12345']);
    expect(out.completed.map((r:any)=>r.prestudyKey)).toEqual(['12346']);
    expect(out.completed[0].score).toBe(88);
    expect(out.studentPrestudy).toHaveLength(2);
    expect(out.studentPrestudy[0]).toMatchObject({teacherKey:PRIOR_TEACHER,studentKey:KEY,teacherPriNo:Number(PRIOR_TEACHER)});
    expect(JSON.stringify(out)).not.toContain(VIDEO_URL);
    expect(JSON.stringify(out)).not.toContain('filePath');
    expect(out.summary).toHaveLength(1);
    expect(out.coverage).toMatchObject({complete:true});
    expect(f.roles()).toEqual(['read']);
    expect(f.sent.find(s=>s.name==='GetMyPreStudyList')!.body).toBe(`reqCmd=GetMyPreStudyList&school_key=${COLLEGE}&user_key=${KEY}&type=2`);
  });
  test('student_history_sh8_expired_video_detail_preserves_ai_report_and_non_expired_fail_refuses',async()=>{
    const expiredPort=u3bPort({
      direct:{GetPreStudyInfo:()=>({result:'FAIL',fail_message:'expired',prestudy_key:12346,analysis_key:9001,encoding_result:'EXPIRED',use_prestudy_ai_report:'yes',score:88,status:'C'})},
      html:()=>aiReportPage,
    });
    const out:any=await prestudyGet({prestudyKey:'12346'},expiredPort.port);
    expect(out.status).toBe('observed');
    expect(out.videoExpired).toBe(true);
    expect(out.analysisKey).toBe('9001');
    expect(out.aiReport).not.toBeNull();
    const failedPort=u3bPort({
      direct:{GetPreStudyInfo:()=>({result:'FAIL',fail_message:'other',prestudy_key:12346,encoding_result:'READY'})},
    });
    const failed:any=await prestudyGet({prestudyKey:'12346'},failedPort.port);
    expect(failed).toMatchObject({status:'unavailable',reasonCode:'prestudy_direct_result_not_ok'});
  });
  test('student_history_sh3_status_filters_the_teacher_lists_and_a_key_alone_needs_no_name',async()=>{
    const waiting=u3bPort();
    const w:any=await prestudyGet({studentKey:KEY,status:'waiting'},waiting.port);
    expect(names(waiting.sent)).toEqual(['GetMyPreStudyList','GetUnPreStudyListInfo']);
    expect(w.waiting.map((r:any)=>r.prestudyKey)).toEqual(['12345']);
    expect(w.completed).toBeUndefined();
    // A key alone cannot filter the HTML summary by name: that is said, not hidden.
    expect(w.summary).toBeUndefined();
    expect(w.coverage.complete).toBe(false);
    expect(w.coverage.omissions).toContain('summary_needs_studentName');
    const done=u3bPort({html:()=>summaryPage()});
    const c:any=await prestudyGet({studentKey:KEY,status:'completed'},done.port);
    expect(names(done.sent)).toEqual(['GetMyPreStudyList','GetCtPreStudyListInfo']);
    expect(c.completed.map((r:any)=>r.prestudyKey)).toEqual(['12346']);
  });
  test('student_history_sh3_no_student_answers_the_whole_teacher_lists',async()=>{
    const f=u3bPort({html:()=>summaryPage({extraRows:2})});
    const out:any=await prestudyGet({},f.port);
    expect(names(f.sent)).toEqual(['GetUnPreStudyListInfo','GetCtPreStudyListInfo','TeacherPrestudySummary']);
    expect(out.waiting).toHaveLength(2);expect(out.completed).toHaveLength(2);expect(out.summary).toHaveLength(3);expect(out.student).toBeUndefined();
  });
  test('student_history_sh3_prestudy_key_reads_the_detail_and_the_ai_report_of_its_analysis_key',async()=>{
    const f=u3bPort({html:(r,u)=>{expect(u.pathname).toBe(REPORT_JSP);expect(u.searchParams.get('analysis_key')).toBe('55501');return aiReportPage;}});
    const out:any=await prestudyGet({prestudyKey:'12346'},f.port);
    expect(names(f.sent)).toEqual(['GetPreStudyInfo','jsp']);
    expect(f.sent[0]!.body).toBe('reqCmd=GetPreStudyInfo&prestudy_key=12346');
    expect(out.detail).toMatchObject({prestudyKey:'12346',analysisKey:'55501',usePrestudyAiReport:'Y',score:77,status:2,studentName:STUDENT,teacherKey:PRIOR_TEACHER,encodingResult:'success'});
    expect(out.detail.filePath).toBeUndefined();
    expect(out.aiReport.scores).toEqual([70,80,90]);
    expect(out.aiReport.sections[0]).toMatchObject({title:'개념 이해'});
    expect(out.analysisKey).toBe('55501');
    expect(out.coverage.complete).toBe(true);
    expect(f.roles()).toEqual(['read']);
  });
  test('student_history_sh3_analysis_key_alone_reads_the_report_without_a_detail_request',async()=>{
    const f=u3bPort({html:()=>aiReportPage});
    const out:any=await prestudyGet({analysisKey:'55501'},f.port);
    expect(names(f.sent)).toEqual(['jsp']);
    expect(out.detail).toBeNull();expect(out.aiReport.scores).toEqual([70,80,90]);
  });
  test('student_history_sh3_a_report_not_ready_and_a_disabled_report_are_coverage_not_failures',async()=>{
    const notReady=u3bPort({html:()=>'<html>리포트를 생성할 수 없습니다</html>'});
    const a:any=await prestudyGet({prestudyKey:'12346'},notReady.port);
    expect(a.status).toBe('observed');expect(a.aiReport).toBeNull();expect(a.coverage).toMatchObject({complete:false});expect(a.coverage.omissions).toContain('ai_report_not_ready');
    const off=u3bPort({direct:{GetPreStudyInfo:()=>({result:'OK',prestudy_key:12346,student_pri_no:Number(KEY),use_prestudy_ai_report:'N',analysis_key:0,score:0,status:1})}});
    const b:any=await prestudyGet({prestudyKey:'12346'},off.port);
    expect(names(off.sent)).toEqual(['GetPreStudyInfo']);
    expect(b.aiReport).toBeNull();expect(b.coverage.omissions).toContain('no_analysis_key');
  });
  test('tool_surface_r2_prestudy_has_no_pairing_xor_every_member_combines',async()=>{
    // studentKey, studentName, status, prestudyKey and analysisKey together, and an unknown member: no refusal.
    const f=u3bPort({html:()=>aiReportPage});
    const out:any=await prestudyGet({studentKey:KEY,studentName:STUDENT,status:'all',prestudyKey:'12346',analysisKey:'55501',includeReports:true,reportId:'1'},f.port);
    expect(out.status).toBe('observed');expect(out.aiReport.scores).toHaveLength(3);
    // A different analysis key than the detail's is used as given and said.
    const other:any=await prestudyGet({prestudyKey:'12346',analysisKey:'55502'},u3bPort({html:(r,u)=>{expect(u.searchParams.get('analysis_key')).toBe('55502');return aiReportPage;}}).port);
    expect(other.coverage.omissions).toContain('analysis_key_differs_from_detail:caller_key_used');
  });
  test('tool_surface_r5_prestudy_failures_are_structured_with_a_cause_class',async()=>{
    const bad:any=await prestudyGet({studentName:STUDENT},u3bPort({direct:{GetMyPreStudyList:()=>({result:'OK',message:''})}}).port);
    expect(bad).toMatchObject({status:'unavailable',causeClass:'parser_drift',reasonCode:'prestudy_direct_drift',automaticRetryAllowed:false});
    expect(bad.checked.length).toBeGreaterThan(0);expect(typeof bad.nextAction).toBe('string');
    const none:any=await prestudyGet({studentName:'Nobody'},u3bPort({direct:{getStudentList:()=>roster([])}}).port);
    expect(none).toMatchObject({causeClass:'no_data',reasonCode:'student_name_not_found'});
    const two:any=await prestudyGet({studentName:STUDENT},u3bPort({direct:{getStudentList:()=>roster([{pri_no:1,student_name:STUDENT},{pri_no:2,student_name:STUDENT}])}}).port);
    expect(two).toMatchObject({status:'refused',causeClass:'invalid_input',reasonCode:'student_name_ambiguous'});
    const mismatch:any=await prestudyGet({studentName:STUDENT,studentKey:'555'},u3bPort().port);
    expect(mismatch).toMatchObject({causeClass:'invalid_input',reasonCode:'student_key_name_mismatch'});
    const badKey:any=await prestudyGet({prestudyKey:'abc'},u3bPort().port);
    expect(badKey).toMatchObject({causeClass:'invalid_input',reasonCode:'input_invalid'});
    const closed:any=await prestudyGet({prestudyKey:'12346'},u3bPort({direct:{GetPreStudyInfo:()=>{throw Error('authentication_required');}}}).port);
    expect(closed).toMatchObject({causeClass:'system_error',reasonCode:'authentication_required'});
  });
});

// ---- DailyRecord: the nested-table page (F03) -------------------------------------------------------------------------
interface DrRow {name:string;stu:string;course?:string;rec:string;cm:string;prg?:string;hw?:string;memo?:string;daily?:string;prev?:string}
const drRow=(r:DrRow)=>{
  const c=r.course??'672',tuple=`0,${c},${r.stu},${r.rec},${r.cm}`;
  return `<tr><td><a href="#" onclick="onOpenDaysMain(${r.stu})">${r.name}</a></td>`
    +`<td><select onchange="onAttn(${tuple})"><option value="1">출석</option><option value="2" selected>지각</option></select></td>`
    +`<td><textarea onfocusout="onFoPrg(${tuple})">${r.prg??''}</textarea></td>`
    +`<td><textarea onfocusout="onFoHw(${tuple})">${r.hw??''}</textarea></td>`
    +`<td><textarea onfocusout="onFoMm(${tuple})">${r.memo??''}</textarea></td>`
    +`<td><table><tr><td><input type="button" value="${r.daily??''}" onclick="setDailyTest(${r.rec},${r.cm},0)"></td></tr></table></td>`
    +`<td><table><tr><td><input type="button" value="${r.prev??''}" onclick="openHomeWorkRate(${r.rec},${r.cm},0)"></td></tr></table></td></tr>`;
};
/** The live shape: the student rows sit in an inner table of the outer page table, and the two assessment controls in tables of their own. */
const drPage=(date:string,teacher:string,rows:DrRow[],extra='')=>`<html><body><form name="f"><input type="hidden" name="std_date" value="${date}"><input type="hidden" name="teacher_pri_no" value="${teacher}"><select name="grp_seq"><option value="301" selected>Invented Group</option></select></form>`
  +`<table><thead><tr><th>이름</th><th>출결</th><th>진도</th><th>숙제</th><th>메모</th><th>테스트</th><th>숙제평가</th></tr></thead><tbody><tr><td colspan="7"><table><tbody>${rows.map(drRow).join('')}</tbody></table></td></tr></tbody></table>${extra}</body></html>`;
const MINE:DrRow={name:STUDENT,stu:KEY,rec:'4410',cm:'5510',prg:'Invented progress A',hw:'Invented homework A',memo:'Invented memo A',daily:'A+',prev:'B'};
const OTHER:DrRow={name:'Invented Other Student',stu:OTHER_KEY,rec:'4411',cm:'5511',prg:'Other progress'};
const fieldsOf=(record:any)=>Object.fromEntries(record.fields.map((f:any)=>[f.field,f.value]));
const drHtml=(over:(date:string,teacher:string)=>string|null=()=>null)=>(r:HtmlPageRequest,u:URL,form:URLSearchParams)=>{
  expect(u.pathname).toBe('/servlet/controller.cct.tutor.DayRecordServlet');expect(r.method).toBe('POST');expect(form.get('p_process')).toBe('Main');expect(form.get('grp_seq')).toBe('0');
  const ymd=form.get('std_ymd')!,date=`${ymd.slice(0,4)}-${ymd.slice(4,6)}-${ymd.slice(6,8)}`,teacher=form.get('teacher_pri_no')!;
  return over(date,teacher)??drPage(date,teacher,[MINE,OTHER]);
};

describe('lms-reads U3b: academy_dailyrecord_get reads all six fields from nested tables (F03, SH-R4)',()=>{
  test('student_history_sh4_dailyrecord_nested_table_extracts_all_fields',async()=>{
    const f=u3bPort({html:drHtml()});
    const out:any=await dailyRecordEntityGet({studentKey:KEY,date:'2040-01-15'},f.port);
    expect(out.status).toBe('observed');
    expect(out.records).toHaveLength(1);
    const record=out.records[0];
    expect(record).toMatchObject({lessonDate:'2040-01-15',recordStatus:'observed',teacherKey:U3B_TEACHER,courseKey:'672',membershipKey:'5510',recordKey:'4410'});
    expect(fieldsOf(record)).toEqual({attendance:'2',progress:'Invented progress A',homework:'Invented homework A',lessonMemo:'Invented memo A',dailyTestAssessment:'A+',previousHomeworkAssessment:'B'});
    expect(record.fields.map((x:any)=>x.field)).toEqual(['attendance','progress','homework','lessonMemo','dailyTestAssessment','previousHomeworkAssessment']);
    expect(record.fields.every((x:any)=>x.present)).toBe(true);
    // P1-4: openHomeWorkRate with a previous lesson's record_seq binds to the enclosing outer lesson row.
    const prevHtml=drPage('2040-01-15',U3B_TEACHER,[MINE]).replace(`openHomeWorkRate(${MINE.rec},${MINE.cm},0)`,`openHomeWorkRate(4409,${MINE.cm},3)`);
    const prevOut:any=await dailyRecordEntityGet({studentKey:KEY,date:'2040-01-15'},u3bPort({html:()=>prevHtml}).port);
    expect(prevOut.records).toHaveLength(1);
    expect(fieldsOf(prevOut.records[0]).previousHomeworkAssessment).toBe('B');
    expect(prevOut.records[0].fields.find((x:any)=>x.field==='previousHomeworkAssessment').present).toBe(true);
    expect(record.fields[0].label).toBe('지각');
    expect(out.otherStudentRowsOmitted).toBe(1);
    expect(JSON.stringify(out)).not.toContain('Other progress');
    expect(f.roles()).toEqual(['read']);
    expect(f.sent[0]!.body).toContain('teacher_pri_no='+U3B_TEACHER);
  });
  test('student_history_sh4_the_row_key_ties_controls_in_inner_tables_not_the_nearest_td',()=>{
    const html=drPage('2040-01-15',U3B_TEACHER,[MINE,{...OTHER,daily:'C-',prev:'D'}]);
    const doc=sourceDomParser.parseFromString(html,'text/html');
    // The fixture is nested: a student row is never a direct row of the outer page table.
    expect(doc.querySelector('select[onchange]')!.closest('table')!.parentElement!.closest('table')).not.toBeNull();
    const page=parseDayRecordHistoryPage(html,sourceDomParser.parseFromString);
    expect(page.rows.map(r=>r.recordKey+':'+r.membershipKey+':'+r.studentKey)).toEqual(['4410:5510:'+KEY,'4411:5511:'+OTHER_KEY]);
    expect(page.rows[0]!.fields.find(f=>f.field==='dailyTestAssessment')!.value).toBe('A+');
    expect(page.rows[1]!.fields.find(f=>f.field==='dailyTestAssessment')!.value).toBe('C-');
    expect(page.rows[1]!.fields.find(f=>f.field==='previousHomeworkAssessment')!.value).toBe('D');
    expect(page.teacherKey).toBe(U3B_TEACHER);expect(page.date).toBe('2040-01-15');
  });
  test('student_history_sh4_a_control_that_is_absent_is_not_present_and_an_empty_one_is_present_and_empty',async()=>{
    const html=drPage('2040-01-15',U3B_TEACHER,[MINE]).replace(/<td><table><tr><td><input type="button" value="B" onclick="openHomeWorkRate\([^)]*\)"><\/td><\/tr><\/table><\/td>/,'').replace('Invented progress A','');
    const out:any=await dailyRecordEntityGet({studentKey:KEY,date:'2040-01-15'},u3bPort({html:()=>html}).port);
    const byField=Object.fromEntries(out.records[0].fields.map((f:any)=>[f.field,f]));
    expect(byField.progress).toMatchObject({present:true,value:''});
    expect(byField.previousHomeworkAssessment).toMatchObject({present:false,value:null});
  });
  test('student_history_sh4_multi_date_read_sends_one_request_per_distinct_date_up_to_14',async()=>{
    const f=u3bPort({html:drHtml((date,teacher)=>drPage(date,teacher,[{...MINE,prg:'progress '+date}]))});
    const out:any=await dailyRecordEntityGet({studentName:STUDENT,date:'today',dates:['2040-01-14','2040-01-15','yesterday','2040-01-15']},f.port);
    expect(out.records.map((r:any)=>r.lessonDate)).toEqual(['2040-01-14','2040-01-15','2040-01-16']);
    expect(out.records.map((r:any)=>fieldsOf(r).progress)).toEqual(['progress 2040-01-14','progress 2040-01-15','progress 2040-01-16']);
    expect(f.sent.filter(s=>s.kind==='html')).toHaveLength(3);
    const fourteen=Array.from({length:14},(_,i)=>`2040-02-${String(i+1).padStart(2,'0')}`);
    const g=u3bPort({html:drHtml()});
    expect(((await dailyRecordEntityGet({studentKey:KEY,dates:fourteen},g.port)) as any).records).toHaveLength(14);
    const over:any=await dailyRecordEntityGet({studentKey:KEY,dates:[...fourteen,'2040-02-15']},u3bPort({html:drHtml()}).port);
    expect(over).toMatchObject({causeClass:'invalid_input'});
  });
  test('student_history_sh4_prior_teacher_handover_reads_that_teachers_page_and_cross_teacher_block_is_explicit',async()=>{
    // Read: the server answers the requested teacher's page.
    const ok=u3bPort({html:drHtml((date,teacher)=>drPage(date,teacher,[{...MINE,memo:'prior memo'}]))});
    const read:any=await dailyRecordEntityGet({studentKey:KEY,date:'2040-01-10',teacherKey:PRIOR_TEACHER},ok.port);
    expect(ok.sent[0]!.body).toContain('teacher_pri_no='+PRIOR_TEACHER);
    expect(read.records[0]).toMatchObject({recordStatus:'observed',teacherKey:PRIOR_TEACHER});
    expect(fieldsOf(read.records[0]).lessonMemo).toBe('prior memo');
    // Block 1: the server echoes the logged-in teacher's page for another teacher's key.
    const echoed:any=await dailyRecordEntityGet({studentKey:KEY,date:'2040-01-10',teacherKey:PRIOR_TEACHER},u3bPort({html:drHtml((date)=>drPage(date,U3B_TEACHER,[MINE]))}).port);
    expect(echoed.records[0]).toMatchObject({recordStatus:'prior_teacher_scope_forbidden',causeClass:'permission_block',reasonCode:'prior_teacher_scope_forbidden',fields:[]});
    expect(echoed.coverage).toMatchObject({complete:false});expect(echoed.coverage.omissions).toContain('prior_teacher_scope_forbidden:2040-01-10');
    // Block 2: the page names the refusal.
    const marked:any=await dailyRecordEntityGet({studentKey:KEY,date:'2040-01-10',teacherKey:PRIOR_TEACHER},u3bPort({html:drHtml((date,teacher)=>drPage(date,teacher,[],'<p>접근이 제한되었습니다</p>'))}).port);
    expect(marked.records[0].causeClass).toBe('permission_block');
    // No block: the teacher's own request that finds no row is no_data, never a permission block.
    const empty:any=await dailyRecordEntityGet({studentKey:KEY,date:'2040-01-10'},u3bPort({html:drHtml((date,teacher)=>drPage(date,teacher,[OTHER]))}).port);
    expect(empty.records[0]).toMatchObject({recordStatus:'no_record_on_date',causeClass:'no_data',reasonCode:'no_record_on_date'});
    expect(empty.coverage.complete).toBe(false);
    // A prior teacher whose page is served and has no row for the student is no_data too.
    const priorEmpty:any=await dailyRecordEntityGet({studentKey:KEY,date:'2040-01-10',teacherKey:PRIOR_TEACHER},u3bPort({html:drHtml((date,teacher)=>drPage(date,teacher,[OTHER]))}).port);
    expect(priorEmpty.records[0]).toMatchObject({recordStatus:'no_record_on_date',causeClass:'no_data'});
  });
  test('u8_mj3_a_prior_teacher_page_without_a_teacher_key_is_parser_drift_never_observed_and_never_a_permission_block',async()=>{
    const noTeacher=(date:string,teacher:string)=>drPage(date,teacher,[MINE]).replace(/<input type="hidden" name="teacher_pri_no"[^>]*>/,'');
    expect(noTeacher('2040-01-10',PRIOR_TEACHER)).not.toContain('teacher_pri_no');
    const prior:any=await dailyRecordEntityGet({studentKey:KEY,date:'2040-01-10',teacherKey:PRIOR_TEACHER},u3bPort({html:drHtml(noTeacher)}).port);
    expect(prior.records[0]).toMatchObject({recordStatus:'unavailable',causeClass:'parser_drift',reasonCode:'source_drift',fields:[],teacherKey:PRIOR_TEACHER});
    expect(prior.records.some((r:any)=>r.recordStatus==='observed'||r.causeClass==='permission_block')).toBe(false);
    expect(prior.coverage.omissions).toContain('unavailable:2040-01-10');
    // The marked refusal and the echoed teacher stay the permission block; the logged-in teacher's own page without a key is read as before.
    const marked:any=await dailyRecordEntityGet({studentKey:KEY,date:'2040-01-10',teacherKey:PRIOR_TEACHER},u3bPort({html:drHtml((d,t)=>noTeacher(d,t).replace('</body>','<p>접근이 제한되었습니다</p></body>'))}).port);
    expect(marked.records[0]).toMatchObject({causeClass:'permission_block',reasonCode:'prior_teacher_scope_forbidden'});
    const own:any=await dailyRecordEntityGet({studentKey:KEY,date:'2040-01-10'},u3bPort({html:drHtml(noTeacher)}).port);
    expect(own.records[0]).toMatchObject({recordStatus:'observed'});
  });
  test('u8_mj3_student_history_parse_of_a_prior_teacher_page_without_a_teacher_is_source_drift',async()=>{
    const {parseDailyRecordHistoryPage:parseHistory}=await import('../../../../../apps/academy/dc-gang-a/src/lms/studentHistoryRead.ts');
    const page=(withTeacher:boolean,rows:DrRow[])=>drPage('2040-01-10',PRIOR_TEACHER,rows).replace(withTeacher?/$^/:/<input type="hidden" name="teacher_pri_no"[^>]*>/,'');
    const parse=(html:string,requested:string)=>{try{return parseHistory(html,sourceDomParser.parseFromString,'2040-01-10',KEY,requested,U3B_TEACHER);}catch(e){return (e as Error).message;}};
    // A row for the student, no teacher on the page: drift for a prior teacher (not `observed` under him or her), plain for the logged-in teacher.
    expect(parse(page(false,[MINE]),PRIOR_TEACHER)).toBe('source_drift');
    // No row for the student, no teacher on the page: drift, not `prior_teacher_scope_forbidden`.
    expect(parse(page(false,[OTHER]),PRIOR_TEACHER)).toBe('source_drift');
    expect((parse(page(false,[MINE]),U3B_TEACHER) as any).entry.recordStatus).toBe('observed');
    // The page names the logged-in teacher for a prior teacher's request: the permission block, as before; the page names the requested teacher: observed.
    expect((parse(drPage('2040-01-10',U3B_TEACHER,[OTHER]),PRIOR_TEACHER) as any).entry.recordStatus).toBe('prior_teacher_scope_forbidden');
    expect((parse(page(true,[MINE]),PRIOR_TEACHER) as any).entry.recordStatus).toBe('observed');
  });
  test('student_history_sh4_open_attempts_are_inline_and_an_unconfigured_store_is_said',async()=>{
    const calls:unknown[]=[],handleCalls:unknown[]=[];
    const f=u3bPort({html:drHtml(),openAttempts:async input=>{calls.push(input);return [{attemptRef:'invented-attempt-1',status:'held',lessonDate:'2040-01-15'}];},
      handle:async input=>{handleCalls.push(input);return {observationHandle:'obs-'+input.lessonDate,persistence:'owner_durable'};}});
    const out:any=await dailyRecordEntityGet({studentKey:KEY,date:'2040-01-15'},f.port);
    expect(out.openAttempts).toEqual([{attemptRef:'invented-attempt-1',status:'held',lessonDate:'2040-01-15'}]);
    expect(calls).toEqual([{studentKey:KEY,dates:['2040-01-15'],teacherKey:U3B_TEACHER}]);
    expect(handleCalls).toEqual([]);
    expect(out.records[0].authoringHandle).toBeUndefined();
    expect(out.coverage.complete).toBe(true);
    const forWriteOut:any=await dailyRecordEntityGet({studentKey:KEY,date:'2040-01-15',forWrite:true},f.port);
    expect(handleCalls).toEqual([{studentKey:KEY,displayName:STUDENT,lessonDate:'2040-01-15',teacherKey:U3B_TEACHER}]);
    expect(forWriteOut.records[0].authoringHandle).toEqual({observationHandle:'obs-2040-01-15',persistence:'owner_durable'});
    const bare:any=await dailyRecordEntityGet({studentKey:KEY,date:'2040-01-15'},u3bPort({html:drHtml()}).port);
    expect(bare.openAttempts).toEqual([]);expect(bare.coverage.complete).toBe(false);expect(bare.coverage.omissions).toContain('workflow_store_not_configured:openAttempts_unknown');
  });
  test('student_history_sh4_a_date_mismatch_or_session_page_is_a_failure_and_a_student_is_required',async()=>{
    const drift:any=await dailyRecordEntityGet({studentKey:KEY,date:'2040-01-15'},u3bPort({html:()=>drPage('2040-01-14',U3B_TEACHER,[MINE])}).port);
    expect(drift.records[0]).toMatchObject({recordStatus:'unavailable',causeClass:'parser_drift',reasonCode:'day_record_scope_conflict'});
    const login:any=await dailyRecordEntityGet({studentKey:KEY,date:'2040-01-15'},u3bPort({html:()=>loginPage}).port);
    expect(login).toMatchObject({status:'unavailable',causeClass:'system_error',reasonCode:'authentication_required'});
    const none:any=await dailyRecordEntityGet({date:'2040-01-15'},u3bPort({html:drHtml()}).port);
    expect(none).toMatchObject({status:'refused',causeClass:'invalid_input',reasonCode:'student_required'});
  });
});

describe('lms-reads U3b: academy_attendance_get (F12, LR-R2)',()=>{
  const attendanceHtml=(r:HtmlPageRequest,u:URL)=>{
    expect(u.pathname).toBe(ATT);expect(r.method).toBe('GET');expect(u.searchParams.get('p_process')).toBe('Main');
    const ym=u.searchParams.get('ym');
    if(ym==='204002')return attendancePage({ym:'204002',sdate:'2040-02',rows:[['2040-02-01(목)','Invented Course A','정규','출석','m'],['2040-02-03(토)','Invented Course A','정규','결석','m']]});
    return attendancePage();
  };
  test('lms_reads_lr2_attendance_optional_group',async()=>{
    const f=u3bPort({html:attendanceHtml});
    const out:any=await attendanceGet({},f.port);
    expect(f.sent).toHaveLength(1);
    const q=new URL(f.sent[0]!.path+f.sent[0]!.body.split('|')[0]!,'https://dc.gang-a.kr').searchParams;
    expect(q.has('grp_seq')).toBe(false);expect(q.has('ym')).toBe(false);
    expect(out.rows).toHaveLength(3);
    expect(out.groups).toEqual([{groupKey:'301',groupName:'Invented Group A',selected:true},{groupKey:'302',groupName:'Invented Group B',selected:false}]);
    expect(out.students[0]).toEqual({studentKey:KEY,studentName:STUDENT});
    expect(out.coverage).toMatchObject({complete:false});expect(out.coverage.omissions).toContain('group_not_specified:page_default_group_only');
    // With a group chosen the same call states no omission and sends the page's own `grp_seq`.
    const g=u3bPort({html:attendanceHtml});
    const named:any=await attendanceGet({groupKey:'302'},g.port);
    expect(g.sent[0]!.body).toContain('grp_seq=302');
    expect(named.coverage.complete).toBe(true);expect(named.groups).toHaveLength(2);
    expect(f.roles()).toEqual(['read']);
  });
  test('lms_reads_lr2_attendance_date_and_range_forms_never_trap',async()=>{
    const one=u3bPort({html:attendanceHtml});
    const day:any=await attendanceGet({date:'2040-01-15'},one.port);
    expect(day.rows.map((r:any)=>r.lessonDate)).toEqual(['2040-01-15']);
    expect(one.sent[0]!.body).toContain('ym=204001');expect(one.sent[0]!.body).toContain('sdate=2040-01');
    const relative:any=await attendanceGet({date:'yesterday'},u3bPort({html:attendanceHtml}).port);
    expect(relative.rows.map((r:any)=>r.lessonDate)).toEqual(['2040-01-15']);
    for(const names of [['startDate','endDate'],['fromDate','toDate']] as const){
      const range:any=await attendanceGet({[names[0]]:'2040-01-14',[names[1]]:'2040-01-15'},u3bPort({html:attendanceHtml}).port);
      expect(range.rows.map((r:any)=>r.lessonDate)).toEqual(['2040-01-14','2040-01-15']);
    }
    // A date given with a range, a member of another mode and an unknown member are all accepted; the ignored date is said.
    const both:any=await attendanceGet({date:'2040-01-01',fromDate:'2040-01-14',toDate:'2040-01-16',studentName:'x',view:'attendance'},u3bPort({html:attendanceHtml}).port);
    expect(both.rows).toHaveLength(3);expect(both.coverage.omissions).toContain('date_ignored_range_given');
    const onlyFrom:any=await attendanceGet({fromDate:'2040-01-15'},u3bPort({html:attendanceHtml}).port);
    expect(onlyFrom.rows.map((r:any)=>r.lessonDate)).toEqual(['2040-01-15']);
  });
  test('lms_reads_lr2_attendance_window_over_a_month_end_is_one_get_per_month',async()=>{
    const f=u3bPort({html:attendanceHtml});
    const out:any=await attendanceGet({startDate:'2040-01-30',endDate:'2040-02-02'},f.port);
    expect(f.sent).toHaveLength(2);
    expect(f.sent[0]!.body).toContain('ym=204001');expect(f.sent[1]!.body).toContain('ym=204002');
    expect(out.rows.map((r:any)=>r.lessonDate)).toEqual(['2040-02-01']);
    expect(attendanceWindows({from:'2040-01-30',through:'2040-02-02'}).map(w=>w.range)).toEqual([{from:'2040-01-30',through:'2040-01-31'},{from:'2040-02-01',through:'2040-02-02'}]);
    expect(()=>attendanceWindows({from:'2040-01-01',through:'2040-02-01'})).toThrow('tool_input_invalid');
  });
  test('lms_reads_lr2_attendance_refuses_bad_windows_before_any_request',async()=>{
    for(const input of [{startDate:'2040-01-01',endDate:'2040-02-05'},{startDate:'2040-01-10',endDate:'2040-01-09'},{date:'2040-02-30'},{groupKey:'x'},{date:'never'}]){
      const f=u3bPort({html:attendanceHtml});
      const out:any=await attendanceGet(input,f.port);
      expect({input,status:out.status,causeClass:out.causeClass,requests:f.sent.length}).toEqual({input,status:'refused',causeClass:'invalid_input',requests:0});
    }
  });
  test('lms_reads_lr2_attendance_page_drift_and_session_pages_are_structured',async()=>{
    const drift:any=await attendanceGet({},u3bPort({html:()=>attendancePage({table:false})}).port);
    expect(drift).toMatchObject({status:'unavailable',causeClass:'parser_drift',reasonCode:'source_drift'});
    const other:any=await attendanceGet({},u3bPort({html:()=>attendancePage({teacher:'11111'})}).port);
    expect(other).toMatchObject({causeClass:'parser_drift',reasonCode:'scope_conflict'});
    const login:any=await attendanceGet({},u3bPort({html:()=>loginPage}).port);
    expect(login).toMatchObject({causeClass:'system_error',reasonCode:'authentication_required'});
  });
});

describe('lms-reads U3b: academy_cism_get (LR-R2)',()=>{
  const handlers=readFileSync(resolve(import.meta.dir,'../../../../../apps/academy/dc-gang-a/tests/lms/fixtures/cism-handlers.js.txt'),'utf8');
  const CISM_TEACHER:HtmlReadPrincipal={teacherKey:'90001',teacherLabel:'Fictional Teacher',collegeKey:COLLEGE};
  const narratives=['i_1','i_2','s_1','s_2','s_3','s_4','m_1','m_2'];
  function cismPage(date:string){
    const {periodStart,periodEnd}=cismWeek(date),a=new Date(periodStart),b=new Date(periodEnd);
    return `<h1>주간 교무회의 CISM 작성</h1><form id="theDateForm"><input name="reqCmd" value="CismChartMain"><input id="the_date" value="${date}"><input id="tutor_pri_no" value="90001"><input id="teacher_name" value="Fictional Teacher"><label>2040-03 주차 (${a.getUTCMonth()+1}월${a.getUTCDate()}일~${b.getUTCMonth()+1}월${b.getUTCDate()}일)</label></form>`
      +`<label id="grp_name_0">Fictional Group</label><select id="class_mode_0" onchange="setCismData('class_mode',0,90002,90003,1);"><option value="0">-선택-</option><option value="3">상</option><option value="2">중</option><option value="1">하</option></select>`
      +`<table><tr><td>Fictional Student</td><td><input id="think_note_0" onfocusout="setCismData('think_note',0,90002,90003,1);" value=""></td><td><input id="week_test_0" onfocusout="setCismData('week_test',0,90002,90003,1);" value=""></td></tr><tr><th id="think_note_0">0</th></tr></table>`
      +narratives.map(n=>`<label>${n}</label><textarea name="${n}" id="${n}" onfocusout="javascript:onTextareaFocusOut(this,'${n}');">${n==='i_1'?'Invented narrative '+date:''}</textarea>`).join('')+`<script>${handlers}</script>`;
  }
  const cismHtml=(r:HtmlPageRequest,u:URL)=>{
    expect(u.pathname).toBe('/servlet/controller.cct.common.CourseCommonServlet');expect(r.method).toBe('GET');
    expect(u.searchParams.get('reqCmd')).toBe('CismChartMain');expect(u.searchParams.get('tutor_pri_no')).toBe('90001');
    return cismPage(u.searchParams.get('the_date')!);
  };
  test('lms_reads_lr2_cism_date_or_month_no_scope',async()=>{
    const week=u3bPort({principal:CISM_TEACHER,html:cismHtml});
    const out:any=await cismGet({},week.port);
    expect(week.sent).toHaveLength(1);expect(week.sent[0]!.body).toContain('the_date=2040-01-16');
    expect(out).toMatchObject({status:'observed',mode:'week'});
    expect(out.weekReport.date).toBe('2040-01-16');expect(out.weekReport.fields).toHaveLength(11);
    expect(out.weekReport.fields.filter((f:any)=>f.kind==='narrative')).toHaveLength(8);
    expect(out.weekReport.fields[0].value).toBe('Invented narrative 2040-01-16');
    expect(out.emptyFieldCount).toBe(9);expect(out.coverage.complete).toBe(true);
    expect(out.monthReports).toBeUndefined();
    expect(week.roles()).toEqual(['read']);
    // `date` names the week: a relative word and an ISO date both work.
    const dated=u3bPort({principal:CISM_TEACHER,html:cismHtml});
    expect(((await cismGet({date:'2040-01-10'},dated.port)) as any).weekReport.date).toBe('2040-01-10');
    const month=u3bPort({principal:CISM_TEACHER,html:cismHtml});
    const m:any=await cismGet({month:'2040-01'},month.port);
    const weeks=cismMonthDates('2040-01');
    expect(m.mode).toBe('month');expect(m.monthReports.map((r:any)=>r.date)).toEqual(weeks);expect(month.sent).toHaveLength(weeks.length);
    expect(m.weekReport).toBeUndefined();
    // Both given: no refusal, the month is read and the date's omission is said.
    const both:any=await cismGet({date:'2040-01-10',month:'2040-01'},u3bPort({principal:CISM_TEACHER,html:cismHtml}).port);
    expect(both.mode).toBe('month');expect(both.coverage.omissions).toContain('date_ignored_month_given');
  });
  test('lms_reads_lr2_cism_wrong_page_or_month_input_is_structured',async()=>{
    const wrongTeacher:any=await cismGet({},u3bPort({html:(r,u)=>cismPage(u.searchParams.get('the_date')!)}).port);
    expect(wrongTeacher).toMatchObject({status:'unavailable',reasonCode:'cism_scope_conflict'});
    const badMonth:any=await cismGet({month:'2040-13'},u3bPort({principal:CISM_TEACHER,html:cismHtml}).port);
    expect(badMonth).toMatchObject({status:'refused',causeClass:'invalid_input'});
    const drift:any=await cismGet({date:'2040-01-10'},u3bPort({principal:CISM_TEACHER,html:()=>'<h1>other</h1>'}).port);
    expect(drift.status).toBe('unavailable');expect(drift.automaticRetryAllowed).toBe(false);
  });
});

describe('lms-reads U3b: academy_textbook_catalog_get (LR-R2)',()=>{
  const BASE='https://storage.studyq.net/data/answer/mi/book/',SAMPLE=BASE+'g7_invented_sample_1_1.pdf',ANSWER=BASE+'g7_invented_answer_1_1.pdf';
  const REF=(url:string)=>createHash('sha256').update(JSON.stringify(['middle',url])).digest('hex');
  const row=(label:string,link:string)=>`<tr><td>${label}</td><td><button onclick="fullUrlDownloadFile('${link}')">pdf</button></td></tr>`;
  const catalogPage=(level='중등부')=>`<div class="tab tab-on">${level}</div><table>${row('Invented middle1 term1 sample',SAMPLE)}${row('Invented middle1 term1 answer',ANSWER)}</table>`;
  const catalogHtml=(r:HtmlPageRequest,u:URL)=>{expect(u.pathname).toBe('/servlet/controller.coursemanage.CourseManageServlet');expect(u.searchParams.get('reqCmd')).toBe('GaStudyAnswer');const g=u.searchParams.get('grade');return catalogPage(g==='elementary'?'초등부':g==='high'?'고등부':'중등부');};
  const pinnedBook=((JSON.parse(readFileSync(resolve(import.meta.dir,'../data/textbook-structure.json'),'utf8')) as {records:{book:string}[]}).records[0]!).book;
  test('lms_reads_lr2_catalog_toc_without_view_selector',async()=>{
    const f=u3bPort({html:catalogHtml});
    const out:any=await textbookCatalogGet({book:pinnedBook},f.port);
    expect(f.sent).toHaveLength(0);
    expect(out.status).toBe('observed');expect(out.toc).toBeUndefined();
    expect(out.entries).toBeUndefined();expect(out.sourceRequests).toBe(0);
    expect(out.coverage).toMatchObject({complete:false,omissions:['toc_served_by_bridge']});
    const directToc:any=lookupTextbookToc(pinnedBook);
    expect(directToc.status).toBe('observed');expect(directToc.records[0].book).toBe(pinnedBook);
    const unitToc:any=lookupTextbookToc(pinnedBook,'1');
    expect(unitToc.records[0].unitFilter).toMatchObject({unit:'1',chapter:'1'});
    const missingToc:any=lookupTextbookToc('No Such Invented Book');
    expect(missingToc.status).toBe('not_found');
    const unit:any=await textbookCatalogGet({book:pinnedBook,unit:'1'},u3bPort().port);
    expect(unit.status).toBe('observed');expect(unit.sourceRequests).toBe(0);expect(unit.coverage.omissions).toContain('toc_served_by_bridge');
  });
  test('lms_reads_lr2_catalog_lists_filters_and_merges_with_the_toc_without_a_selector',async()=>{
    const f=u3bPort({html:catalogHtml});
    const all:any=await textbookCatalogGet({},f.port);
    expect(f.sent).toHaveLength(1);expect(f.sent[0]!.body.startsWith('?reqCmd=GaStudyAnswer|')).toBe(true);
    expect(all.schoolLevel).toBe('middle');expect(all.entries.map((e:any)=>e.kind)).toEqual(['sample','answer']);expect(all.totalObservedPdfLinks).toBe(2);
    const answers:any=await textbookCatalogGet({documentKind:'answer'},u3bPort({html:catalogHtml}).port);
    expect(answers.entries.map((e:any)=>e.documentRef)).toEqual([REF(ANSWER)]);
    const queried:any=await textbookCatalogGet({query:'SAMPLE'},u3bPort({html:catalogHtml}).port);
    expect(queried.entries.map((e:any)=>e.kind)).toEqual(['sample']);
    const high=u3bPort({html:catalogHtml});
    await textbookCatalogGet({schoolLevel:'high'},high.port).catch(()=>undefined);
    expect(high.sent[0]!.body).toContain('grade=high');
    // endpoint-layer textbookCatalogGet returns catalog entries without toc (bridge merges local toc); lookupTextbookToc serves TOC.
    const both:any=await textbookCatalogGet({book:pinnedBook,query:'invented',documentKind:'all'},u3bPort({html:catalogHtml}).port);
    expect(both.toc).toBeUndefined();expect(both.entries).toHaveLength(2);
    expect(lookupTextbookToc(pinnedBook).status).toBe('observed');
    expect(f.roles()).toEqual(['read']);
  });
  test('lms_reads_lr2_catalog_download_saves_one_observed_pdf_through_the_owner_port',async()=>{
    const calls:unknown[]=[];
    const f=u3bPort({html:catalogHtml,download:async input=>{calls.push(input);return {documentRef:input.documentRef,filename:'g7_invented_answer_1_1.pdf',sha256:'a'.repeat(64),byteLength:1234,artifactPath:'/owner/artifacts/x.pdf'};}});
    const out:any=await textbookCatalogGet({downloadDocumentRef:REF(ANSWER)},f.port);
    expect(calls).toEqual([{schoolLevel:'middle',documentRef:REF(ANSWER)}]);
    expect(out.downloadedPdf).toMatchObject({kind:'answer',sha256:'a'.repeat(64),byteLength:1234,sourceUrl:ANSWER});
    expect(out.downloadedPdf.bytes).toBeUndefined();
    const unknown:any=await textbookCatalogGet({downloadDocumentRef:'b'.repeat(64)},u3bPort({html:catalogHtml,download:async()=>{throw Error('must_not_download');}}).port);
    expect(unknown).toMatchObject({causeClass:'no_data',reasonCode:'textbook_pdf_not_in_current_catalog'});
    const noSaver:any=await textbookCatalogGet({downloadDocumentRef:REF(ANSWER)},u3bPort({html:catalogHtml}).port);
    expect(noSaver).toMatchObject({causeClass:'system_error',reasonCode:'textbook_pdf_download_unavailable'});
    const badRef:any=await textbookCatalogGet({downloadDocumentRef:'not-a-hash'},u3bPort({html:catalogHtml}).port);
    expect(badRef).toMatchObject({causeClass:'invalid_input'});
    // Cross-level scan when schoolLevel is omitted finds a high-school documentRef.
    const highRef=createHash('sha256').update(JSON.stringify(['high',ANSWER])).digest('hex');
    const crossCalls:unknown[]=[];
    const cross:any=await textbookCatalogGet({downloadDocumentRef:highRef},u3bPort({html:catalogHtml,download:async input=>{crossCalls.push(input);return {documentRef:input.documentRef,filename:'g7_invented_answer_1_1.pdf',sha256:'a'.repeat(64),byteLength:1234,artifactPath:'/owner/artifacts/textbook-pdfs/x.pdf'};}}).port);
    expect(cross.status).toBe('observed');
    expect(cross.schoolLevel).toBe('high');
    expect(crossCalls).toEqual([{schoolLevel:'high',documentRef:highRef}]);
  });
  test('lms_reads_lr2_catalog_page_drift_and_truncation_are_structured',async()=>{
    const drift:any=await textbookCatalogGet({},u3bPort({html:()=>'<div class="tab tab-on">중등부</div><table>nothing</table>'}).port);
    expect(drift).toMatchObject({status:'unavailable',causeClass:'parser_drift'});
    const many=Array.from({length:130},(_,i)=>row('Invented book '+i,BASE+`g7_invented_sample_${i+1}_1.pdf`)).join('');
    const big:any=await textbookCatalogGet({},u3bPort({html:()=>`<div class="tab tab-on">중등부</div><table>${many}</table>`}).port);
    expect(big.entries).toHaveLength(100);expect(big.totalMatched).toBe(130);expect(big.coverage).toMatchObject({complete:false,truncated:true});
  });
});

describe('lms-reads U3b: no write request and the retired HTML routes (LR-R1, SH-R5)',()=>{
  test('lms_reads_lr1_retired_html_schedule_and_test_results',()=>{
    expect(RETIRED_LMS_HTML_ROUTES.map(r=>r.operation).sort()).toEqual(['StudySchedule','UserBySearchTestResult','UserSearch']);
    for(const retired of RETIRED_LMS_HTML_ROUTES)
      expect(HTML_READ_ROUTES.some(r=>r.path===retired.path&&r.operation===retired.operation)).toBe(false);
    // The new tools never ask for a retired route.
    expect(isHtmlReadRoute({path:'/servlet/controller.coursemanage.CourseManageServlet?reqCmd=UserSearch',method:'GET'})).toBe(false);
    expect(isHtmlReadRoute({path:'/servlet/controller.tutor.base.TestPageListServlet?p_process=UserBySearchTestResult&ass_no=1001',method:'POST',body:'x=1'})).toBe(false);
  });
  test('student_history_sh5_zero_write_forbidden_and_no_secrets',async()=>{
    // Every route of the table is classed read by the fixture's own route table, and a write route is refused before the port.
    for(const route of HTML_READ_ROUTES){
      const q=route.operation?(route.path.includes('DayRecordServlet')?'':'?'+(route.path.includes('Attendance')||route.path.includes('Alimtalk')?'p_process':'reqCmd')+'='+route.operation):'';
      const body=route.path.includes('DayRecordServlet')?'p_process=Main':undefined;
      const method=route.methods[0]!;
      expect({route:route.path+route.operation,ok:isHtmlReadRoute({path:route.path+q,method,...(body?{body}:{})})}).toEqual({route:route.path+route.operation,ok:true});
      expect(lmsRequestRole(route.path+q,body,method)).toBe('read');
    }
    for(const request of [
      {path:'/servlet/controller.cct.tutor.DayRecordServlet?reqCmd=udtPrg&course_seq=1',method:'GET' as const},
      {path:'/servlet/controller.cct.common.CourseCommonServlet?reqCmd=SetCismContentData',method:'POST' as const,body:'x=1'},
      {path:'/servlet/controller.cct.common.CourseCommonServlet?reqCmd=SetDailyTest',method:'POST' as const,body:'x=1'},
      {path:'https://evil.invalid/servlet/controller.cct.tutor.AttendanceServlet?p_process=Main',method:'GET' as const},
      {path:'/servlet/controller.cct.tutor.DayRecordServlet',method:'GET' as const},
    ])expect({request,ok:isHtmlReadRoute(request)}).toEqual({request,ok:false});
    expect(htmlReadFailure(Error('write_forbidden'),[])).toMatchObject({causeClass:'permission_block',reasonCode:'write_forbidden',status:'refused'});
    const f=u3bPort({html:drHtml()});
    const guarded=u3bPort({html:()=>'unreachable'});
    // A read tool that is handed a port can only reach the port through a read route.
    return dailyRecordEntityGet({studentKey:KEY,date:'2040-01-15'},f.port).then(out=>{
      expect(f.roles()).toEqual(['read']);
      const text=JSON.stringify(out);
      for(const secret of [SESSION,'JSESSIONID','user_jumin','password'])expect({secret,found:text.includes(secret)}).toEqual({secret,found:false});
      expect(guarded.sent).toHaveLength(0);
    });
  });
});

describe('v3 governance: academy_alimtalk_get and colleague prestudy/CISM',()=>{
  test('academy_alimtalk_get_parses_filters_and_enforces_read_only',async()=>{
    const {alimtalkGet,parseAlimtalkList}=await import('../src/html-read-tools.ts');
    const html='<table><tr><th>일시</th><th>학생</th><th>템플릿</th><th>상태</th><th>발송자</th></tr><tr><td>2040-01-15 10:00</td><td>Invented Student</td><td>수업일지</td><td>성공</td><td>Teacher A</td></tr><tr><td>2040-01-10 09:00</td><td>Other Student</td><td>안내</td><td>성공</td><td>Teacher A</td></tr></table>';
    const f=u3bPort({html:()=>html});
    const out:any=await alimtalkGet({startDate:'2040-01-12',endDate:'2040-01-20'},f.port);
    expect(out.status).toBe('observed');
    expect(out.totalCount).toBe(1);
    expect(out.rows[0]).toMatchObject({sentAt:'2040-01-15 10:00',studentName:'Invented Student',templateTitle:'수업일지',status:'성공',sender:'Teacher A'});
    expect(f.roles()).toEqual(['read']);
    expect(()=>parseAlimtalkList('<div>no table</div>',f.port.parseHtml)).toThrow('source_drift');
    const badRange:any=await alimtalkGet({startDate:'2040-01-20',endDate:'2040-01-10'},f.port);
    expect(badRange).toMatchObject({status:'refused',causeClass:'invalid_input',reasonCode:'date_range_from_after_to'});
  });
});
