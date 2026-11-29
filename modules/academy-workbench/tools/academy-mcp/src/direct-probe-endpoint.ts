// The probe endpoint's main (specs/academy-mcp/direct-reads.md, Interface "Probe endpoint"): it reads its standard
// input, answers the operation `identity` with the sha256 of its own bundle and sends no request, or runs one probe
// of the call list and writes each report line and the run line to standard output as they are made. Its standard
// error and its exit carry codes only (R6).
import {createHash} from 'node:crypto';
import {readFileSync,realpathSync} from 'node:fs';
import type {SourceTransport} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {endpointOperation,ProbeTransport,runProbe,type ProbeLogin} from './direct-reads.ts';

const MAX_STDIN=1024*1024;
async function readStdin():Promise<string>{
 const chunks:Buffer[]=[];let size=0;
 for await(const chunk of process.stdin){
  const b=Buffer.from(chunk as Buffer);size+=b.length;
  if(size>MAX_STDIN)return '';
  chunks.push(b);
 }
 return Buffer.concat(chunks).toString('utf8');
}
const writeLine=(value:unknown)=>new Promise<void>(resolve=>process.stdout.write(JSON.stringify(value)+'\n',()=>resolve()));

export async function serveProbeEndpoint(options:{allowlist:unknown;baseUrl:string;underlying:SourceTransport;
 open(transport:SourceTransport):Promise<ProbeLogin>;classesWrite?:(path:string,name:string,method:string)=>boolean}):Promise<never>{
 let exit=0;
 try{
  const input=endpointOperation(await readStdin());
  if(input.operation==='identity'){
   await writeLine({operation:'identity',sha256:createHash('sha256').update(readFileSync(realpathSync(process.argv[1]!))).digest('hex')});
  }else{
   const transport=new ProbeTransport(options.baseUrl,options.underlying);
   const code=await runProbe({allowlist:options.allowlist,callList:input.callList,transport,open:options.open,emit:writeLine,classesWrite:options.classesWrite});
   if(code!=='ok')exit=1;
  }
 }catch{
  await new Promise<void>(resolve=>process.stderr.write('direct_probe_failed\n',()=>resolve()));
  exit=1;
 }
 process.exit(exit);
}
