// The endpoint `direct_probe` (specs/academy-mcp/direct-reads.md R8, R16, Interface "Probe endpoint"): started by the
// release's pinned `endpoints.json` under the account lock prefix and the native endpoint script, with the argv of
// the active dailyrecord spec. Of that argv it uses only `--dailyrecord-native <config> <sha256>`, the owner launch of
// the tools: the client and its login are the endpoint code's own (src/native-dailyrecord-backend.ts), on the probe's
// transport. Not an MCP endpoint: it lists no tool and is not in surface.json (R11).
import allowlist from '../release/direct-reads-allowlist.json';
import {nativeDailyRecordConfiguration} from './native-dailyrecord-backend.ts';
import {DirectProbeRefusal,PROBE_BASE_URL,ownerProbeLogin} from './direct-reads.ts';
import {serveProbeEndpoint} from './direct-probe-endpoint.ts';

/** The owner launch arguments of the dailyrecord argv: `--dailyrecord-native <config> <sha256>`, exactly once. */
export function nativeLaunchArgs(argv:readonly string[]):string[]{
 const at=argv.indexOf('--dailyrecord-native');
 if(at<0||argv.indexOf('--dailyrecord-native',at+1)>=0||at+2>=argv.length)throw new DirectProbeRefusal('direct_probe_not_configured');
 return argv.slice(at,at+3);
}

await serveProbeEndpoint({allowlist,baseUrl:PROBE_BASE_URL,underlying:(url,init)=>fetch(url,init),open:async transport=>{
 const native=await nativeDailyRecordConfiguration(nativeLaunchArgs(process.argv.slice(2)),null,null,null,null,{transport,noSessionCache:true});
 if(!native)throw new DirectProbeRefusal('direct_probe_not_configured');
 // The college key is the one AcademyHttpClient.authenticate returns after its g_clg_no check, passed back by
 // authenticateOwner() (specs/academy-mcp/direct-reads.md, Interface "Allowlist", "Teacher keys").
 return ownerProbeLogin(native);
}});
