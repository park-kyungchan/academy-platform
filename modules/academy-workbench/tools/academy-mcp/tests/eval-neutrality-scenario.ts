import {readFileSync} from 'node:fs';
import {connectBridge,makeInstall,neutralityPreload,neutralityReads} from './eval-fixtures.ts';

// The neutrality fixture of specs/academy-mcp/eval-replay.md (R6, R7): an install whose endpoint processes load
// tests/eval-neutrality-preload.ts in their launch arguments, the given bridge loading it too, and the reads of
// neutralityReads sent one at a time. It answers the request transcript the fixture endpoints recorded and each answer.
export async function neutralityRun(base:string,bridge:string,env:Record<string,string>={}){
 const install=await makeInstall(base,{bridge,preloads:[neutralityPreload]});
 const session=await connectBridge(install,env,bridge);
 const answers:{tool:string;arguments:Record<string,unknown>;answer:unknown}[]=[];
 try{for(const read of neutralityReads)answers.push({...read,answer:await session.client.callTool({name:read.tool,arguments:read.arguments})});}
 finally{await session.close();}
 return {requests:readFileSync(install.events,'utf8'),answers};
}
