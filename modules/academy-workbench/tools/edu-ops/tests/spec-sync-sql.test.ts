import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AcademyReadCache, type OntIndexRunner } from '../src/cache.ts';
import { runCli } from '../src/cli.ts';
import { EXIT_OK, EXIT_UNAVAILABLE } from '../src/types.ts';

// All values are invented; no network, LMS, live store or credential is reached.
const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'edu-ops-sync-sql-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// spec: specs/edu-ops/cli-and-cache.md#R8
describe('edu_ops_r8_native_sql_functions_fast_path', () => {
  test('edu_ops_r8_native_sql_functions_fast_path: composite reads answer locally with no transport request', async () => {
    const storeDir = tmp();
    const cache = new AcademyReadCache({ storeDir });
    try {
      cache.upsertAssessmentResults([
        {
          student_id: '77001', ass_no: 'a1', test_gubun: null, testing_no: 't1', paper_no: 'p1',
          paper_title: 'Synthetic Paper', taken_date: '2026-10-10', score: 80, correct_count: 8,
          item_count: 10, wrong_ordinals: '3,5', teacher_id: 'tch-1',
        },
        {
          student_id: '77001', ass_no: 'a2', test_gubun: null, testing_no: 't2', paper_no: null,
          paper_title: 'Clean Paper', taken_date: '2026-10-12', score: 100, correct_count: 10,
          item_count: 10, wrong_ordinals: '', teacher_id: 'tch-1',
        },
      ]);
      cache.upsertAlimtalkDispatches([
        {
          alim_key: '9001', student_id: '77001', report_seq: '1', report_date: '2026-10-15',
          is_reserve: false, sent_datetime: '2026-10-15T09:00:00', status: 'sent',
          template_kind: null, teacher_id: 'tch-1',
        },
      ]);

      const brief = cache.sqlStudentCacheBrief('77001');
      expect(brief.student_id).toBe('77001');
      expect(brief.assessments_count).toBe(2);
      expect(brief.latest_assessment_date).toBe('2026-10-12');
      expect(brief.alimtalk_count).toBe(1);

      const wrong = cache.sqlStudentWrongBank('77001');
      expect(wrong).toHaveLength(1);
      expect(wrong[0]!.wrong_ordinals).toBe('3,5');
      expect(cache.sqlStudentWrongBank('77001', '2026-10-11')).toHaveLength(0);

      const dedup = cache.sqlAlimtalkDedupCheck('77001', '2026-10-15');
      expect(dedup.map((r) => r.alim_key)).toEqual(['9001']);
      expect(cache.sqlAlimtalkDedupCheck('77001', '2026-10-16')).toHaveLength(0);

      expect(Array.isArray(cache.sqlCacheTierHealth())).toBe(true);
    } finally {
      cache.close();
    }

    // the brief command reads through sql_student_cache_brief; a counting transport must see no request
    const requests: string[] = [];
    const out = await runCli(['brief', '77001', '--store-dir', storeDir], {
      storeDir,
      principal: { teacherLabel: 'Synthetic Teacher', teacherKey: '99001', collegeKey: '88001' },
      credential: () => ({ username: 'synthetic-teacher', password: ['syn', 'pw'].join('-') }),
      transport: async (url) => {
        requests.push(String(url));
        return new Response('', { status: 500 });
      },
      now: () => Date.parse('2026-10-15T01:00:00Z'),
    });
    expect(out.exitCode).toBe(EXIT_OK);
    const json = JSON.parse(out.stdout);
    expect(json.cache.lmsCalls).toBe(0);
    expect(json.data.cacheBrief.assessments_count).toBe(2);
    expect(requests).toHaveLength(0);
  });
});

// spec: specs/edu-ops/cli-and-cache.md#R9
describe('edu_ops_r9_sync_atomic_spool_and_watermark_commit', () => {
  const commit = (cache: AcademyReadCache, value: string) =>
    cache.commitSpoolAndWatermark({
      source: 'item_bank_entry',
      scopeKey: 'cl1_3',
      partitionName: 'cl1_3',
      watermarkValue: value,
      records: [{ exam_no: '1234567' }],
    });

  test('edu_ops_r9_sync_atomic_spool_and_watermark_commit: spool is 0600, index precedes watermark, failed index keeps prior watermark', () => {
    const storeDir = tmp();
    const order: string[] = [];
    let fail = false;
    const runner: OntIndexRunner = {
      indexSource: () => {
        order.push('index');
        return fail ? { exitCode: 1, stderr: 'simulated' } : { exitCode: 0, stderr: '' };
      },
      recordWatermark: () => {
        order.push('watermark');
        return { exitCode: 0, stderr: '' };
      },
    };
    const cache = new AcademyReadCache({ storeDir, ontRunner: runner });
    try {
      const ok = commit(cache, '2026-10-01');
      expect(order).toEqual(['index', 'watermark']);
      expect(lstatSync(ok.spoolPath).mode & 0o777).toBe(0o600);
      expect(readFileSync(ok.spoolPath, 'utf8')).toContain('1234567');

      fail = true;
      order.length = 0;
      let code = '';
      let exit = 0;
      try {
        commit(cache, '2026-11-01');
      } catch (e) {
        code = (e as { reasonCode: string }).reasonCode;
        exit = (e as { exitCode: number }).exitCode;
      }
      expect(code).toBe('index_failed');
      expect(exit).toBe(EXIT_UNAVAILABLE);
      expect(order).toEqual(['index']); // watermark never applied
      const health = cache.sqlCacheTierHealth().filter((r) => r.entity_kind === 'item_bank_entry');
      expect(health).toHaveLength(1);
      expect(health[0]!.watermark_value).toBe('2026-10-01');
      const leftovers = readdirSync(join(storeDir, 'spool', 'item_bank_entry')).filter((n) => n.includes('.tmp.'));
      expect(leftovers).toHaveLength(0);
      expect(existsSync(ok.spoolPath)).toBe(true);
    } finally {
      cache.close();
    }
  });
});
