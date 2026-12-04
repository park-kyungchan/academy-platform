import {describe,expect,test} from 'bun:test';
import {existsSync,mkdtempSync,readdirSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {z} from 'zod';
import {DailyRecordService} from '../src/dailyrecord.ts';
import {registerDailyRecordTools} from '../src/dailyrecord-tools.ts';
import {registerCismWeeklyTools} from '../src/cism-weekly-tools.ts';
import {ClinicPaperService,registerClinicPaperTools} from '../src/clinic-write-tools.ts';
import {ExamPaperService,registerExamPaperTools} from '../src/exam-write-tools.ts';
import {registerEntitySurface} from '../src/entity-surface-tools.ts';
import {surfaceOrder} from '../src/consolidated-tools.ts';

// What the dailyrecord endpoint registers (src/dailyrecord-server.ts wiring, no owner arguments, no network) against what
// release/surface.json shows: the endpoint serves every public tool but the bridge's own identity tool by its own name,
// and each displayed schema names only members the registered schema takes.
type JsonSchema={[key:string]:unknown};
const root=resolve(import.meta.dir,'..');
const surface=JSON.parse(readFileSync(resolve(root,'release/surface.json'),'utf8')) as {tools:{name:string;inputSchema:JsonSchema}[]};

const registered=new Map<string,{inputSchema:z.ZodType}>();
const server={registerTool:(name:string,config:{inputSchema:z.ZodType})=>{registered.set(name,config);}} as never;
const daily=new DailyRecordService();
registerCismWeeklyTools(server,null,'/nonexistent/cism');
registerDailyRecordTools(server,daily);
registerEntitySurface(server,{ports:null,daily,official:{} as never,paperPrint:{} as never});
registerClinicPaperTools(server,new ClinicPaperService(null,null));
registerExamPaperTools(server,new ExamPaperService(null,null));
const registeredSchema=(name:string)=>z.toJSONSchema(registered.get(name)!.inputSchema,{io:'input'}) as {properties?:Record<string,unknown>;required?:string[];additionalProperties?:unknown};

describe('the dailyrecord endpoint and the surface',()=>{
 test('release_tools_endpoint_registers_exactly_the_surface_but_the_bridge_identity_tool',()=>{
  expect([...registered.keys()].sort()).toEqual(surfaceOrder.filter(n=>n!=='academy_runtime_identity').sort());
 });
 test("each displayed schema's members and required are taken by the registered schema",()=>{
  const problems:string[]=[];
  for(const shown of surface.tools){
   if(shown.name==='academy_runtime_identity')continue;
   const current=registeredSchema(shown.name);
   const loose=current.additionalProperties===true||(typeof current.additionalProperties==='object'&&current.additionalProperties!==null);
   const members=Object.keys((shown.inputSchema.properties??{}) as object);
   for(const m of members)if(!loose&&!Object.hasOwn(current.properties??{},m))problems.push(shown.name+' shows '+m+' that the endpoint does not take');
   for(const r of ((shown.inputSchema.required??[]) as string[]))if(!(current.required??[]).includes(r)&&!(current.properties&&Object.hasOwn(current.properties,r)))problems.push(shown.name+' requires '+r);
   // A member the endpoint requires must be displayed as required, or a caller is told it is optional.
   for(const r of (current.required??[]))if(!((shown.inputSchema.required??[]) as string[]).includes(r))problems.push(shown.name+' hides required '+r);
  }
  expect(problems).toEqual([]);
 });
 test('release_tools_dates_let_the_natural_forms_through',()=>{
  // Every flat date member takes today, yesterday and YYYY-MM-DD as plain strings (the adapters resolve them).
  for(const name of ['academy_dailyrecord_get','academy_cism_get','academy_attendance_get']){
   const props=registeredSchema(name).properties as Record<string,{type?:string;anyOf?:unknown[]}>;
   for(const [key,node] of Object.entries(props))if(/date/i.test(key)&&key!=='dates')expect({name,key,ok:node.type==='string'||Array.isArray(node.anyOf)}).toEqual({name,key,ok:true});
  }
 });

 test('build:endpoints refuses an out directory other than modules/academy-workbench/.local/<name>/src',()=>{
  const scratch=mkdtempSync(resolve(tmpdir(),'release-tools-'));
  try{
   for(const out of [resolve(scratch,'src'),resolve(root,'../../.local/release-tools-refusal/bundle'),resolve(root,'../../.local/src')]){
    const run=Bun.spawnSync([process.execPath,resolve(root,'scripts/build-endpoints.ts'),out],{cwd:root,stdout:'pipe',stderr:'pipe'});
    expect(run.exitCode).toBe(2);
    expect(run.stderr.toString()).toContain('build_endpoints_out_dir_refused');
    expect(existsSync(out)).toBe(false);
   }
   expect(readdirSync(scratch)).toEqual([]);
  }finally{rmSync(scratch,{recursive:true,force:true});}
 });
});
