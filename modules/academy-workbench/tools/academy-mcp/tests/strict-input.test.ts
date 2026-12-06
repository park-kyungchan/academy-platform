import {describe,expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {z} from 'zod';
import {BRIDGE_SET_MEMBERS,objectMembers,strictToolRegistration} from '../src/strict-input.ts';
import {clinicReviewPreparer,registerEntitySurface,type EntityPorts} from '../src/entity-surface-tools.ts';
import {registerClinicPaperTools} from '../src/clinic-write-tools.ts';
import {registerExamPaperTools} from '../src/exam-write-tools.ts';
import {registerCismWeeklyTools} from '../src/cism-weekly-tools.ts';
import {registerDailyRecordTools} from '../src/dailyrecord-tools.ts';

// U8 MJ-5 (specs/academy-mcp/tool-surface.md R2): a call that holds a member the tool does not have is refused `invalid_input` by name; the published schemas are
// closed (`additionalProperties:false`). Invented values only; no LMS, network or host path.
const root=resolve(import.meta.dir,'..');
const surface=JSON.parse(readFileSync(resolve(root,'release/surface.json'),'utf8')) as {tools:{name:string;inputSchema:any}[]};

type Registered={name:string;config:any;handler:(input:unknown)=>Promise<any>};
/** A server that registers every tool the way `src/dailyrecord-server.ts` does: through `strictToolRegistration`. */
function strictServer(){
  const registered:Registered[]=[];
  const server={registerTool:(name:string,config:any,handler:any)=>{const s=strictToolRegistration(config,handler);registered.push({name,config:s.config,handler:s.handler as never});}} as never;
  return {registered,server};
}
const KEY='77001',NAME='Invented Student',OTHER_NAME='Invented Second';
function ports():EntityPorts{
  const reader={async callDirectServlet(input:{name:string}){
    if(input.name==='getStudentList')return {result:'OK',student_list:[{user_key:Number(KEY),user_name:NAME},{user_key:77002,user_name:OTHER_NAME}]};
    throw Error('unexpected_direct_call_'+input.name);
  }};
  return {entity:{reader,principal:{teacherKey:'99001',collegeKey:'88001'},now:()=>new Date('2026-12-04T03:00:00Z')} as never,html:null as never};
}
function surfaceOf(options:{official?:unknown;paperPrint?:unknown}={}){
  const s=strictServer();
  registerEntitySurface(s.server,{ports:ports,daily:{} as never,official:(options.official??{}) as never,paperPrint:(options.paperPrint??{}) as never});
  return s.registered;
}

describe('the published schemas are closed',()=>{
  test('u8_mj5_every_tool_of_surface_json_sets_additionalProperties_false_and_lists_no_bridge_set_member',()=>{
    expect(surface.tools).toHaveLength(24);
    for(const t of surface.tools){
      expect({tool:t.name,additionalProperties:t.inputSchema.additionalProperties}).toEqual({tool:t.name,additionalProperties:false});
      for(const bridgeSet of BRIDGE_SET_MEMBERS)expect({tool:t.name,listed:Object.keys(t.inputSchema.properties??{}).includes(bridgeSet)}).toEqual({tool:t.name,listed:false});
    }
  });
  test('u8_mj5_every_member_of_a_published_schema_is_a_member_of_the_runtime_schema_of_the_same_tool',()=>{
    const all:Registered[]=[...surfaceOf()];
    const {registered,server}=strictServer();
    registerClinicPaperTools(server,{backend:null} as never);
    registerExamPaperTools(server,{backend:null} as never);
    registerCismWeeklyTools(server,null,'/nonexistent/cism-root');
    registerDailyRecordTools(server,{backend:null} as never);
    all.push(...registered);
    for(const t of surface.tools.filter(x=>x.name!=='academy_runtime_identity')){
      const runtime=all.find(r=>r.name===t.name);
      expect({tool:t.name,registered:runtime!==undefined}).toEqual({tool:t.name,registered:true});
      const members=objectMembers(runtime!.config.inputSchema)??Object.keys(runtime!.config.inputSchema.shape??{});
      const missing=Object.keys(t.inputSchema.properties??{}).filter(p=>!members.includes(p));
      expect({tool:t.name,publishedButNotAccepted:missing}).toEqual({tool:t.name,publishedButNotAccepted:[]});
    }
  });
});

describe('an unknown member is refused invalid_input by name',()=>{
  test('u8_mj5_student_get_with_student_and_assessment_results_with_name_are_refused_not_answered_as_all',async()=>{
    const tools=surfaceOf();
    const calls:string[]=[];
    for(const [tool,input,unknown] of [['academy_student_get',{student:NAME},'student'],['academy_assessment_results_get',{name:NAME},'name'],
      ['academy_student_get',{studentKey:KEY,includeUnit:true},'includeUnit'],['academy_paper_get',{paperNo:'1',paper:'2'},'paper']] as const){
      const answer=await tools.find(t=>t.name===tool)!.handler(input);
      calls.push(tool);
      expect(answer.structuredContent).toMatchObject({status:'refused',causeClass:'invalid_input',reasonCode:'unknown_input_member',unknownMembers:[unknown],automaticRetryAllowed:false,contract:'academy.read-failure/1'});
      expect(answer.structuredContent.nextAction).toContain(unknown);
      // The valid members are named, in the order of the schema.
      expect(answer.structuredContent.validMembers).toEqual(Object.keys(surface.tools.find(t=>t.name===tool)!.inputSchema.properties));
      expect(JSON.stringify(answer.structuredContent)).not.toContain(NAME);   // a value is never echoed
    }
    expect(calls).toHaveLength(4);
  });
  test('u8_mj5_every_registered_tool_refuses_an_unknown_member_before_its_handler_and_accepts_its_own_members',async()=>{
    const {registered,server}=strictServer();
    registerClinicPaperTools(server,{backend:null,review:async()=>({ok:'review'}),save:async()=>({ok:'save'})} as never);
    registerExamPaperTools(server,{backend:null,review:async()=>({ok:'review'}),save:async()=>({ok:'save'})} as never);
    registerDailyRecordTools(server,{backend:null,save:async()=>({ok:'save'})} as never);
    for(const r of [...surfaceOf(),...registered]){
      const answer=await r.handler({notAMemberOfAnyTool:1});
      expect({tool:r.name,reasonCode:answer.structuredContent?.reasonCode,unknown:answer.structuredContent?.unknownMembers}).toEqual({tool:r.name,reasonCode:'unknown_input_member',unknown:['notAMemberOfAnyTool']});
    }
    // A name that is not a plain identifier is never echoed.
    const bad=await surfaceOf().find(t=>t.name==='academy_student_get')!.handler({'Invented Student\u0000':1});
    expect(bad.structuredContent.unknownMembers).toEqual(['<invalid member name>']);
  });
  test('u8_mj5_the_bridge_set_preResolvedBindings_is_accepted_at_runtime_and_never_listed_as_a_valid_member',async()=>{
    const tools=surfaceOf();
    for(const name of ['academy_textbook_results_get','academy_book_report_get']){
      const tool=tools.find(t=>t.name===name)!;
      expect(Object.keys(tool.config.inputSchema.shape)).toContain('preResolvedBindings');
      expect(Object.keys(surface.tools.find(t=>t.name===name)!.inputSchema.properties)).not.toContain('preResolvedBindings');
      // Accepted: it is a member, so the call goes on to the handler (the first refusal is the student one, not unknown_input_member).
      const answer=await tool.handler({studentKey:KEY,bookLabel:'x',preResolvedBindings:[]});
      expect(answer.structuredContent?.reasonCode).not.toBe('unknown_input_member');
      // A real unknown member next to it names only the unknown one and lists the published members.
      const refused=await tool.handler({studentKey:KEY,preResolvedBindings:[],bogus:1});
      expect(refused.structuredContent).toMatchObject({reasonCode:'unknown_input_member',unknownMembers:['bogus']});
      expect(refused.structuredContent.validMembers).not.toContain('preResolvedBindings');
    }
  });
  test('h4_schema_wiring_on_assessment_paper_and_item_info',async()=>{
    const tools=surfaceOf();
    const assessment=tools.find(t=>t.name==='academy_assessment_results_get')!;
    expect((await assessment.handler({testingNo:'101',paperNo:'202'})).structuredContent?.reasonCode).not.toBe('unknown_input_member');
    const paper=tools.find(t=>t.name==='academy_paper_get')!;
    expect((await paper.handler({paperNo:'202',studentKey:KEY,studentName:NAME})).structuredContent?.reasonCode).not.toBe('unknown_input_member');
    const item=tools.find(t=>t.name==='academy_item_info_get')!;
    for(const dead of ['studentKey','studentName','bookLabel']){
      const r=await item.handler({labels:['1'],[dead]:'x'});
      expect(r.structuredContent).toMatchObject({reasonCode:'unknown_input_member',unknownMembers:[dead],validMembers:['labels']});
    }
  });
  test('u8_mj5_objectMembers_reads_zod_objects_and_plain_shapes_only',()=>{
    expect(objectMembers(z.object({a:z.string()}).strict())).toEqual(['a']);
    expect(objectMembers({a:z.string(),b:z.number()})).toEqual(['a','b']);
    expect(objectMembers(z.string())).toBeNull();
    const passthrough=strictToolRegistration({inputSchema:z.string()},()=>'x');
    expect(passthrough.handler({})).toBe('x');
  });
});

describe('a precedence between members is a refusal, not a silent choice',()=>{
  test('u8_mj5_official_report_with_a_studentKey_and_a_conflicting_studentName_is_refused',async()=>{
    const calls:unknown[]=[];
    const tools=surfaceOf({official:{get:async(i:unknown)=>{calls.push(i);return {status:'rendered'};}}});
    const official=tools.find(t=>t.name==='academy_official_report_get')!;
    const conflict=await official.handler({reportType:'diag',studentKey:KEY,studentName:OTHER_NAME,testingNo:'9'});
    expect(conflict.structuredContent).toMatchObject({status:'refused',causeClass:'invalid_input',reasonCode:'student_key_name_conflict'});
    expect(calls).toEqual([]);
    // The pair that matches, and the name alone, still render.
    await official.handler({reportType:'diag',studentKey:KEY,studentName:NAME,testingNo:'9'});
    await official.handler({reportType:'diag',studentName:NAME,testingNo:'9'});
    expect(calls).toEqual([{reportType:'diag',displayName:NAME,studentKey:KEY,params:{testingNo:'9',classNo:'0'}},{reportType:'diag',displayName:NAME,params:{testingNo:'9',classNo:'0'}}]);
  });
  test('u8_mj5_paper_print_with_paperNo_and_testingNo_is_refused_naming_both',async()=>{
    const calls:unknown[]=[];
    const tools=surfaceOf({paperPrint:{get:async(i:unknown)=>{calls.push(i);return {status:'rendered'};}}});
    const print=tools.find(t=>t.name==='academy_paper_print_pdf_get')!;
    const refused=await print.handler({paperNo:'12',testingNo:'34',studentKey:KEY});
    expect(refused.structuredContent).toMatchObject({status:'refused',causeClass:'invalid_input',reasonCode:'paper_no_testing_no_conflict',checked:['paperNo','testingNo']});
    expect(calls).toEqual([]);
    await print.handler({paperNo:'12'});await print.handler({testingNo:'34',studentKey:KEY});
    expect(calls).toEqual([{source:'paper',paperNo:'12'},{source:'result',testingNo:'34',studentKey:KEY}]);
  });
  test('u8_mj5_clinic_review_with_a_studentKey_and_a_conflicting_studentName_is_refused_and_a_matching_pair_passes',async()=>{
    const prepare=clinicReviewPreparer(ports);
    await expect(prepare({studentKey:KEY,studentName:OTHER_NAME,sourceTestingNo:'4'})).rejects.toMatchObject({failure:{reasonCode:'student_key_name_conflict',causeClass:'invalid_input'}});
    expect(await prepare({studentKey:KEY,studentName:NAME,sourceTestingNo:'4'})).toEqual({studentKey:KEY,sourceTestingNo:'4'});
    expect(await prepare({studentName:NAME,sourceTestingNo:'4'})).toEqual({studentKey:KEY,sourceTestingNo:'4'});
    // Through the tool: the refusal is the structured failure of the tool answer, not a protocol error.
    const {registered,server}=strictServer();
    registerClinicPaperTools(server,{backend:null,review:async(i:unknown)=>({reviewed:i})} as never,prepare);
    const answer=await registered.find(r=>r.name==='academy_clinic_paper_review')!.handler({studentKey:KEY,studentName:OTHER_NAME,sourceTestingNo:'4'});
    expect(answer.structuredContent).toMatchObject({status:'refused',causeClass:'invalid_input',reasonCode:'student_key_name_conflict',contract:'academy.read-failure/1'});
  });
});
