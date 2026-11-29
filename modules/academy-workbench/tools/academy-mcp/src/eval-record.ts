import {closeSync,fchmodSync,fsyncSync,lstatSync,openSync,readdirSync,readFileSync,writeSync} from 'node:fs';
import {isAbsolute,join,resolve} from 'node:path';
import {consolidatedTool,planConsolidatedCall} from './consolidated-tools.ts';

// The recording half of specs/academy-mcp/eval-replay.md, shared by the bridge's recording mode
// (src/neutral-server.ts), the recording driver (scripts/eval-record.ts), the replay server
// (scripts/eval-replay-server.ts) and the eval runner (scripts/eval-run.ts). Nothing here sends a request:
// src/consolidated-tools.ts, which the call key plans with, imports nothing.

/** Interface "Recorded tools": the closed list. A tool added to the surface later is off it. */
export const recordedTools:readonly string[]=['academy_runtime_inspect','academy_dailyrecord_get','academy_student_resolve',
 'academy_dailytest_history','academy_paper_inspect','academy_textbook_section_results_get','academy_clinic_paper_status_get',
 'academy_item_lookup','academy_textbook_catalog_get','academy_prestudy_get','academy_cism_get','academy_lms_schedule_get'];
/** R4: on the closed list; `academy_textbook_catalog_get` only with view `catalog` or `toc`. */
export function recordable(tool:string,args:unknown):boolean{
 if(!recordedTools.includes(tool))return false;
 if(tool!=='academy_textbook_catalog_get')return true;
 const view=args&&typeof args==='object'?(args as Record<string,unknown>).view:undefined;
 return view==='catalog'||view==='toc';
}

/** Canonical arguments: object keys sorted at every depth. */
export function canonical(value:unknown):unknown{
 if(Array.isArray(value))return value.map(canonical);
 if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().filter(k=>(value as any)[k]!==undefined)
  .map(k=>[k,canonical((value as Record<string,unknown>)[k])]));
 return value;
}
/** The canonical text: sorted keys, no whitespace. */
export const canonicalJson=(value:unknown)=>JSON.stringify(canonical(value));

/** specs/academy-mcp/eval-replay.md, Interface "Defaults": a top-level member of a recorded read tool and the value src/ gives it when
 * it is missing. `condition` is `always` (a tool kept under its own name), `route <r>` (planConsolidatedCall's plan of the call's full
 * arguments has a step of route r) or `route <r> only` (that is its only step); `source` is the file and line of `expression`. */
export type DefaultMember={tool:string;member:string;default:unknown;condition:string;source:string;expression:string};
export const defaultMembers:readonly DefaultMember[]=[
 {tool:'academy_runtime_inspect',member:'capabilityView',default:'hierarchy',condition:'route capabilities',source:'src/service.ts:11',expression:".default('hierarchy')"},
 {tool:'academy_runtime_inspect',member:'offset',default:0,condition:'route capabilities',source:'src/service.ts:14',expression:'offset: z.number().int().nonnegative().default(0)'},
 {tool:'academy_runtime_inspect',member:'limit',default:10,condition:'route capabilities',source:'src/service.ts:14',expression:'limit: z.number().int().min(1).max(MAX_CATALOG_PAGE_SIZE).default(10)'},
 {tool:'academy_dailyrecord_get',member:'view',default:'record',condition:'route record',source:'src/consolidated-tools.ts:281',expression:"pickView(Object.keys(tool.routes),'record')"},
 {tool:'academy_dailyrecord_get',member:'detail',default:'full',condition:'route record',source:'src/dailyrecord-read.ts:86',expression:"input.view==='compact'"},
 {tool:'academy_dailyrecord_get',member:'lessonDate',default:'today',condition:'route record',source:'src/dailyrecord-read.ts:11',expression:"lessonDate:academyDateInputSchema.default('today')"},
 {tool:'academy_dailyrecord_get',member:'suppliedValues',default:[],condition:'route intake',source:'src/dailyrecord.ts:38',expression:'suppliedValues:z.array(proposalSchema).max(6).default([])'},
 {tool:'academy_dailytest_history',member:'includeHeaders',default:true,condition:'route headers',source:'src/consolidated-tools.ts:292',expression:'args.includeHeaders!==false'},
 {tool:'academy_dailytest_history',member:'lessonDate',default:'today',condition:'route headers',source:'src/dailytest-header-route.ts:12',expression:"lessonDate:academyDateInputSchema.default('today')"},
 {tool:'academy_dailytest_history',member:'maxHeaders',default:32,condition:'route headers',source:'src/dailytest-header-route.ts:15',expression:'maxHeaders:z.number().int().min(1).max(32).default(32)'},
 {tool:'academy_dailytest_history',member:'headerOffset',default:0,condition:'route headers',source:'src/dailytest-header-route.ts:16',expression:'headerOffset:z.number().int().min(0).max(12000).default(0)'},
 {tool:'academy_textbook_section_results_get',member:'view',default:'full',condition:'always',source:'src/dailyrecord.ts:563',expression:"input.view==='compact'"},
 {tool:'academy_item_lookup',member:'view',default:'full',condition:'route answer',source:'src/item-answer-lookup.ts:53',expression:"view==='compact'"},
 {tool:'academy_textbook_catalog_get',member:'schoolLevel',default:'middle',condition:'route catalog',source:'src/textbook-source-tools.ts:15',expression:"schoolLevel:z.enum(['elementary','middle','high']).default('middle')"},
 {tool:'academy_textbook_catalog_get',member:'documentKind',default:'all',condition:'route catalog',source:'src/textbook-source-tools.ts:15',expression:"documentKind:z.enum(['sample','answer','repair','daily','other','all']).default('all')"},
 {tool:'academy_textbook_catalog_get',member:'offset',default:0,condition:'route catalog',source:'src/textbook-source-tools.ts:15',expression:'offset:z.number().int().min(0).max(1000).default(0)'},
 {tool:'academy_textbook_catalog_get',member:'limit',default:10,condition:'route catalog',source:'src/textbook-source-tools.ts:15',expression:'limit:z.number().int().min(1).max(100).default(10)'},
 {tool:'academy_prestudy_get',member:'view',default:'videos',condition:'route videos only',source:'src/consolidated-tools.ts:318',expression:"(view as Plan['prestudyView'])??'videos'"},
 {tool:'academy_prestudy_get',member:'includeReports',default:false,condition:'route videos',source:'src/consolidated-tools.ts:310',expression:'args.includeReports===true'},
];

/** R17: free-text members of the top-level arguments that never take part in the key (the tool log keeps them). */
const freeText=new Set(['purpose','currentRequestRef']);
const plainArguments=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
/** The routes planConsolidatedCall chooses on the call's full arguments; null for a kept tool or a call it refuses. */
function plannedRoutes(tool:string,args:Record<string,unknown>):string[]|null{
 if(!consolidatedTool(tool))return null;
 try{return planConsolidatedCall(tool,args).steps.map(step=>step.route);}catch{return null;}
}
/** Whether a row's condition holds for a call whose plan chose `routes` (null: no plan). */
export function defaultConditionHolds(condition:string,routes:readonly string[]|null):boolean{
 if(condition==='always')return true;
 const m=/^route ([a-z_]+)( only)?$/.exec(condition);
 if(!m||routes===null)return false;
 return m[2]?routes.length===1&&routes[0]===m[1]:routes.includes(m[1]!);
}
/** R17 and the Violations row `repeated_failing_call`: the tool and canonicalJson of the arguments with `purpose`,
 * `currentRequestRef` and every member at its default (Interface "Defaults") removed, top level only. The conditions are judged
 * on the full arguments, before any member is removed; a member at another value stays in the key. */
export function callKey(tool:string,args:unknown):string{
 const given=args??{};
 if(!plainArguments(given))return tool+'\n'+canonicalJson(given);
 const rows=defaultMembers.filter(row=>row.tool===tool&&given[row.member]!==undefined&&canonicalJson(given[row.member])===canonicalJson(row.default));
 const routes=rows.some(row=>row.condition!=='always')?plannedRoutes(tool,given):null;
 const removed=new Set([...freeText,...rows.filter(row=>defaultConditionHolds(row.condition,routes)).map(row=>row.member)]);
 return tool+'\n'+canonicalJson(Object.fromEntries(Object.entries(given).filter(([name])=>!removed.has(name))));
}

/** R1: an absolute path of an existing directory, not a symbolic link, owned by this uid, of mode 0700. */
export function recordDirQualified(path:string|undefined):path is string{
 if(typeof path!=='string'||!isAbsolute(path)||resolve(path)!==path)return false;
 try{
  const status=lstatSync(path),uid=process.getuid?.();
  return status.isDirectory()&&!status.isSymbolicLink()&&(uid===undefined||status.uid===uid)&&(status.mode&0o777)===0o700;
 }catch{return false;}
}

/** One file, created exclusively, of mode 0600 whatever the umask. */
export function writeExclusive(path:string,text:string){
 const fd=openSync(path,'wx',0o600);
 try{fchmodSync(fd,0o600);writeSync(fd,text);fsyncSync(fd);}finally{closeSync(fd);}
}

const recordName=/^([0-9]{6})-([a-z][a-z0-9_]{0,127})\.json$/,eduName=/^([0-9]{6})\.json$/;
/** Interface "Record directory": one more than the highest sequence of the directory, its `edu/` runs included. */
export function nextSequence(dir:string):string{
 let highest=0;
 const scan=(names:string[],pattern:RegExp)=>{for(const name of names){const m=pattern.exec(name);if(m)highest=Math.max(highest,Number(m[1]));}};
 scan(readdirSync(dir),recordName);
 try{scan(readdirSync(join(dir,'edu')),eduName);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
 if(highest>=999999)throw Error('replay_sequence_exhausted');
 return String(highest+1).padStart(6,'0');
}
/** Write `<name(sequence)>` at the next sequence, again at the next one if another writer took it. */
export function writeAtNextSequence(dir:string,name:(sequence:string)=>string,text:string):string{
 for(let attempt=0;;attempt++){
  const sequence=nextSequence(dir),path=join(dir,name(sequence));
  try{writeExclusive(path,text);return path;}
  catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST'||attempt>=8)throw error;}
 }
}

export type RecordingRelease={generation:string;surfaceSha256:string};
function readRecordingRelease(dir:string):unknown{
 const path=join(dir,'release.json');
 if(!lstatSync(path).isFile())throw Error('replay_release_mismatch');
 return JSON.parse(readFileSync(path,'utf8'));
}
const sameRelease=(found:unknown,release:RecordingRelease)=>!!found&&typeof found==='object'&&!Array.isArray(found)
 &&Object.keys(found).length===2&&(found as any).generation===release.generation&&(found as any).surfaceSha256===release.surfaceSha256;
/** R9: key the directory by its release, writing `release.json` at the first recorded call; false on another release. */
export function keyRecording(dir:string,release:RecordingRelease):boolean{
 let found:unknown;
 try{found=readRecordingRelease(dir);}
 catch(error){
  if((error as NodeJS.ErrnoException).code!=='ENOENT')return false;
  try{writeExclusive(join(dir,'release.json'),JSON.stringify({generation:release.generation,surfaceSha256:release.surfaceSha256})+'\n');return true;}
  catch(writeError){if((writeError as NodeJS.ErrnoException).code!=='EEXIST')throw writeError;}
  try{found=readRecordingRelease(dir);}catch{return false;}
 }
 return sameRelease(found,release);
}
/** R15: the recording's release, or null when `release.json` is absent or not of the Interface. */
export function recordingRelease(dir:string):RecordingRelease|null{
 try{
  const found=readRecordingRelease(dir) as any;
  return found&&typeof found.generation==='string'&&typeof found.surfaceSha256==='string'&&Object.keys(found).length===2?
   {generation:found.generation,surfaceSha256:found.surfaceSha256}:null;
 }catch{return null;}
}

/** Interface "Record file": exactly these six members. */
export type RecordFile={tool:string;arguments:unknown;answer:unknown;observedAt:string;durationMs:number;answerBytes:number};
/** R2: one file `<sequence>-<tool>.json` per recorded call. `arrivedAt` and `answeredAt` are epoch milliseconds. */
export function writeRecord(dir:string,tool:string,args:unknown,answer:unknown,arrivedAt:number,answeredAt:number):string{
 const record:RecordFile={tool,arguments:canonical(args??{}),answer,observedAt:new Date(answeredAt).toISOString(),
  durationMs:Math.max(0,Math.round(answeredAt-arrivedAt)),answerBytes:Buffer.byteLength(JSON.stringify(answer),'utf8')};
 return writeAtNextSequence(dir,sequence=>`${sequence}-${tool}.json`,JSON.stringify(record)+'\n');
}
/** The record files of a directory in sequence order; a file of the name pattern that is not a record file throws. */
export function readRecords(dir:string):(RecordFile&{sequence:string})[]{
 const records:(RecordFile&{sequence:string})[]=[];
 for(const name of readdirSync(dir).sort()){
  const m=recordName.exec(name);if(!m)continue;
  const path=join(dir,name);
  if(!lstatSync(path).isFile())throw Error('replay_record_invalid');
  const record=JSON.parse(readFileSync(path,'utf8'));
  const members=['tool','arguments','answer','observedAt','durationMs','answerBytes'];
  if(!record||typeof record!=='object'||Array.isArray(record)||Object.keys(record).sort().join()!==[...members].sort().join()||record.tool!==m[2]
   ||typeof record.observedAt!=='string'||!Number.isSafeInteger(record.durationMs)||record.durationMs<0||!Number.isSafeInteger(record.answerBytes)
   ||!record.answer||typeof record.answer!=='object')throw Error('replay_record_invalid');
  records.push({...record,sequence:m[1]!});
 }
 return records;
}

/** A refusal of the bridge's recording mode, in the shape of the bridge's own blocked answers. No request was sent. */
export function recordRefusal(code:string){
 const data={status:'blocked',code,automaticRetryAllowed:false,academyWrites:0,parentSends:0};
 return {isError:true,content:[{type:'text' as const,text:JSON.stringify(data)}],structuredContent:data};
}

/** The real edu-lessons tree that R12 (i) reads, outside any eval mount namespace. */
export const realEduLessons='/home/palantirkc/work/edu-lessons';
/** The Asia/Seoul calendar (UTC+9, no daylight saving time) of an epoch millisecond. */
export function seoulTime(now:number){
 const t=new Date(now+9*3600*1000);
 return {date:`${t.getUTCFullYear()}${String(t.getUTCMonth()+1).padStart(2,'0')}${String(t.getUTCDate()).padStart(2,'0')}`,
  weekday:t.getUTCDay(),minutes:t.getUTCHours()*60+t.getUTCMinutes()};
}
/** R12 (i): the day file refuses when it exists and its front matter's `status:` is not `CLOSED`, it cannot be read, or it has no `status:` line. */
export function dayFileRefuses(path:string):boolean{
 try{lstatSync(path);}catch(error){const code=(error as NodeJS.ErrnoException).code;return code!=='ENOENT'&&code!=='ENOTDIR';}
 let text:string;
 try{text=readFileSync(path,'utf8');}catch{return true;}
 const lines=text.split(/\r?\n/);
 if(lines[0]?.trim()!=='---')return true;
 for(let i=1;i<lines.length&&lines[i]!.trim()!=='---';i++){
  const m=/^status:\s*(.*?)\s*$/.exec(lines[i]!);
  if(m)return m[1]!.replace(/^(['"])(.*)\1$/,'$2')!=='CLOSED';
 }
 return true;
}
/** R12: whether live LMS work refuses with `lesson_window` now, reading the day file of today's Seoul date under each edu-lessons root. */
export function lessonWindowRefuses(now:number,eduLessonsRoots:readonly string[]):boolean{
 const seoul=seoulTime(now);
 if(eduLessonsRoots.some(root=>dayFileRefuses(join(root,'days',seoul.date,'STATE.md'))))return true;
 return seoul.weekday>=1&&seoul.weekday<=5&&seoul.minutes>=13*60&&seoul.minutes<22*60+30;
}
