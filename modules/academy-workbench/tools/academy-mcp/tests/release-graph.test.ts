import {expect,test} from 'bun:test';
import {writeFile,readFile,rename,readdir,chmod} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {dlopen,FFIType,ptr} from 'bun:ffi';
import {createPackagedFixture as fixture} from './release-graph-fixture.ts';
import {prepareRuntimeRelease} from '../src/prepare-runtime-release.ts';
const hash=(b:string|Buffer)=>createHash('sha256').update(b).digest('hex');
const request={studentName:'Fictional Two',lessonDate:'2026-10-21',purpose:'Fictional metadata',currentRequestRef:'release-graph-request'};
test('exact packaged owner/bridge graph identifies itself, revalidates per call, keeps typed faults and detects drift before reads',async()=>{
 const f=await fixture();
 try{
  const identity=await f.client.callTool({name:'academy_runtime_identity',arguments:{}});expect(identity.structuredContent).toMatchObject({schemaVersion:'academy.mcp-release/2',bridgeSha256:f.bridge.sha256,loadedBridgeSha256:f.bridge.sha256,graphQualification:'artifact_pinned',endpointIdentities:[{manifestSha256:f.manifest.sha256}]});
  // Without a pinned surface the callable set is the bridge's own tool plus the registry: the identity names them and counts them.
  const registered=(JSON.parse(await readFile(f.release.registry.path,'utf8')) as {tool:{name:string}}[]).map(r=>r.tool.name);
  expect(registered).toHaveLength(23);
  expect(identity.structuredContent).toMatchObject({tools:['academy_runtime_identity',...registered],toolCount:24});
  for(let i=0;i<2;i++)expect((await f.client.callTool({name:'academy_student_get',arguments:request})).structuredContent).toMatchObject({status:'observed',scope:{studentId:'77002',lessonDate:request.lessonDate}});
  let events=(await readFile(f.events,'utf8')).trim().split('\n').map(l=>JSON.parse(l));expect(events.filter(e=>e.op==='metadata')).toHaveLength(2);expect(new Set(events.filter(e=>e.op==='metadata').map(e=>e.pid)).size).toBe(2);
  const unknown=await f.client.callTool({name:'unknown_tool',arguments:{}});expect(unknown.structuredContent).toMatchObject({code:'unknown_tool',failure:{category:'endpoint_absence'}});
  for(const [variant,category] of [['expired','authentication'],['drift','contract_drift'],['truncated','malformed_response']]){
   const original=JSON.parse(await readFile(f.release.endpoints.path,'utf8'));original.dailyrecord.args.push(variant);
   const rawManifest=JSON.parse(await readFile(f.manifest.path,'utf8'));rawManifest.launchArgumentsSha256=hash(JSON.stringify([...f.ownerArgs,variant]));
   const variantManifest=await f.pin('manifest-'+variant+'.json',rawManifest);original.dailyrecord.args[3]=variantManifest.path;original.dailyrecord.args[4]=variantManifest.sha256;
   const endpoints=await f.pin('endpoints-'+variant+'.json',original),next=await f.pin('pointer-'+variant+'.json',{...f.release,generation:variant,endpoints,endpointIdentities:{dailyrecord:variantManifest}});await rename(next.path,resolve(f.base,'release.json'));
   const result=await f.client.callTool({name:'academy_student_get',arguments:request});expect(result.structuredContent).toMatchObject({status:'unavailable',failure:{category}});expect(JSON.stringify(result)).not.toContain('CANARY');
  }
  const original=JSON.parse(await readFile(f.release.endpoints.path,'utf8'));original.dailyrecord.args=original.dailyrecord.args.filter((_:string,i:number)=>![2,3,4].includes(i));
  const wrong=await f.pin('endpoints-no-identity.json',original),pointer=await f.pin('pointer-no-identity.json',{...f.release,endpoints:wrong});await rename(pointer.path,resolve(f.base,'release.json'));
  expect((await f.client.callTool({name:'academy_student_get',arguments:request})).structuredContent).toMatchObject({code:'release_endpoint_identity_mismatch'});
  const before=await readFile(f.events,'utf8');
  const broken=await f.pin('manifest-mismatch.json',{schemaVersion:'academy.endpoint-identity/1',endpoint:'dailyrecord',semanticContractVersion:'academy-read/metadata-v1',launchArgumentsSha256:hash(JSON.stringify(f.ownerArgs)),artifacts:[{...f.owner,sha256:'0'.repeat(64),role:'entry'}]});
  const badPointer=await f.pin('pointer-artifact-mismatch.json',{...f.release,endpointIdentities:{dailyrecord:broken}});await rename(badPointer.path,resolve(f.base,'release.json'));
  expect((await f.client.callTool({name:'academy_student_get',arguments:request})).structuredContent).toMatchObject({code:'release_artifact_mismatch'});expect(await readFile(f.events,'utf8')).toBe(before);
 }finally{await f.client.close();await f.transport.close();}
},60000);
test('actual stdio malformed frame emits safe diagnostics and subsequent valid requests recover',async()=>{
 const f=await fixture();await f.client.close();await f.transport.close();
 const proc=Bun.spawn([process.execPath,'--no-env-file',f.bridge.path],{env:f.env,stdin:'pipe',stdout:'pipe',stderr:'pipe'});
 proc.stdin.write('PRIVATE_MALFORMED_CANARY\n');
 proc.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'fictional-raw',version:'1'}}})+'\n');
 const reader=proc.stdout.getReader(),decoder=new TextDecoder();let output='';
 while(!output.includes('"id":1')){const v=await reader.read();if(v.done)throw Error('raw_init_missing');output+=decoder.decode(v.value);}
 proc.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
 proc.stdin.write(JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'academy_runtime_identity',arguments:{}}})+'\n');
 while(!output.includes('"id":2')){const v=await reader.read();if(v.done)throw Error('raw_response_missing');output+=decoder.decode(v.value);}
 proc.stdin.end();await proc.exited;const errors=await new Response(proc.stderr).text();
 expect(errors).toContain('mcp_stdio_input_or_transport_invalid');expect(errors+output).not.toContain('PRIVATE_MALFORMED_CANARY');expect(output).toContain('artifact_pinned');
 await writeFile(resolve(f.base,'raw-protocol-result.json'),JSON.stringify({diagnosticObserved:true,validRecoveryObserved:true,inputEchoed:false})+'\n',{mode:0o600});
},60000);

test('release preparation writes only a fresh local draft with exact pins and held migration',async()=>{
 const f=await fixture();try{
  const plan={generation:'review-draft',bridge:f.bridge,admission:{path:resolve(f.base,'dailyrecord-admission.json'),sha256:hash(await readFile(resolve(f.base,'dailyrecord-admission.json')))},registry:f.release.registry,
   endpoints:{dailyrecord:{command:process.execPath,prefixArgs:['--no-env-file'],identity:f.manifest,args:f.ownerArgs}}};
  const before=await readFile(resolve(f.base,'release.json'),'utf8'),draft=await prepareRuntimeRelease(plan);
  expect(draft.base).not.toBe(f.base);expect(JSON.parse(await readFile(resolve(draft.base,'migration-review.json'),'utf8'))).toMatchObject({status:'local_draft_not_installed',registrationPerformed:false,nativeEndpointsLaunched:false});
  expect(await readFile(resolve(f.base,'release.json'),'utf8')).toBe(before);
 }finally{await f.client.close();await f.transport.close();}
},60000);

test('release preparation pins a supplied private paper scope map without installing or launching endpoints',async()=>{
 const f=await fixture();try{
  const raw=JSON.parse(await readFile(f.manifest.path,'utf8'));
  const paper1=await f.pin('paper1-manifest.json',{...raw,endpoint:'paper1'});
  const paper2=await f.pin('paper2-manifest.json',{...raw,endpoint:'paper2'});
  const registry=await f.pin('paper-registry.json',[{endpoint:'paper1',upstreamName:'academy_paper_headers',tool:{name:'academy_paper_headers'}},{endpoint:'paper2',upstreamName:'academy_paper_headers',tool:{name:'class2_academy_paper_headers'}}]);
  const scopes=[{endpoint:'paper1',studentIds:['1001']},{endpoint:'paper2',studentIds:['1002']}];
  const scopePin=await f.pin('private-paper-scopes.json',scopes);
  const plan={generation:'paper-draft',bridge:f.bridge,admission:{path:resolve(f.base,'dailyrecord-admission.json'),sha256:hash(await readFile(resolve(f.base,'dailyrecord-admission.json')))},registry,paperScopes:scopePin,
   endpoints:{paper1:{command:process.execPath,prefixArgs:['--no-env-file'],identity:paper1,args:f.ownerArgs},paper2:{command:process.execPath,prefixArgs:['--no-env-file'],identity:paper2,args:f.ownerArgs}}};
  const before=await readFile(resolve(f.base,'release.json'),'utf8'),draft=await prepareRuntimeRelease(plan);
  const release=JSON.parse(await readFile(draft.release.path,'utf8'));
  expect(JSON.parse(await readFile(release.routing.path,'utf8')).paperScopes).toEqual(scopes);
  expect(await readFile(resolve(f.base,'release.json'),'utf8')).toBe(before);
  await expect(prepareRuntimeRelease({...plan,paperScopes:{...scopePin,sha256:'0'.repeat(64)}})).rejects.toThrow();
  const unknown=await f.pin('paper-unknown.json',[{endpoint:'paper3',studentIds:['1001']}]);
  await expect(prepareRuntimeRelease({...plan,paperScopes:unknown})).rejects.toThrow();
 }finally{await f.client.close();await f.transport.close();}
},60000);

test.skipIf(!Bun.which('node'))('Node bridge reads through the exact packaged Bun owner with the same release graph',async()=>{
 const f=await fixture(Bun.which('node')!);try{
  expect((await f.client.callTool({name:'academy_runtime_identity',arguments:{}})).structuredContent).toMatchObject({graphQualification:'artifact_pinned',loadedBridgeSha256:f.bridge.sha256});
  expect((await f.client.callTool({name:'academy_student_get',arguments:request})).structuredContent).toMatchObject({status:'observed',scope:{studentId:'77002'}});
 }finally{await f.client.close();await f.transport.close();}
},60000);

test('discovery sanitizes a missing protected graph path and recovers on a new valid graph',async()=>{
 const f=await fixture();try{
  const canary=resolve(f.base,'PRIVATE_PROTECTED_PATH_CANARY','routing.json');
  const next=await f.pin('pointer-missing-routing.json',{...f.release,routing:{path:canary,sha256:'0'.repeat(64)}});await rename(next.path,resolve(f.base,'release.json'));
  let message='';try{await f.client.listTools();}catch(error){message=(error as Error).message;}
  expect(message).toContain('release_discovery_unavailable');expect(message).not.toContain(canary);
  const restored=await f.pin('pointer-restored.json',f.release);await rename(restored.path,resolve(f.base,'release.json'));
  expect((await f.client.listTools()).tools.some(t=>t.name==='academy_runtime_identity')).toBe(true);
 }finally{await f.client.close();await f.transport.close();}
},60000);

test('with a pinned surface the bridge lists the surface in order and academy_runtime_identity answers its tool names and count',async()=>{
 const f=await fixture();try{
  const bytes=await readFile(resolve(import.meta.dir,'../release/surface.json'),'utf8'),names=(JSON.parse(bytes) as {tools:{name:string}[]}).tools.map(t=>t.name);
  expect(names).toHaveLength(24);expect(names).toContain('academy_runtime_identity');
  const surface=await f.pin('surface.json',bytes),next=await f.pin('pointer-surface.json',{...f.release,generation:'with-surface',surface});await rename(next.path,resolve(f.base,'release.json'));
  expect((await f.client.listTools()).tools.map(t=>t.name)).toEqual(names);
  const identity:any=(await f.client.callTool({name:'academy_runtime_identity',arguments:{}})).structuredContent;
  expect(identity).toMatchObject({surfaceSha256:surface.sha256,tools:names,toolCount:names.length});
  // A tool the surface omits is not callable; a listed one still reaches the packaged owner.
  expect((await f.client.callTool({name:'academy_student_get',arguments:request})).structuredContent).toMatchObject({status:'observed',scope:{studentId:'77002'}});
 }finally{await f.client.close();await f.transport.close();}
},60000);

test('hot release aliases retain their active tool names in dispatch and result receipts',async()=>{
 const f=await fixture();try{
  const registry=JSON.parse(await readFile(f.release.registry.path,'utf8')),original=registry.find((r:any)=>r.tool.name==='academy_student_get');
  const name='academy_synthetic_metadata_alias';registry.push({...original,tool:{...original.tool,name}});
  const pin=await f.pin('registry-hot-alias.json',registry),next=await f.pin('pointer-hot-alias.json',{...f.release,generation:'hot-alias',registry:pin});await rename(next.path,resolve(f.base,'release.json'));
  expect((await f.client.listTools()).tools.some(t=>t.name===name)).toBe(true);
  expect((await f.client.callTool({name,arguments:request})).structuredContent).toMatchObject({status:'observed'});
  for(const file of await readdir(resolve(f.base,'receipts'))){const receipt=JSON.parse(await readFile(resolve(f.base,'receipts',file),'utf8'));expect(receipt.tool).toBe(name);}
 }finally{await f.client.close();await f.transport.close();}
},60000);

type LaunchSpec={command:string;args:string[]};
const lockPrefix=(lock:string)=>['--wait','45','--conflict-exit-code','75',lock];

async function setRelease(f:Awaited<ReturnType<typeof fixture>>,label:string,endpoints:Record<string,LaunchSpec>,
 extra:Record<string,unknown>={}){
 const refs=Object.fromEntries(Object.entries(f.release).filter(([key])=>!['bridge','endpointIdentities'].includes(key)));
 const pinnedEndpoints=await f.pin(label+'-endpoints.json',endpoints);
 const pointer=await f.pin(label+'-pointer.json',{...refs,endpoints:pinnedEndpoints,...extra});
 await rename(pointer.path,resolve(f.base,'release.json'));
}

async function wrappedEndpoint(f:Awaited<ReturnType<typeof fixture>>,endpoint:string,label:string,entry:{path:string;sha256:string},
 args:string[],launcherName:string,order=lockPrefix(resolve(f.base,'account.lock'))){
 const launcher=await f.pin(launcherName,'# synthetic launcher\n');
 const pc=endpoint==='pc_render';
 const command=pc?'/usr/bin/python3':'/usr/bin/flock';
 const prefixArgs=pc?['-I',launcher.path]:[...order,'/usr/bin/python3','-I',launcher.path];
 const raw={schemaVersion:'academy.endpoint-identity/1',endpoint,semanticContractVersion:'synthetic/1',
  launchArgumentsSha256:hash(JSON.stringify(args)),launchPrefixSha256:hash(JSON.stringify({command,prefixArgs})),launcher,
  ...(pc?{}:{accountLockPath:order[4]}),artifacts:[{...entry,role:'entry'}]};
 const manifest=await f.pin(label+'-manifest.json',raw);
 await chmod(manifest.path,0o644);
 const argv=['--no-env-file',entry.path,'--runtime-identity',manifest.path,manifest.sha256,...args];
 const pins={[entry.path]:entry.sha256,[manifest.path]:manifest.sha256};
 const make=(rawJson=JSON.stringify({argv,pins})):LaunchSpec=>({command,args:[...prefixArgs,rawJson]});
 return {manifest,launcher,argv,pins,make};
}

test('v2_wrapped_launcher_pins',async()=>{
 const f=await fixture();
 try{
  const build=async(source:string,name:string)=>{
   const result=await Bun.build({entrypoints:[resolve(import.meta.dir,'../src',source)],target:'bun',outdir:f.base,naming:name});
   expect(result.success).toBe(true);
   const path=resolve(f.base,name);
   return {path,sha256:hash(await readFile(path))};
  };
  const pc=await build('pc-render-server.ts','pc_render-server.mjs');
  const direct=await build('direct-probe-server.ts','direct_probe-server.mjs');
  const render=await wrappedEndpoint(f,'pc_render','render',pc,[],'pc-render-endpoint.py');
  const probe=await wrappedEndpoint(f,'direct_probe','probe',direct,[],'native-endpoint-v2.py');
  const dailyrecord=JSON.parse(await readFile(f.release.endpoints.path,'utf8')).dailyrecord;
  const endpoints={dailyrecord,direct_probe:probe.make(),pc_render:render.make()};
  const extra={bridge:f.bridge,endpointIdentities:{...f.release.endpointIdentities,direct_probe:probe.manifest,pc_render:render.manifest}};
  await setRelease(f,'wrapped',endpoints,extra);
  const identity=()=>f.client.callTool({name:'academy_runtime_identity',arguments:{}});
  expect((await identity()).structuredContent).toMatchObject({endpointIdentities:[
   {endpoint:'dailyrecord',status:'qualified'}, {endpoint:'direct_probe',status:'qualified'}, {endpoint:'pc_render',status:'qualified'}]});
  for(const [endpoint,launch] of [['pc_render',render],['direct_probe',probe]] as const){
   // Execute the installed JS entry with the verified native argv. This does not require a mapped uid 10000.
   const child=Bun.spawn([process.execPath,...launch.argv],{stdin:new Blob(['{"operation":"identity"}']),stdout:'pipe',stderr:'pipe',env:f.env});
   const [output,error,exit]=await Promise.all([new Response(child.stdout).text(),new Response(child.stderr).text(),child.exited]);
   expect({error,exit}).toEqual({error:'',exit:0});
   expect(JSON.parse(output)).toMatchObject({operation:'identity',endpointIdentity:{status:'qualified',endpoint,manifestSha256:launch.manifest.sha256}});
  }
  const wrong=await wrappedEndpoint(f,'direct_probe','wrong',direct,[],'unexpected-launcher.py');
  const reversed=await wrappedEndpoint(f,'direct_probe','reversed',direct,[],'native-endpoint-v2.py.copy',[
   '--conflict-exit-code','75','--wait','45',resolve(f.base,'account.lock')]);
  // Keep the actual native launcher basename for the reversed-order test.
  const reversedManifest=JSON.parse(await readFile(reversed.manifest.path,'utf8'));
  const reverseArgs=reversed.make().args.slice(0,-1);
  reverseArgs[6]=probe.launcher.path;
  reversedManifest.launcher=probe.launcher;
  reversedManifest.launchPrefixSha256=hash(JSON.stringify({command:'/usr/bin/flock',prefixArgs:reverseArgs}));
  const reverseRef=await f.pin('reverse-manifest.json',reversedManifest);
  await chmod(reverseRef.path,0o644);
  const wrongOrder={command:'/usr/bin/flock',args:[...reverseArgs,JSON.stringify({
   argv:['--no-env-file',direct.path,'--runtime-identity',reverseRef.path,reverseRef.sha256],
   pins:{[direct.path]:direct.sha256,[reverseRef.path]:reverseRef.sha256}})]};
  const duplicate=JSON.stringify({argv:probe.argv,pins:probe.pins}).replace('"pins":{',
   '"pins":{'+JSON.stringify(direct.path)+':'+JSON.stringify(direct.sha256)+',');
  const cases:[string,LaunchSpec,typeof probe.manifest][]=[
   ['wrong-launcher',wrong.make(),wrong.manifest],
   ['wrong-order',wrongOrder,reverseRef],
   ['misplaced-json',{...endpoints.direct_probe,args:[endpoints.direct_probe.args.at(-1)!,...endpoints.direct_probe.args.slice(0,-1)]},probe.manifest],
   ['extra-json',{...endpoints.direct_probe,args:[...endpoints.direct_probe.args,'{}']},probe.manifest],
   ['pin-drift',probe.make(JSON.stringify({argv:probe.argv,pins:{...probe.pins,[direct.path]:'0'.repeat(64)}})),probe.manifest],
   ['duplicate-pin',probe.make(duplicate),probe.manifest],
  ];
  for(const [label,spec,manifest] of cases){
   await setRelease(f,label,{...endpoints,direct_probe:spec},{...extra,endpointIdentities:{...extra.endpointIdentities,direct_probe:manifest}});
   expect((await identity()).structuredContent).toMatchObject({code:'release_endpoint_identity_mismatch'});
  }
  await setRelease(f,'launcher-integrity',endpoints,extra);
  await writeFile(probe.launcher.path,'# changed launcher\n');
  expect((await identity()).structuredContent).toMatchObject({code:'release_endpoint_identity_mismatch'});
  await setRelease(f,'flat-compat',{dailyrecord},{bridge:f.bridge,endpointIdentities:f.release.endpointIdentities});
  expect((await identity()).structuredContent).toMatchObject({endpointIdentities:[{status:'qualified',endpoint:'dailyrecord'}]});
 }finally{await f.client.close();await f.transport.close();}
},60000);

test('runtime_identity_static_session_cache_and_lock',async()=>{
 const f=await fixture();
 try{
  const lock=resolve(f.base,'account.lock');
  const session=resolve(f.base,'lms-session.json');
  await writeFile(session,'synthetic cache file');
  const identity=()=>f.client.callTool({name:'academy_runtime_identity',arguments:{}});
  // Watch for actual file opens, including opens that do not change bytes or timestamps.
  const {symbols:inotify,close}=dlopen('libc.so.6',{
   inotify_init1:{args:[FFIType.i32],returns:FFIType.i32},
   inotify_add_watch:{args:[FFIType.i32,FFIType.ptr,FFIType.u32],returns:FFIType.i32},
   read:{args:[FFIType.i32,FFIType.ptr,FFIType.u64],returns:FFIType.i64},
   close:{args:[FFIType.i32],returns:FFIType.i32}});
  const fd=inotify.inotify_init1(0o4000);
  try{
   expect(fd).toBeGreaterThanOrEqual(0);
   const filename=Buffer.from(session+'\0'),events=Buffer.alloc(4096);
   expect(inotify.inotify_add_watch(fd,ptr(filename),0x20)).toBeGreaterThanOrEqual(0);
   const dr={command:'/usr/bin/flock',args:[...lockPrefix(lock),f.owner.path]};
   await setRelease(f,'legacy-flat',{dailyrecord:dr},{schemaVersion:'academy.mcp-release/1'});
   expect((await identity()).structuredContent).toMatchObject({sessionCacheActive:true,lockPath:lock});
   const noCache=await wrappedEndpoint(f,'dailyrecord','no-cache',f.owner,['--no-session-cache'],'native-endpoint-v2.py');
   await setRelease(f,'legacy-wrapped',{dailyrecord:noCache.make()},{schemaVersion:'academy.mcp-release/1'});
   expect((await identity()).structuredContent).toMatchObject({sessionCacheActive:false,lockPath:lock});
   await setRelease(f,'v2-wrapped',{dailyrecord:noCache.make()},{bridge:f.bridge,endpointIdentities:{dailyrecord:noCache.manifest}});
   expect((await identity()).structuredContent).toMatchObject({sessionCacheActive:false,lockPath:lock});
   const registry=await f.pin('empty-registry.json',[]);
   for(const version of ['1','2']){
    await setRelease(f,'empty-v'+version,{},{
     schemaVersion:'academy.mcp-release/'+version,registry,...(version==='2'?{bridge:f.bridge,endpointIdentities:{}}:{})});
    expect((await identity()).structuredContent).toMatchObject({sessionCacheActive:false,lockPath:null});
   }
   expect(Number(inotify.read(fd,ptr(events),events.length))).toBe(-1);
  }finally{
   if(fd>=0)inotify.close(fd);
   close();
  }
 }finally{await f.client.close();await f.transport.close();}
},60000);
