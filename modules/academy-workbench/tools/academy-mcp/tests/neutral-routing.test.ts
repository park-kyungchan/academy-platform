import {expect,test} from 'bun:test';
import {mkdtemp,readFile,writeFile,readdir,rm,rename,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
// The bridge forwards each surface tool by its own name to the one endpoint `dailyrecord` (no composition, no paper or saved routing).
// `strict` is the endpoint of tests/neutral-upstream-fixture.ts (strict input schemas, injected faults); `surface` is the permissive
// 21-tool endpoint of tests/tool-surface-fixture.ts, which records each call as `<endpoint> <tool> <arguments JSON>`.
async function withNeutralClient(run:(fixture:{base:string;events:string;client:Client})=>Promise<void>,saveAlias=false,kind:'strict'|'surface'='strict'){
  const base=await mkdtemp(resolve(tmpdir(),'academy-neutral-synthetic-'));
  const entry=process.env.ACADEMY_NEUTRAL_TEST_BUNDLE??resolve(import.meta.dir,'../src/neutral-server.ts');
  const deny=resolve(import.meta.dir,'network-deny.ts'),events=resolve(base,'events.txt');
  const admission={schemaVersion:'academy.owner-admission/1',decider:'user',decidedAt:'2040-01-16',sourceNamespace:'academy.lms.dayrecord',teacherId:'99001',
    allowedFrom:'2040-01-15',allowedThrough:'2040-01-17',failClosedDefault:'2026-10-23'};
  const bytes=JSON.stringify(admission),admissionPath=resolve(base,'admission.json');
  const env={PATH:process.env.PATH??'/usr/bin:/bin',ACADEMY_MCP_INSTALL_DIR:base};
  let client:Client|undefined,transport:StdioClientTransport|undefined;
  try{
    await writeFile(admissionPath,bytes);await writeFile(resolve(base,'routing.json'),JSON.stringify({admissionPath,admissionSha256:createHash('sha256').update(bytes).digest('hex')}));
    const endpoints:Record<string,unknown>={dailyrecord:{command:process.execPath,args:['--preload',deny,...(kind==='strict'?[resolve(import.meta.dir,'neutral-upstream-fixture.ts'),events]:[resolve(import.meta.dir,'tool-surface-fixture.ts'),'dailyrecord',events])]}};
    if(kind==='surface'){
      const idFile=resolve(base,'id_invented'),khFile=resolve(base,'known_hosts_invented');
      await writeFile(idFile,'invented\n');await writeFile(khFile,'invented\n');
      endpoints.pc_render={command:process.execPath,args:['--preload',deny,resolve(import.meta.dir,'../src/pc-render-server.ts'),'--artifacts-root',resolve(base,'artifacts'),'--lock-dir',resolve(base,'locks'),'--pc-executor','tester@pc.invalid',idFile,khFile,'C:\\Program Files (x86)\\otwoline\\studyq\\report']};
    }
    await writeFile(resolve(base,'endpoints.json'),JSON.stringify(endpoints));
    const discovery=Bun.spawn([process.execPath,'--preload',deny,entry,'--discover'],{env,stdout:'pipe',stderr:'pipe'});
    expect(await discovery.exited).toBe(0);if(kind==='strict')expect((await readFile(events,'utf8')).trim().split('\n')).toEqual(['start']);
    if(saveAlias){const path=resolve(base,'registry.json'),registry=JSON.parse(await readFile(path,'utf8'));registry.find((r:any)=>r.upstreamName==='academy_dailyrecord_save').tool.name='fictional_save_alias';await writeFile(path,JSON.stringify(registry));}
    client=new Client({name:'fictional-neutral-client',version:'1.0.0'});
    transport=new StdioClientTransport({command:process.execPath,args:['--preload',deny,entry],env,stderr:'pipe'});await client.connect(transport);
    await run({base,events,client});
  }finally{await client?.close();await transport?.close();await rm(base,{recursive:true,force:true});}
}
const results=async(base:string)=>Promise.all((await readdir(resolve(base,'receipts'))).filter(n=>n.endsWith('-result.json')).map(async n=>JSON.parse(await readFile(resolve(base,'receipts',n),'utf8'))));
const saveArguments=()=>({reviewDigest:'9'.repeat(64),instruction:'Save the reviewed patch.'});
test('CISM bridge observes caller attribution and records actual or uncertain writes without content in receipts',async()=>{
 await withNeutralClient(async({base,events,client})=>{
  const first=await client.callTool({name:'academy_cism_weekly_save',arguments:{attribution:{observedBy:'FORGED_CANARY'}}});
  expect(first.structuredContent).toMatchObject({status:'persisted',academyWrites:2});
  const trace=await readFile(events,'utf8');expect(trace).toContain('fictional-neutral-client');expect(trace).toContain('neutral-bridge');expect(trace).not.toContain('FORGED_CANARY');
  await writeFile(resolve(base,'inject-cism-transport-error'),'enabled');
  const second=await client.callTool({name:'academy_cism_weekly_save',arguments:{}});
  expect(second.structuredContent).toMatchObject({status:'blocked',academyWrites:null,effectStatus:'unknown',automaticRetryAllowed:false});
  const receipts=await Promise.all((await readdir(resolve(base,'receipts'))).map(async n=>({name:n,value:JSON.parse(await readFile(resolve(base,'receipts',n),'utf8'))})));
  expect(receipts.find(r=>r.name.endsWith('-result.json'))?.value.academyWrites).toBe(2);
  expect(receipts.find(r=>r.name.endsWith('-failure.json'))?.value).toMatchObject({academyWrites:null,effectStatus:'unknown'});
  expect(JSON.stringify(receipts)).not.toContain('FORGED_CANARY');
 });
},20000);
test('a flat read reaches its endpoint in one upstream lifetime under its own name and the receipts hold metadata only',async()=>{
  await withNeutralClient(async({base,events,client})=>{
    const tools=(await client.listTools()).tools,tool=tools.find(t=>t.name==='academy_dailyrecord_get')!;
    expect(tools.filter(t=>t.name===tool.name)).toHaveLength(1);expect(tool.inputSchema.required).toEqual(['studentName']);
    expect(tool.inputSchema.additionalProperties).toBe(false);
    const request={studentName:'Invented Student',purpose:'Read a fictional source',currentRequestRef:'fictional-neutral-request',lessonDate:'2040-01-16'};
    const result=await client.callTool({name:tool.name,arguments:request});
    expect(result.isError).not.toBe(true);expect(result.structuredContent).toMatchObject({status:'observed',sourceAvailability:'observed',academyWrites:0,parentSends:0});
    expect((await readFile(events,'utf8')).trim().split('\n')).toEqual(['start','start','get']);
    const receipts=await readdir(resolve(base,'receipts')),saved=await Promise.all(receipts.map(n=>readFile(resolve(base,'receipts',n),'utf8')));
    expect(saved).toHaveLength(2);expect(saved.join('')).not.toContain('Invented Student');
    expect(JSON.parse(saved.find(s=>s.includes('completedAt'))!)).toMatchObject({tool:'academy_dailyrecord_get',endpoint:'dailyrecord',upstreamName:'academy_dailyrecord_get',sourceAvailability:'observed',steps:[]});
    const denied=await client.callTool({name:tool.name,arguments:{...request,teacherId:'99002'}});expect(denied.isError).toBe(true);
    expect(denied.structuredContent).toMatchObject({code:'tool_input_invalid',phase:'input_validation'});
    expect((await readFile(events,'utf8')).match(/get/g)).toHaveLength(1);
  });
},20000);
test('every tool of the 22-tool endpoint is forwarded by its own name to the endpoint dailyrecord, with its arguments unchanged',async()=>{
  await withNeutralClient(async({events,client})=>{
    const surface=JSON.parse(await readFile(resolve(import.meta.dir,'../release/surface.json'),'utf8')) as {tools:{name:string}[]};
    const expected=surface.tools.map(t=>t.name).filter(n=>n!=='academy_runtime_identity');
    expect(expected).toHaveLength(23);
    const listed=(await client.listTools()).tools.map(t=>t.name);
    expect([...listed].sort()).toEqual([...expected,'academy_runtime_identity'].sort());
    for(const name of expected){
      const result:any=await client.callTool({name,arguments:{studentName:'Invented Student'}});
      expect(result.isError).not.toBe(true);expect(result.structuredContent).toMatchObject({tool:name,endpoint:'dailyrecord'});
    }
    expect((await readFile(events,'utf8')).trim().split('\n')).toEqual(expected.map(name=>`dailyrecord ${name} {"studentName":"Invented Student"}`));
  },false,'surface');
},60000);
// The bridge forwards the caller's own arguments (never recomputes a digest) and sends a save once: a save that fails after its
// request left is reported as an unknown effect and never retried (the first two tests also cover the CISM save).
test('a save is forwarded once with the caller digest and records zero writes when the endpoint holds it',async()=>{
  await withNeutralClient(async({base,events,client})=>{
    const saved:any=await client.callTool({name:'academy_dailyrecord_save',arguments:saveArguments()});
    expect(saved.structuredContent).toMatchObject({status:'held',reasonCode:'reviewed_patch_required',academyWrites:0});
    expect((await readFile(events,'utf8')).match(/synthetic-save:.*/g)).toEqual([`synthetic-save:{"reviewDigest":"${'9'.repeat(64)}"}`]);
    expect((await results(base)).find(r=>r.tool==='academy_dailyrecord_save')).toMatchObject({academyWrites:0,automaticRetryAllowed:false});
  });
},20000);
test('a save whose endpoint fails after the request left is an unknown effect, is dispatched once and is never retried',async()=>{
  await withNeutralClient(async({base,events,client})=>{
    await writeFile(resolve(base,'inject-uncertain-save'),'enabled');
    const saved:any=await client.callTool({name:'academy_dailyrecord_save',arguments:saveArguments()});
    expect(saved.isError).toBe(true);
    expect(saved.structuredContent).toMatchObject({status:'blocked',academyWrites:null,effectStatus:'unknown',automaticRetryAllowed:false,upstreamName:'academy_dailyrecord_save'});
    expect((await readFile(events,'utf8')).match(/synthetic-save/g)).toHaveLength(1);
    const names=await readdir(resolve(base,'receipts'));
    expect(names.filter(n=>n.endsWith('-dispatch.json'))).toHaveLength(1);
    const failure=JSON.parse(await readFile(resolve(base,'receipts',names.find(n=>n.endsWith('-failure.json'))!),'utf8'));
    expect(failure).toMatchObject({tool:'academy_dailyrecord_save',academyWrites:null,effectStatus:'unknown',automaticRetryAllowed:false});
  });
},20000);
test('save alias forwards the caller digest and records zero writes when held',async()=>{
  await withNeutralClient(async({base,events,client})=>{
    const saved:any=await client.callTool({name:'fictional_save_alias',arguments:saveArguments()});
    expect(saved.structuredContent).toMatchObject({status:'held',academyWrites:0});
    expect(await readFile(events,'utf8')).toContain(`synthetic-save:{"reviewDigest":"${'9'.repeat(64)}"}`);
    expect((await results(base)).find(r=>r.tool==='fictional_save_alias')).toMatchObject({academyWrites:0});
  },true);
},20000);
test('neutral MCP exposes exact item reads and does not write answer literals to receipts',async()=>{
  await withNeutralClient(async({base,events,client})=>{
    expect((await client.listTools()).tools.filter(t=>t.name==='academy_item_info_get')).toHaveLength(1);
    const result=await client.callTool({name:'academy_item_info_get',arguments:{labels:['12345']}});
    expect(result.structuredContent).toMatchObject({status:'observed',answers:[{identity:{lectureKey:'12345'},answerLiteral:'invented answer'}]});
    expect(await readFile(events,'utf8')).toContain('answer');
    const receipts=await readdir(resolve(base,'receipts'));
    expect((await Promise.all(receipts.map(n=>readFile(resolve(base,'receipts',n),'utf8')))).join('')).not.toContain('invented answer');
  });
},20000);
test('neutral discovery lists each available tool once and drops a retired tool that an older registry still names',async()=>{
  await withNeutralClient(async({events,client})=>{
    const names=(await client.listTools()).tools.map(t=>t.name);
    expect(new Set(names).size).toBe(names.length);
    for(const name of ['academy_item_info_get','academy_dailyrecord_get','academy_dailyrecord_save','academy_runtime_identity'])expect(names.filter(v=>v===name)).toHaveLength(1);
    // None of them is listed, none is callable, and none reaches the endpoint.
    const retired=['academy_student_resolve','academy_dailyrecord_intake','academy_item_answer_lookup','academy_dailytest_history',
      'academy_runtime_read_admission','academy_item_label_scope','academy_find_item_labels','academy_review_type_questions','academy_cism_section',
      'academy_student_metadata','academy_textbook_section_results','academy_query','academy_source_status'];
    for(const name of retired){
      expect(names).not.toContain(name);
      const result=await client.callTool({name,arguments:{}});
      expect(result.isError).toBe(true);expect(result.structuredContent).toMatchObject({status:'blocked',code:'unknown_tool'});
    }
    expect(await readFile(events,'utf8')).not.toContain('retired-called');
  });
},30000);
test('an existing session atomically switches pinned release generations and never falls back after removal',async()=>{
  await withNeutralClient(async({base,events,client})=>{
    const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
    const pinned=async(name:string,value:unknown)=>{
      const bytes=typeof value==='string'?value:JSON.stringify(value),path=resolve(base,name);
      await writeFile(path,bytes,{mode:0o600});return {path,sha256:hash(bytes)};
    };
    const endpointTemplate=JSON.parse(await readFile(resolve(base,'endpoints.json'),'utf8'));
    const registry=await pinned('registry-v1.json',await readFile(resolve(base,'registry.json'),'utf8'));
    const publish=async(generation:string,through:string,upstreamThrough=through,invalidDigest=false,scope?:'configured'|'source_verified',upstreamScope=scope,registryRef=registry)=>{
      const endpoints=await pinned(`endpoints-${generation}.json`,{...endpointTemplate,dailyrecord:{...endpointTemplate.dailyrecord,
        args:[...endpointTemplate.dailyrecord.args,upstreamThrough,...(upstreamScope?[upstreamScope]:[])]}});
      const admission=await pinned(`admission-${generation}.json`,{schemaVersion:scope?'academy.owner-admission/2':'academy.owner-admission/1',decider:'user',decidedAt:'2040-01-16',
        sourceNamespace:'academy.lms.dayrecord',teacherId:'99001',allowedFrom:'2040-01-15',allowedThrough:through,failClosedDefault:'2026-10-23',...(scope?{studentScope:scope}:{})});
      const routing=await pinned(`routing-${generation}.json`,{admissionPath:admission.path,admissionSha256:admission.sha256});
      const next=resolve(base,`release-${generation}.tmp`);
      await writeFile(next,JSON.stringify({schemaVersion:'academy.mcp-release/1',generation,
        routing:invalidDigest?{...routing,sha256:'0'.repeat(64)}:routing,endpoints,registry:registryRef}),{mode:0o600});
      await rename(next,resolve(base,'release.json'));
    };
    const request={studentName:'Invented Student',purpose:'Synthetic read',currentRequestRef:'synthetic-release',lessonDate:'2040-01-16'};
    // The admission pinned in each generation is accepted and gates nothing: a date
    // outside its window and a bridge/upstream difference both read.
    await publish('v1','2040-01-15');
    const outside=await client.callTool({name:'academy_dailyrecord_get',arguments:request});
    expect(outside.structuredContent).toMatchObject({status:'observed',sourceAvailability:'observed'});
    await publish('v2','2040-01-17');
    const observed=await client.callTool({name:'academy_dailyrecord_get',arguments:request});
    expect(observed.structuredContent).toMatchObject({status:'observed',sourceAvailability:'observed'});
    await publish('v3','2040-01-17','2040-01-15');
    const before=await readFile(events,'utf8');
    const differing=await client.callTool({name:'academy_dailyrecord_get',arguments:request});
    expect(differing.structuredContent).toMatchObject({status:'observed'});
    expect((await readFile(events,'utf8')).slice(before.length)).toBe('start\nget\n');
    await publish('bad-digest','2040-01-17','2040-01-17',true);
    const badDigest=await client.callTool({name:'academy_dailyrecord_get',arguments:request});
    expect(badDigest.isError).toBe(true);
    expect(JSON.parse((badDigest.content as any)[0].text).code).toBe('label_snapshot_hash_mismatch');
    await publish('v4','2040-01-17');
    expect((await client.callTool({name:'academy_dailyrecord_get',arguments:request})).structuredContent).toMatchObject({status:'observed'});
    await publish('v5','2040-01-17','2040-01-17',false,'source_verified','configured');
    expect((await client.callTool({name:'academy_dailyrecord_get',arguments:request})).structuredContent).toMatchObject({status:'observed'});
    const entries=JSON.parse(await readFile(resolve(base,'registry.json'),'utf8'));
    const duplicate=await pinned('registry-duplicate.json',[...entries,entries[0]]);
    await publish('duplicate','2040-01-17','2040-01-17',false,undefined,undefined,duplicate);
    const malformed=await client.callTool({name:'academy_dailyrecord_get',arguments:request});
    expect(malformed.isError).toBe(true);
    expect(JSON.parse((malformed.content as any)[0].text).code).toBe('release_payload_unqualified');
    await publish('v6','2040-01-17','2040-01-17',false,'source_verified','source_verified');
    expect((await client.callTool({name:'academy_dailyrecord_get',arguments:request})).structuredContent).toMatchObject({status:'observed'});
    await unlink(resolve(base,'release.json'));
    const held=await client.callTool({name:'academy_dailyrecord_get',arguments:request});
    expect(held.isError).toBe(true);
    expect(JSON.parse((held.content as any)[0].text).code).toBe('release_pointer_missing');
  });
},20000);
test('neutral no-argument calls normalize omitted arguments before dispatch hashing and forward the empty object',async()=>{
  await withNeutralClient(async({base,events,client})=>{
    const result=await client.callTool({name:'academy_fixture_status'});
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({sourceMode:'saved_context',synthetic:true,receivedArguments:{}});
    expect((await readFile(events,'utf8')).trim().split('\n')).toEqual(['start','start','source_status:{}']);
    const receipts=await readdir(resolve(base,'receipts'));
    const dispatch=JSON.parse(await readFile(resolve(base,'receipts',receipts.find(n=>n.endsWith('-dispatch.json'))!),'utf8'));
    expect(dispatch.argumentsSha256).toBe(createHash('sha256').update('{}').digest('hex'));
    expect(receipts.some(n=>n.endsWith('-result.json'))).toBe(true);expect(receipts.some(n=>n.endsWith('-failure.json'))).toBe(false);
  });
},20000);
test('bridge validates before upstream launch and preserves safe SDK failure causes with trace receipts',async()=>{
 await withNeutralClient(async({base,events,client})=>{
  const before=await readFile(events,'utf8');
  const invalid=await client.callTool({name:'academy_fixture_status',arguments:{PRIVATE_FIELD_CANARY:'PRIVATE_VALUE_CANARY'}});
  expect(invalid.structuredContent).toMatchObject({status:'blocked',code:'tool_input_invalid',phase:'input_validation',academyWrites:0,failure:{category:'input_validation'},issues:[{kind:'additional_properties',path:[]}]});
  expect(JSON.stringify(invalid)).not.toContain('PRIVATE_FIELD_CANARY');
  expect(JSON.stringify(invalid)).not.toContain('PRIVATE_VALUE_CANARY');
  const invalidGet=await client.callTool({name:'academy_dailyrecord_get',arguments:{purpose:'check',currentRequestRef:'req-1',lessonDate:12345}});
  expect(invalidGet.structuredContent).toMatchObject({status:'blocked',code:'tool_input_invalid',phase:'input_validation'});
  expect((invalidGet.structuredContent as any).issues).toEqual(expect.arrayContaining([
   expect.objectContaining({kind:'required_property',missingKey:'studentName'}),
  ]));
  expect(JSON.stringify(invalidGet)).not.toContain('12345');
  expect(await readFile(events,'utf8')).toBe(before);
  for(const code of ['prestudy_search_form_drift','PRIVATE_SECRET_CANARY']){
   await writeFile(resolve(base,'inject-source-status-error'),code);
   const failed=await client.callTool({name:'academy_fixture_status',arguments:{}});
   expect(failed.structuredContent).toMatchObject({status:'blocked',code:code==='prestudy_search_form_drift'?code:'upstream_tool_error',phase:'upstream',endpoint:'dailyrecord',upstreamName:'academy_fixture_status',academyWrites:0});
   expect(JSON.stringify(failed)).not.toContain('PRIVATE_SECRET_CANARY');
  }
  const receipts=await Promise.all((await readdir(resolve(base,'receipts'))).map(n=>readFile(resolve(base,'receipts',n),'utf8')));
  expect(receipts.join('')).not.toContain('PRIVATE_FIELD_CANARY');expect(receipts.join('')).not.toContain('PRIVATE_VALUE_CANARY');expect(receipts.join('')).not.toContain('PRIVATE_SECRET_CANARY');
 });
},20000);
