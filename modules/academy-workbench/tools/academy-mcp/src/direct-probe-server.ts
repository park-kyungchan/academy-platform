// The endpoint `direct_probe` (specs/academy-mcp/direct-reads.md R8, R16, Interface "Probe endpoint"): started by the
// release's pinned `endpoints.json` under the account lock prefix and the native endpoint script, with the argv of
// the active dailyrecord spec. Of that argv it uses only `--dailyrecord-native <config> <sha256>`, the owner launch of
// the tools: the client and its login are the endpoint code's own (src/native-dailyrecord-backend.ts), on the probe's
// transport. Not an MCP endpoint: it lists no tool and is not in surface.json (R11).
import allowlist from '../release/direct-reads-allowlist.json';
import {createHash} from 'node:crypto';
import {readFileSync,realpathSync} from 'node:fs';
import {nativeDailyRecordConfiguration} from './native-dailyrecord-backend.ts';
import {DirectProbeRefusal,PROBE_BASE_URL,ownerProbeLogin,endpointOperation,ProbeTransport,runProbe} from './direct-reads.ts';
import {runtimeIdentityConfiguration} from './runtime-identity.ts';

/** The owner launch arguments of the dailyrecord argv: `--dailyrecord-native <config> <sha256>`, exactly once. */
export function nativeLaunchArgs(argv:readonly string[]):string[]{
 const at=argv.indexOf('--dailyrecord-native');
 if(at<0||argv.indexOf('--dailyrecord-native',at+1)>=0||at+2>=argv.length)throw new DirectProbeRefusal('direct_probe_not_configured');
 return argv.slice(at,at+3);
}

async function readStdin(){
 const chunks:Buffer[]=[];let size=0;
 for await(const chunk of process.stdin){
  const bytes=Buffer.from(chunk);size+=bytes.length;
  if(size>1024*1024)return '';
  chunks.push(bytes);
 }
 return Buffer.concat(chunks).toString('utf8');
}
const writeLine=(value:unknown)=>new Promise<void>(resolve=>process.stdout.write(JSON.stringify(value)+'\n',()=>resolve()));

let exit=0;
try{
 const {identity,remainingArgs}=await runtimeIdentityConfiguration(process.argv.slice(2));
 if(identity&&identity.manifest.endpoint!=='direct_probe')throw Error('release_endpoint_identity_mismatch');
 const input=endpointOperation(await readStdin());
 if(input.operation==='identity'){
  const sha256=createHash('sha256').update(readFileSync(realpathSync(process.argv[1]!))).digest('hex');
  await writeLine({operation:'identity',sha256,...(identity?{endpointIdentity:identity.summary}:{})});
 }else{
  const transport=new ProbeTransport(PROBE_BASE_URL,(url,init)=>fetch(url,init));
  const code=await runProbe({allowlist,callList:input.callList,transport,emit:writeLine,open:async sourceTransport=>{
   const native=await nativeDailyRecordConfiguration(nativeLaunchArgs(remainingArgs),null,null,null,null,{transport:sourceTransport,noSessionCache:true});
   if(!native)throw new DirectProbeRefusal('direct_probe_not_configured');
   return ownerProbeLogin(native);
  }});
  if(code!=='ok')exit=1;
 }
}catch{
 await new Promise<void>(resolve=>process.stderr.write('direct_probe_failed\n',()=>resolve()));
 exit=1;
}
process.exit(exit);
