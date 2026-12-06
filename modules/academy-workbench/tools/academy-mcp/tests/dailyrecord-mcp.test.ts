import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import {surfaceDocument,retiredToolNames} from '../src/consolidated-tools.ts';
import {context} from './dailyrecord-fixture.ts';

async function connect(entry:string){
  const client=new Client({name:'synthetic-dailyrecord-verifier',version:'0.1.0'});
  const transport=new StdioClientTransport({command:process.execPath,args:['--preload',resolve(import.meta.dir,'network-deny.ts'),resolve(import.meta.dir,'../src',entry)],env:{PATH:process.env.PATH??'/usr/bin:/bin'},stderr:'pipe'});
  await client.connect(transport);return {client,transport};
}
test('label MCP keeps the three label tools and the DailyRecord save tool, and refuses the save without a backend',async()=>{
  const {client,transport}=await connect('label-server.ts');
  try{
    const tools=(await client.listTools()).tools;
    // Review, intake and the other DailyRecord tools are no longer registered on this entry point (U4): only the save stays.
    expect(tools.map(t=>t.name).sort()).toEqual(['academy_endpoint_identity','academy_dailyrecord_save','academy_find_item_labels','academy_item_label_scope','academy_review_type_questions'].sort());
    const saveTool=tools.find(t=>t.name==='academy_dailyrecord_save')!;expect(saveTool.annotations?.readOnlyHint).toBe(false);expect(saveTool.annotations?.destructiveHint).toBe(true);
    const saveRefused=await client.callTool({name:'academy_dailyrecord_save',arguments:{context:context(),observationHandle:'dailyrecord-observation:synthetic',reviewDigest:'9'.repeat(64),proposals:[{field:'progress',value:'- 지정 문제 12문항 풀이 진행.',factRefs:['user-fact:progress'],decision:{kind:'replace',requestRef:context().currentRequestRef}}]}});
    expect(saveRefused.structuredContent).toMatchObject({status:'unavailable',reasonCode:'dailyrecord_save_backend_not_configured',academyWrites:0});
  }finally{await client.close();await transport.close();}
},20000);
test('dedicated entrypoint discovers exactly the flat surface tools (no retired tool) with network denied',async()=>{
  const {client,transport}=await connect('dailyrecord-server.ts');
  try{
    const tools=(await client.listTools()).tools;
    const names=tools.map(t=>t.name).sort();
    expect(names).toEqual([...surfaceDocument().tools.map(t=>t.name).filter(n=>n!=='academy_runtime_identity'),'academy_endpoint_identity'].sort());
    expect(names).toHaveLength(23);
    for(const retired of retiredToolNames)expect(names).not.toContain(retired);
    for(const hidden of ['academy_dailyrecord_intake','academy_dailyrecord_reconcile','academy_dailyrecord_execution_status','academy_student_metadata_get','academy_prestudy_report_get','academy_cism_weekly_get','academy_textbook_catalog','academy_textbook_pdf'])expect(names).not.toContain(hidden);
    const reportTool=tools.find(t=>t.name==='academy_prestudy_get')!;
    expect(reportTool.inputSchema.properties).toHaveProperty('prestudyKey');
    expect(reportTool.inputSchema.required??[]).toEqual([]);
    expect(reportTool.annotations?.readOnlyHint).toBe(true);
    const report=await client.callTool({name:'academy_prestudy_get',arguments:{studentName:'Invented Student',prestudyKey:'12345'}});
    expect(report.isError).not.toBe(true);
    expect(report.structuredContent).toMatchObject({status:'unavailable',reasonCode:'lms_backend_not_configured'});
    expect(JSON.parse((report.content as {type:string;text:string}[])[0].text)).toEqual(report.structuredContent);
    const catalog=await client.callTool({name:'academy_textbook_catalog_get',arguments:{query:'invented'}});
    expect(catalog.structuredContent).toMatchObject({status:'unavailable'});
    const review=tools.find(t=>t.name==='academy_dailyrecord_review')!;
    expect(review.annotations?.readOnlyHint).toBe(true);expect(review.annotations?.destructiveHint).toBe(false);
    const saveTool=tools.find(t=>t.name==='academy_dailyrecord_save')!;expect(saveTool.annotations?.readOnlyHint).toBe(false);expect(saveTool.annotations?.destructiveHint).toBe(true);
    // The four LMS write tools and the three PDF tools (they save a file under the owner root, no LMS write) are the only non-read-only tools.
    const writers=tools.filter(t=>t.annotations?.readOnlyHint!==true).map(t=>t.name).sort();
    expect(writers).toEqual(['academy_book_report_pdf_get','academy_clinic_paper_save','academy_cism_weekly_save','academy_dailyrecord_save','academy_exam_paper_save','academy_official_report_pdf_get','academy_paper_print_pdf_get'].sort());
    const refused=await client.callTool({name:'academy_dailyrecord_review',arguments:{proposals:'nope'}});
    expect(refused.structuredContent).toMatchObject({status:'blocked',code:'tool_input_invalid',academyWrites:0});
    const held=await client.callTool({name:'academy_dailyrecord_review',arguments:{context:context(),proposals:[{field:'progress',value:'지정 문제 12문항 풀이 진행.',factRefs:['user-fact:progress'],decision:{kind:'replace',requestRef:context().currentRequestRef}}]}});
    expect(held.isError).not.toBe(true);expect(held.structuredContent).toMatchObject({status:'held',observationHandle:null,patch:[],execution:'not_supported'});
  }
  finally{await client.close();await transport.close();}
},20000);

test('MCP returns an actionable review hold for ordinal questionCounts without an upstream error',async()=>{
  const {client,transport}=await connect('dailyrecord-server.ts');
  try{
    const c=context();c.facts[0].questionCounts=[{count:10,rendering:'유형 10'}];
    const reviewed=await client.callTool({name:'academy_dailyrecord_review',arguments:{context:c,proposals:[{field:'progress',value:'- 유형 10까지 풀이 진행.',factRefs:[c.facts[0].ref],decision:{kind:'set',requestRef:c.currentRequestRef}}]}});
    expect(reviewed.isError).not.toBe(true);
    expect((reviewed.structuredContent as any).rows[0].warnings.map((w:any)=>w.code)).toContain('count_rendering_must_preserve_count');
    const tools=(await client.listTools()).tools;
    expect(tools.find(t=>t.name==='academy_dailyrecord_save')?.description).toContain('request_instruction_conflict');
    // Review is the flat tool; its description names the write order, and intake is not a tool any more.
    expect(tools.find(t=>t.name==='academy_dailyrecord_review')?.description).toContain('reviewDigest');
    expect(tools.find(t=>t.name==='academy_dailyrecord_intake')).toBeUndefined();
  }finally{await client.close();await transport.close();}
},20000);
