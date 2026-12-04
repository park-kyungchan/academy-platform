import './network-deny.ts';
import {appendFileSync,chmodSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {McpServer} from '@modelcontextprotocol/server';
import {z} from 'zod';
// Bundled into the packaged owner (the release-graph fixture builds this file), so the surface is imported, not read from a path.
import surface from '../release/surface.json' with {type:'json'};
import {runtimeIdentityConfiguration,registerRuntimeIdentity} from '../src/runtime-identity.ts';
import {installStdioDiagnostics,createAcademyStdioTransport} from '../src/stdio-diagnostics.ts';
// The packaged owner endpoint of the release-graph tests: a synthetic stdio endpoint with a launch-verified runtime identity
// (academy_endpoint_identity) that registers the 21 endpoint tools of the pinned surface (release/surface.json, the bridge's own
// academy_runtime_identity excluded) with permissive schemas. academy_student_get answers like a source read: it records the op `metadata`
// and, by the launch variant, fails with the typed faults the bridge passes through. Usage: <runtime identity words> <events file> [variant].
const identity=await runtimeIdentityConfiguration(process.argv.slice(2));
// The launch still carries the old read-admission arguments of an installed endpoint (accepted, gating nothing); the words after them are ours.
const words:string[]=[];
for(let i=0;i<identity.remainingArgs.length;i++){const arg=identity.remainingArgs[i]!;if(arg==='--dailyrecord-admission'||arg==='--metadata-admission'){i+=2;continue;}words.push(arg);}
const events=words[0]!,variant=words[1]??'normal';
const event=(op:string)=>appendFileSync(events,JSON.stringify({op,pid:process.pid})+'\n');event('start');
const faults:Record<string,{code:string;category:string}>={expired:{code:'source_authentication_failed',category:'authentication'},
  drift:{code:'script_digest_drift',category:'contract_drift'},truncated:{code:'source_response_malformed',category:'malformed_response'}};
const answer=(data:Record<string,unknown>)=>({content:[{type:'text' as const,text:JSON.stringify(data)}],structuredContent:data});
const server=new McpServer({name:'fictional-owner-packaged',version:'1.0.0'});
registerRuntimeIdentity(server,identity.identity);
for(const {name} of surface.tools){
  if(name==='academy_runtime_identity')continue;
  server.registerTool(name,{inputSchema:z.looseObject({}) as unknown as z.ZodObject},(input:any)=>{
    if(name!=='academy_student_get')return answer({status:'observed',tool:name});
    event('metadata');
    if(variant==='receipt-inaccessible')chmodSync(join(dirname(events),'receipts'),0o000);
    const fault=faults[variant];
    if(fault)return answer({status:'unavailable',reasonCode:fault.code,failure:fault,academyWrites:0});
    return answer({status:'observed',scope:{studentId:'77002',lessonDate:input.lessonDate??'today'},student:{studentKey:'77002',displayName:input.studentName??null},academyWrites:0});
  });
}
installStdioDiagnostics(server.server);
await server.connect(createAcademyStdioTransport());
