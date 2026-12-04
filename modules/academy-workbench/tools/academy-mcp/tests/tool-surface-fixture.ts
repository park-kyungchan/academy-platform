import './network-deny.ts';
import {appendFileSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {McpServer} from '@modelcontextprotocol/server';
import {StdioServerTransport} from '@modelcontextprotocol/server/stdio';
import {z} from 'zod';

// A recorded synthetic endpoint for the bridge tests: it registers every endpoint tool of the 22-tool surface
// (the bridge's own academy_runtime_identity excluded) under its own name, and answers each call with invented values.
// Each call is recorded as one line `<endpoint> <tool> <arguments JSON>`.
// Usage: bun tool-surface-fixture.ts <endpoint> <events file>
const [endpoint,events]=process.argv.slice(2) as [string,string];
const server=new McpServer({name:'fictional-'+endpoint,version:'1.0.0'});
const surface=JSON.parse(readFileSync(resolve(import.meta.dir,'../release/surface.json'),'utf8')) as {tools:{name:string}[]};
const names=endpoint==='dailyrecord'?surface.tools.map(t=>t.name).filter(n=>n!=='academy_runtime_identity'):[];
const answers:Record<string,(input:any)=>Record<string,unknown>>={
 academy_prestudy_get:input=>({student:{studentKey:'77001',displayName:input.studentName??'Invented Student'},
  waiting:[{unitLabel:'Invented unit 1',prestudyKey:'5001'}],completed:[{unitLabel:'Invented unit 2',prestudyKey:'5002'}],summary:[]}),
 academy_attendance_get:()=>({rows:[],groups:[],observedAt:'2040-01-16T09:00:00.000Z',coverage:{complete:true,basis:'invented_fixture_page'}}),
};
for(const name of names){
 server.registerTool(name,{inputSchema:z.looseObject({}) as unknown as z.ZodObject},(input:any)=>{
  // The bridge's observed caller attribution varies per call; it is not part of the request.
  const {attribution:_attribution,...request}=input;
  appendFileSync(events,`${endpoint} ${name} ${JSON.stringify(request)}\n`);
  const data={tool:name,endpoint,received:request,status:'observed',...answers[name]?.(request)};
  return {content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data};
 });
}
await server.connect(new StdioServerTransport());
