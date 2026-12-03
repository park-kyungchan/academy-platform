import {describe,expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {lmsRequestRole,writeForbiddenTransport} from './network-deny.ts';
import {AcademyHttpClient} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {mobileRedirectReadEffect,studentHistoryReadRoutes} from '../../../../../apps/academy/dc-gang-a/src/lms/lmsRouteRegistry.ts';
import {NativeDailyRecordBackend} from '../src/native-dailyrecord-backend.ts';
import {StudentHistoryService,studentHistoryGetSchema} from '../src/student-history-tools.ts';
import {keptTools,newSurfaceTools,surfaceOrder} from '../src/consolidated-tools.ts';

// specs/academy-mcp/student-history.md R1-R10: academy_student_history_get.
// Synthetic fixtures and invented values only; 0 live LMS calls.
const TEACHER='99001',PRIOR_TEACHER='99002',COLLEGE='88001',STUDENT='Invented Student',KEY='77001',OTHER_KEY='77002';
const admission={teacherId:TEACHER,teacherLabel:'Invented Teacher',students:[{studentId:KEY,displayName:STUDENT}],sourceBundleSha256:'b'.repeat(64)};
const credential=()=>({username:'fictional',password:'fictional'});
const SESSION='invented-session-cookie-9921';
const VIDEO_URL='https://cdn.example.invalid/prestudy/1_77001_1_prestudy.mp4';
const JUMIN='990101-1234567';

const loginPage='<form id="loginForm" name="loginForm" method="post"><input name="p_process"><input name="p_prino"><input name="p_groupno"><input name="userpwd" type="password"><input name="userid"><input name="cf_pc"><input name="cf_user"><input name="autoLoginCheck"><input name="autoLoginKey"></form><script>document.loginForm.action = "/servlet/controller.login.LoginServlet"; document.loginForm.p_process.value = "c_login";</script>';
const principal=`<a href="/logout">Invented Teacher- [로그아웃]</a><form name="userForm"><input name="pri_no" value="${TEACHER}"></form><form name="form1"><input name="g_pri_no" value="${TEACHER}"><input name="g_clg_no" value="${COLLEGE}"><input name="g_mem_type" value="teacher"></form>`;

const jsonRes=(body:unknown,headers:Record<string,string>={})=>new Response(JSON.stringify(body),{status:200,headers:{'Content-Type':'application/json; charset=UTF-8',...headers}});
const htmlRes=(body:string,headers:Record<string,string>={})=>new Response(body,{status:200,headers:{'Content-Type':'text/html; charset=UTF-8',...headers}});

function dayRecordHtml(o:{pageTeacher?:string;rows?:{stu:string;course:string;rec:string;cm:string;teacher?:string;attn:string;prg:string;hw:string;memo:string}[];forbidden?:boolean;table?:boolean}={}){
  if(o.forbidden)return `<html><body><form name="form1"><input name="teacher_pri_no" value="${TEACHER}"></form><div>권한이 없습니다.</div></body></html>`;
  const pageTeacher=o.pageTeacher??TEACHER;
  const rows=(o.rows??[]).map(r=>`<tr data-stu-pri-no="${r.stu}"${r.teacher?` data-teacher-pri-no="${r.teacher}"`:''}>`
    +`<td><select name="attn_0" onchange="onAttn(0,'${r.course}','${r.stu}','${r.rec}','${r.cm}')"><option value="${r.attn}" selected>${r.attn}</option></select></td>`
    +`<td><textarea name="prg_0" onfocusout="onFoPrg(0,'${r.course}','${r.stu}','${r.rec}','${r.cm}')">${r.prg}</textarea></td>`
    +`<td><textarea name="hw_0" onfocusout="onFoHw(0,'${r.course}','${r.stu}','${r.rec}','${r.cm}')">${r.hw}</textarea></td>`
    +`<td><textarea name="memo_0" onfocusout="onFoMm(0,'${r.course}','${r.stu}','${r.rec}','${r.cm}')">${r.memo}</textarea></td>`
    +`</tr>`).join('');
  return `<html><body><form name="userForm"><input type="hidden" name="pri_no" value="${pageTeacher}"></form>`
    +`<form name="form1"><input type="hidden" name="teacher_pri_no" value="${pageTeacher}"></form>`
    +(o.table===false?'':`<table><tbody>${rows}</tbody></table>`)+'</body></html>';
}

function makeHarness(handler:(url:string,init?:RequestInit)=>Response|Promise<Response>){
  let loginStep=0;
  const guard=writeForbiddenTransport((url,init)=>{
    if(url.includes('/c_login.jsp')){loginStep++;return htmlRes(loginPage);}
    if(url.includes('LoginServlet')){loginStep++;return htmlRes(principal,{'Set-Cookie':`JSESSIONID=${SESSION}; Path=/`});}
    if(url.includes('StudyCourse')||url.includes('CourseManageIndex')||url.includes('TutorMenuIndexServlet')){loginStep++;return htmlRes(principal);}
    return handler(url,init);
  });
  const client=new AcademyHttpClient({teacherLabel:'Invented Teacher',teacherKey:TEACHER,collegeKey:COLLEGE},guard.transport as never);
  const backend=new NativeDailyRecordBackend(client as never,admission,credential);
  const service=new StudentHistoryService(backend);
  return {guard,service,loginSteps:()=>loginStep};
}

function formOf(init?:RequestInit):URLSearchParams{
  return new URLSearchParams(typeof init?.body==='string'?init.body:'');
}

const defaultRoster=()=>jsonRes({result:'OK',student_list:[{user_key:KEY,user_name:STUDENT},{user_key:'77009',user_name:'Invented Second'}]});

describe('specs/academy-mcp/student-history.md',()=>{
  test('student_history_r1_invalid_inputs_refuse_before_any_request',async()=>{
    const {guard,service}=makeHarness(()=>jsonRes({result:'OK'}));
    const bad:unknown[]=[
      {view:'unknown',studentKey:KEY},
      {view:'enrollment'},
      {view:'enrollment',studentKey:KEY,displayName:STUDENT},
      {view:'enrollment',studentKey:'abc'},
      {view:'enrollment',studentKey:KEY,knownTeacherId:'not-num'},
      {view:'enrollment',studentKey:KEY,knownCourseKeys:['bad']},
      {view:'assessment',studentKey:KEY,date:'2040-02-30'},
      {view:'assessment',studentKey:KEY,includeUnits:true,courseKey:'657'},
      {view:'assessment',studentKey:KEY,courseKey:'657'},
      {view:'prestudy',studentKey:KEY,prestudyType:'bad'},
      {view:'dailyrecord',studentKey:KEY,dates:[]},
      {view:'dailyrecord',studentKey:KEY,dates:['2040-01-16','2040-01-16']},
      {view:'dailyrecord',studentKey:KEY,dates:Array.from({length:15},(_,i)=>`2040-01-${String(i+1).padStart(2,'0')}`)},
      {view:'dailyrecord',studentKey:KEY,dates:['2040-01-16'],teacherId:'bad'},
    ];
    for(const input of bad){
      expect(()=>studentHistoryGetSchema.parse(input)).toThrow();
      await expect(service.get(input)).rejects.toThrow();
    }
    expect(guard.requests).toEqual([]);
  });

  test('student_history_r1_each_view_refuses_other_view_members',async()=>{
    const {guard,service}=makeHarness(()=>jsonRes({result:'OK'}));
    const cross:unknown[]=[
      {view:'enrollment',studentKey:KEY,dates:['2040-01-16']},
      {view:'assessment',studentKey:KEY,knownTeacherId:TEACHER},
      {view:'prestudy',studentKey:KEY,date:'2040-01-16'},
      {view:'dailyrecord',studentKey:KEY,dates:['2040-01-16'],knownCourseKeys:['657']},
    ];
    for(const input of cross){
      await expect(service.get(input)).rejects.toThrow();
    }
    expect(guard.requests).toEqual([]);
  });

  test('student_history_r2_off_roster_student_refuses_with_direct_scope_refused',async()=>{
    const cmds:string[]=[];
    const {guard,service}=makeHarness((url,init)=>{
      const f=formOf(init);
      const cmd=f.get('reqCmd')??'';
      cmds.push(cmd);
      if(cmd==='getStudentList')return defaultRoster();
      return jsonRes({result:'OK',data:{teacher_list:[],course_list:[]}});
    });
    const out=await service.get({view:'enrollment',studentKey:OTHER_KEY});
    expect(out).toMatchObject({status:'unavailable',reasonCode:'direct_scope_refused',academyWrites:0});
    expect(cmds).toEqual(['getStudentList']);
    expect(guard.forbidden()).toEqual([]);
  });

  test('student_history_r2_other_student_rows_omitted_and_counted',async()=>{
    const {service}=makeHarness((url,init)=>{
      const f=formOf(init);
      const cmd=f.get('reqCmd');
      if(cmd==='getStudentList')return defaultRoster();
      if(cmd==='GetMyPreStudyList')return jsonRes({
        result:'OK',
        prestudy_list:[
          {prestudy_key:'501',type:'0',version:'1',student_pri_no:KEY,teacher_pri_no:PRIOR_TEACHER,prestudy_name:'Invented Unit A',sunit_name:'1-1',create_datetime:'2040-01-10 14:00'},
          {prestudy_key:'502',type:'0',version:'1',student_pri_no:OTHER_KEY,teacher_pri_no:PRIOR_TEACHER,prestudy_name:'Other Student Unit',sunit_name:'1-2',create_datetime:'2040-01-11 14:00'},
        ],
      });
      return jsonRes({result:'OK'});
    });
    const out:any=await service.get({view:'prestudy',studentKey:KEY});
    expect(out.status).toBe('observed');
    expect(out.otherStudentRowsOmitted).toBe(1);
    expect(out.prestudy).toHaveLength(1);
    expect(out.prestudy[0]).toMatchObject({prestudyKey:'501',studentKey:KEY,teacherKey:PRIOR_TEACHER});
  });

  test('student_history_r2_dailyrecord_counts_other_student_rows_before_and_after_the_match',async()=>{
    const row=(stu:string,rec:string)=>({stu,course:'657',rec,cm:'83525',teacher:TEACHER,attn:'Y',prg:'Invented Prg '+rec,hw:'Invented Hw',memo:'Invented Memo'});
    const {service}=makeHarness(()=>htmlRes(dayRecordHtml({pageTeacher:TEACHER,rows:[row(OTHER_KEY,'9001'),row(KEY,'9002'),row('77003','9003'),row(KEY,'9004')]})));
    const out:any=await service.get({view:'dailyrecord',studentKey:KEY,dates:['2040-01-16']});
    expect(out.status).toBe('observed');
    expect(out.otherStudentRowsOmitted).toBe(2);
    expect(out.records[0]).toMatchObject({recordStatus:'observed',recordKey:'9002',progress:'Invented Prg 9002'});
    expect(JSON.stringify(out)).not.toContain('9001');
    expect(JSON.stringify(out)).not.toContain('9003');
  });

  test('student_history_r3_every_view_completes_with_0_forbidden_requests',async()=>{
    const {guard,service}=makeHarness((url,init)=>{
      if(url.includes('DayRecordServlet')){
        return htmlRes(dayRecordHtml({pageTeacher:TEACHER,rows:[{stu:KEY,course:'657',rec:'9001',cm:'83525',teacher:TEACHER,attn:'Y',prg:'Invented Prg',hw:'Invented Hw',memo:'Invented Memo'}]}));
      }
      const cmd=formOf(init).get('reqCmd');
      if(cmd==='getStudentList')return defaultRoster();
      if(cmd==='GetMyCourseList')return jsonRes({result:'OK',data:{teacher_list:[{teacher_pri_no:PRIOR_TEACHER,teacher_name:'Prior Teacher'}],course_list:[{course_key:'657',user_course_key:'4001',course_name:'Invented Book',teacher_pri_no:PRIOR_TEACHER,teacher_name:'Prior Teacher',grade_no:'5',last_sunit_key:'12'}]}});
      if(cmd==='appTestingList')return jsonRes({result:'OK',data:{testing_list:[{p_no:'301',testing_no:'801',testing_name:'Invented DT',date:'2040-01-05',teacher_name:'Prior Teacher',cls_name:'Prior Class',subject_name:'Math',ass_name:'DT',ass_no:'1000',apply_flg:'1',questions:10}]}});
      if(cmd==='GetStudentClassStatusList')return jsonRes({result:'OK',student_class_status_list:[{step_name:'Concept',step_type:'1',step_result:'OK',sunit_name:'Unit 1',date_time:'2040-01-05 16:00'}]});
      if(cmd==='GetMyCourseUnitList')return jsonRes({result:'OK',data:{unit_list:[{sunit_key:'12',sunit_name:'Unit 1',step_name:'Concept',status:'DONE'}]}});
      if(cmd==='GetMyPreStudyList')return jsonRes({result:'OK',prestudy_list:[{prestudy_key:'501',type:'0',version:'1',student_pri_no:KEY,teacher_pri_no:PRIOR_TEACHER,prestudy_name:'Unit 1',sunit_name:'1-1',create_datetime:'2040-01-04 18:00'}]});
      throw Error(`unexpected_cmd_${cmd}`);
    });
    expect((await service.get({view:'enrollment',studentKey:KEY})).status).toBe('observed');
    expect((await service.get({view:'assessment',studentKey:KEY,includeUnits:true,courseKey:'657',userCourseKey:'4001'})).status).toBe('observed');
    expect((await service.get({view:'prestudy',studentKey:KEY})).status).toBe('observed');
    expect((await service.get({view:'dailyrecord',studentKey:KEY,dates:['2040-01-16']})).status).toBe('observed');
    expect(guard.forbidden()).toEqual([]);
  });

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

  test('student_history_r4_auth_and_session_failures_refuse_with_0_retries',async()=>{
    const cmds:string[]=[];
    const {service,loginSteps}=makeHarness((url,init)=>{
      const cmd=formOf(init).get('reqCmd')??'';
      cmds.push(cmd);
      if(cmd==='getStudentList')return jsonRes({result:'FAIL',resultCode:101});
      return jsonRes({result:'OK'});
    });
    const before=loginSteps();
    const out=await service.get({view:'enrollment',studentKey:KEY});
    expect(out).toMatchObject({status:'unavailable',reasonCode:'authentication_required',automaticRetryAllowed:false});
    // One initial login exchange only, 0 retries after 101, and no student-history call after the roster.
    expect(loginSteps()-before).toBeLessThanOrEqual(3);
    expect(cmds).toEqual(['getStudentList']);

    // A login page answered for a DailyRecord date ends the call: the next dates are not requested and no login is retried.
    const dayPosts:string[]=[];
    const page=makeHarness((url,init)=>{
      dayPosts.push(formOf(init).get('std_ymd')??'');
      return htmlRes(loginPage);
    });
    const loginBefore=page.loginSteps();
    const day=await page.service.get({view:'dailyrecord',studentKey:KEY,dates:['2040-01-10','2040-01-12']});
    expect(day).toMatchObject({status:'unavailable',reasonCode:'authentication_required'});
    expect(dayPosts).toEqual(['20400110']);
    expect(page.loginSteps()-loginBefore).toBeLessThanOrEqual(3);
    expect(page.guard.forbidden()).toEqual([]);
  });

  test('student_history_r5_enrollment_parses_teachers_courses_and_diff',async()=>{
    const {service}=makeHarness((url,init)=>{
      const cmd=formOf(init).get('reqCmd');
      if(cmd==='getStudentList')return defaultRoster();
      if(cmd==='GetMyCourseList')return jsonRes({
        result:'OK',
        data:{
          teacher_list:[
            {teacher_pri_no:PRIOR_TEACHER,teacher_name:'Prior Teacher'},
            {teacher_pri_no:TEACHER,teacher_name:'Invented Teacher'},
          ],
          course_list:[
            {course_key:'657',user_course_key:'4001',course_name:'Invented DaVinci',teacher_pri_no:PRIOR_TEACHER,teacher_name:'Prior Teacher',grade_no:'5',last_sunit_key:'18'},
            {course_key:'693',user_course_key:'4002',course_name:'Invented Gauss',teacher_pri_no:TEACHER,teacher_name:'Invented Teacher',grade_no:'5',last_sunit_key:'22'},
          ],
        },
      });
      throw Error('unexpected');
    });
    const out:any=await service.get({view:'enrollment',displayName:STUDENT,knownTeacherId:TEACHER,knownCourseKeys:['657','700']});
    expect(out.status).toBe('observed');
    expect(out.teachers).toEqual([
      {teacherKey:PRIOR_TEACHER,teacherName:'Prior Teacher'},
      {teacherKey:TEACHER,teacherName:'Invented Teacher'},
    ]);
    expect(out.courses).toHaveLength(2);
    expect(out.diff).toEqual({
      knownTeacherId:TEACHER,
      teacherChanged:true,
      observedTeacherKeys:[PRIOR_TEACHER,TEACHER],
      priorTeacherKeys:[PRIOR_TEACHER],
      addedCourseKeys:['693'],
      removedCourseKeys:['700'],
    });
  });

  test('student_history_r6_assessment_and_prestudy_preserve_prior_teacher_attribution',async()=>{
    const {service}=makeHarness((url,init)=>{
      const cmd=formOf(init).get('reqCmd');
      if(cmd==='getStudentList')return defaultRoster();
      if(cmd==='appTestingList')return jsonRes({result:'OK',data:{testing_list:[
        {p_no:'301',testing_no:'801',testing_name:'Invented Prior DT',date:'2040-01-05',teacher_name:'Prior Teacher',cls_name:'Prior Slot',subject_name:'Math',ass_name:'DT',ass_no:'1000',apply_flg:'1',questions:12},
      ]}});
      if(cmd==='GetStudentClassStatusList')return jsonRes({result:'OK',student_class_status_list:[
        {step_name:'Essential',step_type:'2',step_result:'PASS',sunit_name:'Unit 2',date_time:'2040-01-06 17:00'},
      ]});
      if(cmd==='GetMyPreStudyList')return jsonRes({result:'OK',prestudy_list:[
        {prestudy_key:'510',type:'0',version:'2',student_pri_no:KEY,teacher_pri_no:PRIOR_TEACHER,prestudy_name:'Unit 2 Prestudy',sunit_name:'2-1',create_datetime:'2040-01-04 19:00',file_path:VIDEO_URL},
      ]});
      throw Error('unexpected');
    });
    const assess:any=await service.get({view:'assessment',studentKey:KEY,date:'2040-01-01'});
    expect(assess.status).toBe('observed');
    expect(assess.tests[0]).toMatchObject({paperNo:'301',testingNo:'801',teacherName:'Prior Teacher',className:'Prior Slot',questionCount:12});
    expect(assess.classStatus[0]).toMatchObject({stepName:'Essential',stepResult:'PASS',unitName:'Unit 2'});

    const pre:any=await service.get({view:'prestudy',studentKey:KEY});
    expect(pre.status).toBe('observed');
    expect(pre.prestudy[0]).toMatchObject({prestudyKey:'510',teacherKey:PRIOR_TEACHER,unitName:'2-1'});
  });

  test('student_history_r7_dailyrecord_reads_dates_and_flags_cross_teacher_scope_block',async()=>{
    const {service}=makeHarness((url,init)=>{
      const f=formOf(init);
      const ymd=f.get('std_ymd');
      const t=f.get('teacher_pri_no');
      if(ymd==='20400110'&&t===PRIOR_TEACHER){
        // LMS returns logged-in principal teacher's empty page when asked for another teacher
        return htmlRes(dayRecordHtml({pageTeacher:TEACHER,rows:[]}));
      }
      if(ymd==='20400112'&&t===PRIOR_TEACHER){
        // Suppose LMS allows reading a prior teacher's page on another date
        return htmlRes(dayRecordHtml({pageTeacher:PRIOR_TEACHER,rows:[
          {stu:KEY,course:'657',rec:'9100',cm:'83525',teacher:PRIOR_TEACHER,attn:'Y',prg:'Prior Progress',hw:'Prior Hw',memo:'Prior Memo'},
        ]}));
      }
      return htmlRes(dayRecordHtml({pageTeacher:TEACHER,rows:[]}));
    });
    const out:any=await service.get({view:'dailyrecord',studentKey:KEY,dates:['2040-01-10','2040-01-12'],teacherId:PRIOR_TEACHER});
    expect(out.status).toBe('observed');
    expect(out.records).toHaveLength(2);
    expect(out.records[0]).toMatchObject({lessonDate:'2040-01-10',requestedTeacherKey:PRIOR_TEACHER,recordStatus:'prior_teacher_scope_forbidden'});
    expect(out.records[1]).toMatchObject({
      lessonDate:'2040-01-12',requestedTeacherKey:PRIOR_TEACHER,recordStatus:'observed',
      teacherKey:PRIOR_TEACHER,courseId:'657',membershipId:'83525',recordKey:'9100',
      attendance:'Y',progress:'Prior Progress',homework:'Prior Hw',lessonMemo:'Prior Memo',
    });
  });

  test('student_history_r8_size_row_and_drift_bounds',async()=>{
    const oversized=makeHarness((url,init)=>{
      if(formOf(init).get('reqCmd')==='getStudentList')return defaultRoster();
      return new Response('x'.repeat(2*1024*1024+32),{status:200,headers:{'Content-Type':'application/json'}});
    });
    expect(await oversized.service.get({view:'enrollment',studentKey:KEY})).toMatchObject({status:'unavailable',reasonCode:'source_rejected'});

    const tooManyRows=makeHarness((url,init)=>{
      if(formOf(init).get('reqCmd')==='getStudentList')return defaultRoster();
      return jsonRes({result:'OK',data:{teacher_list:[],course_list:Array.from({length:1001},(_,i)=>({course_key:String(i+1),course_name:`C${i}`}))}});
    });
    expect(await tooManyRows.service.get({view:'enrollment',studentKey:KEY})).toMatchObject({status:'unavailable',reasonCode:'source_rejected'});

    const drift=makeHarness((url,init)=>{
      if(formOf(init).get('reqCmd')==='getStudentList')return defaultRoster();
      return jsonRes({result:'OK',unexpected_key:true});
    });
    expect(await drift.service.get({view:'enrollment',studentKey:KEY})).toMatchObject({status:'unavailable',reasonCode:'source_drift'});

    const malformed=makeHarness((url,init)=>{
      if(formOf(init).get('reqCmd')==='getStudentList')return defaultRoster();
      return new Response('{not json',{status:200,headers:{'Content-Type':'application/json'}});
    });
    expect(await malformed.service.get({view:'prestudy',studentKey:KEY})).toMatchObject({status:'unavailable',reasonCode:'source_drift'});

    // A serialized result over 512 KiB is refused, not answered.
    const large=new StudentHistoryService({readStudentHistory:async()=>({view:'prestudy',student:{studentKey:KEY,displayName:null},
      prestudy:Array.from({length:1000},(_,i)=>({prestudyKey:String(i+1),type:'0',version:'1',studentKey:KEY,teacherKey:PRIOR_TEACHER,prestudyName:'n'.repeat(500),unitName:'u'.repeat(200),createdAt:null})),
      otherStudentRowsOmitted:0,observedAt:'2040-01-16T09:00:00.000Z',coverage:'invented'})});
    expect(await large.get({view:'prestudy',studentKey:KEY})).toMatchObject({status:'unavailable',reasonCode:'student_history_result_too_large'});
  });

  test('student_history_r9_answers_and_failures_strip_cookies_urls_and_sensitive_fields',async()=>{
    const {service}=makeHarness((url,init)=>{
      const cmd=formOf(init).get('reqCmd');
      if(cmd==='getStudentList')return defaultRoster();
      if(cmd==='GetMyPreStudyList')return jsonRes({
        result:'OK',
        prestudy_list:[{
          prestudy_key:'520',type:'0',version:'1',student_pri_no:KEY,teacher_pri_no:PRIOR_TEACHER,
          prestudy_name:VIDEO_URL,sunit_name:'Unit Safe',create_datetime:'2040-01-08 12:00',
          file_path:VIDEO_URL,user_jumin:JUMIN,
        }],
      });
      throw Error('unexpected');
    });
    const out:any=await service.get({view:'prestudy',studentKey:KEY});
    const serialized=JSON.stringify(out);
    expect(out.status).toBe('observed');
    expect(serialized).not.toContain(SESSION);
    expect(serialized).not.toContain(VIDEO_URL);
    expect(serialized).not.toContain(JUMIN);
    expect(serialized).not.toContain('file_path');
    expect(serialized).not.toContain('user_jumin');
  });

  test('student_history_r10_surface_manifest_and_skill_sync',()=>{
    const root=resolve(import.meta.dir,'..'),repo=resolve(root,'../../../..');
    const surface=JSON.parse(readFileSync(resolve(root,'release/surface.json'),'utf8')) as {tools:{name:string;description:string}[]};
    const manifest=JSON.parse(readFileSync(resolve(root,'docs/runtime-exposure-manifest.json'),'utf8')) as {tools:{name:string;class:string;exposure:string}[]};
    const skill=readFileSync(resolve(repo,'content/skills/academy-lesson-day/SKILL.md'),'utf8');
    const compactBytes=Buffer.byteLength(JSON.stringify(surface.tools),'utf8');

    expect(surface.tools.length).toBeLessThanOrEqual(24);
    expect(compactBytes).toBeLessThanOrEqual(30000);
    expect(keptTools.some(t=>t.name==='academy_student_history_get')).toBe(true);
    expect(newSurfaceTools).toContain('academy_student_history_get');
    expect(surfaceOrder).toContain('academy_student_history_get');
    expect(manifest.tools.find(t=>t.name==='academy_student_history_get')).toEqual({name:'academy_student_history_get',class:'read',exposure:'open'});
    for(const view of ["'enrollment'","'assessment'","'prestudy'","'dailyrecord'"]){
      expect(skill).toContain(view);
    }
    expect(skill).toContain('academy_student_history_get');
  });
});
