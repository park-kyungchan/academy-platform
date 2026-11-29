import {setSystemTime} from 'bun:test';
import {createRequire} from 'node:module';

// The preload of specs/academy-mcp/eval-replay.md, Interface "Neutrality fixture": loaded by the bridge and by
// every endpoint process of the neutrality fixture (tests/eval-neutrality.test.ts), at the base and at the head
// alike, before the server modules load. It fixes the clock, gives performance.now a deterministic counter, and
// gives the random functions of node:crypto, Web Crypto and Math.random one deterministic sequence, so time and
// random members (`uniq`, `dummy`, `durationMs`, occurrences) are equal between runs. Measured on bun 1.4.3: an
// assignment to the exports of createRequire(...)('node:crypto') here reaches a later named import of
// `randomUUID` or `randomInt`; syncBuiltinESMExports after the module has loaded does not.
setSystemTime(new Date('2040-01-16T01:00:00.000Z'));
let tick=0;
performance.now=()=>++tick;
process.env.HERDR_PANE_ID='eval-neutrality-pane';

// mulberry32 from a fixed seed: one sequence for every random function.
let state=0x5eed1234;
function next32():number{
 state=(state+0x6d2b79f5)>>>0;
 let t=state;
 t=Math.imul(t^(t>>>15),t|1);
 t^=t+Math.imul(t^(t>>>7),t|61);
 return (t^(t>>>14))>>>0;
}
function fill<T extends ArrayBufferView>(view:T):T{
 const bytes=new Uint8Array(view.buffer,view.byteOffset,view.byteLength);
 for(let i=0;i<bytes.length;i++)bytes[i]=next32()&0xff;
 return view;
}
const randomBytes=(size:number,callback?:(error:Error|null,bytes:Buffer)=>void)=>{
 const bytes=fill(Buffer.alloc(size));
 if(callback){queueMicrotask(()=>callback(null,bytes));return undefined as unknown as Buffer;}
 return bytes;
};
const randomUUID=()=>{
 const b=fill(new Uint8Array(16));
 b[6]=(b[6]!&0x0f)|0x40;b[8]=(b[8]!&0x3f)|0x80;
 const h=[...b].map(x=>x.toString(16).padStart(2,'0')).join('');
 return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
};
function randomInt(a:number,b?:number|((error:Error|null,value:number)=>void),c?:(error:Error|null,value:number)=>void):number{
 const callback=typeof b==='function'?b:c;
 const [min,max]=typeof b==='number'?[a,b]:[0,a];
 const value=min+(next32()%Math.max(1,max-min));
 if(callback){queueMicrotask(()=>callback(null,value));return undefined as unknown as number;}
 return value;
}
const getRandomValues=<T extends ArrayBufferView|null>(view:T):T=>view===null?view:fill(view);

const crypto=createRequire(import.meta.url)('node:crypto');
Object.assign(crypto,{randomBytes,randomUUID,randomInt,getRandomValues});
if(crypto.webcrypto)Object.assign(crypto.webcrypto,{getRandomValues,randomUUID});
Object.assign(globalThis.crypto,{getRandomValues,randomUUID});
Math.random=()=>next32()/4294967296;
