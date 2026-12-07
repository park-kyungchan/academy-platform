import {expect,test} from 'bun:test';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';

// specs/academy-mcp/tool-surface.md R15: a call of a tool that drives the PC executor is
// bounded by max(the launch's bound, 600 s); every other tool keeps the launch's bound.
// The bridge is launched with a 1 s bound; the fictional PC executor tools answer after 3 s,
// the other tool after 30 s (the end of its timed-out call takes up to 2 s more).
const pcExecutorTools=['academy_official_report_get','academy_paper_print_pdf_get','academy_clinic_paper_save'];
const startedPids=async(events:string)=>[...(await readFile(events,'utf8')).matchAll(/^start (\d+)$/gm)].map(m=>Number(m[1]));

test('bridge_pc_executor_tools_get_600_s_upstream_bound_and_others_keep_the_default',async()=>{
  const base=await mkdtemp(resolve(tmpdir(),'academy-pc-bound-synthetic-'));
  const entry=resolve(import.meta.dir,'../src/neutral-server.ts'),deny=resolve(import.meta.dir,'network-deny.ts'),events=resolve(base,'events.txt');
  const env={PATH:process.env.PATH??'/usr/bin:/bin',ACADEMY_MCP_INSTALL_DIR:base,ACADEMY_MCP_UPSTREAM_TIMEOUT_MS:'1000'};
  let client:Client|undefined,transport:StdioClientTransport|undefined;
  try{
    const idFile=resolve(base,'id_invented'),khFile=resolve(base,'known_hosts_invented');
    await writeFile(idFile,'invented\n');await writeFile(khFile,'invented\n');
    await writeFile(resolve(base,'endpoints.json'),JSON.stringify({
      dailyrecord:{command:'flock',
        args:['--wait','5',resolve(base,'account.lock'),process.execPath,'--preload',deny,resolve(import.meta.dir,'pc-bound-upstream-fixture.ts'),events,'3000','30000']},
      pc_render:{command:process.execPath,
        args:['--preload',deny,resolve(import.meta.dir,'../src/pc-render-server.ts'),'--artifacts-root',resolve(base,'artifacts'),'--lock-dir',resolve(base,'locks'),'--pc-executor','tester@pc.invalid',idFile,khFile,'C:\\Program Files (x86)\\otwoline\\studyq\\report']},
    }));
    const discovery=Bun.spawn([process.execPath,'--preload',deny,entry,'--discover'],{env,stdout:'pipe',stderr:'pipe'});
    expect(await discovery.exited).toBe(0);
    client=new Client({name:'fictional-pc-bound-client',version:'1.0.0'});
    transport=new StdioClientTransport({command:process.execPath,args:['--preload',deny,entry],env,stderr:'pipe'});
    await client.connect(transport);
    const tools=(await client.listTools()).tools.map(tool=>tool.name);
    for(const name of [...pcExecutorTools,'academy_student_get'])expect(tools).toContain(name);

    // Each PC executor call outlives the 1 s bound of the launch and still answers.
    for(const name of pcExecutorTools){
      const startedAt=performance.now();
      const answer:any=await client.callTool({name,arguments:{label:'8101'}},{timeout:120000});
      expect(answer.isError).not.toBe(true);
      expect(answer.structuredContent).toEqual({status:'observed',tool:name,label:'8101'});
      expect(performance.now()-startedAt).toBeGreaterThanOrEqual(3000);
    }
    // Every other tool keeps the launch's bound: the bridge ends the call after 1 s, not 30 s.
    const startedAt=performance.now();
    const other:any=await client.callTool({name:'academy_student_get',arguments:{label:'8101'}},{timeout:120000});
    expect(other.structuredContent).toMatchObject({status:'blocked',phase:'upstream',endpoint:'dailyrecord',upstreamName:'academy_student_get',automaticRetryAllowed:false});
    expect(performance.now()-startedAt).toBeLessThan(10000);
    const lines=(await readFile(events,'utf8')).split('\n').filter(line=>line&&!line.startsWith('start '));
    expect(lines).toEqual([...pcExecutorTools.flatMap(name=>[name+' started',name+' ended']),'academy_student_get started']);
  }finally{
    await client?.close();await transport?.close();
    for(const pid of await startedPids(events).catch(()=>[]))try{process.kill(pid,'SIGKILL');}catch{}
    await rm(base,{recursive:true,force:true});
  }
},90000);
