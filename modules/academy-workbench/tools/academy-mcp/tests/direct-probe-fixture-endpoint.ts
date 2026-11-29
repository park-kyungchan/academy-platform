// A probe endpoint of tests/direct-reads.test.ts: src/direct-probe-endpoint.ts with the real AcademyHttpClient and its
// login exchange, on the probe's transport, against the synthetic LMS of the test (its URL in --fixture). The fixture
// stands in for the owner launch of src/direct-probe-server.ts only: the allowlist is the file of --allowlist and the
// credential an invented canary. It refuses to run when the caller passed a credential in its environment or argv (R12).
import {readFileSync} from 'node:fs';
import {AcademyHttpClient} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import {serveProbeEndpoint} from '../src/direct-probe-endpoint.ts';
import {PROBE_BASE_URL} from '../src/direct-reads.ts';
import {CANARY,FIXTURE_PRINCIPAL} from './direct-reads-fixture.ts';

const arg=(name:string)=>{const at=process.argv.indexOf(name);return at>0?process.argv[at+1]:undefined;};
if(process.env.DC_ACADEMY_HTTP_PASSWORD!==undefined||Object.values(process.env).some(v=>v?.includes(CANARY.password))||process.argv.some(a=>a.includes(CANARY.password))){
 process.stderr.write('credential_passed\n');process.exit(3);
}
const fixture=arg('--fixture')!;
await serveProbeEndpoint({allowlist:JSON.parse(readFileSync(arg('--allowlist')!,'utf8')),baseUrl:PROBE_BASE_URL,
 underlying:(url,init)=>fetch(fixture+url.slice(PROBE_BASE_URL.length),init),
 open:async transport=>{
  const client=new AcademyHttpClient(FIXTURE_PRINCIPAL,transport);
  return {login:()=>client.authenticate({username:CANARY.user,password:CANARY.password}),teacherKey:()=>FIXTURE_PRINCIPAL.teacherKey,close:()=>client.close()};
 }});
