import {z} from 'zod';
import {academyRoutingDescription} from './routing-context.ts';
import {readOnlyAnnotations} from './contracts.ts';
import type {ToolSurface} from './runtime-release.ts';

// The tools/list of a pinned surface, shared by the bridge (src/neutral-server.ts) and the replay
// server (scripts/eval-replay-server.ts, specs/academy-mcp/eval-replay.md R14), so both list alike.

// No date window gates a read: the placeholder {{admittedDates}} of an older surface renders as `any date`.
export const anyDate='any date';
export const renderAdmittedDates=(text:string)=>text.replaceAll('{{admittedDates}}',anyDate);
/** The bridge's own identity tool. */
export function runtimeIdentityTool(){
 return {name:'academy_runtime_identity',description:academyRoutingDescription('academy_runtime_identity','Inspect the active release graph and loaded bridge digest. Legacy graphs are explicitly incomplete. No source reads or namespace authorization.'),inputSchema:z.toJSONSchema(z.object({}).strict()),annotations:readOnlyAnnotations};
}
/** Each surface entry merged onto its registry tool (annotations included); the surface's text is shown verbatim, only {{admittedDates}} renders. */
export function surfaceListing(surface:ToolSurface,registry:readonly any[],identityTool=runtimeIdentityTool()){
 return surface.map(shown=>{
  const tool=shown.name==='academy_runtime_identity'?identityTool:registry.find((r:any)=>r.tool.name===shown.name)!.tool;
  return {...tool,...(shown.title!==undefined?{title:shown.title}:{}),description:renderAdmittedDates(shown.description),
   inputSchema:shown.inputSchema??tool.inputSchema};
 });
}
