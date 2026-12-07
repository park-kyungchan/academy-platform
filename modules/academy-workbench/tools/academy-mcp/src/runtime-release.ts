import {constants} from 'node:fs';
import {lstat,open,realpath,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {basename,isAbsolute,join} from 'node:path';
import {z} from 'zod';
import {readPinnedLocalBytes} from './item-label-store.ts';
import {accountLockPathOf,artifactPinSchema,verifyEndpointManifest,verifyEndpointLauncher} from './runtime-identity.ts';
import {NON_MCP_ENDPOINTS} from './non-mcp-endpoints.ts';
import {ReleaseBaseUnqualified} from './read-failure.ts';
import {retiredToolNames} from './consolidated-tools.ts';
const paperScopesSchema=z.unknown();

const pin=z.object({path:z.string().refine(isAbsolute),sha256:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
const commonRelease={generation:z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/).refine(value=>value!=='.'&&value!=='..'),routing:pin,endpoints:pin,registry:pin,surface:pin.optional(),textbookStructure:pin.optional()};
const releaseSchema=z.discriminatedUnion('schemaVersion',[
  z.object({schemaVersion:z.literal('academy.mcp-release/1'),...commonRelease}).strict(),
  z.object({schemaVersion:z.literal('academy.mcp-release/2'),...commonRelease,bridge:artifactPinSchema,
    endpointIdentities:z.record(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),artifactPinSchema)}).strict(),
]);
// The admission pin of an earlier release is accepted when present and gates nothing.
const routingSchema=z.object({admissionPath:z.string().refine(isAbsolute).optional(),admissionSha256:z.string().regex(/^[a-f0-9]{64}$/).optional(),paperScopes:paperScopesSchema.optional()}).strict();
const registrySchema=z.array(z.object({endpoint:z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
  upstreamName:z.string().regex(/^[a-z][a-z0-9_]{0,127}$/),
  tool:z.object({name:z.string().regex(/^[a-z][a-z0-9_]{0,127}$/)}).passthrough()}).strict()).max(256);
/** academy.mcp-surface/1: what tools/list shows and the server's instructions. Validation of calls stays with the registry. */
const surfaceSchema=z.object({schemaVersion:z.literal('academy.mcp-surface/1'),tools:z.array(z.object({
  name:z.string(),description:z.string(),title:z.string().optional(),
  inputSchema:z.record(z.string(),z.unknown()).refine(schema=>schema.type==='object').optional()}).strict()).max(257),
  instructions:z.string().refine(text=>Buffer.byteLength(text,'utf8')<=16384).optional()}).strict();
export type ToolSurface=z.infer<typeof surfaceSchema>['tools'];
/** Tools that no endpoint or bridge composition serves any more: `retiredToolNames` of src/consolidated-tools.ts, the one list that both installers
 * (install/registry_surface_install.py, install/loop_install.py) carry too. An earlier registry or surface may still name them; they are dropped so that
 * nothing lists, calls or expects them. The paper endpoints' `class2_academy_paper_headers` alias is a registry name of the retired `paper2` endpoint. */
const retiredTools=new Set<string>(retiredToolNames);
export function withoutRetiredTools<T extends {upstreamName?:string;tool?:{name:string};name?:string}>(entries:readonly T[]):T[]{
  return entries.filter(entry=>!retiredTools.has(entry.upstreamName??'')&&!retiredTools.has(entry.tool?.name??entry.name??''));
}

/** Read the owner-controlled pointer as one bounded regular file. A release is
 * activated by atomically replacing this pointer after all pinned files exist. */
async function readPointer(base:string):Promise<Buffer|null>{
  if(!isAbsolute(base))throw new ReleaseBaseUnqualified('relative_path');
  if(await realpath(base)!==base)throw new ReleaseBaseUnqualified('noncanonical_path');
  const directory=await stat(base),uid=process.getuid?.();
  if(!directory.isDirectory())throw new ReleaseBaseUnqualified('not_directory');
  if((directory.mode&0o022)!==0)throw new ReleaseBaseUnqualified('writable_by_others');
  if(uid!==undefined&&directory.uid!==uid)throw new ReleaseBaseUnqualified('owner_mismatch');
  let file;
  try{file=await open(join(base,'release.json'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}
  try{
    const before=await file.stat({bigint:true});
    if(!before.isFile()||before.nlink!==1n||before.size>65536n||(before.mode&0o022n)!==0n||(uid!==undefined&&before.uid!==BigInt(uid)))throw Error('release_pointer_unqualified');
    const data=Buffer.alloc(Number(before.size)+1),{bytesRead}=await file.read(data,0,data.length,0),after=await file.stat({bigint:true});
    if(BigInt(bytesRead)!==before.size||before.ino!==after.ino||before.size!==after.size||before.mtimeNs!==after.mtimeNs||before.ctimeNs!==after.ctimeNs)
      throw Error('release_pointer_changed');
    return data.subarray(0,bytesRead);
  }finally{await file.close();}
}

const identityMismatch=()=>{throw Error('release_endpoint_identity_mismatch');};
const stringArgs=z.array(z.string());
const wrappedSpec=z.object({argv:stringArgs,pins:z.record(z.string(),z.string())}).strict();
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isJsonArgument=(arg:string)=>/^[\s]*[\[{]/.test(arg);

async function qualifiedLaunch(spec:unknown,ref:z.infer<typeof artifactPinSchema>,manifest:Awaited<ReturnType<typeof verifyEndpointManifest>>['manifest']){
  const parsed=z.object({command:z.string(),args:stringArgs}).safeParse(spec);
  if(!parsed.success)return identityMismatch();
  const {command,args}=parsed.data;
  const entry=manifest.artifacts.find(a=>a.role==='entry')!;
  let argv=args;
  const entryPath=entry.runtimePath??entry.path,manifestPath=manifest.runtimeManifestPath??ref.path;
  const json=args.filter(isJsonArgument);
  let prefixArgs:string[];
  if(manifest.launcher||(json.length&&!args.includes(entryPath))){
    if(json.length!==1||args.at(-1)!==json[0]||!manifest.launcher||manifestPath!==ref.path||
      manifest.artifacts.some(a=>a.runtimePath!==undefined&&a.runtimePath!==a.path))return identityMismatch();
    const launcher=manifest.launcher;
    const pc=manifest.endpoint==='pc_render';
    prefixArgs=args.slice(0,-1);
    const lock=accountLockPathOf(command,prefixArgs);
    if((pc?lock!==null:!lock||lock!==manifest.accountLockPath)||basename(launcher.path)!==(pc?'pc-render-endpoint.py':'native-endpoint-v2.py'))return identityMismatch();
    const executable=pc?[command,...prefixArgs]:prefixArgs.slice(prefixArgs[0]==='--nonblock'?2:5);
    const python=executable[0]==='/usr/bin/python3';
    const launcherArgs=python?executable.slice(executable[1]==='-I'?2:1):executable;
    if(launcherArgs.length!==1||launcherArgs[0]!==launcher.path)return identityMismatch();
    try{
      const [manifestStat,launcherStat]=await Promise.all([lstat(ref.path),lstat(launcher.path)]);
      const mode=manifestStat.mode&0o7777;
      if((mode!==0o644&&mode!==0o444)||(launcherStat.mode&0o022)!==0)return identityMismatch();
      await readPinnedLocalBytes(launcher.path,launcher.sha256);
      const inner=wrappedSpec.parse(JSON.parse(json[0]));
      // Count encoded member names before JSON.parse can collapse a duplicate key.
      const members=[...json[0].matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)].filter(match=>match[1]).length;
      const pins=new Map(manifest.artifacts.map(a=>[a.path,a.sha256]));
      if(pins.has(ref.path)||pins.has(launcher.path))return identityMismatch();
      pins.set(ref.path,ref.sha256);
      if(members!==2+pins.size||Object.keys(inner.pins).length!==pins.size||
        [...pins].some(([path,sha])=>inner.pins[path]!==sha))return identityMismatch();
      argv=inner.argv;
      const prelude=argv.slice(0,argv.indexOf(entryPath));
      if(!pc&&isAbsolute(prelude[0]??'')&&basename(prelude[0])==='bun')prelude.shift();
      if((pc||prelude.length>0)&&(prelude.length!==1||prelude[0]!=='--no-env-file'))return identityMismatch();
    }catch{return identityMismatch();}
  }else{
    prefixArgs=args.slice(0,args.indexOf(entry.runtimePath??entry.path));
  }
  const index=argv.indexOf(entryPath);
  if(index<0||argv.lastIndexOf(entryPath)!==index||argv.filter(a=>a==='--runtime-identity').length!==1||
    argv[index+1]!=='--runtime-identity'||argv[index+2]!==manifestPath||argv[index+3]!==ref.sha256||
    digest(argv.slice(index+4))!==manifest.launchArgumentsSha256)return identityMismatch();
  verifyEndpointLauncher(manifest,command,prefixArgs);
  return {launchArgs:argv.slice(index+4),lockPath:manifest.accountLockPath??accountLockPathOf(command,prefixArgs)};
}

export function dailyrecordLaunchIdentity(spec:{command?:string;args?:string[]}|undefined){
  let args=spec?.args??[];
  try{
    const inner=args.filter(isJsonArgument);
    if(inner.length===1)args=stringArgs.parse(JSON.parse(inner[0]).argv);
  }catch{args=[];}
  return {sessionCacheActive:!!spec&&!args.includes('--no-session-cache'),lockPath:accountLockPathOf(spec?.command??'',spec?.args??[])};
}

export async function loadRuntimeRelease(base:string){
  const pointer=await readPointer(base);if(pointer===null)return null;
  const release=releaseSchema.parse(JSON.parse(pointer.toString('utf8')));
  const read=async(ref:z.infer<typeof pin>)=>JSON.parse((await readPinnedLocalBytes(ref.path,ref.sha256)).bytes.toString('utf8'));
  const [rawRouting,endpoints,rawRegistry,surfaceBytes]=await Promise.all([read(release.routing),read(release.endpoints),read(release.registry),
    release.surface?readPinnedLocalBytes(release.surface.path,release.surface.sha256).then(r=>r.bytes):undefined]);
  const routing=routingSchema.parse(rawRouting);
  const parsedRegistry=registrySchema.parse(rawRegistry);
  if(!endpoints||typeof endpoints!=='object'||Array.isArray(endpoints)||new Set(parsedRegistry.map(r=>r.tool.name)).size!==parsedRegistry.length
    ||parsedRegistry.some(r=>!Object.hasOwn(endpoints,r.endpoint)||NON_MCP_ENDPOINTS.has(r.endpoint)))throw Error('release_payload_unqualified');
  const parsedSurface=surfaceBytes===undefined?undefined:parseSurface(surfaceBytes,parsedRegistry.map(r=>r.tool.name));
  const registry=withoutRetiredTools(parsedRegistry);
  const surface=parsedSurface&&withoutRetiredTools(parsedSurface.tools),instructions=parsedSurface?.instructions;
  const endpointIdentities:Record<string,Awaited<ReturnType<typeof verifyEndpointManifest>>['summary']>={};
  let dailyrecordIdentity=dailyrecordLaunchIdentity(endpoints.dailyrecord);
  if(release.schemaVersion==='academy.mcp-release/2'){
    const accountLocks=new Set<string>();
    try{
      const caller=await realpath(process.argv[1]!);
      if(caller!==release.bridge.path&&caller!==join(base,'releases',release.generation,'direct-probe.mjs'))throw Error('release_bridge_identity_mismatch');
      await readPinnedLocalBytes(release.bridge.path,release.bridge.sha256);
    }catch{throw Error('release_bridge_identity_mismatch');}
    if(JSON.stringify(Object.keys(endpoints).sort())!==JSON.stringify(Object.keys(release.endpointIdentities).sort()))throw Error('release_payload_unqualified');
    for(const [endpoint,ref] of Object.entries(release.endpointIdentities)){
      const verified=await verifyEndpointManifest(ref);
      if(verified.manifest.endpoint!==endpoint)throw Error('release_endpoint_identity_mismatch');
      const launch=await qualifiedLaunch(endpoints[endpoint],ref,verified.manifest);
      if(endpoint==='dailyrecord')dailyrecordIdentity={sessionCacheActive:!launch.launchArgs.includes('--no-session-cache'),lockPath:launch.lockPath};
      if(launch.lockPath&&['dailyrecord','direct_probe','paper1','paper2'].includes(endpoint))accountLocks.add(launch.lockPath);
      endpointIdentities[endpoint]=verified.summary;
    }
    if(accountLocks.size>1)throw Error('release_endpoint_identity_mismatch');
  }
  const after=await readPointer(base);
  if(after===null||createHash('sha256').update(pointer).digest('hex')!==createHash('sha256').update(after).digest('hex'))throw Error('release_pointer_changed');
  return {generation:release.generation,endpoints,registry,endpointIdentities,paperScopes:routing.paperScopes,surface,instructions,
    textbookStructure:release.textbookStructure??null,
    identity:{schemaVersion:release.schemaVersion,generation:release.generation,
      pointerSha256:createHash('sha256').update(pointer).digest('hex'),routingSha256:release.routing.sha256,
      endpointsSha256:release.endpoints.sha256,registrySha256:release.registry.sha256,surfaceSha256:release.surface?.sha256??null,admissionSha256:routing.admissionSha256??null,
      textbookStructureSha256:release.textbookStructure?.sha256??null,
      bridgeSha256:release.schemaVersion==='academy.mcp-release/2'?release.bridge.sha256:null,
      graphQualification:release.schemaVersion==='academy.mcp-release/2'?'artifact_pinned':'legacy_graph_incomplete',
      endpointIdentities:Object.values(endpointIdentities),...dailyrecordIdentity}};
}

/** The pointer of an install and the registry and surface it pins, read and verified as loadRuntimeRelease reads them,
 * without the endpoints and the bridge's own identity (a v2 pointer pins the bridge as argv[1]): the release under test of
 * the replay server (specs/academy-mcp/eval-replay.md R14, R15). */
export async function loadPinnedSurface(base:string){
  const pointer=await readPointer(base);if(pointer===null)throw Error('release_pointer_missing');
  const release=releaseSchema.parse(JSON.parse(pointer.toString('utf8')));
  const parsedRegistry=registrySchema.parse(JSON.parse((await readPinnedLocalBytes(release.registry.path,release.registry.sha256)).bytes.toString('utf8')));
  if(new Set(parsedRegistry.map(r=>r.tool.name)).size!==parsedRegistry.length||parsedRegistry.some(r=>NON_MCP_ENDPOINTS.has(r.endpoint)))throw Error('release_payload_unqualified');
  const parsedSurface=release.surface===undefined?undefined:parseSurface((await readPinnedLocalBytes(release.surface.path,release.surface.sha256)).bytes,parsedRegistry.map(r=>r.tool.name));
  const after=await readPointer(base);
  if(after===null||!after.equals(pointer))throw Error('release_pointer_changed');
  return {generation:release.generation,surfaceSha256:release.surface?.sha256??null,registry:withoutRetiredTools(parsedRegistry),
    surface:parsedSurface&&withoutRetiredTools(parsedSurface.tools),instructions:parsedSurface?.instructions};
}

/** Names are unique and each is a registry tool or the bridge's own identity tool. */
function parseSurface(bytes:Buffer,registryNames:readonly string[]):{tools:ToolSurface;instructions:string|undefined}{
  const known=new Set([...registryNames,'academy_runtime_identity']);
  let surface:z.infer<typeof surfaceSchema>;
  try{surface=surfaceSchema.parse(JSON.parse(bytes.toString('utf8')));}catch{throw Error('release_surface_unqualified');}
  const {tools}=surface;
  if(new Set(tools.map(t=>t.name)).size!==tools.length||tools.some(t=>!known.has(t.name)))throw Error('release_surface_unqualified');
  return {tools,instructions:surface.instructions};
}
