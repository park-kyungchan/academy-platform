/** Builds data/textbook-structure.json (academy.textbook-structure/1): the printed hierarchy of every catalog sample book
 * (major 대단원, middle 중단원 or study group, minor 소단원), its section components (구성과 특징) and, for each unit, the code
 * each source uses (printed TOC, LMS section results, DailyTest title, DailyRecord line) with the basis of that code.
 * Input: one <sample>.json per catalog sample PDF (schema academy.textbook-structure-source/1, read from the TOC and guide pages
 * as text and images; see docs/textbook-structure.md). Deterministic: records sorted by filename, no clock, no host path.
 * Usage: bun scripts/build-textbook-structure.ts --raw <dir> [--out <file>] */
import {readdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {resolve} from 'node:path';

type Minor={no:string|null;printedLabel?:string;title:string;page:number|null};
type Middle={no:string|null;printedLabel?:string|null;title:string|null;page?:number|null;pageRange?:string;minors?:Minor[]};
type Chapter={no:string;printedLabel?:string;title:string;middles?:Middle[];minors?:Minor[];assessments?:{title:string;page:number|null}[]};
type Source={sample:string;book:string;filename:string;sourceSha256:string;pdfPages:number;cover:Record<string,unknown>;
  identity:{brand:string;schoolLevel:'elementary'|'middle'|'high';grade:number|null;term:number|null;volume:number|null;subject:string|null};
  hierarchy:Record<string,unknown>;chapters:Chapter[];bookEnd?:{title:string;page:number|null}[];
  sectionComponents:{label:string;canonical:string;group:string|null;pdfPage:number|null;summaryEn:string}[];
  sampleUnitSections?:{minor:string;sequence:string[];pdfPages:string}[];evidence:Record<string,unknown>;uncertain:string[]};
type Basis='proposed_by_analogy'|'teacher_confirmed'|'server_observed'|'printed'|'teacher_directed_toc_mapping'|'unverified'|'pending_teacher_decision';
type Code={code:string|null;basis:Basis};

const arg=(name:string)=>{const i=process.argv.indexOf(name);return i>0?process.argv[i+1]:undefined;};
const rawDir=arg('--raw');if(!rawDir)throw Error('usage: --raw <dir> [--out <file>]');
const out=resolve(arg('--out')??resolve(import.meta.dir,'../data/textbook-structure.json'));
const digits=(s:string|null|undefined)=>{if(s==null)return null;const m=/(\d+)(?!.*\d)/.exec(String(s).replace(/-.*$/,''));return m?String(Number(m[1])):null;};
const roman:Record<string,string>={'Ⅰ':'1','Ⅱ':'2','Ⅲ':'3','Ⅳ':'4','Ⅴ':'5','Ⅵ':'6','Ⅶ':'7','Ⅷ':'8','Ⅸ':'9','Ⅹ':'10'};
const majorNo=(c:Chapter)=>roman[String(c.no).trim()]??digits(c.no)??String(c.no);
const compact=(s:string)=>s.normalize('NFC').replace(/\s+/g,'');
// The series word of the catalog file name (g5_develop_sample_2_2 -> develop; g11_calculus1_gauss_sample_1 -> calculus1_gauss).
const seriesOf=(sample:string)=>sample.replace(/_sample.*$/,'').replace(/^g\d+_/,'');
/** One rule per series: which code each source uses. Bases: teacher_confirmed (the teacher's words, ap request ids in
 * docs/textbook-structure.md), server_observed (an LMS read showed it), printed (the TOC prints it), unverified, pending. */
function rule(level:Source['identity']['schoolLevel'],series:string):{unitLevel:'minor'|'middle'|'major';lms:(p:P)=>Code;dailyTest:(p:P)=>Code;dailyRecord:(p:P)=>Code}{
  const u=(code:string|null):Code=>({code,basis:'unverified'});
  const mm=(p:P)=>p.minor?.code??null;
  if(level==='elementary'&&(series==='develop'||series==='basic'))
    return {unitLevel:'minor',lms:p=>({code:mm(p),basis:'server_observed'}),
      dailyTest:p=>({code:p.term&&mm(p)?p.term+'-'+mm(p):null,basis:'teacher_confirmed'}),
      dailyRecord:p=>({code:mm(p)??p.major.no,basis:mm(p)?'teacher_confirmed':'unverified'})};
  if(level==='elementary'&&series==='ability')
    return {unitLevel:'middle',lms:p=>({code:p.middle?.code??null,basis:'server_observed'}),dailyTest:p=>u(null),
      dailyRecord:p=>({code:p.middle?.code??null,basis:'teacher_directed_toc_mapping'})};
  if(level==='middle'&&series==='gauss')
    return {unitLevel:'minor',lms:p=>({code:mm(p),basis:'server_observed'}),dailyTest:p=>({code:mm(p),basis:'server_observed'}),
      dailyRecord:p=>({code:p.middle&&p.minor?p.major.no+'-'+p.middle.no+'-'+p.minor.no:mm(p),basis:'teacher_confirmed'})};
  if(level==='high')
    return {unitLevel:'minor',lms:p=>u(null),dailyTest:p=>u(null),dailyRecord:p=>({code:null,basis:'pending_teacher_decision'})};
  return {unitLevel:p0(series),lms:p=>u(null),dailyTest:p=>u(null),dailyRecord:p=>({code:mm(p)??p.major.no,basis:'teacher_directed_toc_mapping'})};
}
const p0=(series:string)=>series==='highest'?'major' as const:'minor' as const;
type Node={no:string;title:string;code:string};
type P={term:string|null;major:Node;middle:Node|null;minor:Node|null};
/** The names of the path, every level kept (major, middle, minor). The write-once rule is applied by the author across the
 * lines of one field (several sections of one unit are written on one line), never by dropping a level's name here. */
const namesOf=(names:(string|null)[])=>names.filter((s):s is string=>!!s&&!!s.trim());
const lead=(label:string|null|undefined)=>{const m=/^\s*(\d+)/.exec(label??'');return m?m[1]!:null;};
const school={elementary:'초등학교',middle:'중학교',high:null} as const;
/** The book as a DailyRecord line names it: 가우스 중학교 1학년 1학기(시리즈 1) (the teacher's form, act-rq-6db4a579a2eec469a216410128d3e237). */
function bookDisplay(s:Source):{text:string|null;basis:Basis}{
  const i=s.identity,w=school[i.schoolLevel];
  // The file prefix counts school years from grade 1 (g7 = 중1); the line writes the school grade.
  const grade=i.grade&&i.schoolLevel==='middle'&&i.grade>3?i.grade-6:i.grade;
  if(!w||!grade||!i.term)return {text:null,basis:'pending_teacher_decision'};
  const text=s.book.split(' ')[0]+' '+w+' '+grade+'학년 '+i.term+'학기'+(i.volume?'(시리즈 '+i.volume+')':'');
  return {text,basis:'teacher_confirmed'};
}
/** The unit as a DailyRecord (and DailyTest) line names it: 대단원2.정수와 유리수 > 중단원04.유리수의 계산 > 소단원4.유리수의 곱셈; each level
 * with the number its TOC prints (Ⅱ is 2; a middle keeps its printed 04); an unnumbered study group (elementary 다빈치 `분수의 나눗셈 (2)`)
 * or minor is written by its title alone (act-rq-6db4a579a2eec469a216410128d3e237, act-rq of 2026-12-04 decisions). */
function unitLabel(level:Source['identity']['schoolLevel'],major:Node,g:Middle|null,m:Minor|null):{text:string|null;groupText:string|null;basis:Basis}{
  if(level==='high')return {text:null,groupText:null,basis:'pending_teacher_decision'};
  const parts=['대단원'+major.no+'.'+major.title];
  if(g){const n=lead(g.printedLabel)??(level==='middle'?digits(g.no):null);parts.push(n?'중단원'+n+'.'+(g.title??''):(g.title??''));}
  const groupText=g?parts.join(' > '):null;
  if(m){const n=lead(m.printedLabel)??(m.no!=null&&!String(m.no).includes('-')?String(m.no):null);parts.push(n?'소단원'+n+'.'+m.title:m.title);}
  return {text:parts.join(' > '),groupText,basis:'teacher_confirmed'};
}
const records=readdirSync(rawDir).filter(f=>f.endsWith('.json')).sort().map(f=>{
  const s=JSON.parse(readFileSync(resolve(rawDir,f),'utf8')) as Source;
  const series=seriesOf(s.sample),r=rule(s.identity.schoolLevel,series),term=s.identity.term!=null?String(s.identity.term):null;
  const units:unknown[]=[];
  for(const c of s.chapters){
    const major:Node={no:majorNo(c),title:c.title,code:majorNo(c)};
    const groups:(Middle|null)[]=c.middles&&c.middles.length?c.middles:[null];
    groups.forEach((g,gi)=>{
      const midNo=g?(digits(g.no)??String(gi+1)):null;
      const middle:Node|null=g?{no:midNo!,title:g.title??'',code:major.no+'-'+midNo}:null;
      const minors=g?(g.minors??[]):(c.minors??[]);
      const rows:(Minor|null)[]=minors.length?minors:[null];
      for(const m of rows){
        const raw=m?.no!=null?String(m.no):null;
        // A minor printed with its own prefix (5-1, 1-1) keeps it; else major-minor.
        const minor:Node|null=m?{no:raw??'',title:m.title,code:raw&&raw.includes('-')?raw:raw?major.no+'-'+raw:''}:null;
        const p:P={term,major,middle,minor};
        units.push({major,middle,minor,page:m?.page??g?.page??null,...(g?.pageRange?{middlePageRange:g.pageRange}:{}),
          printed:{major:c.printedLabel??null,middle:g?.printedLabel??null,minor:m?.printedLabel??null},
          codes:{lms:r.lms(p),dailyTest:r.dailyTest(p),dailyRecord:r.dailyRecord(p)},
          recordUnit:r.unitLevel,names:namesOf([major.title,middle?.title??null,minor?.title??null]),
          recordLabel:unitLabel(s.identity.schoolLevel,major,g,m)});
      }
    });
  }
  return {book:s.book,bookDisplay:bookDisplay(s),filename:s.filename,sourceSha256:s.sourceSha256,pdfPages:s.pdfPages,series,schoolLevel:s.identity.schoolLevel,
    identity:s.identity,cover:s.cover,hierarchy:s.hierarchy,
    chapters:s.chapters.map(c=>({no:majorNo(c),title:c.title,printedLabel:c.printedLabel??null,assessments:c.assessments??[]})),
    units,bookEnd:s.bookEnd??[],sectionComponents:s.sectionComponents,sampleUnitSections:s.sampleUnitSections??[],
    evidence:s.evidence,uncertain:s.uncertain};
});
const data={schemaVersion:'academy.textbook-structure/1',
  source:'catalog sample PDFs: TOC and guide pages read as text and images (2026-12-04); codes per source with their basis',
  records};
const tmp=out+'.tmp';writeFileSync(tmp,JSON.stringify(data)+'\n');renameSync(tmp,out);
console.log(JSON.stringify({records:records.length,units:records.reduce((a,r)=>a+r.units.length,0),out}));
