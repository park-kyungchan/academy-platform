import {appendFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {Server} from '@modelcontextprotocol/server';
import {StdioServerTransport} from '@modelcontextprotocol/server/stdio';

// A stand-in bridge for tests/eval-record.test.ts, imported by the launcher.mjs of a test install: it answers each
// tools/call after 150 ms with an empty object and logs `arrive <tool> <arguments>` and `answer <tool>` to
// EVAL_FAKE_LOG, so a test sees whether the driver sent a call before the previous answer. With EVAL_FAKE_DAY_FILE
// it writes that day file with `status: ACTIVE` after its first answer (the lesson window opens mid-run).
const log=process.env.EVAL_FAKE_LOG!,dayFile=process.env.EVAL_FAKE_DAY_FILE;
let answered=0;
const server=new Server({name:'fictional-fake-bridge',version:'1.0.0'},{capabilities:{tools:{}}});
server.setRequestHandler('tools/list',async()=>({tools:[]}));
server.setRequestHandler('tools/call',async req=>{
 appendFileSync(log,`arrive ${req.params.name} ${JSON.stringify(req.params.arguments??{})}\n`);
 await new Promise(done=>setTimeout(done,150));
 appendFileSync(log,`answer ${req.params.name}\n`);
 if(++answered===1&&dayFile){mkdirSync(dirname(dayFile),{recursive:true});writeFileSync(dayFile,'---\nstatus: ACTIVE\n---\n');}
 const data={status:'observed'};
 return {content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data};
});
await server.connect(new StdioServerTransport());
