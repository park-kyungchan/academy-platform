import './network-deny.ts';
import {McpServer} from '@modelcontextprotocol/server';
import {StdioServerTransport} from '@modelcontextprotocol/server/stdio';
import {z} from 'zod';
// A fictional dailyrecord endpoint that answers `academy_book_report_pdf_get` with the arguments it received, so a test can read
// what the bridge forwarded (PC-R2). Nothing reaches the LMS, a PC or the memory store.
const server=new McpServer({name:'fictional-memory-bindings-upstream',version:'1.0.0'});
const binding=z.object({courseKey:z.string(),bookNo:z.string(),bookLabel:z.string()}).strict();
const input=z.object({studentName:z.string().optional(),studentKey:z.string().optional(),bookLabel:z.string().optional(),courseKey:z.string().optional(),
  bookNo:z.string().optional(),preResolvedBindings:z.array(binding).optional()}).strict();
server.registerTool('academy_book_report_pdf_get',{inputSchema:input},async args=>{
  const data={status:'observed',received:args};
  return {content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data};
});
await server.connect(new StdioServerTransport());
