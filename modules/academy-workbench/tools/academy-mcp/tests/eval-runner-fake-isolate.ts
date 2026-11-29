import {appendFileSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

// The fake isolate program of tests/eval-runner.test.ts, in place of `unshare`: it never runs the namespace script and never
// mounts. Called as the runner calls unshare,
//   --mount --propagation private -- /bin/sh <namespace script> <copy> <output dir> <target> <tmpfs dir>... -- <claude argv>...
// it records its argv, then acts as $EVAL_RUNNER_TEST_ROOT/isolate-mode says: `unshare` exits 1 writing nothing (a failed
// unshare), `bind` and `tmpfs` write the namespace script's failure causes, and the default writes `ok` and runs claude in the
// copy, as the namespace script does at the bind-mounted path.
const argv=process.argv.slice(2),root=process.env.EVAL_RUNNER_TEST_ROOT!;
appendFileSync(join(root,'isolate.jsonl'),JSON.stringify(argv)+'\n');
const mode=existsSync(join(root,'isolate-mode'))?readFileSync(join(root,'isolate-mode'),'utf8').trim():'ok';
const rest=argv.slice(argv.indexOf('--')+1);
const copy=rest[2]!,out=rest[3]!,claude=rest.slice(rest.indexOf('--',5)+1);
if(mode==='unshare')process.exit(1);
if(mode==='bind'||mode==='tmpfs'){writeFileSync(join(out,'isolation'),mode==='bind'?'bind_mount_failed\n':'tmpfs_missing\n');process.exit(97);}
writeFileSync(join(out,'isolation'),'ok\n');
const child=Bun.spawn(claude,{cwd:copy,env:process.env,stdin:'inherit',stdout:'inherit',stderr:'inherit'});
process.exit(await child.exited);
