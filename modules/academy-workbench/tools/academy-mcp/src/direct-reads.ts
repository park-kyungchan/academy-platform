// The read-only probe of the Academy server's direct calls (specs/academy-mcp/direct-reads.md): the allowlist
// loader (R1, R2, Interface "Allowlist"), the call-list check (R3), the transport (R7), the run of one login, the
// roster and the calls (R9, R13) and the report lines (R5, R6). Nothing here reads a file, the environment or a
// credential: the endpoint (src/direct-probe-server.ts) passes the allowlist it embeds, the call list of its
// standard input and its own login.
import {z} from 'zod';
import type {SourceTransport} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {examRouteClass,reportViewRequestEffect,testpageSelectExRequestEffect,TESTPAGE_SELECT_EX_PATH} from '../../../../../apps/academy/dc-gang-a/src/lms/lmsRouteRegistry.ts';
import {sourceEndpointCandidates} from '../../../../../apps/academy/dc-gang-a/src/lms/endpointCandidates.ts';
import {isLoginOrSessionPage} from '../../../../../apps/academy/dc-gang-a/src/lms/courseBookReport.ts';

/** A refusal or an end of a probe run: its code is the run line's `code` (Interface "Codes"). It holds no value. */
export class DirectProbeRefusal extends Error {
 constructor(readonly code:string){super(code);this.name='DirectProbeRefusal';}
}
const refuse=(code:string):never=>{throw new DirectProbeRefusal(code);};

/** The base URL the endpoint code already uses: ACADEMY_ORIGIN of apps/academy/dc-gang-a/src/lms/academyHttpClient.ts
 * (a test holds the two equal; the client module is not imported, so the endpoint bundle carries no DOM parser). */
export const PROBE_BASE_URL='https://dc.gang-a.kr';
/** Where an app entry is POSTed (Interface "Allowlist", "How an entry is sent"). */
export const MOBILE_REDIRECT_PATH='/servlet/controller.common.MobileRedirectServlet';
export const ALLOWLIST_SCHEMA='academy.direct-reads-allowlist/2';
/** Interface "Write prefixes": open, a prefix may be added and none is removed (R2). */
export const WRITE_PREFIXES=['set','add','remove','update','delete','forced','call','complete','reserve','marking',
 'save','insert','send','modify','upload','cancel','regist'] as const;
/** Interface "Limits". */
export const PROBE_LIMITS={calls:200,answerBytes:8*1024*1024,requestMs:30000} as const;
export {NON_MCP_ENDPOINTS} from './non-mcp-endpoints.ts';

const operationName=/^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const paramName=/^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** R6: a top-level answer field is named only when its name matches this. */
export const FIELD_NAME=/^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const siteServlet=/^\/servlet\/controller\.[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)*\.[A-Z][A-Za-z0-9]{0,63}$/;
const names=z.array(z.string().regex(paramName)).max(64).refine(list=>new Set(list).size===list.length);
const entrySchema=z.object({
 servlet:z.string().max(200),
 via:z.null(),
 nameParam:z.enum(['reqCmd','p_process']),
 name:z.string().regex(operationName),
 method:z.enum(['GET','POST']),
 contentType:z.enum(['text/x-json','application/json','text/html']),
 params:names,
 studentKeyParams:names,
 teacherKeyParams:names,
 // Interface "Allowlist": the names whose caller value is the user's school key (CommDefine.getUserSchoolKey).
 collegeKeyParams:names,
 studentKeyField:z.string().regex(FIELD_NAME).nullable(),
 // R1: the locator of the decompiled caller (or the site page and its script function); never empty.
 caller:z.string().max(1000).refine(text=>text.trim().length>0&&!/[\u0000-\u001f]/.test(text)),
 confirmed:z.object({reportAt:z.iso.datetime(),httpStatus:z.number().int().min(100).max(599),contentType:z.string().max(100)}).strict().nullable(),
}).strict().superRefine((entry,ctx)=>{
 const bad=(message:string)=>ctx.addIssue({code:'custom',message});
 if(!siteServlet.test(entry.servlet))bad('servlet');
 if(entry.studentKeyParams.some(n=>!entry.params.includes(n)))bad('studentKeyParams');
 if(entry.teacherKeyParams.some(n=>entry.params.includes(n)))bad('teacherKeyParams');
 if(entry.collegeKeyParams.some(n=>entry.params.includes(n)||entry.teacherKeyParams.includes(n)))bad('collegeKeyParams');
 for(const n of [...entry.params,...entry.teacherKeyParams,...entry.collegeKeyParams])if(n==='request_servlet'||n===entry.nameParam)bad('params');
});
const allowlistSchema=z.object({schemaVersion:z.literal(ALLOWLIST_SCHEMA),entries:z.array(entrySchema).max(500)}).strict();
export type AllowlistEntry=z.infer<typeof entrySchema>;

/** The servlet path of an entry: an app entry's `servlet` is the `request_servlet` literal `<package>.<Class>`. */
export const servletPathOf=(entry:Pick<AllowlistEntry,'servlet'|'via'>)=>entry.via===null?entry.servlet:'/servlet/controller.'+entry.servlet;
/** The servlet class name: the last dotted segment of the servlet path. */
export const servletClassOf=(entry:Pick<AllowlistEntry,'servlet'|'via'>)=>servletPathOf(entry).split('.').at(-1)!;
/** R2: the write prefix a name or a servlet class name begins with, ignoring case; null when none. */
export function writePrefixOf(word:string):string|null{
 const lower=word.toLowerCase();
 return WRITE_PREFIXES.find(prefix=>lower.startsWith(prefix))??null;
}
/** R2: whether `lmsRouteRegistry.ts` or `endpointCandidates.ts` classes the name at this servlet path write. The
 * registry's own classifiers of `TestpageSelectExServlet` and `ReportViewServlet` name their reads, so every other
 * name of those two servlets is classed write; its exam write routes and the candidates' `write` rows class by
 * path and operation. */
export function registryClassesWrite(path:string,name:string,method:string):boolean{
 if(path==='/servlet/controller.first.RegAppCommandServlet'&&name==='appTestingUserAnswerResult')return true;
 if(path===TESTPAGE_SELECT_EX_PATH&&!(method==='GET'&&name==='getTestOption')&&testpageSelectExRequestEffect(name)==='write')return true;
 if(path==='/servlet/controller.common.ReportViewServlet'&&reportViewRequestEffect(method,name)==='write')return true;
 if(examRouteClass('GET',path,name)==='write'||examRouteClass('POST',path,name)==='write')return true;
 return sourceEndpointCandidates().some(c=>c.semanticEffect==='write'&&c.operation===name&&c.routeTemplate.split('?')[0]===path);
}

/** Loads the allowlist (R1, R2, Interface "Allowlist"): any member missing, extra or off its table, an entry without
 * its caller, a duplicate entry, or an entry R2 keeps off the list refuses the whole file with
 * `direct_allowlist_invalid`, before any login and any request. `classesWrite` adds a classification (a test's). */
export function parseAllowlist(value:unknown,classesWrite?:(path:string,name:string,method:string)=>boolean):AllowlistEntry[]{
 const parsed=allowlistSchema.safeParse(value);
 if(!parsed.success)refuse('direct_allowlist_invalid');
 const entries=parsed.data!.entries,seen=new Set<string>();
 for(const entry of entries){
  const key=[entry.servlet,entry.via,entry.nameParam,entry.name,entry.method].join(' ');
  if(seen.has(key))refuse('direct_allowlist_invalid');seen.add(key);
  if(writePrefixOf(entry.name)!==null||writePrefixOf(servletClassOf(entry))!==null)refuse('direct_allowlist_invalid');
  const path=servletPathOf(entry);
  if(registryClassesWrite(path,entry.name,entry.method)||classesWrite?.(path,entry.name,entry.method))refuse('direct_allowlist_invalid');
 }
 return entries;
}
/** R4: a tool read may use only a confirmed entry; an unconfirmed one is not on the list it may use. */
export function entryForToolRead(entries:readonly AllowlistEntry[],servlet:string,name:string):AllowlistEntry{
 const entry=entries.find(e=>e.servlet===servlet&&e.name===name);
 if(!entry||entry.confirmed===null)refuse('direct_call_not_allowlisted');
 return entry!;
}

export interface ProbeCall {entry:AllowlistEntry;params:[string,string][]}
const callKeys=['method','name','nameParam','params','servlet'];
/** R3: every call of the call list is an entry, by servlet, name parameter, name and method, and its `params` names
 * only names of the entry's `params` (so never a `teacherKeyParams` or `collegeKeyParams` name, `request_servlet` or
 * the name parameter).
 * A list that is not an array, or holds more calls than the limit, refuses with `direct_call_list_invalid`. */
export function checkCallList(value:unknown,entries:readonly AllowlistEntry[]):ProbeCall[]{
 if(!Array.isArray(value)||value.length>PROBE_LIMITS.calls)refuse('direct_call_list_invalid');
 return (value as unknown[]).map(call=>{
  if(call===null||typeof call!=='object'||Array.isArray(call)||JSON.stringify(Object.keys(call).sort())!==JSON.stringify(callKeys))refuse('direct_call_not_allowlisted');
  const c=call as Record<string,unknown>;
  const entry=entries.find(e=>e.servlet===c.servlet&&e.nameParam===c.nameParam&&e.name===c.name&&e.method===c.method);
  if(!entry||c.params===null||typeof c.params!=='object'||Array.isArray(c.params))refuse('direct_call_not_allowlisted');
  const params:[string,string][]=[];
  for(const [key,raw] of Object.entries(c.params as Record<string,unknown>)){
   if(!entry!.params.includes(key))refuse('direct_call_not_allowlisted');
   if(!(typeof raw==='string'&&raw.length<=4096)&&!(typeof raw==='number'&&Number.isFinite(raw)))refuse('direct_call_not_allowlisted');
   params.push([key,String(raw)]);
  }
  return {entry:entry!,params};
 });
}
/** R13: the direct entry `/servlet/controller.first.RegAppCommandServlet` `getStudentList` whose teacher key is `pri_no`. */
export function rosterEntryOf(entries:readonly AllowlistEntry[]):AllowlistEntry{
 const entry=entries.find(e=>e.via===null&&e.servlet==='/servlet/controller.first.RegAppCommandServlet'&&e.nameParam==='reqCmd'
  &&e.name==='getStudentList'&&e.method==='POST'&&e.teacherKeyParams.includes('pri_no')&&e.params.includes('search_type'));
 if(!entry)refuse('direct_scope_refused');
 return entry!;
}
/** R13: the `user_key` of every row of the roster answer's `student_list`, as strings. */
export function rosterOf(answer:unknown):Set<string>{
 const list=answer!==null&&typeof answer==='object'&&!Array.isArray(answer)?(answer as Record<string,unknown>).student_list:undefined;
 if(!Array.isArray(list))refuse('direct_scope_refused');
 const roster=new Set<string>();
 for(const row of list as unknown[]){
  const key=row!==null&&typeof row==='object'&&!Array.isArray(row)?(row as Record<string,unknown>).user_key:undefined;
  if(typeof key==='string'||(typeof key==='number'&&Number.isInteger(key)))roster.add(String(key));
  else refuse('direct_scope_refused');
 }
 return roster;
}

/** Interface "Report line". */
export interface ReportLine {call:string;httpStatus:number;contentType:string;json:boolean;fields:{name:string;type:string}[];
 opaqueFieldCount:number;rowCount:number;outOfScopeRows:number;bytes:number;wallMs:number}
/** Interface "Run line", `rosterShape`: the shape of a refused roster answer (R13), never a value (R6). */
export interface RosterShape {contentType:string;json:boolean;memberNames:string[];opaqueFieldCount:number;bytes:number}
/** Interface "Run line"; `generation` is the caller's to fill (the endpoint does not know it). */
export interface RunLine {run:true;generation:string|null;startedAt:string;loginMs:number|null;rosterMs:number|null;rosterRows:number|null;
 rosterShape:RosterShape|null;calls:number;requests:number|null;code:string}
export const REPORT_LINE_MEMBERS=['call','httpStatus','contentType','json','fields','opaqueFieldCount','rowCount','outOfScopeRows','bytes','wallMs'] as const;
export const RUN_LINE_MEMBERS=['run','generation','startedAt','loginMs','rosterMs','rosterRows','rosterShape','calls','requests','code'] as const;
export const ROSTER_SHAPE_MEMBERS=['contentType','json','memberNames','opaqueFieldCount','bytes'] as const;
const typeOf=(v:unknown)=>v===null?'null':Array.isArray(v)?'array':typeof v==='object'?'object':typeof v==='number'?'number':typeof v==='boolean'?'boolean':'string';
/** The media type of a Content-Type header, without parameters; '' when absent, `unparsed` when not a media type. */
export function mediaTypeOf(header:string|null):string{
 if(!header)return '';
 const type=header.split(';')[0]!.trim().toLowerCase();
 return /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/.test(type)?type:'unparsed';
}
/** Counts the rows of a student-scoped answer whose `field` is not on the roster: every object reached from the answer
 * through arrays and objects that carries the field as a string or a number (R13). */
function outOfScope(value:unknown,field:string,roster:ReadonlySet<string>,depth=0):number{
 if(depth>32||value===null||typeof value!=='object')return 0;
 let count=0;
 if(Array.isArray(value)){for(const v of value)count+=outOfScope(v,field,roster,depth+1);return count;}
 const record=value as Record<string,unknown>,key=record[field];
 if((typeof key==='string'||typeof key==='number')&&!roster.has(String(key)))count++;
 for(const [name,v] of Object.entries(record))if(name!==field)count+=outOfScope(v,field,roster,depth+1);
 return count;
}
/** The shape of one answer (R5, R6): field names and types, counts and sizes, never a value. */
export function answerShape(body:Uint8Array,contentType:string|null,studentKeyField:string|null,roster:ReadonlySet<string>){
 let parsed:unknown,json=false;
 try{parsed=JSON.parse(new TextDecoder('utf-8',{fatal:false}).decode(body));json=true;}catch{}
 const fields:{name:string;type:string}[]=[];let opaqueFieldCount=0,rowCount=0;
 if(json){
  const record=Array.isArray(parsed)?parsed[0]:parsed;
  if(record!==null&&typeof record==='object'&&!Array.isArray(record)){
   for(const [name,v] of Object.entries(record as Record<string,unknown>)){
    if(FIELD_NAME.test(name))fields.push({name,type:typeOf(v)});else opaqueFieldCount++;
   }
  }
  if(Array.isArray(parsed))rowCount=parsed.length;
  else if(parsed!==null&&typeof parsed==='object')rowCount=Math.max(0,...Object.values(parsed as Record<string,unknown>).map(v=>Array.isArray(v)?v.length:0));
 }
 return {contentType:mediaTypeOf(contentType),json,fields,opaqueFieldCount,rowCount,
  outOfScopeRows:json&&studentKeyField!==null?outOfScope(parsed,studentKeyField,roster):0,bytes:body.length};
}

/** The media types whose roster answer is named as XML (Interface "Run line", `rosterShape`). */
const XML_MEDIA_TYPES=new Set(['text/xml','application/xml']);
/** The names of an XML answer (Interface "Run line", `rosterShape`): the root element's name, the root's attribute names
 * in source order, then the names of the root's direct child elements in document order, each once at its first
 * occurrence; null when the body is not of the subset read here. The subset: optional whitespace and an optional XML
 * declaration, the root start tag with its attributes, then start, end and empty-element tags inside the root, matched
 * by depth, with the character data between them skipped and never read, then optional whitespace. A DOCTYPE, a
 * comment, a CDATA section, a processing instruction or an entity declaration is outside the subset (`<!` or `<?`
 * after the declaration), so nothing is resolved. No text and no attribute value is returned or kept. */
function xmlNamesOf(text:string):string[]|null{
 const ws=/[ \t\r\n]*/y,decl=/<\?xml[ \t\r\n][^<>]*?\?>/y,name=/[^ \t\r\n<>\/=!?"'&;]+/y;
 const attr=/[ \t\r\n]+([^ \t\r\n<>\/=!?"'&;]+)[ \t\r\n]*=[ \t\r\n]*(?:"[^"<]*"|'[^'<]*')/y,close=/[ \t\r\n]*(\/?)>/y;
 let at=0;
 const skip=(re:RegExp)=>{re.lastIndex=at;const m=re.exec(text);if(m)at=re.lastIndex;return m;};
 skip(ws);
 if(skip(decl))skip(ws);
 const names:string[]=[];
 // One start or empty-element tag at `at` (just after its '<'): its name and its attribute names, whether it is empty.
 const tag=()=>{
  const n=skip(name);if(!n)return null;
  const attrs:string[]=[];
  for(let a=skip(attr);a;a=skip(attr))attrs.push(a[1]!);
  const c=skip(close);if(!c)return null;
  return {name:n[0],attrs,empty:c[1]==='/'};
 };
 if(text[at]!=='<')return null;
 at++;
 const root=tag();if(!root)return null;
 names.push(root.name,...root.attrs);
 const open:string[]=root.empty?[]:[root.name];
 while(open.length){
  const lt=text.indexOf('<',at);
  if(lt<0)return null;
  at=lt+1;
  if(text[at]==='/'){
   at++;
   const n=skip(name);if(!n||n[0]!==open.at(-1))return null;
   const c=skip(close);if(!c||c[1]==='/')return null;
   open.pop();
   continue;
  }
  const child=tag();if(!child)return null;
  if(open.length===1)names.push(child.name);
  if(!child.empty)open.push(child.name);
 }
 skip(ws);
 return at===text.length?names:null;
}

/** R13, Interface "Run line": the shape of a roster answer, for the run line's `rosterShape`: its media type, whether
 * it parsed as JSON, the names R6 lets be written and the count of the distinct names it leaves out, and its bytes. The
 * names: of an XML answer (text/xml, application/xml), those of xmlNamesOf; of any other, the top-level members of a
 * JSON object in answer order; else none. */
export function rosterShapeOf(body:Uint8Array,contentType:string|null):RosterShape{
 const text=new TextDecoder('utf-8',{fatal:false}).decode(body),media=mediaTypeOf(contentType);
 let parsed:unknown,json=false;
 try{parsed=JSON.parse(text);json=true;}catch{}
 const memberNames:string[]=[];let opaqueFieldCount=0;
 const names=XML_MEDIA_TYPES.has(media)?xmlNamesOf(text)??[]
  :json&&parsed!==null&&typeof parsed==='object'&&!Array.isArray(parsed)?Object.keys(parsed as Record<string,unknown>):[];
 for(const name of new Set(names))if(FIELD_NAME.test(name))memberNames.push(name);else opaqueFieldCount++;
 return {contentType:media,json,memberNames,opaqueFieldCount,bytes:body.length};
}
/** R13, Interface "Run line": the rows of the roster answer's `student_list` array; null when it has no such array. */
export function rosterRowsOf(answer:unknown):number|null{
 const list=answer!==null&&typeof answer==='object'&&!Array.isArray(answer)?(answer as Record<string,unknown>).student_list:undefined;
 return Array.isArray(list)?list.length:null;
}

/** The transport of a probe run (R7): every request, the client's login exchange included, goes to an `https:` URL
 * of the base URL; a redirect off `https:` or off its host ends the run before it is followed, and no further request
 * is sent. It counts every request and keeps the session cookie of the answers for the probe's own calls. */
export class ProbeTransport {
 #base:URL|null=null;
 #cookie:string|null=null;
 #refusal:string|null=null;
 requests=0;
 constructor(readonly baseUrl:string,readonly underlying:SourceTransport){
  try{const url=new URL(baseUrl);if(url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash&&url.pathname==='/')this.#base=url;}catch{}
 }
 /** The refusal this transport met, kept: the client's own error handling replaces a transport error by its own. */
 get refusal(){return this.#refusal;}
 checkBase(){if(!this.#base)this.#fail('direct_transport_refused');}
 #fail(code:string):never{this.#refusal??=code;throw new DirectProbeRefusal(this.#refusal);}
 #onHost(url:URL){return this.#base!==null&&url.protocol==='https:'&&url.host===this.#base.host&&!url.username&&!url.password;}
 /** The transport handed to AcademyHttpClient: its login exchange goes through it. */
 readonly fetch:SourceTransport=async(url,init)=>this.#send(url,init);
 async #send(url:string,init:RequestInit):Promise<Response>{
  if(this.#refusal)throw new DirectProbeRefusal(this.#refusal);
  this.checkBase();
  const target=new URL(url);
  if(!this.#onHost(target))this.#fail('direct_transport_refused');
  this.requests++;
  const response=await this.underlying(target.href,{...init,redirect:'manual'});
  for(const raw of response.headers.getSetCookie()){
   const [pair,...attributes]=raw.split(';');const equal=pair!.indexOf('=');
   if(equal<1||pair!.slice(0,equal).trim()!=='JSESSIONID')continue;
   const domain=attributes.find(a=>/^\s*domain=/i.test(a))?.split('=')[1]?.trim().replace(/^\./,'');
   if(domain&&domain!==this.#base!.hostname)continue;
   const value=pair!.slice(equal+1);
   this.#cookie=!value||/[\r\n;]/.test(value)||attributes.some(a=>/^\s*max-age=0\s*$/i.test(a))?null:value;
  }
  if(response.status>=300&&response.status<400){
   const location=response.headers.get('location');
   let next:URL|null=null;try{next=location?new URL(location,target):null;}catch{}
   if(next&&!this.#onHost(next)){await response.body?.cancel().catch(()=>{});this.#fail('direct_transport_refused');}
  }
  return response;
 }
 /** One probe request with the session's cookie; the redirect is not followed. */
 call(path:string,init:{method:'GET'|'POST';body?:string},signal:AbortSignal){
  const headers=new Headers();
  if(this.#cookie)headers.set('Cookie','JSESSIONID='+this.#cookie);
  if(init.body!==undefined)headers.set('Content-Type','application/x-www-form-urlencoded; charset=UTF-8');
  return this.#send(new URL(path,this.#base??'https://invalid.invalid').href,{method:init.method,headers,body:init.body,cache:'no-store',signal});
 }
}
const loginOrSessionPath=/^\/(c_login\.jsp|servlet\/controller\.login\.LoginServlet)$|(normal|popup)_session_error\.jsp$/i;
const isProbeStaleSessionText=(text:string):boolean=>{
 if(isLoginOrSessionPage(text))return true;
 if(/c_login\.jsp|SERVER_RET_SESSION_INVALID|SERVER_RET_SESSION_INACTIVE/i.test(text))return true;
 if(/(?:top\.)?location(?:\.href)?\s*=\s*['"][^'"]*(?:login|session_error)/i.test(text))return true;
 if(text.length<=512&&/<script\b/i.test(text)&&/\b(?:top\.)?location(?:\.href)?\s*=/i.test(text))return true;
 return false;
};

/** How an entry is sent (Interface "Allowlist"): its teacher and college keys are the verified login's. */
export function requestOf(entry:AllowlistEntry,params:readonly [string,string][],keys:{teacherKey:string;collegeKey:string}):{path:string;method:'GET'|'POST';body?:string}{
 const form=new URLSearchParams();
 if(entry.via!==null)form.append('request_servlet',entry.servlet);
 form.append(entry.nameParam,entry.name);
 for(const name of entry.teacherKeyParams)form.append(name,keys.teacherKey);
 for(const name of entry.collegeKeyParams)form.append(name,keys.collegeKey);
 for(const [name,value] of params)form.append(name,value);
 if(entry.via!==null)return {path:MOBILE_REDIRECT_PATH,method:'POST',body:form.toString()};
 return entry.method==='GET'?{path:entry.servlet+'?'+form.toString(),method:'GET'}:{path:entry.servlet,method:'POST',body:form.toString()};
}

/** Reads a body to its end, counted to the answer limit. */
async function boundedBody(response:Response):Promise<{body:Uint8Array;over:boolean}>{
 const chunks:Uint8Array[]=[];let size=0;
 const reader=response.body?.getReader();
 if(!reader)return {body:new Uint8Array(),over:false};
 for(;;){
  const {done,value}=await reader.read();
  if(done)break;
  chunks.push(value);size+=value.length;
  if(size>PROBE_LIMITS.answerBytes){await reader.cancel().catch(()=>{});return {body:Buffer.concat(chunks),over:true};}
 }
 return {body:Buffer.concat(chunks),over:false};
}

export interface ProbeLogin {
 /** The endpoint code's own login exchange, once. */
 login():Promise<unknown>;
 /** The logged-in teacher's own key, as the login verified it. */
 teacherKey():string;
 /** The logged-in user's college key, as the login verified it (its `g_clg_no` check), read after the login. */
 collegeKey():string;
 close():void;
}
/** The college key of AcademyHttpClient.authenticate's answer (`{state:'authenticated', collegeKey}`, returned after
 * its check that the logged-in page's `g_clg_no` equals the principal's), as the endpoint's own login passes it back;
 * '' for any other answer, which the run refuses with `authentication_required`. */
export function collegeKeyOfLogin(answer:unknown):string{
 if(answer===null||typeof answer!=='object'||Array.isArray(answer))return '';
 const {state,collegeKey}=answer as Record<string,unknown>;
 return state==='authenticated'&&typeof collegeKey==='string'?collegeKey:'';
}
/** The ProbeLogin of the endpoint's owner launch (src/direct-probe-server.ts): the login is the backend's own
 * `authenticateOwner()`, whose answer is AcademyHttpClient.authenticate's, so the college key is the one that login
 * verified; the teacher key is the launch's configured teacher, which the same login verified. */
export function ownerProbeLogin(native:{backend:{authenticateOwner():Promise<unknown>;admission:{teacherId:string}};close():void}):ProbeLogin{
 let collegeKey='';
 return {login:async()=>{const answer=await native.backend.authenticateOwner();collegeKey=collegeKeyOfLogin(answer);return answer;},
  teacherKey:()=>native.backend.admission.teacherId,collegeKey:()=>collegeKey,close:()=>native.close()};
}
export interface ProbeRunInput {
 allowlist:unknown;
 callList:unknown;
 transport:ProbeTransport;
 /** Builds the endpoint's client on the probe's transport; called after every check that sends nothing. */
 open(transport:SourceTransport):Promise<ProbeLogin>;
 emit(line:ReportLine|RunLine):void|Promise<void>;
 classesWrite?:(path:string,name:string,method:string)=>boolean;
}
const ms=(start:number)=>Math.round((performance.now()-start)*10)/10;
/** The code of a failure: a probe refusal (kept by the transport when the client hid it), else `fallback`. */
function codeOf(error:unknown,transport:ProbeTransport,fallback:string):string{
 if(transport.refusal)return transport.refusal;
 for(let e:unknown=error,i=0;e&&i<8;e=(e as {cause?:unknown}).cause,i++)if(e instanceof DirectProbeRefusal)return e.code;
 return fallback;
}

const VERIFIED_KEY=/^[1-9][0-9]{0,15}$/;

/** One probe run (R3, R5-R9, R13): checks, one login, the roster, then the calls in call-list order, one line per call
 * sent and the run line last. It ends at the first refusal, keeping the lines already emitted. */
export async function runProbe(input:ProbeRunInput):Promise<string>{
 const startedAt=new Date().toISOString(),t=input.transport;
 let loginMs:number|null=null,rosterMs:number|null=null,rosterRows:number|null=null,rosterShape:RosterShape|null=null;
 let calls=0,code='ok',login:ProbeLogin|null=null;
 try{
  const entries=parseAllowlist(input.allowlist,input.classesWrite);
  const list=checkCallList(input.callList,entries);
  const rosterEntry=rosterEntryOf(entries);
  t.checkBase();
  try{login=await input.open(t.fetch);}
  catch(error){throw new DirectProbeRefusal(codeOf(error,t,error instanceof Error&&/^[a-z][a-z0-9_]{0,63}$/.test(error.message)?error.message:'direct_probe_failed'));}
  const loginStart=performance.now();
  try{await login.login();}
  catch(error){loginMs=ms(loginStart);throw new DirectProbeRefusal(codeOf(error,t,'authentication_required'));}
  loginMs=ms(loginStart);
  // The login went through this transport (a client that ignores an injected transport would bypass R7).
  if(t.requests===0)refuse('direct_probe_transport_unbound');
  const keys={teacherKey:login.teacherKey(),collegeKey:login.collegeKey()};
  if(typeof keys.teacherKey!=='string'||!VERIFIED_KEY.test(keys.teacherKey))refuse('authentication_required');
  if(typeof keys.collegeKey!=='string'||!VERIFIED_KEY.test(keys.collegeKey))refuse('authentication_required');
  const send=async(entry:AllowlistEntry,params:readonly [string,string][])=>{
   const request=requestOf(entry,params,keys),start=performance.now();
   let response:Response,answer:{body:Uint8Array;over:boolean};
   try{
    const signal=AbortSignal.timeout(PROBE_LIMITS.requestMs);
    response=await t.call(request.path,{method:request.method,body:request.body},signal);
    answer=await boundedBody(response);
   }catch(error){throw new DirectProbeRefusal(codeOf(error,t,'academy_transport_failed'));}
   const wallMs=ms(start),location=response.headers.get('location');
   let auth=false;
   if(response.status===401||response.status===403){
    auth=true;
   }else if(response.status>=300&&response.status<400){
    try{auth=location!==null&&loginOrSessionPath.test(new URL(location,PROBE_BASE_URL).pathname);}catch{}
   }else if(!answer.over){
    const decoded=new TextDecoder().decode(answer.body);
    if(isProbeStaleSessionText(decoded)||(answer.body.length===0&&mediaTypeOf(response.headers.get('content-type'))==='text/html'))auth=true;
   }
   return {response,answer,wallMs,auth};
  };
  // R13: the roster, counted in the run line and not as a call.
  const rosterStart=performance.now();
  const roster=await send(rosterEntry,[['search_type','0']]);
  rosterMs=ms(rosterStart);
  if(roster.auth)refuse('authentication_required');
  if(roster.answer.over)refuse('source_rejected');
  // The roster answer's refusal reports its shape, never a value (R13, R6).
  const refuseRoster=():never=>{rosterShape=rosterShapeOf(roster.answer.body,roster.response.headers.get('content-type'));return refuse('direct_scope_refused');};
  let rosterAnswer:unknown;
  try{rosterAnswer=JSON.parse(new TextDecoder().decode(roster.answer.body));}catch{refuseRoster();}
  rosterRows=rosterRowsOf(rosterAnswer);
  let students:Set<string>;
  try{students=rosterOf(rosterAnswer);}catch(error){if(error instanceof DirectProbeRefusal)refuseRoster();throw error;}
  for(const call of list)for(const [name,value] of call.params)if(call.entry.studentKeyParams.includes(name)&&!students!.has(value))refuse('direct_scope_refused');
  for(const call of list){
   const sent=await send(call.entry,call.params);
   const shape=sent.answer.over?{contentType:mediaTypeOf(sent.response.headers.get('content-type')),json:false,fields:[],opaqueFieldCount:0,rowCount:0,outOfScopeRows:0,bytes:sent.answer.body.length}
    :answerShape(sent.answer.body,sent.response.headers.get('content-type'),call.entry.studentKeyField,students!);
   calls++;
   await input.emit({call:call.entry.servlet+' '+call.entry.name,httpStatus:sent.response.status,...shape,wallMs:sent.wallMs});
   if(sent.answer.over)refuse('source_rejected');
   if(sent.auth)refuse('authentication_required');
  }
 }catch(error){
  code=codeOf(error,t,'direct_probe_failed');
 }finally{
  try{login?.close();}catch{}
 }
 // rosterShape is the roster answer's only when that answer ended the run (R13).
 if(code!=='direct_scope_refused')rosterShape=null;
 await input.emit({run:true,generation:null,startedAt,loginMs,rosterMs,rosterRows,rosterShape,calls,requests:t.requests,code});
 return code;
}

/** The endpoint's operations on its standard input (Interface "Probe endpoint"): the call list (a JSON array) runs the
 * probe; `{"operation":"identity"}` answers the bundle's sha256 and sends no request (R16 `--probe`). */
export function endpointOperation(stdin:string):{operation:'identity'}|{operation:'probe';callList:unknown}{
 let value:unknown;
 try{value=JSON.parse(stdin);}catch{return {operation:'probe',callList:undefined};}
 if(value!==null&&typeof value==='object'&&!Array.isArray(value)&&JSON.stringify(value)==='{"operation":"identity"}')return {operation:'identity'};
 return {operation:'probe',callList:value};
}
