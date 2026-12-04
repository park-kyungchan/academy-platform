import './network-deny.ts';
import {appendFileSync,existsSync,readFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {McpServer} from '@modelcontextprotocol/server';
import {StdioServerTransport} from '@modelcontextprotocol/server/stdio';
import {z} from 'zod';
// A synthetic endpoint for the bridge tests that need a STRICT input schema or an injected fault, which the permissive
// 21-tool endpoint (tests/tool-surface-fixture.ts) does not give. Usage: bun neutral-upstream-fixture.ts <events file>.
// Faults are switched by files next to the events file (`inject-*`). Every value is invented.
const events=process.argv[2]!;
appendFileSync(events,'start\n');
const base=dirname(events);
const answer=(data:Record<string,unknown>)=>({content:[{type:'text' as const,text:JSON.stringify(data)}],structuredContent:data});
const server=new McpServer({name:'fictional-neutral-upstream',version:'1.0.0'});
// A flat read with a required studentName (a strict schema: the bridge refuses a malformed call before any endpoint starts).
server.registerTool('academy_dailyrecord_get',{inputSchema:z.object({studentName:z.string(),lessonDate:z.string().optional(),purpose:z.string().optional(),currentRequestRef:z.string().optional()}).strict()},input=>{
  appendFileSync(events,'get\n');
  return answer({status:'observed',sourceAvailability:'observed',academyWrites:0,parentSends:0,studentName:input.studentName,lessonDate:input.lessonDate??null});
});
// The save: one dispatch per call. It records the arguments it received and either answers held or fails after the request arrived.
server.registerTool('academy_dailyrecord_save',{inputSchema:z.looseObject({attribution:z.unknown().optional()})},input=>{
  appendFileSync(events,'synthetic-save:'+JSON.stringify({reviewDigest:input.reviewDigest??null})+'\n');
  if(existsSync(resolve(base,'inject-uncertain-save')))throw Error('synthetic_backend_uncertain');
  return answer({status:'held',reasonCode:'reviewed_patch_required',academyWrites:0,parentSends:0});
});
server.registerTool('academy_item_info_get',{inputSchema:z.object({labels:z.array(z.string()).min(1)}).strict()},input=>{
  appendFileSync(events,'answer\n');
  return answer({status:'observed',answers:input.labels.map(lectureKey=>({identity:{lectureKey},answerLiteral:'invented answer'}))});
});
// Names of retired tools that an older registry may still list: the bridge drops them, so they are never listed or called.
for(const name of ['academy_student_resolve','academy_dailyrecord_intake','academy_item_answer_lookup','academy_dailytest_history'])
  server.registerTool(name,{inputSchema:z.looseObject({})},()=>{appendFileSync(events,'retired-called:'+name+'\n');return answer({status:'observed'});});
server.registerTool('academy_cism_weekly_save',{inputSchema:z.object({attribution:z.unknown().optional()}).strict()},input=>{
  appendFileSync(events,'cism-attribution:'+JSON.stringify(input.attribution)+'\n');
  if(existsSync(resolve(base,'inject-cism-transport-error')))throw Error('synthetic-cism-transport-error');
  return answer({status:'persisted',academyWrites:2,parentSends:0});
});
server.registerTool('academy_fixture_status',{inputSchema:z.object({}).strict()},input=>{
  if(existsSync(resolve(base,'inject-source-status-error')))throw Error(readFileSync(resolve(base,'inject-source-status-error'),'utf8'));
  appendFileSync(events,'source_status:'+JSON.stringify(input)+'\n');
  return answer({sourceMode:'saved_context',synthetic:true,receivedArguments:input});
});
await server.connect(new StdioServerTransport());
