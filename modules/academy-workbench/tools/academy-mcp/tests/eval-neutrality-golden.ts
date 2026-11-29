import {rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {scratch} from './eval-fixtures.ts';
import {neutralityRun} from './eval-neutrality-scenario.ts';

// Writes the golden request transcript of tests/eval-neutrality.test.ts (R6): the neutrality fixture run on the given
// bridge, with ACADEMY_MCP_RECORD_DIR unset. Usage: bun tests/eval-neutrality-golden.ts <bridge entry> <out file>
const [bridge,out]=process.argv.slice(2) as [string,string];
const dir=await scratch('academy-eval-golden-');
try{await writeFile(out,(await neutralityRun(join(dir,'install'),bridge)).requests);}
finally{await rm(dir,{recursive:true,force:true});}
