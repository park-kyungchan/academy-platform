import {academyRoutingDescription} from './routing-context.ts';
import {createHash} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import {basename,isAbsolute} from 'node:path';
import {z} from 'zod';
import type {McpServer} from '@modelcontextprotocol/server';
import {readPinnedLocalBytes} from './item-label-store.ts';
import {readOnlyAnnotations} from './contracts.ts';

export const artifactPinSchema=z.object({path:z.string().refine(isAbsolute),sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export const endpointIdentitySchema=z.object({schemaVersion:z.literal('academy.endpoint-identity/1'),
  endpoint:z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),semanticContractVersion:z.string().regex(/^[A-Za-z0-9._/-]{1,100}$/),
  launchArgumentsSha256:z.string().regex(/^[a-f0-9]{64}$/),
  launchPrefixSha256:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  accountLockPath:z.string().refine(isAbsolute).optional(),
  launcher:artifactPinSchema.optional(),
  runtimeManifestPath:z.string().refine(isAbsolute).optional(),
  artifacts:z.array(artifactPinSchema.extend({runtimePath:z.string().refine(isAbsolute).optional(),role:z.enum(['entry','source','policy','admission','config','dependency'])})).min(1).max(128),
}).strict().refine(v=>v.artifacts.filter(a=>a.role==='entry').length===1,'one_endpoint_entry_required')
  .refine(v=>!v.artifacts.some(a=>a.runtimePath!==undefined)||v.runtimeManifestPath!==undefined,'runtime_manifest_path_required')
  .refine(v=>v.runtimeManifestPath===undefined||v.launchPrefixSha256!==undefined,'runtime_launcher_pin_required')
  .refine(v=>v.endpoint==='pc_render'?v.accountLockPath===undefined:!v.launcher||v.accountLockPath!==undefined,'account_lock_mismatch')
  .refine(v=>{
    const paths=new Set<string>();
    for(const artifact of v.artifacts){
      for(const path of new Set([artifact.path,artifact.runtimePath??artifact.path])){
        if(paths.has(path))return false;
        paths.add(path);
      }
    }
    return true;
  },'duplicate_endpoint_artifact');
/** The account-lock prefix of an endpoint launch (specs/academy-mcp/direct-key-lookup.md R10):
 * `flock --nonblock <lock>` (the earlier form), or `flock --wait 45 --conflict-exit-code 75 <lock>`
 * with the two options in either order, whose exit 75 the bridge reports as owner_account_busy. */
export function accountLockPrefix(prefixArgs:readonly string[],lockPath:string):boolean{
  const head=prefixArgs.slice(0,5).join('\0');
  return prefixArgs[1]===lockPath&&prefixArgs[0]==='--nonblock'
    ||prefixArgs[4]===lockPath&&[['--wait','45','--conflict-exit-code','75'],['--conflict-exit-code','75','--wait','45']].some(form=>head===[...form,lockPath].join('\0'));
}
export function accountLockPathOf(command:string,args:readonly string[]):string|null{
  const lock=args[0]==='--nonblock'?args[1]:args[4];
  return command==='/usr/bin/flock'&&lock&&isAbsolute(lock)&&accountLockPrefix(args,lock)?lock:null;
}
export function verifyEndpointLauncher(manifest:z.infer<typeof endpointIdentitySchema>,command:string,prefixArgs:string[]){
  if(manifest.launchPrefixSha256&&createHash('sha256').update(JSON.stringify({command,prefixArgs})).digest('hex')!==manifest.launchPrefixSha256)throw Error('release_endpoint_identity_mismatch');
  if(manifest.accountLockPath&&(command!=='/usr/bin/flock'||!accountLockPrefix(prefixArgs,manifest.accountLockPath)))throw Error('release_endpoint_identity_mismatch');
  if(manifest.endpoint==='pc_render'&&[command,...prefixArgs].some(arg=>basename(arg)==='flock'))throw Error('release_endpoint_identity_mismatch');
  if(manifest.endpoint==='direct_probe'&&(command!=='/usr/bin/flock'||!manifest.accountLockPath||
    JSON.stringify(prefixArgs.slice(0,5))!==JSON.stringify(['--wait','45','--conflict-exit-code','75',manifest.accountLockPath])))throw Error('release_endpoint_identity_mismatch');
}
export async function verifyEndpointManifest(ref:z.infer<typeof artifactPinSchema>,environment:'host'|'runtime'='host'){
  const bytes=await readPinnedLocalBytes(ref.path,ref.sha256),manifest=endpointIdentitySchema.parse(JSON.parse(bytes.bytes.toString('utf8')));
  if(environment==='runtime'&&manifest.runtimeManifestPath!==undefined&&manifest.runtimeManifestPath!==ref.path)throw Error('release_endpoint_identity_mismatch');
  for(const artifact of manifest.artifacts){
    try{await readPinnedLocalBytes(environment==='runtime'?(artifact.runtimePath??artifact.path):artifact.path,artifact.sha256);}catch{throw Error('release_artifact_mismatch');}
  }
  return {manifest,summary:{status:'qualified' as const,endpoint:manifest.endpoint,semanticContractVersion:manifest.semanticContractVersion,
    manifestSha256:ref.sha256,launchArgumentsSha256:manifest.launchArgumentsSha256,...(manifest.launchPrefixSha256?{launchPrefixSha256:manifest.launchPrefixSha256}:{}),artifacts:manifest.artifacts.map(({role,sha256})=>({role,sha256}))}};
}
export async function runtimeIdentityConfiguration(args:readonly string[]){
  const remainingArgs:string[]=[];let identity:Awaited<ReturnType<typeof verifyEndpointManifest>>|null=null;
  for(let i=0;i<args.length;i++){
    if(args[i]!=='--runtime-identity'){remainingArgs.push(args[i]);continue;}
    if(identity||i+2>=args.length)throw Error('release_endpoint_identity_mismatch');
    identity=await verifyEndpointManifest(artifactPinSchema.parse({path:args[i+1],sha256:args[i+2]}),'runtime');i+=2;
    const entry=identity.manifest.artifacts.find(a=>a.role==='entry')!;
    if((entry.runtimePath??entry.path)!==await realpath(process.argv[1]!))throw Error('release_endpoint_identity_mismatch');
  }
  if(identity){
    if(createHash('sha256').update(JSON.stringify(remainingArgs)).digest('hex')!==identity.manifest.launchArgumentsSha256)throw Error('release_endpoint_identity_mismatch');
    const requirePin=(path:string,digest:string)=>{
      if(!identity!.manifest.artifacts.some(a=>(a.runtimePath??a.path)===path&&a.sha256===digest))throw Error('release_endpoint_identity_mismatch');
    };
    const onePair=new Set(['--metadata-admission','--dailyrecord-admission','--dailyrecord-native']);
    const twoPairs=new Set(['--dailyrecord-policy','--dailyrecord-learning']);
    for(let i=0;i<remainingArgs.length;i++){
      if(onePair.has(remainingArgs[i])||twoPairs.has(remainingArgs[i]))requirePin(remainingArgs[i+1],remainingArgs[i+2]);
      if(twoPairs.has(remainingArgs[i]))requirePin(remainingArgs[i+3],remainingArgs[i+4]);
    }
  }
  return {remainingArgs,identity};
}
export function registerRuntimeIdentity(server:McpServer,identity:Awaited<ReturnType<typeof runtimeIdentityConfiguration>>['identity']){
  server.registerTool('academy_endpoint_identity',{title:'Inspect exact owner endpoint build and contract identity',
    description:academyRoutingDescription('academy_endpoint_identity','Launch-verified artifact digests only. This is release evidence, never namespace authorization or proof of live source freshness.'),
    inputSchema:z.object({}).strict(),annotations:readOnlyAnnotations},()=>{
    const structuredContent=identity?.summary??{status:'unqualified',reasonCode:'endpoint_identity_not_configured'};
    return {content:[{type:'text' as const,text:JSON.stringify(structuredContent)}],structuredContent};
  });
}
