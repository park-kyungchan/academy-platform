// The synthetic LMS of tests/direct-reads.test.ts (specs/academy-mcp/direct-reads.md, "Tests"): the login exchange of
// apps/academy/dc-gang-a/src/lms/academyHttpClient.ts, and the app calls of MobileRedirectServlet that its allowlist
// names. Any other request is recorded as unexpected and answered 500. Invented keys and canary values only.
import {MOBILE_REDIRECT_PATH} from '../src/direct-reads.ts';

export const FIXTURE_PRINCIPAL={teacherLabel:'Invented Teacher',teacherKey:'99001',collegeKey:'88001'};
/** Canary values: none of them may leave the probe in a report line, its output or its exit message (R6, R12). */
export const CANARY={password:'CanaryPassword5k2',user:'canary-user-4w',cookie:'CANARYCOOKIE7q',param:'CANARY-PARAM-3x',
 answer:'CANARY-ANSWER-9z',number:918273645,key:'CANARYKEY'};
export const ROSTER=['770011','770012'];
export const OFF_ROSTER='990099';
const loginPage='<form id="loginForm" name="loginForm" method="post"><input name="p_process"><input name="p_prino"><input name="p_groupno"><input name="userpwd" type="password"><input name="userid"><input name="cf_pc"><input name="cf_user"><input name="autoLoginCheck"><input name="autoLoginKey"></form><script>document.loginForm.action = "/servlet/controller.login.LoginServlet"; document.loginForm.p_process.value = "c_login";</script>';
const principalPage='<a href="/logout">Invented Teacher- [로그아웃]</a><form name="userForm"><input name="pri_no" value="99001"></form><form name="form1"><input name="g_pri_no" value="99001"><input name="g_clg_no" value="88001"><input name="g_mem_type" value="teacher"></form>';
export const LOGIN_PAGE=loginPage;
export const json=(value:unknown,init:ResponseInit={})=>new Response(JSON.stringify(value),{...init,headers:{'content-type':'application/json; charset=UTF-8',...init.headers as Record<string,string>}});
export const rosterAnswer=(keys:readonly (string|number)[]=ROSTER)=>json({result:'OK',student_list:keys.map(k=>({user_key:k,user_name:CANARY.answer}))});

export interface FixtureRequest {role:'login'|'call'|'unexpected';method:string;path:string;call:string|null;params:Record<string,string>;session:boolean}
export type FixtureAnswer=(params:Record<string,string>)=>Response|Promise<Response>;
/** `allowed`: the `<servlet> <name>` pairs of the allowlist; `answers`: an answer per pair (default `{result:'OK'}`). */
export function fixtureLms(options:{allowed:Iterable<string>;answers?:Record<string,FixtureAnswer>;roster?:FixtureAnswer;
 login?:()=>Response|Promise<Response>;studyCourse?:()=>Response;onRequest?:(request:FixtureRequest)=>void}){
 const allowed=new Set(options.allowed),requests:FixtureRequest[]=[];
 const handler=async(request:Request):Promise<Response>=>{
  const url=new URL(request.url),body=request.method==='POST'?await request.text():'';
  const form=new URLSearchParams(body),params:Record<string,string>={};
  for(const [k,v] of form)params[k]=v;
  const session=(request.headers.get('cookie')??'').includes('JSESSIONID='+CANARY.cookie);
  const record=(role:FixtureRequest['role'],call:string|null=null)=>{const r={role,method:request.method,path:url.pathname,call,params,session};requests.push(r);options.onRequest?.(r);};
  if(url.pathname==='/c_login.jsp'&&request.method==='GET'){
   record('login');
   return new Response(loginPage,{headers:{'content-type':'text/html','set-cookie':'JSESSIONID='+CANARY.cookie+'; Path=/; HttpOnly'}});
  }
  if(url.pathname==='/servlet/controller.login.LoginServlet'&&request.method==='POST'){
   record('login');
   return options.login?options.login():new Response(principalPage,{headers:{'content-type':'text/html'}});
  }
  if(url.pathname==='/servlet/controller.coursemanage.CourseManageServlet'&&url.searchParams.get('reqCmd')==='StudyCourse'){
   record('login');
   return options.studyCourse?options.studyCourse():new Response(principalPage,{headers:{'content-type':'text/html'}});
  }
  if(url.pathname===MOBILE_REDIRECT_PATH&&request.method==='POST'&&!url.search){
   const call=form.get('request_servlet')+' '+form.get('reqCmd');
   if(allowed.has(call)){
    record('call',call);
    if(call==='first.RegAppCommandServlet getStudentList')return options.roster?options.roster(params):rosterAnswer();
    return options.answers?.[call]?.(params)??json({result:'OK'});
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
