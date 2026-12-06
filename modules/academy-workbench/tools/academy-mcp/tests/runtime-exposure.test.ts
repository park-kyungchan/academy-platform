import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const manifest = JSON.parse(readFileSync(join(root, 'docs/runtime-exposure-manifest.json'), 'utf8'));

/** The published surface of the bridge (release/surface.json): the tools a runtime sees. */
function publishedTools(): string[] {
  const surface = JSON.parse(readFileSync(join(root, 'release/surface.json'), 'utf8')) as { tools: { name: string }[] };
  return surface.tools.map((t) => t.name).sort();
}

// Hermes dc-gang-a-dev profile toolset names observed 2026-10-26 (config.yaml
// platform/known toolsets; names only). Academy tools must not collide (P6).
const HERMES_TOOLSETS = ['browser','clarify','code_execution','computer_use','connections','context_engine','cronjob','delegation','discord','discord_admin','file','image_gen','kanban','memory','project','session_search','skills','spotify','stt','terminal','todo','tts','video','video_gen','vision','web','x_search','yuanbao','a2a','native_task_controls'];
const HERMES_MCP_SERVERS = ['cloudflare','vercel','github'];

describe('runtime exposure manifest (P2)', () => {
  test('no collision with Hermes toolsets or MCP server names', () => {
    for (const t of manifest.tools) {
      expect(HERMES_TOOLSETS).not.toContain(t.name);
      expect(HERMES_MCP_SERVERS).not.toContain(t.name);
    }
  });
  test('manifest matches the 23 published tools of release/surface.json exactly', () => {
    const declared = manifest.tools.map((t: { name: string }) => t.name).sort();
    expect(declared).toEqual(publishedTools());
    expect(declared).toHaveLength(23);
    for (const retired of ['academy_student_history_get', 'academy_query', 'academy_textbook_toc_get', 'academy_lms_schedule_get']) expect(declared).not.toContain(retired);
  });
  test('reads are open and exact reviewed source writes stay gated', () => {
    for (const t of manifest.tools) {
      if (['academy_dailyrecord_save','academy_cism_weekly_save','academy_clinic_paper_save','academy_exam_paper_save'].includes(t.name)) {
        expect(t.class).toBe('write');
        expect(t.exposure).toBe('gated_save_admission');
        continue;
      }
      expect(t.class).toBe('read');
      expect(t.exposure).toBe('open');
    }
    expect(manifest.closedUntilAttribution).toEqual([]);
  });
});
