/** Bundles the dailyrecord and read-only direct probe endpoints for Bun.
 * Usage: bun run build:endpoints <out dir>  (relative to this package's directory, or absolute)
 * The accepted output directory is `modules/academy-workbench/.local/<name>/src/`.
 * Outputs: `dailyrecord-server.js` and `direct-probe-server.js`. */
import {basename,dirname,resolve} from 'node:path';

const packageRoot=resolve(import.meta.dir,'..');
const workbenchRoot=resolve(packageRoot,'../..');
const args=process.argv.slice(2);
function refuse(code:string):never{process.stderr.write(code+'\n');process.exit(2);}
if(args.length!==1||!args[0])refuse('build_endpoints_usage: bun run build:endpoints <modules/academy-workbench/.local/<name>/src>');
const out=resolve(process.cwd(),args[0]);
const name=basename(dirname(out));
if(basename(out)!=='src'||dirname(dirname(out))!==resolve(workbenchRoot,'.local')||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name))
 refuse('build_endpoints_out_dir_refused: the out directory must be modules/academy-workbench/.local/<name>/src');

const result=await Bun.build({
 entrypoints:[resolve(packageRoot,'src/dailyrecord-server.ts'),resolve(packageRoot,'src/direct-probe-server.ts')],
 root:resolve(packageRoot,'src'),outdir:out,target:'bun',
});
if(!result.success){for(const log of result.logs)console.error(String(log));refuse('build_endpoints_failed');}
console.log(JSON.stringify({outDir:`.local/${name}/src`,outputs:result.outputs.map(o=>basename(o.path)).sort()}));
