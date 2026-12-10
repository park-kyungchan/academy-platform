import {describe,expect,test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {NativeDailyRecordBackend,runInSessionMode,type OwnerSessionBinding} from '../src/native-dailyrecord-backend.ts';

// specs/academy-mcp/direct-reads.md DR-R5 at the backend: reads and reviews reuse the owner session cache (one bounded re-auth when a
// cached session is stale); a `*_save` call always logs in fresh, never reads the cache and never retries. Invented values only.
class StaleSessionError extends Error {}
const principal={teacherKey:'99001',collegeKey:'88001'};
const admission={teacherId:'99001',teacherLabel:'Invented Teacher',date:'2040-01-04',students:[{studentId:'9101',displayName:'Invented Student'}],sourceBundleSha256:'b'.repeat(64)};
function world(options:{cached?:boolean;staleOnce?:boolean;alwaysStale?:boolean}={}){
 const log:string[]=[];
 let stored=options.cached?{jsessionId:'CACHED'}:null,hydrated=false,failures=options.staleOnce?1:0;
 const cache:OwnerSessionBinding['cache']={read:()=>{log.push('cache.read');return stored;},write:(_p,id)=>{log.push('cache.write:'+id);stored={jsessionId:id};},touch:()=>{log.push('cache.touch');},clear:()=>{log.push('cache.clear');stored=null;}};
 const client={
  authenticate:async()=>{log.push('authenticate');hydrated=true;},
  hydrateSession:(c:{jsessionId:string})=>{log.push('hydrate:'+c.jsessionId);hydrated=true;},
  exportSessionCookie:()=>({jsessionId:'FRESH',path:'/'}),
  close:()=>{log.push('close');hydrated=false;},
  applyCismField:async()=>{log.push('applyCismField');throw new StaleSessionError('direct_stale_session');},
  writeExamGet:async()=>{log.push('writeExamGet');throw new StaleSessionError('direct_stale_session');},
  postTestpageSelectEx:async()=>{log.push('postTestpageSelectEx');throw new StaleSessionError('direct_stale_session');},
  callDirectServlet:async()=>{
   log.push('call');
   if(options.alwaysStale||(failures>0&&log.includes('hydrate:CACHED'))){failures--;throw new StaleSessionError('direct_stale_session');}
   if(!hydrated)throw new Error('not_authenticated');
   return {result:'OK'};
  },
 };
 const backend=new NativeDailyRecordBackend(client as never,admission,()=>({username:'invented',password:'invented'}),null,null,null,null,null,{cache,principal});
 // Every tool call of the server runs in a session mode (`runInSessionMode`); the replay after a re-login is for `read` only (U8 MJ-1).
 const call=(mode:'read'|'write'='read')=>runInSessionMode(mode,()=>backend.entityPorts().entity.reader.callDirectServlet({servletPath:'/servlet/controller.first.RegAppCommandServlet',nameParam:'reqCmd',name:'getStudentList'}));
 return {log,call,backend,client};
}
describe('owner session reuse in the native backend (DR-R5)',()=>{
 test('direct_reads_dr5_warm_session_skips_login',async()=>{
  const w=world({cached:true});
  expect(await w.call()).toEqual({result:'OK'});
  expect(w.log).toEqual(['cache.read','hydrate:CACHED','call','cache.touch']);
 });
 test('direct_reads_dr5_failed_hydrated_call_does_not_touch_session_cache',async()=>{
  const w=world({cached:true});
  (w.client as any).callDirectServlet=async()=>{w.log.push('call');throw new Error('source_http_failed');};
  await expect(w.call()).rejects.toThrow('source_http_failed');
  expect(w.log).toEqual(['cache.read','hydrate:CACHED','call']);
  expect(w.log).not.toContain('cache.touch');
 });
 test('direct_reads_dr5_post_testpage_select_ex_does_not_touch_session_cache',async()=>{
  const w=world({cached:true});
  (w.client as any).postTestpageSelectEx=async()=>{w.log.push('postTestpageSelectEx');return '{"result":"ok"}';};
  const out=await runInSessionMode('read',()=>w.backend.postTestpageSelectEx({p_process:'getWrongAnswerNoteResult',answerNoteResult:'{}'}));
  expect(out).toBe('{"result":"ok"}');
  expect(w.log).toEqual(['cache.read','hydrate:CACHED','postTestpageSelectEx']);
  expect(w.log).not.toContain('cache.touch');
  // A subsequent session-checking read on the same hydrated session DOES touch.
  expect(await w.call()).toEqual({result:'OK'});
  expect(w.log).toEqual(['cache.read','hydrate:CACHED','postTestpageSelectEx','call','cache.touch']);
 });
 test('direct_reads_dr5_cold_cache_logs_in_once_and_stores_the_session',async()=>{
  const w=world();
  await w.call();await w.call();
  expect(w.log.filter(x=>x==='authenticate')).toHaveLength(1);
  expect(w.log).toContain('cache.write:FRESH');
 });
 test('direct_reads_dr5_stale_cached_session_reauths_once_and_retries_the_read_once',async()=>{
  const w=world({cached:true,staleOnce:true});
  expect(await w.call()).toEqual({result:'OK'});
  expect(w.log.filter(x=>x==='authenticate')).toHaveLength(1);
  expect(w.log.filter(x=>x==='call')).toHaveLength(2);
  expect(w.log.indexOf('cache.clear')).toBeLessThan(w.log.indexOf('authenticate'));
  expect(w.log).toContain('cache.write:FRESH');
 });
 test('direct_reads_dr5_a_second_stale_answer_fails_closed_with_one_reauth_only',async()=>{
  const w=world({cached:true,alwaysStale:true});
  await expect(w.call()).rejects.toThrow();
  expect(w.log.filter(x=>x==='authenticate')).toHaveLength(1);
  expect(w.log.filter(x=>x==='call')).toHaveLength(2);
 });
 test('u8_mj1_a_write_method_and_a_call_outside_read_mode_are_never_replayed_after_the_relogin',async()=>{
  // The proxy of the source port: the stale answer of a write method, or of any call that is not in `read` mode, is the answer; no second request, no re-login.
  for(const [label,run] of [
    ['writeExamGet in read mode',(w:ReturnType<typeof world>)=>runInSessionMode('read',()=>(w.backend as never as {client:Record<string,()=>Promise<unknown>>}).client.writeExamGet!())],
    ['applyCismField in read mode',(w:ReturnType<typeof world>)=>runInSessionMode('read',()=>(w.backend as never as {client:Record<string,()=>Promise<unknown>>}).client.applyCismField!())],
  ] as const){
    const w=world({cached:true});
    await w.call();   // hydrates the cached session
    const before=w.log.length;
    await expect(run(w)).rejects.toThrow();
    expect({label,calls:w.log.slice(before).filter(x=>x==='writeExamGet'||x==='applyCismField').length,authenticates:w.log.slice(before).filter(x=>x==='authenticate').length}).toEqual({label,calls:1,authenticates:0});
  }
  // A read call outside any mode (not in a tool call) is not replayed either.
  const w=world({cached:true,staleOnce:true});
  const reader=w.backend.entityPorts().entity.reader;
  await expect(reader.callDirectServlet({servletPath:'/servlet/controller.first.RegAppCommandServlet',nameParam:'reqCmd',name:'getStudentList'})).rejects.toThrow();
  expect(w.log.filter(x=>x==='call')).toHaveLength(1);expect(w.log.filter(x=>x==='authenticate')).toHaveLength(0);
 });
 test('direct_reads_dr5_writes_always_fresh_auth_never_cache_never_retry',async()=>{
  const w=world({cached:true,alwaysStale:true});
  await expect(w.call('write')).rejects.toThrow();
  expect(w.log).not.toContain('cache.read');
  expect(w.log.some(x=>x.startsWith('hydrate'))).toBe(false);
  expect(w.log.filter(x=>x==='authenticate')).toHaveLength(1);
  expect(w.log.filter(x=>x==='call')).toHaveLength(1);
 });
});

// U5 (PC-R2 and DR-R5): the pinned client bundle of the owner endpoint (`nativeDailyRecordConfiguration` imports `AcademyHttpClient` and
// `OwnerSessionCache` from it, and takes the one `from "jsdom"` of it) is built from academyHttpClient.ts with jsdom external.
describe('the pinned client bundle',()=>{
  test('native_session_cache_bundle_build_exports_owner_session_cache_and_one_jsdom_import',async()=>{
    const built=await Bun.build({entrypoints:[resolve(import.meta.dir,'../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts')],target:'bun',external:['jsdom']});
    expect(built.success).toBe(true);
    const source=await built.outputs[0]!.text();
    expect(source.split('from "jsdom"').length).toBe(2);
    const exported=/export\s*\{([^}]*)\}/.exec(source)?.[1]??'';
    for(const name of ['AcademyHttpClient','OwnerSessionCache'])expect(exported).toMatch(new RegExp('(^|[\\s,])(\\w+ as )?'+name+'([\\s,]|$)'));
  });

  test('endpoint_bundles_stay_under_pin_limit_and_never_bundle_jsdom',async()=>{
    const installerPath=resolve(import.meta.dir,'../install/endpoint_install.py');
    const installerSrc=readFileSync(installerPath,'utf8');
    const pinMatch=/^PIN_LIMIT\s*=\s*([0-9]+(?:\s*\*\s*[0-9]+)*)\s*$/m.exec(installerSrc);
    expect(pinMatch).not.toBeNull();
    const pinLimit=pinMatch![1]!.split('*').reduce((acc,part)=>acc*Number(part.trim()),1);
    expect(pinLimit).toBeGreaterThan(0);

    // Allowed jsdom mentions in native-dailyrecord-backend.ts's external loader only (never bundled jsdom code).
    const allowedExternalLoaderLine=(line:string)=>
      line.includes('/opt/data/workspace/dc-gang-a/node_modules/jsdom/lib/api.js')
      ||line.includes('resolve')&&line.includes('jsdom')&&line.includes('../../package.json')
      ||line.includes('from "jsdom"');

    for(const [label,relPath,allowExternalLoader] of [
      ['dailyrecord','../src/dailyrecord-server.ts',true],
      ['direct_probe','../src/direct-probe-server.ts',true],
      ['pc_render','../src/pc-render-server.ts',false],
    ] as const){
      const built=await Bun.build({entrypoints:[resolve(import.meta.dir,relPath)],target:'bun'});
      expect({label,success:built.success}).toEqual({label,success:true});
      const source=await built.outputs[0]!.text();
      const bytes=Buffer.byteLength(source,'utf8');
      expect({label,withinLimit:bytes<=pinLimit,bytes,pinLimit}).toMatchObject({label,withinLimit:true});
      const unexpectedJsdomLines=source.split('\n').filter(line=>/jsdom/i.test(line)&&(!allowExternalLoader||!allowedExternalLoaderLine(line)));
      expect({label,unexpectedJsdomLines:unexpectedJsdomLines.slice(0,5)}).toEqual({label,unexpectedJsdomLines:[]});
      expect({label,hasParse5:/node_modules\/parse5\b/.test(source),hasCssTree:/node_modules\/css-tree\b/.test(source)})
        .toEqual({label,hasParse5:false,hasCssTree:false});
    }
  });
});
