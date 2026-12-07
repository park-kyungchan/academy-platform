import {describe,expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {lmsRequestRole,writeForbiddenTransport} from './network-deny.ts';
import {AcademyHttpClient} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {mobileRedirectReadEffect,studentHistoryReadRoutes} from '../../../../../apps/academy/dc-gang-a/src/lms/lmsRouteRegistry.ts';
import {surfaceOrder} from '../src/consolidated-tools.ts';
import {parseDirectRosterKeys,StudentHistoryRefusal} from '../../../../../apps/academy/dc-gang-a/src/lms/studentHistoryRead.ts';
import {readAssessmentResults,readStudentGet} from '../src/entity-read-tools.ts';

// Synthetic fixtures and invented values only; 0 live LMS calls.
const TEACHER='99001',PRIOR_TEACHER='99002',COLLEGE='88001',STUDENT='Invented Student',KEY='77001';
const credential=()=>({username:'fictional',password:'fictional'});
const SESSION='invented-session-cookie-9921';
const JUMIN='990101-1234567';

const loginPage='<form id="loginForm" name="loginForm" method="post"><input name="p_process"><input name="p_prino"><input name="p_groupno"><input name="userpwd" type="password"><input name="userid"><input name="cf_pc"><input name="cf_user"><input name="autoLoginCheck"><input name="autoLoginKey"></form><script>document.loginForm.action = "/servlet/controller.login.LoginServlet"; document.loginForm.p_process.value = "c_login";</script>';
const principal=`<a href="/logout">Invented Teacher- [로그아웃]</a><form name="userForm"><input name="pri_no" value="${TEACHER}"></form><form name="form1"><input name="g_pri_no" value="${TEACHER}"><input name="g_clg_no" value="${COLLEGE}"><input name="g_mem_type" value="teacher"></form>`;

const htmlRes=(body:string,headers:Record<string,string>={})=>new Response(body,{status:200,headers:{'Content-Type':'text/html; charset=UTF-8',...headers}});

function makeHarness(handler:(url:string,init?:RequestInit)=>Response|Promise<Response>){
  let loginStep=0;
  const guard=writeForbiddenTransport((url,init)=>{
    if(url.includes('/c_login.jsp')){loginStep++;return htmlRes(loginPage);}
    if(url.includes('LoginServlet')){loginStep++;return htmlRes(principal,{'Set-Cookie':`JSESSIONID=${SESSION}; Path=/`});}
    if(url.includes('StudyCourse')||url.includes('CourseManageIndex')||url.includes('TutorMenuIndexServlet')){loginStep++;return htmlRes(principal);}
    return handler(url,init);
  });
  return {guard,loginSteps:()=>loginStep};
}

function formOf(init?:RequestInit):URLSearchParams{
  return new URLSearchParams(typeof init?.body==='string'?init.body:'');
}

describe('specs/academy-mcp/student-history.md',()=>{
  test('student_history_r3_unknown_mobile_redirect_command_is_classed_write',()=>{
    const path='/servlet/controller.common.MobileRedirectServlet';
    expect(lmsRequestRole(path,'request_servlet=coursemanage.CourseDManageServlet&reqCmd=GetMyCourseList','POST')).toBe('read');
    expect(lmsRequestRole(path,'request_servlet=coursemanage.CourseDManageServlet&reqCmd=GetMyCourseList','GET')).toBe('write');
    expect(lmsRequestRole(path+'?reqCmd=GetMyCourseList','request_servlet=coursemanage.CourseDManageServlet&reqCmd=GetMyCourseList','POST')).toBe('write');
    expect(lmsRequestRole(path,'request_servlet=first.RegAppCommandServlet&reqCmd=appTestingUserAnswerResult','POST')).toBe('write');
    expect(lmsRequestRole(path,'request_servlet=coursemanage.CourseDManageServlet&reqCmd=DeletePreStudyInfo','POST')).toBe('write');
    expect(mobileRedirectReadEffect('POST','first.RegAppCommandServlet','getStudentList')).toBe('read');
    expect(mobileRedirectReadEffect('POST','first.RegAppCommandServlet','appTestingUserAnswerResult')).toBe('write');
    expect(studentHistoryReadRoutes()).toHaveLength(6);
  });

  test('student_history_r10_surface_manifest_and_skill_sync',()=>{
    const root=resolve(import.meta.dir,'..'),repo=resolve(root,'../../../..');
    const surface=JSON.parse(readFileSync(resolve(root,'release/surface.json'),'utf8')) as {tools:{name:string;description:string}[]};
    const manifest=JSON.parse(readFileSync(resolve(root,'docs/runtime-exposure-manifest.json'),'utf8')) as {tools:{name:string;class:string;exposure:string}[]};
    const skill=readFileSync(resolve(repo,'content/skills/academy-lesson-day/SKILL.md'),'utf8');
    const compactBytes=Buffer.byteLength(JSON.stringify(surface.tools),'utf8');

    expect(surface.tools.length).toBeLessThanOrEqual(24);
    expect(compactBytes).toBeLessThanOrEqual(30000);
    expect(surfaceOrder).not.toContain('academy_student_history_get');
    expect(surfaceOrder).toEqual(expect.arrayContaining(['academy_student_get','academy_assessment_results_get','academy_prestudy_get','academy_dailyrecord_get']));
    expect(manifest.tools.find(t=>t.name==='academy_student_history_get')).toBeUndefined();   // U7b: the manifest names the 22 published tools only
    // U7: the lesson-day skill names the flat tools that answer the four histories, not the retired multi-view tool.
    for(const tool of ['academy_student_get','academy_assessment_results_get','academy_prestudy_get','academy_dailyrecord_get']){
      expect(skill).toContain(tool);
    }
    expect(skill).toContain('prior_teacher_scope_forbidden');
    expect(skill).not.toContain('academy_student_history_get');
  });
});

// Direct-API entity reads over the real AcademyHttpClient and the write-forbidden transport (SH-R1, SH-R2, SH-R5, DR-R6).
const xjson=(body:unknown)=>new Response(JSON.stringify(body),{status:200,headers:{'Content-Type':'text/x-json; charset=UTF-8'}});
async function directHarness(handler:(url:string,init?:RequestInit)=>Response|Promise<Response>){
  const {guard,loginSteps}=makeHarness(handler);
  const client=new AcademyHttpClient({teacherLabel:'Invented Teacher',teacherKey:TEACHER,collegeKey:COLLEGE},guard.transport as never);
  await client.authenticate(credential());
  const ctx={reader:client as never,principal:{teacherKey:TEACHER,collegeKey:COLLEGE},now:()=>new Date('2026-12-04T03:00:00Z')};
  return {guard,ctx,loginSteps,client};
}
const directRoutes=(url:string,init?:RequestInit)=>{
  const op=formOf(init).get('reqCmd')??'';
  if(url.includes('MobileRedirectServlet'))return new Response('SERVER_RET_SESSION_INVALID',{status:200,headers:{'Content-Type':'text/xml'}});
  switch(op){
    case 'getStudentList':return xjson({result:'OK',student_list:[{user_key:Number(KEY),user_name:STUDENT}]});
    case 'GetTodayClassStudentList':return xjson({result:'OK',message:'',total_today_student_list:[]});
    case 'GetMyCourseList':return xjson({result:'OK',data:{teacher_list:[{teacher_pri_no:Number(PRIOR_TEACHER),teacher_name:'Invented Prior'},{teacher_pri_no:Number(TEACHER),teacher_name:'Invented Teacher'}],
      course_list:[{course_key:11,user_course_key:12,course_name:'Invented Course',course_status:3,teacher_pri_no:Number(PRIOR_TEACHER),teacher_name:'Invented Prior',grade_no:7,regist_datetime:'2025-03-01 09:00:00'}]}});
    case 'getUserWorkBookList':return xjson({result:'OK',workbook_list:[]});
    case 'GetStudentClassStatusList':return xjson({result:'OK',message:'',student_class_status_list:[]});
    case 'getStudentExamResult':return xjson({result:'OK',exam_result_list:[{ass_no:1001,p_no:5,pri_no:Number(KEY),testing_no:6,testing_name:'Invented FA',apply_date:'2026-11-20',score:88,exam_play_type:0}]});
    case 'appTestingList':return xjson({result:'OK',data:{testing_list:[{p_no:5,testing_no:6,testing_name:'Invented FA',date:'2026-11-20',teacher_name:'Invented Prior',cls_name:'Class X',ass_no:1001,ass_name:'FA',score:88}]}});
    case 'actTestingSearchList':return xjson({result:'OK',testing_result_list:[]});
    default:return new Response('unexpected '+op,{status:500});
  }
};
describe('direct-API entity reads over AcademyHttpClient',()=>{
  test('student_history_sh1_courses_and_prior_teachers_direct',async()=>{
    const {guard,ctx}=await directHarness(directRoutes);
    const r:any=await readStudentGet(ctx,{studentKey:KEY});
    expect(r.status).toBe('ok');
    expect(r.courses[0]).toMatchObject({courseKey:11,courseStatus:3,teacherKey:99002,teacherName:'Invented Prior',registDatetime:'2025-03-01 09:00:00',isLoggedInTeacher:false});
    expect(r.priorTeachers.map((t:any)=>t.teacherName)).toEqual(['Invented Prior']);
    expect(guard.requests.some(u=>String(u).includes('MobileRedirectServlet'))).toBe(false);
    expect(guard.forbidden()).toEqual([]);
  });
  test('student_history_sh2_assessments_full_range_and_new_diag',async()=>{
    const {guard,ctx}=await directHarness(directRoutes);
    const r:any=await readAssessmentResults({...ctx,newDiag:{read:async()=>[{studentName:STUDENT,applyCode:'AC1'}]}},{studentKey:KEY});
    expect(r.status).toBe('ok');
    expect(r.results[0]).toMatchObject({testingNo:6,score:88,teacherName:'Invented Prior',className:'Class X'});
    expect(r.newDiag).toHaveLength(1);
    expect(guard.forbidden()).toEqual([]);
  });
  test('student_history_sh5_zero_write_forbidden_and_no_secrets',async()=>{
    const {guard,ctx}=await directHarness((url,init)=>formOf(init).get('reqCmd')==='GetMyCourseList'
      ?xjson({result:'OK',data:{teacher_list:[],course_list:[{course_key:1,user_course_key:2,user_jumin:JUMIN}]}}):directRoutes(url,init));
    const text=JSON.stringify(await readStudentGet(ctx,{studentKey:KEY}));
    expect(text).not.toContain(JUMIN);expect(text).not.toContain(SESSION);
    expect(guard.forbidden()).toEqual([]);
  });
  test('direct_roster_parser_never_reports_session_mismatch_as_scope_refusal',()=>{
    expect(()=>parseDirectRosterKeys('SERVER_RET_SESSION_INVALID')).toThrow(StudentHistoryRefusal);
    try{parseDirectRosterKeys('SERVER_RET_SESSION_INVALID');}catch(e){expect((e as StudentHistoryRefusal).code).toBe('authentication_required');}
    expect([...parseDirectRosterKeys({result:'OK',student_list:[{user_key:77001,user_name:'x'}]})]).toEqual(['77001']);
    expect(()=>parseDirectRosterKeys({result:'OK'})).toThrow();
  });
});
