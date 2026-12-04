/** Strict tool input (specs/academy-mcp/tool-surface.md R2, U8 MJ-5): a call that holds a member the tool does not have is refused `invalid_input` naming the unknown
 * member(s) and the valid ones, never answered as if the member were absent (`{student:"…"}` on `academy_student_get` is not "the whole roster").
 * The MCP SDK drops or rejects unknown members before a handler runs, with a protocol error; the endpoint registers every tool through `strictToolRegistration`, which
 * lets the members through the SDK's parse and refuses them in the handler with the structured failure of `academy.read-failure/1`. */
import {z} from 'zod';
import {structuredFailure} from './read-failure.ts';

/** Members the bridge sets itself (`neutral-server.ts` drops any caller value and injects its own): accepted by the runtime schema, never listed as a valid member. */
export const BRIDGE_SET_MEMBERS:readonly string[]=['preResolvedBindings'];
const MEMBER_NAME=/^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** The member names of an object schema (a Zod object or a plain shape), or null for any other schema. */
export function objectMembers(schema:unknown):string[]|null{
  if(schema instanceof z.ZodObject)return Object.keys(schema.shape);
  if(schema!==null&&typeof schema==='object'&&!('_def' in schema)&&!('_zod' in schema)&&Object.values(schema as Record<string,unknown>).every(v=>v instanceof z.ZodType))return Object.keys(schema as object);
  return null;
}
/** The refusal for the unknown members of a call: names only, no value. */
export function unknownMemberFailure(unknown:readonly string[],valid:readonly string[]){
  const safe=(name:string)=>MEMBER_NAME.test(name)?name:'<invalid member name>';
  const listed=[...new Set(unknown.map(safe))].slice(0,16);
  const published=valid.filter(v=>!BRIDGE_SET_MEMBERS.includes(v));
  return {...structuredFailure({status:'refused',causeClass:'invalid_input',reasonCode:'unknown_input_member',checked:listed,
    nextAction:`Unknown member${listed.length===1?'':'s'}: ${listed.join(', ')}. This tool takes only: ${published.length?published.join(', '):'(no members)'}. Fix the name and call again; no member is guessed.`}),
    unknownMembers:listed,validMembers:published,contract:'academy.read-failure/1'};
}
const asResult=(value:unknown)=>{const structuredContent=JSON.parse(JSON.stringify(value)) as Record<string,unknown>;
  return {content:[{type:'text' as const,text:JSON.stringify(structuredContent)}],structuredContent};};

/** `config` and `handler` of one tool, with the unknown-member check in front of the handler; a tool whose schema is not an object is returned unchanged. */
export function strictToolRegistration<C extends {inputSchema?:unknown}>(config:C,handler:(...args:any[])=>unknown):{config:C;handler:(...args:any[])=>unknown}{
  const members=objectMembers(config.inputSchema);
  if(members===null)return {config,handler};
  const shape=config.inputSchema instanceof z.ZodObject?config.inputSchema.shape:config.inputSchema as z.ZodRawShape;
  const valid=new Set(members);
  const loose=z.object(shape).loose();
  return {config:{...config,inputSchema:loose},handler:(input:unknown,...rest:unknown[])=>{
    const given=input!==null&&typeof input==='object'&&!Array.isArray(input)?Object.keys(input as object):[];
    const unknown=given.filter(k=>!valid.has(k));
    if(unknown.length)return asResult(unknownMemberFailure(unknown,members));
    return handler(input,...rest);
  }};
}
