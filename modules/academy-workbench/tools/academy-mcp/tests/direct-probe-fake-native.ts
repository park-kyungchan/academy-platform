// The native endpoint script of the test releases of tests/direct-reads.test.ts: as the host's script does, it checks
// the pins of its JSON argument and runs its argv; the test's `marker` member names a file it writes when it starts,
// so a test sees whether an endpoint was launched at all.
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';

const spec=JSON.parse(process.argv.at(-1)!) as {argv:string[];pins:Record<string,string>;marker?:string};
if(spec.marker)writeFileSync(spec.marker,'launched\n',{flag:'a'});
for(const [path,sha256] of Object.entries(spec.pins)){
 if(createHash('sha256').update(readFileSync(path)).digest('hex')!==sha256){process.stderr.write('pin_mismatch\n');process.exit(2);}
}
const child=Bun.spawn(spec.argv,{stdin:'inherit',stdout:'inherit',stderr:'inherit'});
process.exit(await child.exited);
