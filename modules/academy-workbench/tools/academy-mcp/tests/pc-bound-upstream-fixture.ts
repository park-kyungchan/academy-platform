import './network-deny.ts';
import {appendFileSync} from 'node:fs';
import {McpServer} from '@modelcontextprotocol/server';
import {StdioServerTransport} from '@modelcontextprotocol/server/stdio';
import {z} from 'zod';
// A fictional endpoint started as `flock <lock> bun <this file> <events> <pcDelayMs> <otherDelayMs>`:
// the three PC executor tools answer after <pcDelayMs> and one other tool after <otherDelayMs>,
// both longer than the short bound the test launches the bridge with. Nothing reaches a PC or the LMS.
const events=process.argv[2]!,pcDelayMs=Number(process.argv[3]),otherDelayMs=Number(process.argv[4]);
appendFileSync(events,'start '+process.pid+'\n');
const server=new McpServer({name:'fictional-pc-bound-upstream',version:'1.0.0'});
const input=z.object({label:z.string().regex(/^[0-9]{1,8}$/)}).strict();
for(const name of ['academy_official_report_pdf_get','academy_paper_print_pdf_get','academy_clinic_paper_save','academy_item_answer_lookup']){
  const delayMs=name==='academy_item_answer_lookup'?otherDelayMs:pcDelayMs;
  server.registerTool(name,{inputSchema:input},async({label})=>{
    appendFileSync(events,name+' started\n');
    await new Promise(resolve=>setTimeout(resolve,delayMs));
    appendFileSync(events,name+' ended\n');
    const data={status:'observed',tool:name,label};
    return {content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data};
  });
}
await server.connect(new StdioServerTransport());
