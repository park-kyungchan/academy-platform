import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { syncBuiltinESMExports } from 'node:module';

function deny(): never {
  process.stderr.write('verification_outbound_network_attempt_blocked\n');
  throw Error('verification_outbound_network_forbidden');
}
globalThis.fetch = Object.assign(deny, { preconnect: deny });
http.request = deny as typeof http.request;
http.get = deny as typeof http.get;
https.request = deny as typeof https.request;
https.get = deny as typeof https.get;
// A connection to a Unix socket path stays local and is allowed; a port or a host is denied.
function isUnixPath(args: unknown[]): boolean {
  let first = args[0];
  if (Array.isArray(first)) first = first[0];
  if (typeof first === 'string') return Number.isNaN(Number(first)) || first.trim() === '';
  if (typeof first === 'object' && first !== null) {
    const options = first as {path?: unknown; port?: unknown};
    return typeof options.path === 'string' && options.port === undefined;
  }
  return false;
}
function guardUnixOnly<F extends (...args: any[]) => any>(original: F): F {
  return function guarded(this: unknown, ...args: unknown[]) {
    if (!isUnixPath(args)) return deny();
    return original.apply(this, args);
  } as unknown as F;
}
net.connect = guardUnixOnly(net.connect);
net.createConnection = guardUnixOnly(net.createConnection);
net.Socket.prototype.connect = guardUnixOnly(net.Socket.prototype.connect);
tls.connect = deny as typeof tls.connect;
syncBuiltinESMExports();

/** I1 `write_forbidden`: every LMS request is classed by its named route and operation, as
 * apps/academy/dc-gang-a/src/lms/lmsRouteRegistry.ts and endpointCandidates.ts class them
 * (specs/academy-mcp/tool-surface.md "Request classes"), never by its HTTP method: the
 * DailyRecord field writes are GETs and the reads below include POST search forms. The
 * operation is the `p_process` or `reqCmd` of the query, else of a form body. A route or an
 * operation that this table does not class is write. */
export type LmsRequestRole='login'|'read'|'write';
const servlet='/servlet/controller.';
const routeRoles:Readonly<Record<string,Readonly<Record<string,LmsRequestRole>>>>={
 '/c_login.jsp':{'':'login'},
 [servlet+'login.LoginServlet']:{c_login:'login'},
 [servlet+'coursemanage.CourseManageServlet']:{StudyCourse:'read',StudySchedule:'read',UserSearch:'read',CourseStudyManager:'read',GaStudyAnswer:'read',
  WebUnPreStudy:'read',WebCtPreStudy:'read',WebPreStudy:'read',TeacherPrestudySummary:'read'},
 // The server-rendered AI report of one prestudy video (specs/academy-mcp/lms-reads.md: no operation, one GET path).
 '/app-ui/solution_common/prestudy/prestudy_ai_report.jsp':{'':'read'},
 [servlet+'coursemanage.TextBookManageServlet']:{getTextBookProgress:'read',getCourseBookReport:'read',getTextBookMain:'read'},
 [servlet+'dailyzerotest.DailyZeroTestServlet']:{DtResultSearch:'read'},
 // DailyRecord: the page read, and the field writes that are GET requests.
 [servlet+'cct.tutor.DayRecordServlet']:{Main:'read',udtPrg:'write',udtHw:'write',udtMemo:'write',udtAttn:'write'},
 [servlet+'cct.tutor.AttendanceServlet']:{Main:'read'},
 [servlet+'cct.common.CourseCommonServlet']:{CismChartMain:'read',SetCismContentData:'write',SetCismChartData:'write',SetDailyTest:'write',SetHomeWorkRate:'write'},
 [servlet+'tutor.base.TestPageListServlet']:{UserBySearchTestResult:'read',UserByMain:'read'},
 [servlet+'common.TestPageShowExServlet']:{GetLectureList:'read'},
 // lmsRouteRegistry.ts legacyRoutes class these read; that class supersedes the legacy write candidates of
 // endpointCandidates.ts for getStudyResultSingleTestingSingleUser (specs/academy-mcp/direct-key-lookup.md R3).
 // TestpageSelectExServlet is classed by testpageSelectExRequestEffect below (its `condition` decides), not by this table.
 [servlet+'tutor.fa.TestPageListServlet']:{PupilSearch:'read'},
 [servlet+'tutor.na.TestPageListServlet']:{PupilSearch:'read'},
 [servlet+'tutor.fa.TestPageListGrpServlet']:{Main:'read'},
 [servlet+'tutor.diag.DiagnostManageServlet']:{TestPaperList:'read',TestResultList:'read',GetPaperNo:'read'},
 // The gated FA and unit-exam write (specs/academy-mcp/gated-writes.md "Request classes"; lmsRouteRegistry.ts EXAM_READ_ROUTES and EXAM_WRITE_ROUTES):
 // an override of the standalone lists for the fixture. `Auto` allocates a paper number, so it is write although it is a GET.
 [servlet+'tutor.fa.TestPageRegServlet']:{Auto:'write',CheckMunhang:'read',AutoModify:'read',Save:'write'},
 [servlet+'tutor.da.TestPageRegServlet']:{Auto:'write',CheckMunhang:'read',AutoModify:'read',Save:'write'},
 [servlet+'tutor.fa.TestHangServlet']:{Main:'read',Validate:'read',Save:'write'},
 [servlet+'tutor.da.TestHangServlet']:{Main:'read',Validate:'read',Save:'write'},
 [servlet+'common.TestpageSelectServlet']:{SaveMunhang:'write'},
 [servlet+'common.ObjectSelectServlet']:{getStudentList:'read'},
 [servlet+'first.RegAppCommandServlet']:{
  getStudentList:'read',getStudentExamResult:'read',actTestingSearchList:'read',actTestingResultDetail:'read',
  appTestingList:'read',getUserWorkBookList:'read',actTestTypeList:'read',actExamofScoreList:'read',getCourseLastInfo:'read',
  appTestingAnswerInfo:'read',
 },
 [servlet+'coursemanage.CourseDManageServlet']:{
  GetTodayClassStudentList:'read',GetMyCourseList:'read',GetStudentClassStatusList:'read',GetMyCourseUnitList:'read',
  GetMyPreStudyList:'read',GetCtPreStudyListInfo:'read',GetUnPreStudyListInfo:'read',GetPreStudyInfo:'read',
  GetReservedStudentList:'read',getGradeInfo:'read',
 },
 [servlet+'tutor.etest.TestPoolServlet']:{SaveTestPool:'write',SaveLectureUseLog:'write'},
 [servlet+'tutor.na.TestPageRegServlet']:{NonePaper:'write'},
 [servlet+'appui.alimtalk.AlimtalkServlet']:{AlimtalkList:'read'},
 '/common/etest_pool.jsp':{'':'write'},
};
/** The explicit row of the route table for a path and an operation, or undefined when the table has none: the default
 * `write` of lmsRequestRole for an unclassed route is not a row (specs/academy-mcp/direct-reads.md R2, "classes write"). */
export function explicitRouteRole(path:string,operation:string):LmsRequestRole|undefined{
 return Object.hasOwn(routeRoles,path)&&Object.hasOwn(routeRoles[path]!,operation)?routeRoles[path]![operation]:undefined;
}
/** The named route of one request: its path and operation. */
export function lmsRoute(url:string|URL,body?:unknown):{path:string;operation:string}{
 const parsed=new URL(String(url),'https://lms.invalid');
 const form=typeof body==='string'?new URLSearchParams(body):body instanceof URLSearchParams?body:new URLSearchParams();
 const operation=parsed.searchParams.get('p_process')??parsed.searchParams.get('reqCmd')??form.get('p_process')??form.get('reqCmd')??'';
 return {path:parsed.pathname,operation};
}
/** ReportViewServlet (specs/academy-mcp/direct-key-lookup.md R8; lmsRouteRegistry.ts reportViewRequestEffect): a
 * POST with no query whose form `p_process` is one of the six report views is a read; any other view name, a
 * query, or any other method is write. */
const reportViewPath=servlet+'common.ReportViewServlet';
const reportViews=new Set(['SmartBookReportView','DiagReportView','NewStudentReportView','FaView','GaReportView','NaScoreResultView']);
/** MobileRedirectServlet (specs/academy-mcp/student-history.md R3; lmsRouteRegistry.ts mobileRedirectReadEffect):
 * a POST with no query whose form `(request_servlet, reqCmd)` is one of the six student-history read pairs is read;
 * any other servlet/command, a query, or any other method is write. Kept outside `routeRoles` so explicitRouteRole
 * on `/servlet/controller.<servlet>` stays unaffected for direct-reads.md R2. */
const mobileRedirectPath=servlet+'common.MobileRedirectServlet';
const mobileRedirectReads=new Set([
 'first.RegAppCommandServlet::getStudentList',
 'coursemanage.CourseDManageServlet::GetMyCourseList',
 'coursemanage.CourseDManageServlet::GetMyCourseUnitList',
 'coursemanage.CourseDManageServlet::GetStudentClassStatusList',
 'first.RegAppCommandServlet::appTestingList',
 'coursemanage.CourseDManageServlet::GetMyPreStudyList',
]);
function mobileRedirectRequestRole(method:string|undefined,parsed:URL,body?:unknown):LmsRequestRole{
 if((method??'GET').toUpperCase()!=='POST'||parsed.search)return 'write';
 const form=typeof body==='string'?new URLSearchParams(body):body instanceof URLSearchParams?body:null;
 const reqServlet=form?.get('request_servlet')??'',reqCmd=form?.get('reqCmd')??'';
 return mobileRedirectReads.has(`${reqServlet}::${reqCmd}`)?'read':'write';
}
/** TestpageSelectExServlet (specs/academy-mcp/gated-writes.md "Request classes"; lmsRouteRegistry.ts testpageSelectExRequestEffect):
 * `getWrongAnswerNoteResult` and `getTestExamList` are read; the three score and clinic operations are read only when the
 * `condition` member parses and none of `incorrect.create`, `similar.create`, `advance.create` equals 1, else write (an absent
 * or malformed `condition`, or more than one `condition`, is write); the vendor's report request exactly as probed (single-user operation,
 * exactly its eight keys, the four other flags exactly `{create:0}`, `report` exactly `{create:1}`) is read. Any other operation is write. Never by HTTP method. */
const testpagePath=servlet+'common.TestpageSelectExServlet';
const testpageConditionOperations=new Set(['getStudyResultSingleTestingSingleUser','getStudyResultSingleTestingMultiUser','getStudyResultMultiTestingMultiUser']);
const vendorReportKeys=['testing_no','pri_no','student_name','score','incorrect','similar','advance','report'];
const onlyCreate=(m:any,v:number)=>m!==null&&typeof m==='object'&&!Array.isArray(m)&&Object.keys(m).length===1&&m.create===v;
export function testpageRequestRole(operation:string,body?:unknown):LmsRequestRole{
 if(operation==='getWrongAnswerNoteResult'||operation==='getTestExamList')return 'read';
 if(!testpageConditionOperations.has(operation))return 'write';
 const form=typeof body==='string'?new URLSearchParams(body):body instanceof URLSearchParams?body:null;
 const all=form?.getAll('condition')??[];
 if(all.length!==1)return 'write';
 let condition:any;try{condition=JSON.parse(all[0]!);}catch{return 'write';}
 if(condition===null||typeof condition!=='object'||Array.isArray(condition))return 'write';
 // The vendor's report request exactly as probed on 2026-12-10 (one form only) is read.
 if(operation==='getStudyResultSingleTestingSingleUser'&&Object.keys(condition).length===vendorReportKeys.length&&vendorReportKeys.every(k=>Object.hasOwn(condition,k))
  &&['score','incorrect','similar','advance'].every(k=>onlyCreate(condition[k],0))&&onlyCreate(condition.report,1))return 'read';
 for(const flag of ['incorrect','similar','advance','report']){
  const member=condition[flag];
  if(member!==undefined&&(member===null||typeof member!=='object'||Array.isArray(member)))return 'write';
  if(member!==undefined&&member.create!==undefined&&member.create!==0)return 'write';
 }
 return 'read';
}
export function lmsRequestRole(url:string|URL,body?:unknown,method?:string):LmsRequestRole{
 const parsed=new URL(String(url),'https://lms.invalid');
 const {path,operation}=lmsRoute(url,body);
 if(parsed.pathname===testpagePath)return testpageRequestRole(operation,body);
 if(parsed.pathname===reportViewPath)return (method??'GET').toUpperCase()==='POST'&&!parsed.search&&reportViews.has(operation)?'read':'write';
 if(parsed.pathname===mobileRedirectPath)return mobileRedirectRequestRole(method,parsed,body);
 return routeRoles[path]?.[operation]??'write';
}
/** A fixture transport that answers `write_forbidden` (HTTP 403) to every request classed
 * write and passes the others to `answer`; `requests` records each request's route and class. */
export function writeForbiddenTransport(answer:(url:string,init?:RequestInit)=>Response|Promise<Response>){
 const requests:{route:string;role:LmsRequestRole}[]=[];
 const transport=async(url:string|URL,init?:RequestInit)=>{
  const {path,operation}=lmsRoute(url,init?.body),role=lmsRequestRole(url,init?.body,init?.method);
  requests.push({route:operation?path+' '+operation:path,role});
  if(role==='write')return new Response('write_forbidden',{status:403});
  return answer(String(url),init);
 };
 return {transport,requests,forbidden:()=>requests.filter(r=>r.role==='write')};
}
