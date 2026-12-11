import {afterAll,beforeAll,expect,test} from 'bun:test';
import {chmod,mkdtemp,mkdir,readFile,readdir,rename,rm,writeFile} from 'node:fs/promises';
import {existsSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {readPinnedLocalBytes} from '../src/item-label-store.ts';
import {loadRuntimeRelease} from '../src/runtime-release.ts';
import {connectBridge,linesSince,makeInstall,moduleRoot,scratch,sha256,sizeOf} from './eval-fixtures.ts';

let S:string;
beforeAll(async()=>{S=await scratch('academy-bridge-toc-');});
afterAll(async()=>{await rm(S,{recursive:true,force:true});});

test('legacy textbook-toc.json and build-textbook-toc.ts are absent; unified schema/2 has all 147 records',()=>{
  expect(existsSync(resolve(moduleRoot,'data/textbook-toc.json'))).toBe(false);
  expect(existsSync(resolve(moduleRoot,'scripts/build-textbook-toc.ts'))).toBe(false);
  const structure=JSON.parse(readFileSync(resolve(moduleRoot,'data/textbook-structure.json'),'utf8'));
  expect(structure.schemaVersion).toBe('academy.textbook-structure/2');
  expect(structure.records).toHaveLength(147);
  const byFile=new Map<string,any>(structure.records.map((r:any)=>[r.filename,r]));
  expect(byFile.get('g9_gauss_sample_2_3.pdf')?.sourceSha256).toBe('5cd3eb7e4bd121be333e0a5f7de646bc71ece06a16d9d08a068652b3e3a9932a');
  expect(byFile.get('g9_gauss_sample_2_4.pdf')?.sourceSha256).toBe('b9054ef7c783946ca73397420fe0ff465a2c3dda48a4e1685d0c13d2abbd177a');
});

test('dailyrecord-server bundle excludes textbook JSON',async()=>{
  const outDir=join(S,'bundle');
  await mkdir(outDir,{recursive:true});
  const built=await Bun.build({entrypoints:[resolve(moduleRoot,'src/dailyrecord-server.ts')],target:'bun',outdir:outDir,naming:'dailyrecord-server.mjs'});
  expect(built.success).toBe(true);
  const bundle=await readFile(join(outDir,'dailyrecord-server.mjs'),'utf8');
  expect(bundle).not.toContain('academy.textbook-structure/');
  expect(bundle).not.toContain('가우스 5-1-2');
});

test('readPinnedLocalBytes accepts > 4 MiB and rejects > 8 MiB',async()=>{
  const dir=join(S,'pinned-bytes');
  await mkdir(dir,{recursive:true,mode:0o700});
  const fiveMibPath=join(dir,'five-mib.bin');
  const fiveMib=Buffer.alloc(5*1024*1024,0x61);
  await writeFile(fiveMibPath,fiveMib,{mode:0o600});
  const fiveHash=createHash('sha256').update(fiveMib).digest('hex');
  const loaded=await readPinnedLocalBytes(fiveMibPath,fiveHash);
  expect(loaded.bytes.byteLength).toBe(5*1024*1024);
  expect(loaded.sha256).toBe(fiveHash);

  const overEightMibPath=join(dir,'over-eight-mib.bin');
  const overEightMib=Buffer.alloc(8*1024*1024+1,0x62);
  await writeFile(overEightMibPath,overEightMib,{mode:0o600});
  const overHash=createHash('sha256').update(overEightMib).digest('hex');
  await expect(readPinnedLocalBytes(overEightMibPath,overHash)).rejects.toThrow('label_snapshot_file_invalid');
});

test('releaseSchema accepts optional textbookStructure pin with v1 unpinned fallback',async()=>{
  const base=join(S,'release-schema');
  const install=await makeInstall(base);
  const unpinned=await loadRuntimeRelease(install.base);
  expect(unpinned).not.toBeNull();
  expect(unpinned!.textbookStructure).toBeNull();
  expect(unpinned!.identity.textbookStructureSha256).toBeNull();

  const structurePath=resolve(moduleRoot,'data/textbook-structure.json');
  const structureBytes=await readFile(structurePath);
  const pinnedPath=join(install.base,'releases',install.generation,'textbook-structure.json');
  await writeFile(pinnedPath,structureBytes,{mode:0o600});
  const structureSha=sha256(structureBytes);
  const releaseObj=JSON.parse(await readFile(join(install.base,'release.json'),'utf8'));
  releaseObj.textbookStructure={path:pinnedPath,sha256:structureSha};
  await writeFile(join(install.base,'release.json'),JSON.stringify(releaseObj,null,2)+'\n',{mode:0o600});

  const pinned=await loadRuntimeRelease(install.base);
  expect(pinned).not.toBeNull();
  expect(pinned!.textbookStructure).toEqual({path:pinnedPath,sha256:structureSha});
  expect(pinned!.identity.textbookStructureSha256).toBe(structureSha);
});

test('bridge serves {book}-only locally in < 10 ms warm with 0 spawns, merges {book, query}, and routes {query}-only',async()=>{
  const base=join(S,'bridge-calls');
  const install=await makeInstall(base);
  const structureBytes=await readFile(resolve(moduleRoot,'data/textbook-structure.json'));
  const pinnedPath=join(install.base,'releases',install.generation,'textbook-structure.json');
  await writeFile(pinnedPath,structureBytes,{mode:0o600});
  const structureSha=sha256(structureBytes);
  const surface=JSON.parse(await readFile(resolve(moduleRoot,'release/surface.json'),'utf8')) as {tools:{name:string;inputSchema:unknown}[]};
  const catalogSurfaceSchema=surface.tools.find(t=>t.name==='academy_textbook_catalog_get')!.inputSchema;
  const releasePath=join(install.base,'release.json');
  const releaseObj=JSON.parse(await readFile(releasePath,'utf8'));
  const registryRows=JSON.parse(await readFile(releaseObj.registry.path,'utf8')) as any[];
  const updatedRegistry=registryRows.map(r=>r.tool.name==='academy_textbook_catalog_get'?{...r,tool:{...r.tool,inputSchema:catalogSurfaceSchema}}:r);
  const registryBytes=JSON.stringify(updatedRegistry);
  await writeFile(releaseObj.registry.path,registryBytes,{mode:0o600});
  releaseObj.registry.sha256=sha256(registryBytes);
  releaseObj.textbookStructure={path:pinnedPath,sha256:structureSha};
  await writeFile(releasePath,JSON.stringify(releaseObj,null,2)+'\n',{mode:0o600});

  const bridge=await connectBridge(install);
  try{
    const beforeWarmup=sizeOf(install.events);
    const first:any=await bridge.client.callTool({name:'academy_textbook_catalog_get',arguments:{book:'가우스 5-1-2',unit:'6'}});
    expect(linesSince(install.events,beforeWarmup)).toEqual([]);
    expect(first.structuredContent).toMatchObject({status:'observed',sourceRequests:0,coverage:{complete:true},toc:{status:'observed'}});
    expect(first.structuredContent.toc.records[0].book).toBe('가우스 5-1-2');
    expect(first._meta?.['academy/bridgeAudit']).toMatchObject({endpoint:null,upstreamName:null});

    // Warm {book}-only call: < 10 ms, 0 upstream spawns, 0 writes in receipt.
    // The bound (design I5) is judged on the fastest of 7 warm calls, so one
    // scheduler pause on a loaded host does not fail the bound itself.
    const beforeWarm=sizeOf(install.events);
    const warmMs:number[]=[];
    let warm:any;
    for(let i=0;i<7;i++){
      const t0=performance.now();
      warm=await bridge.client.callTool({name:'academy_textbook_catalog_get',arguments:{book:'가우스 5-1-2',unit:'6'}});
      warmMs.push(performance.now()-t0);
    }
    expect(Math.min(...warmMs)).toBeLessThan(10);
    expect(linesSince(install.events,beforeWarm)).toEqual([]);
    expect(warm.structuredContent).toMatchObject({status:'observed',sourceRequests:0,toc:{status:'observed'}});

    const receiptFiles=(await readdir(join(install.base,'receipts'))).filter(f=>f.endsWith('-result.json'));
    expect(receiptFiles.length).toBeGreaterThanOrEqual(2);
    for(const rf of receiptFiles){
      const rec=JSON.parse(await readFile(join(install.base,'receipts',rf),'utf8'));
      expect(rec).toMatchObject({endpoint:null,upstreamName:null,academyWrites:0,parentSends:0,automaticRetryAllowed:false});
    }

    // AJV input validation failure (wrong type / additional property) -> tool_input_invalid, 0 spawns.
    const beforeAjv=sizeOf(install.events);
    const ajvBad:any=await bridge.client.callTool({name:'academy_textbook_catalog_get',arguments:{book:123 as any}});
    expect(ajvBad.isError).toBe(true);
    expect(ajvBad.structuredContent).toMatchObject({status:'blocked',code:'tool_input_invalid'});
    expect(linesSince(install.events,beforeAjv)).toEqual([]);

    // Zod validation failure after AJV passes (whitespace-only book, invalid unit) -> structured invalid_input refusal, 0 spawns.
    const beforeZod=sizeOf(install.events);
    const zodBad:any=await bridge.client.callTool({name:'academy_textbook_catalog_get',arguments:{book:'   '}});
    expect(zodBad.isError).toBeUndefined();
    expect(zodBad.structuredContent).toMatchObject({status:'refused',causeClass:'invalid_input',reasonCode:'invalid_input',contract:'academy.read-failure/1'});
    const zodBadUnit:any=await bridge.client.callTool({name:'academy_textbook_catalog_get',arguments:{book:'가우스 5-1-2',unit:'bad'}});
    expect(zodBadUnit.isError).toBeUndefined();
    expect(zodBadUnit.structuredContent).toMatchObject({status:'refused',causeClass:'invalid_input',reasonCode:'invalid_input',contract:'academy.read-failure/1'});
    expect(linesSince(install.events,beforeZod)).toEqual([]);

    // Combined {book, query} routes upstream once and merges local toc into both structuredContent and content[0].text.
    const beforeCombined=sizeOf(install.events);
    const combined:any=await bridge.client.callTool({name:'academy_textbook_catalog_get',arguments:{book:'가우스 5-1-2',unit:'6',query:'가우스'}});
    expect(linesSince(install.events,beforeCombined)).toHaveLength(1);
    expect(combined.structuredContent).toMatchObject({status:'observed',toc:{status:'observed'}});
    expect(combined.structuredContent.toc.records[0].book).toBe('가우스 5-1-2');
    expect(JSON.parse(combined.content[0].text).toc.records[0].book).toBe('가우스 5-1-2');

    // {query}-only routes upstream without toc.
    const beforeQuery=sizeOf(install.events);
    const queryOnly:any=await bridge.client.callTool({name:'academy_textbook_catalog_get',arguments:{query:'가우스'}});
    expect(linesSince(install.events,beforeQuery)).toHaveLength(1);
    expect(queryOnly.structuredContent.status).toBe('observed');
    expect(queryOnly.structuredContent.toc).toBeUndefined();
  }finally{await bridge.close();}

  // Hash-mismatch refusal when pinned textbookStructure SHA-256 disagrees with file bytes.
  const badBase=join(S,'bridge-bad-hash');
  const badInstall=await makeInstall(badBase);
  const badPinPath=join(badInstall.base,'releases',badInstall.generation,'textbook-structure.json');
  await writeFile(badPinPath,structureBytes,{mode:0o600});
  await chmod(badPinPath,0o600);
  const badRelease=JSON.parse(await readFile(join(badInstall.base,'release.json'),'utf8'));
  badRelease.textbookStructure={path:badPinPath,sha256:'0'.repeat(64)};
  const tmpPtr=join(badInstall.base,'.release.tmp');
  await writeFile(tmpPtr,JSON.stringify(badRelease,null,2)+'\n',{mode:0o600});
  await rename(tmpPtr,join(badInstall.base,'release.json'));
  const badBridge=await connectBridge(badInstall);
  try{
    const beforeHashErr=sizeOf(badInstall.events);
    const refused:any=await badBridge.client.callTool({name:'academy_textbook_catalog_get',arguments:{book:'가우스 5-1-2'}});
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({status:'blocked',code:'label_snapshot_hash_mismatch'});
    expect(linesSince(badInstall.events,beforeHashErr)).toEqual([]);
  }finally{await badBridge.close();}
},60000);
