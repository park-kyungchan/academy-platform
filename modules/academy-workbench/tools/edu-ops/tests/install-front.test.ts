import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve(import.meta.dir, '../../../../../scripts/install-edu-ops.sh');

function run(args: string[], env: Record<string, string> = {}) {
  return Bun.spawnSync(['bash', SCRIPT, ...args], { env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
}

describe('install-edu-ops.sh: the root front runs the installed release bundle', () => {
  test('writes a wrapper that execs bun on the bundle, never a checkout path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'edu-ops-front-'));
    const bundle = join(dir, 'edu-ops.mjs');
    writeFileSync(bundle, "console.log(JSON.stringify({ ok: true, command: 'version' }));\n");
    const target = join(dir, 'bin', 'edu-ops');
    const r = run([target, bundle], { EDU_OPS_BUN_BIN: process.execPath });
    expect(r.exitCode).toBe(0);
    const text = readFileSync(target, 'utf8');
    expect(text).toContain(`exec ${process.execPath} --no-env-file ${bundle} "$@"`);
    expect(text).not.toContain('modules/academy-workbench');
    expect(statSync(target).mode & 0o777).toBe(0o755);
    const v = Bun.spawnSync([target, '--version'], { stdout: 'pipe' });
    expect(JSON.parse(v.stdout.toString()).command).toBe('version');
  });

  test('refuses a missing or relative bundle before writing anything', () => {
    const dir = mkdtempSync(join(tmpdir(), 'edu-ops-front-'));
    const target = join(dir, 'edu-ops');
    const missing = run([target, join(dir, 'none.mjs')], { EDU_OPS_BUN_BIN: process.execPath });
    expect(missing.exitCode).toBe(2);
    expect(missing.stderr.toString()).toContain('edu_ops_bundle_missing');
    const relative = run([target, 'edu-ops.mjs'], { EDU_OPS_BUN_BIN: process.execPath });
    expect(relative.exitCode).toBe(2);
    expect(relative.stderr.toString()).toContain('edu_ops_bundle_not_absolute');
    expect(() => statSync(target)).toThrow();
  });
});
