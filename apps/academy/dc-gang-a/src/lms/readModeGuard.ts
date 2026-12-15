import {AsyncLocalStorage} from 'node:async_hooks';
import {CISM_PATH} from './cismWeeklyProtocol';
import {clinicRequestEffect,directServletReadEffect,examRouteClass,MOBILE_REDIRECT_PATH,mobileRedirectReadEffect} from './lmsRouteRegistry';

/** The mode of the running tool call at the transport: `read` for every tool that is not a `*_save` tool (the consumer sets it,
 * `runInSessionMode` of `native-dailyrecord-backend.ts`). Outside any mode (library use, other harnesses) nothing is checked here. */
export type RequestMode='read'|'write';
export const requestMode=new AsyncLocalStorage<RequestMode>();
export const runInRequestMode=<T>(mode:RequestMode,fn:()=>T):T=>requestMode.run(mode,fn);

export const LOGIN_SERVLET_PATH='/servlet/controller.login.LoginServlet';
/** The HTML read pages of `fetchReadPage` (the client's own allowlist of the rebuilt entity reads). */
export const READ_PAGE_ROUTES:readonly {path:string;operation:string;method:'GET'|'POST'}[]=[
  {path:'/servlet/controller.cct.tutor.DayRecordServlet',operation:'Main',method:'POST'},
  {path:'/servlet/controller.cct.tutor.AttendanceServlet',operation:'Main',method:'GET'},
  {path:'/servlet/controller.cct.common.CourseCommonServlet',operation:'CismChartMain',method:'GET'},
  {path:'/servlet/controller.coursemanage.CourseManageServlet',operation:'GaStudyAnswer',method:'GET'},
  {path:'/servlet/controller.coursemanage.CourseManageServlet',operation:'TeacherPrestudySummary',method:'GET'},
  {path:'/app-ui/solution_common/prestudy/prestudy_ai_report.jsp',operation:'',method:'GET'},
  {path:'/servlet/controller.appui.alimtalk.AlimtalkServlet',operation:'AlimtalkList',method:'GET'},
];
/** The dispatch members of an LMS servlet request: every one of them is classified, not the first one found. */
export const DISPATCH_KEYS=['reqCmd','p_process'] as const;

/** Read operations of the client's read methods that no route list of `lmsRouteRegistry.ts` names (the page, schedule, test-pool, daily-test and course reads). Every
 * write operation of the client (`SetCismContentData`, `SaveTestPool`, `SaveLectureUseLog`, the journal `udt*` and `Set*` selectors, the exam saves) is absent on purpose. */
const READ_SUPPLEMENT:readonly {path:string;operation:string;method:'GET'|'POST'}[]=[
  {path:'/servlet/controller.cct.tutor.CourseScheduleServlet',operation:'SelSglRecord',method:'GET'},
  /** The StudyReport window the DayRecord page's `onDailyReport` opens (a form page; the save is `SetDailyReportData`). Read with an existing `report_seq` only: what the LMS does when it is opened with `report_seq` 0 is not proven. */
  {path:'/servlet/controller.cct.common.CourseCommonServlet',operation:'DailyReport',method:'GET'},
  {path:'/servlet/controller.common.TestPageShowServlet',operation:'CategoryList',method:'GET'},
  {path:'/servlet/controller.common.TestPageShowExServlet',operation:'GetLectureList',method:'GET'},
  {path:'/servlet/controller.common.TestPageShowExServlet',operation:'GetLectureListLog',method:'GET'},
  {path:'/servlet/controller.common.TestPageShowExServlet',operation:'GetTypeTotal',method:'GET'},
  {path:'/servlet/controller.common.TestPageShowExServlet',operation:'GetExamList',method:'GET'},
  {path:'/servlet/controller.coursemanage.CourseManageServlet',operation:'StudyCourse',method:'GET'},
  {path:'/servlet/controller.coursemanage.CourseManageServlet',operation:'StudyCourse',method:'POST'},
  {path:'/servlet/controller.coursemanage.CourseManageServlet',operation:'WebPreStudy',method:'GET'},
  {path:'/servlet/controller.coursemanage.CourseManageServlet',operation:'StudySchedule',method:'GET'},
  {path:'/servlet/controller.coursemanage.CourseManageServlet',operation:'CourseStudyManager',method:'GET'},
  {path:'/servlet/controller.coursemanage.CourseManageServlet',operation:'UserSearch',method:'POST'},
  {path:'/servlet/controller.tutor.etest.TestPoolServlet',operation:'Main',method:'GET'},
  {path:'/servlet/controller.tutor.etest.TestPoolServlet',operation:'getPool',method:'GET'},
  {path:'/servlet/controller.dailyzerotest.DailyZeroTestServlet',operation:'DtResultSearch',method:'POST'},
  {path:'/servlet/controller.tutor.diag.DiagnostManageServlet',operation:'TestResultList',method:'GET'},
  {path:'/servlet/controller.tutor.base.TestPageListServlet',operation:'UserBySearchTestResult',method:'POST'},
];

function formOf(body:unknown):URLSearchParams|null{
  if(body===undefined||body===null)return new URLSearchParams();
  if(typeof body==='string')return new URLSearchParams(body);
  if(body instanceof URLSearchParams)return body;
  return null;
}
/** `read` only when the request is a GET or POST whose every dispatch member is a known read operation of its servlet. A request outside `/servlet/` is
 * `read` when it is a GET (a page, a script or a document); every other request, a dispatch member that no route list names, a dispatch member
 * that is not a plain form value, and a servlet request without any dispatch member are `write` (fail closed). */
export function requestEffect(method:string|undefined,url:URL,body?:unknown):'read'|'write'{
  const verb=(method??'GET').toUpperCase();
  if(verb!=='GET'&&verb!=='POST')return 'write';
  const form=formOf(body);
  if(form===null)return 'write';
  const path=url.pathname;
  if(!path.startsWith('/servlet/'))return verb==='GET'?'read':'write';
  const values:{key:string;value:string}[]=[];
  for(const key of DISPATCH_KEYS)for(const value of [...url.searchParams.getAll(key),...form.getAll(key)])values.push({key,value});
  if(path===LOGIN_SERVLET_PATH)return verb==='POST'&&values.length===1&&values[0]!.value==='c_login'?'read':'write';
  if(values.length===0)return 'write';
  const bodyText=form.toString();
  const requestServlets=[...url.searchParams.getAll('request_servlet'),...form.getAll('request_servlet')];
  for(const {key,value} of values){
    if(value==='')return 'write';
    let effect:'read'|'write';
    if(path===MOBILE_REDIRECT_PATH)effect=requestServlets.length===1&&key==='reqCmd'?mobileRedirectReadEffect(verb,requestServlets[0],value):'write';
    else if(path===CISM_PATH&&verb==='POST')effect='write';
    else{
      const exam=examRouteClass(verb,path,value);
      if(exam==='write')effect='write';
      else effect=exam==='read'
        ||directServletReadEffect(verb,path,value,verb==='POST'?bodyText:undefined)==='read'
        ||clinicRequestEffect(verb,path,value,bodyText)==='read'
        ||READ_PAGE_ROUTES.some(r=>r.path===path&&r.operation===value&&r.method===verb)
        ||READ_SUPPLEMENT.some(r=>r.path===path&&r.operation===value&&r.method===verb)?'read':'write';
    }
    if(effect!=='read')return 'write';
  }
  return 'read';
}
/** Throws `write_forbidden_direct_read` for a request that is not a read, when the running tool call is in read mode. */
export function assertReadModeRequest(method:string|undefined,url:URL,body?:unknown):void{
  if(requestMode.getStore()!=='read')return;
  if(requestEffect(method,url,body)!=='read')throw Error('write_forbidden_direct_read');
}
