import {describe,expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {surfaceOrder,surfaceTools,saveTools,retiredToolNames,retiredEndpointNames,compositionEntries,consolidatedNames,compositionUpstreams} from '../src/consolidated-tools.ts';
import {surfaceText} from '../scripts/build-surface.ts';
import {lmsRequestRole} from './network-deny.ts';
import {registerEntitySurface} from '../src/entity-surface-tools.ts';
import {inferClinicKind} from '../src/clinic-write-tools.ts';
import {inferExamFamily} from '../src/exam-write-tools.ts';
import {runInSessionMode,sessionModeOfTool} from '../src/native-dailyrecord-backend.ts';

// specs/academy-mcp/tool-surface.md: release/surface.json is the 22 flat entity tools built from src/consolidated-tools.ts.
// Invented values only; no LMS, network or host path.
const root=resolve(import.meta.dir,'..');
const surface=JSON.parse(readFileSync(resolve(root,'release/surface.json'),'utf8')) as {schemaVersion:string;tools:{name:string;title?:string;description:string;inputSchema:any}[]};
const names=surface.tools.map(t=>t.name);

const TWENTY_FOUR=['academy_runtime_identity','academy_student_brief_get','academy_student_get','academy_textbook_results_get','academy_assessment_results_get','academy_paper_get','academy_item_info_get',
 'academy_textbook_catalog_get','academy_prestudy_get','academy_dailyrecord_get','academy_dailyrecord_review','academy_dailyrecord_save','academy_cism_get',
 'academy_cism_weekly_review','academy_cism_weekly_save','academy_attendance_get','academy_alimtalk_get','academy_book_report_get','academy_official_report_get',
 'academy_paper_print_pdf_get','academy_clinic_paper_review','academy_clinic_paper_save','academy_exam_paper_review','academy_exam_paper_save'];

describe('the surface of release/surface.json',()=>{
 test('tool_surface_r9_built_surface',()=>{
  expect(readFileSync(resolve(root,'release/surface.json'),'utf8')).toBe(surfaceText());
  expect(surface.schemaVersion).toBe('academy.mcp-surface/1');
 });
 test('tool_surface_r1_24_entity_tools_and_30kb_cap',()=>{
  expect(names).toEqual(TWENTY_FOUR);
  expect(surfaceOrder).toEqual(TWENTY_FOUR);
  expect(new Set(names).size).toBe(24);
  expect(Buffer.byteLength(JSON.stringify(surface.tools),'utf8')).toBeLessThanOrEqual(30000);
  for(const t of surface.tools)expect(t.name).toMatch(/^academy_[a-z0-9_]+$/);
 });
 test('tool_surface_r2_zero_selector_xor_or_forbids_traps',()=>{
  const selectors=['view','scope','kind','family','include','includeHeaders','source','reportId','includeReports'];
  for(const t of surface.tools){
   const props=Object.keys(t.inputSchema.properties??{});
   expect({tool:t.name,selectors:props.filter(p=>selectors.includes(p))}).toEqual({tool:t.name,selectors:[]});
   const text=JSON.stringify(t);
   for(const trap of ['member_not_for_selector','direct_keys_together_required','reports_pairing','forbids'])expect(text).not.toContain(trap);
  }
 });
 test('tool_surface_r2_flexible_student_key_or_name',()=>{
  const studentScoped=['academy_student_brief_get','academy_student_get','academy_textbook_results_get','academy_assessment_results_get','academy_paper_get','academy_prestudy_get',
   'academy_dailyrecord_get','academy_alimtalk_get','academy_book_report_get','academy_official_report_get','academy_paper_print_pdf_get','academy_clinic_paper_review'];
  for(const name of studentScoped){
   const t=surface.tools.find(x=>x.name===name)!;
   expect(Object.keys(t.inputSchema.properties)).toEqual(expect.arrayContaining(['studentKey','studentName']));
   expect(t.inputSchema.required??[]).not.toContain('studentKey');
   expect(t.inputSchema.required??[]).not.toContain('studentName');
  }
 });
 test('tool_surface_r2_modes_are_inferred',()=>{
  const clinic=surface.tools.find(t=>t.name==='academy_clinic_paper_review')!.inputSchema.properties;
  expect(clinic.sourceTestingNo).toBeDefined();expect(clinic.kind).toBeUndefined();
  expect(inferClinicKind({studentKey:'1',courseKey:'2',bookNo:'3',testingNos:['4']})).toMatchObject({kind:'book_incorrect'});
  expect(inferClinicKind({studentKey:'1',sourceTestingNo:'4',clinicMode:'multiply'})).toMatchObject({kind:'clinic',testingNo:'4'});
  const exam=surface.tools.find(t=>t.name==='academy_exam_paper_review')!.inputSchema;
  expect(exam.properties.family).toBeUndefined();expect(exam.required).not.toContain('family');
  expect(inferExamFamily({courseNo:5})).toMatchObject({family:'da'});
  expect(inferExamFamily({sourcePaperNo:'9'})).toMatchObject({family:'fa'});
  expect(inferExamFamily({items:[]})).toMatchObject({family:'fa'});
  const print=surface.tools.find(t=>t.name==='academy_paper_print_pdf_get')!.inputSchema;
  expect(print.properties.source).toBeUndefined();expect(print.required).toBeUndefined();
  const official=surface.tools.find(t=>t.name==='academy_official_report_get')!.inputSchema;
  expect(official.properties.reportType.enum).toEqual(['cism','diag','new_diag','formative','ganga','na_score','smart_book']);
  expect(official.properties.params).toBeUndefined();
  const book=surface.tools.find(t=>t.name==='academy_book_report_get')!.inputSchema;
  expect(Object.keys(book.properties).sort()).toEqual(['bookLabel','bookNo','courseKey','outputPath','renderPdf','studentKey','studentName']);
 });
 test('tool_surface_r3_retired_tools_and_endpoints_pruned',()=>{
  for(const retired of retiredToolNames)expect(names).not.toContain(retired);
  for(const name of ['academy_runtime_inspect','academy_student_resolve','academy_dailytest_history','academy_paper_inspect','academy_textbook_section_results_get',
   'academy_clinic_paper_status_get','academy_item_lookup','academy_textbook_toc_get','academy_lms_schedule_get','academy_student_history_get'])expect(retiredToolNames).toContain(name);
  expect([...retiredEndpointNames]).toEqual(['paper1','paper2','saved']);
  // No composition remains: nothing for the installers to add, and no composition upstream for the inventory to skip.
  expect(compositionEntries()).toEqual([]);expect(consolidatedNames.size).toBe(0);expect(compositionUpstreams.size).toBe(0);
  const install=readFileSync(resolve(root,'install/registry_surface_install.py'),'utf8');
  for(const retired of ['paper1','paper2','saved','academy_runtime_inspect'])expect(install).toContain(retired);
 });
 test('tool_surface_r3_retired_lists_of_the_bridge_and_both_installers_are_one_set_of_41',()=>{
  const fromPython=(file:string)=>{
   const text=readFileSync(resolve(root,'install',file),'utf8');
   const block=/^RETIRED_TOOLS = \{([\s\S]*?)\}$/m.exec(text)![1]!.replace(/#[^\n]*/g,'');
   return {tools:[...block.matchAll(/'([a-z0-9_]+)'/g)].map(m=>m[1]!).sort(),endpoints:[...(/^RETIRED_ENDPOINTS = \{([^}]*)\}/m.exec(text)![1]!).matchAll(/'([a-z0-9_]+)'/g)].map(m=>m[1]!).sort()};
  };
  const expected=[...retiredToolNames].sort();
  expect(expected).toHaveLength(41);expect(new Set(expected).size).toBe(41);
  for(const extra of ['academy_query','academy_item_label_scope','academy_source_status','academy_dailytest_history_with_headers'])expect(retiredToolNames).toContain(extra);
  for(const file of ['registry_surface_install.py','loop_install.py'])expect({file,...fromPython(file)}).toEqual({file,tools:expected,endpoints:[...retiredEndpointNames].sort()});
 });
 test('tool_surface_r13_no_write_route',()=>{
  expect(saveTools).toEqual(['academy_dailyrecord_save','academy_cism_weekly_save','academy_clinic_paper_save','academy_exam_paper_save']);
  // DR-R5: only a `*_save` call runs in write mode (fresh login, no cache, no retry).
  for(const name of surfaceOrder)expect({name,mode:sessionModeOfTool(name)}).toEqual({name,mode:/_save$/.test(name)?'write':'read'});
  expect(lmsRequestRole('/servlet/controller.cct.tutor.DayRecordServlet?p_process=udtPrg&prg_txt=x')).toBe('write');
  expect(lmsRequestRole('/servlet/controller.cct.tutor.DayRecordServlet','p_process=Main&std_ymd=20400116')).toBe('read');
 });
 test('tool_surface_r6_descriptions_are_short',()=>{
  for(const t of surface.tools){expect(t.description.length).toBeLessThanOrEqual(420);expect(t.description.length).toBeGreaterThan(20);}
 });
});

describe('the entity tools registered on the dailyrecord endpoint',()=>{
 const registered:{name:string;config:any;handler:(input:unknown)=>Promise<any>}[]=[];
 const fake={registerTool:(name:string,config:any,handler:any)=>{registered.push({name,config,handler});}} as never;
 registerEntitySurface(fake,{ports:null,daily:{} as never,official:{} as never,paperPrint:{} as never});
 test('tool_surface_r1_endpoint_serves_each_flat_read_by_its_own_name',()=>{
  const expected=['academy_student_brief_get','academy_student_get','academy_textbook_results_get','academy_assessment_results_get','academy_paper_get','academy_item_info_get',
   'academy_textbook_catalog_get','academy_prestudy_get','academy_dailyrecord_get','academy_cism_get','academy_attendance_get','academy_alimtalk_get','academy_dailyrecord_review',
   'academy_book_report_get','academy_official_report_get','academy_paper_print_pdf_get'];
  expect(registered.map(r=>r.name).sort()).toEqual([...expected].sort());
  for(const r of registered)expect(names).toContain(r.name);
 });
 test('tool_surface_r5_without_backend_answers_a_structured_failure',async()=>{
  for(const r of registered.filter(x=>!/_report_get$|_pdf_get$|dailyrecord_review/.test(x.name))){
   const answer=await r.handler({studentName:'Invented Student',labels:['101'],paperNo:'1'});
   expect(answer.structuredContent).toMatchObject({status:'unavailable',causeClass:'system_error',reasonCode:'lms_backend_not_configured',automaticRetryAllowed:false});
  }
 });
 test('tool_surface_r5_flat_pdf_tools_name_the_missing_member',async()=>{
  const official=registered.find(r=>r.name==='academy_official_report_get')!;
  const refused=await official.handler({reportType:'diag',studentName:'Invented Student'});
  expect(refused.structuredContent).toMatchObject({status:'refused',causeClass:'invalid_input'});
  expect(refused.structuredContent.reasonCode).toContain('testingNo');
  const print=registered.find(r=>r.name==='academy_paper_print_pdf_get')!;
  expect((await print.handler({})).structuredContent).toMatchObject({status:'refused',causeClass:'invalid_input'});
  // A benign extra member is never a forbids trap: cism ignores student and testing members.
  const calls:unknown[]=[];
  const registered2:typeof registered=[];
  registerEntitySurface({registerTool:(name:string,config:any,handler:any)=>{registered2.push({name,config,handler});}} as never,
   {ports:null,daily:{} as never,official:{get:async(i:unknown)=>{calls.push(i);return {status:'rendered'};}} as never,paperPrint:{} as never});
  await registered2.find(r=>r.name==='academy_official_report_get')!.handler({reportType:'cism',date:'2040-01-16',studentName:'Invented Student',testingNo:'9'});
  expect(calls).toEqual([{reportType:'cism',params:{scope:'week',date:'2040-01-16'}}]);
 });
 test('tool_surface_r14_session_mode_is_scoped_to_the_call',()=>{
  expect(runInSessionMode('write',()=>sessionModeOfTool('academy_dailyrecord_save'))).toBe('write');
  expect(sessionModeOfTool('academy_student_get')).toBe('read');
 });
});
