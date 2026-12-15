import {describe,expect,test} from 'bun:test';
import {cpSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,readlinkSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';

// The Academy skills under content/skills (installed by scripts/install-content.sh from content/SHA256SUMS): no credential,
// phone number, e-mail address or Drive folder ID; no tool of the retired academy_operations MCP outside a retirement notice;
// the Drive filing workflow named with the edu-ops paths. Ported from the retired academy-mcp tests/skills-content.test.ts
// (U7/U8) when the MCP was retired; every install here goes into a disposable directory, never /root/.agents/skills.
const repo=resolve(import.meta.dir,'../../../../..');
const skillsDir=resolve(repo,'content/skills');
const files=(dir:string):string[]=>readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(join(dir,e.name)):[join(dir,e.name)]);
const allSkillFiles=files(skillsDir);
const skillMd=readdirSync(skillsDir).filter(d=>d.startsWith('academy-')).map(d=>({dir:d,text:readFileSync(join(skillsDir,d,'SKILL.md'),'utf8')}));
const script=resolve(repo,'scripts/install-content.sh');
const run=(cmd:string,args:string[],env:Record<string,string>={})=>{
  const r=spawnSync(cmd,args,{encoding:'utf8',env:{...process.env,AP_CLAUDE_SKILLS_DIR:'',AP_GEMINI_SKILLS_DIR:'',...env}});
  return {code:r.status,out:r.stdout,err:r.stderr};
};
/** A throw-away copy of the script and content/, so that a drift can be made without touching the checkout. */
const sandbox=()=>{
  const dir=mkdtempSync(join(tmpdir(),'u7-content-'));
  mkdirSync(join(dir,'scripts'));cpSync(script,join(dir,'scripts/install-content.sh'));cpSync(resolve(repo,'content'),join(dir,'content'),{recursive:true});
  return {dir,sh:join(dir,'scripts/install-content.sh')};
};
/** The 24 tools of the retired academy_operations MCP (its release/surface.json at academy-platform 69b783f1). */
const RETIRED_MCP_TOOLS=["academy_runtime_identity","academy_student_brief_get","academy_student_get","academy_textbook_results_get","academy_assessment_results_get","academy_paper_get","academy_item_info_get","academy_textbook_catalog_get","academy_prestudy_get","academy_dailyrecord_get","academy_dailyrecord_review","academy_dailyrecord_save","academy_cism_get","academy_cism_weekly_review","academy_cism_weekly_save","academy_attendance_get","academy_alimtalk_get","academy_book_report_get","academy_official_report_get","academy_paper_print_pdf_get","academy_clinic_paper_review","academy_clinic_paper_save","academy_exam_paper_review","academy_exam_paper_save"];

describe('academy skills content',()=>{
  test('skills_hold_no_credential_or_private_identifier',()=>{
    for(const f of allSkillFiles){
      const text=readFileSync(f,'utf8');
      expect({f,found:/(?:password|secret|token|refresh_token|client_secret)\s*[=:]\s*\S{8,}/i.test(text)}).toEqual({f,found:false});
      expect({f,found:/\b01[016789]-?\d{3,4}-?\d{4}\b/.test(text)}).toEqual({f,found:false});
      // No e-mail address and no Drive folder ID (a 28 to 44 character base64url word that starts with `1`): the IDs live in the host-owned config file.
      expect({f,found:/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/.test(text)}).toEqual({f,found:false});
      expect({f,found:/(?<![A-Za-z0-9_-])1[A-Za-z0-9_-]{27,43}(?![A-Za-z0-9_-])/.test(text)}).toEqual({f,found:false});
      expect({f,found:text.includes('/home/')}).toEqual({f,found:false});
    }
  });
  test('skills_name_a_retired_mcp_tool_only_in_a_retirement_notice',()=>{
    for(const f of allSkillFiles){
      for(const line of readFileSync(f,'utf8').split('\n')){
        const named=RETIRED_MCP_TOOLS.filter(t=>new RegExp(`\\b${t}\\b`).test(line));
        if(named.length)expect({f,line,notice:/retired/i.test(line)}).toEqual({f,line,notice:true});
      }
    }
  });
  test('skills_name_no_path_of_the_retired_mcp_host',()=>{
    for(const f of allSkillFiles){
      const text=readFileSync(f,'utf8');
      for(const p of ['/usr/local/lib/academy-mcp','/root/.config/academy-mcp','academy-mcp-host-','scripts/academy-mcp-installed.sh'])
        expect({f,p,found:text.includes(p)}).toEqual({f,p,found:false});
    }
  });
  test('lesson_day_skill_documents_the_book_report_to_drive_workflow',()=>{
    const text=skillMd.find(s=>s.dir==='academy-lesson-day')!.text;
    for(const word of ['academy-gdrive-upload','no `--config`','/root/.config/rclone/rclone.conf','test_override_refused','[gdrive-academy]','01-학원/01-리포트/01-교재 학습','<configured-drive-folder-id>','/root/.config/edu-ops/gdrive-folders.json','gdrive_folders_config_missing','`Size`'])expect(text).toContain(word);
  });
  test('lesson_day_skill_documents_the_refusal_contract',()=>{
    const text=skillMd.find(s=>s.dir==='academy-lesson-day')!.text;
    for(const word of ['causeClass','checked','nextAction','reasonCode','system_error','parser_drift','permission_block','no_data','invalid_input'])expect(text).toContain(word);
  });
});

describe('content/SHA256SUMS and scripts/install-content.sh',()=>{
  test('the_manifest_lists_every_file_under_content_skills_once',()=>{
    const lines=readFileSync(resolve(repo,'content/SHA256SUMS'),'utf8').trim().split('\n');
    for(const l of lines)expect(l).toMatch(/^[0-9a-f]{64} {2}skills\/academy-[a-z0-9-]+\/[A-Za-z0-9._\/-]+$/);
    const listed=lines.map(l=>l.slice(66)).sort();
    expect(listed).toEqual(allSkillFiles.map(f=>f.slice(resolve(repo,'content').length+1)).sort());
    expect(new Set(listed).size).toBe(listed.length);
  });
  test('check_passes_on_the_checkout',()=>{
    const r=run(script,['--check']);
    expect({code:r.code,err:r.err}).toEqual({code:0,err:''});
    expect(r.out).toContain('check ok');
  });
  test('check_fails_on_a_changed_file_an_uncovered_file_and_a_missing_file',()=>{
    const a=sandbox();
    try{
      expect(run(a.sh,['--check']).code).toBe(0);
      writeFileSync(join(a.dir,'content/skills/academy-lesson-day/SKILL.md'),readFileSync(join(a.dir,'content/skills/academy-lesson-day/SKILL.md'),'utf8')+'\ndrift\n');
      const changed=run(a.sh,['--check']);
      expect(changed.code).toBe(1);expect(changed.err).toContain('drift');
      cpSync(resolve(repo,'content/skills/academy-lesson-day/SKILL.md'),join(a.dir,'content/skills/academy-lesson-day/SKILL.md'));
      expect(run(a.sh,['--check']).code).toBe(0);
      writeFileSync(join(a.dir,'content/skills/academy-lesson-day/extra.md'),'new\n');
      const extra=run(a.sh,['--check']);
      expect(extra.code).toBe(1);expect(extra.err).toContain('not covered by the manifest: skills/academy-lesson-day/extra.md');
      rmSync(join(a.dir,'content/skills/academy-lesson-day/extra.md'));
      rmSync(join(a.dir,'content/skills/academy-counseling/SKILL.md'));
      expect(run(a.sh,['--check']).code).toBe(1);
    }finally{rmSync(a.dir,{recursive:true,force:true});}
  });
  test('install_into_a_temp_dir_is_atomic_verified_and_leaves_unmanaged_skills_alone',()=>{
    const a=sandbox(),t=mkdtempSync(join(tmpdir(),'u7-target-'));
    try{
      mkdirSync(join(t,'herdr'));writeFileSync(join(t,'herdr/SKILL.md'),'unmanaged\n');
      mkdirSync(join(t,'academy-retired'));writeFileSync(join(t,'academy-retired/SKILL.md'),'old\n');
      writeFileSync(join(t,'.academy-content-paths'),'academy-retired\n');
      mkdirSync(join(t,'academy-lesson-day'));writeFileSync(join(t,'academy-lesson-day/SKILL.md'),'stale\n');
      const r=run(a.sh,['--target',t]);
      expect({code:r.code,err:r.err}).toEqual({code:0,err:''});
      expect(r.out).toContain('skills=5 retired=1');
      for(const f of allSkillFiles){
        const rel=f.slice(skillsDir.length+1);
        expect(readFileSync(join(t,rel),'utf8')).toBe(readFileSync(f,'utf8'));
      }
      expect(readFileSync(join(t,'herdr/SKILL.md'),'utf8')).toBe('unmanaged\n');
      expect(existsSync(join(t,'academy-retired'))).toBe(false);
      expect(readdirSync(t).filter(n=>n.startsWith('.new-')||n.startsWith('.old-'))).toEqual([]);
      expect(readFileSync(join(t,'.academy-content-paths'),'utf8').trim().split('\n')).toEqual(['academy-counseling','academy-dailyrecord-authoring','academy-item-selection','academy-lesson-day','academy-prestudy-review']);
      // A second install is the same content and changes nothing; no link is made without --sync-links.
      expect(run(a.sh,['--target',t]).code).toBe(0);
      expect(readdirSync(t).sort()).toEqual(['.academy-content-paths','academy-counseling','academy-dailyrecord-authoring','academy-item-selection','academy-lesson-day','academy-prestudy-review','herdr']);
    }finally{rmSync(a.dir,{recursive:true,force:true});rmSync(t,{recursive:true,force:true});}
  });
  test('install_refuses_a_drifted_content_and_changes_nothing',()=>{
    const a=sandbox(),t=mkdtempSync(join(tmpdir(),'u7-target-'));
    try{
      mkdirSync(join(t,'academy-lesson-day'));writeFileSync(join(t,'academy-lesson-day/SKILL.md'),'kept\n');
      writeFileSync(join(a.dir,'content/skills/academy-prestudy-review/SKILL.md'),'tampered\n');
      const r=run(a.sh,['--target',t]);
      expect(r.code).toBe(1);
      expect(readFileSync(join(t,'academy-lesson-day/SKILL.md'),'utf8')).toBe('kept\n');
      expect(readdirSync(t)).toEqual(['academy-lesson-day']);
    }finally{rmSync(a.dir,{recursive:true,force:true});rmSync(t,{recursive:true,force:true});}
  });
  test('sync_links_links_only_managed_skills_into_disposable_cli_dirs',()=>{
    const a=sandbox(),t=mkdtempSync(join(tmpdir(),'u7-target-'));
    const claude=join(t,'cli/claude'),gemini=join(t,'cli/gemini'),dst=join(t,'skills');
    try{
      mkdirSync(claude,{recursive:true});mkdirSync(join(claude,'lead'));
      const r=run(a.sh,['--target',dst,'--sync-links'],{AP_CLAUDE_SKILLS_DIR:claude,AP_GEMINI_SKILLS_DIR:gemini});
      expect({code:r.code,err:r.err}).toEqual({code:0,err:''});
      for(const dir of [claude,gemini]){
        expect(lstatSync(join(dir,'academy-lesson-day')).isSymbolicLink()).toBe(true);
        expect(readlinkSync(join(dir,'academy-lesson-day'))).toBe(join(dst,'academy-lesson-day'));
      }
      expect(lstatSync(join(claude,'lead')).isDirectory()).toBe(true);
    }finally{rmSync(a.dir,{recursive:true,force:true});rmSync(t,{recursive:true,force:true});}
  });
  test('install_never_touches_the_live_skills_directory_when_a_target_is_given',()=>{
    const text=readFileSync(script,'utf8');
    expect(text).toContain("DEFAULT_TARGET=/root/.agents/skills");
    expect(text.match(/\/root\/\.agents\/skills/g)!.length).toBeLessThanOrEqual(3);
  });
});