import {existsSync,readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import type {McpServer} from '@modelcontextprotocol/server';
import {toolResult} from './tool-result.ts';
import {readOnlyAnnotations} from './contracts.ts';
import {academyRoutingDescription} from './routing-context.ts';
import {readPinnedLocalBytes} from './item-label-store.ts';
import {coverageNotice} from './read-failure.ts';

export type TocUnit={chapter:string;chapterTitle:string|null;code:string|null;title:string;pages:string};
export type TocRecord={book:string;aliases:string[];pdfTitle:string|null;schoolLevel:'elementary'|'middle'|'high';filename:string;
  sourceSha256:string;noTextToc:boolean;toc:string|null;units:TocUnit[]|null;outline:string[]};
export type StructureUnit={major:{no:string;code:string};middle:{code:string}|null;minor:{code:string}|null;codes:Record<string,{code:string|null;basis:string}>};
export type StructureRecord={filename:string;sourceSha256:string;chapters:{no:string}[];units:StructureUnit[]}&Record<string,unknown>;
export type UnifiedRecord=StructureRecord&{aliases:string[];pdfTitle:string|null;noTextToc:boolean;toc:string|null;tocUnits:TocUnit[]|null;outline:string[];
  book:string;schoolLevel:'elementary'|'middle'|'high'};

type Parsed={brand:string;level:string;grade:string;term:string;volume:string|null}|{brand:string;subject:string;volume:string|null};
export type TextbookIndex={
  records:TocRecord[];
  structures:Map<string,StructureRecord>;
  parsed:Map<TocRecord,Parsed>;
  allSeriesWords:string[];
  sha256:string;
};

const compact=(s:string)=>s.normalize('NFC').replace(/\s+/g,'');
function parseBook(book:string):Parsed{
  const low=/^(\S+) (중)?(\d)-(\d)(?:-(\d))?$/.exec(book);
  if(low)return {brand:low[1]!,level:low[2]??'',grade:low[3]!,term:low[4]!,volume:low[5]??null};
  const high=/^(\S+) (.+?)(?: (\d)권)?$/.exec(book)!;
  return {brand:high[1]!,subject:high[2]!,volume:high[3]??null};
}
const seriesWordsOf=(r:TocRecord,parsed:Map<TocRecord,Parsed>)=>[parsed.get(r)!.brand,...r.aliases.filter(a=>!/수학|미적분|확률|통계|대수|기하/.test(a))];

export function buildTextbookIndex(data:unknown,sha256=''):TextbookIndex{
  if(!data||typeof data!=='object'||(data as {schemaVersion?:unknown}).schemaVersion!=='academy.textbook-structure/2'||!Array.isArray((data as {records?:unknown}).records)){
    throw Error('textbook_structure_schema_invalid');
  }
  const rawRecords=(data as {records:UnifiedRecord[]}).records;
  const records:TocRecord[]=[];
  const structures=new Map<string,StructureRecord>();
  for(const raw of rawRecords){
    const {aliases,pdfTitle,noTextToc,toc,tocUnits,outline,...rest}=raw;
    const tocRecord:TocRecord={
      book:raw.book,
      aliases:Array.isArray(aliases)?aliases:[],
      pdfTitle:pdfTitle??null,
      schoolLevel:raw.schoolLevel,
      filename:raw.filename,
      sourceSha256:raw.sourceSha256,
      noTextToc:Boolean(noTextToc),
      toc:toc??null,
      units:tocUnits??null,
      outline:Array.isArray(outline)?outline:[],
    };
    records.push(tocRecord);
    structures.set(raw.filename,rest as StructureRecord);
  }
  const parsed=new Map(records.map(r=>[r,parseBook(r.book)]));
  const allSeriesWords=[...new Set(records.flatMap(r=>seriesWordsOf(r,parsed)))];
  return {records,structures,parsed,allSeriesWords,sha256};
}

export function resolveDefaultTextbookStructurePath(baseDir?:string):string{
  const moduleDir=import.meta.dir??dirname(fileURLToPath(import.meta.url));
  const candidates=[
    process.env.ACADEMY_TEXTBOOK_STRUCTURE_PATH||null,
    baseDir?resolve(baseDir,'textbook-structure.json'):null,
    baseDir?resolve(baseDir,'data/textbook-structure.json'):null,
    resolve(moduleDir,'../data/textbook-structure.json'),
    resolve(process.cwd(),'data/textbook-structure.json'),
    resolve(process.cwd(),'tools/academy-mcp/data/textbook-structure.json'),
    resolve(process.cwd(),'modules/academy-workbench/tools/academy-mcp/data/textbook-structure.json'),
  ].filter((p):p is string=>typeof p==='string'&&p.length>0);
  for(const candidate of candidates){
    if(existsSync(candidate))return candidate;
  }
  throw Error('textbook_structure_not_found');
}

const pinnedCache=new Map<string,TextbookIndex>();
const defaultCache=new Map<string,TextbookIndex>();

export async function loadPinnedTextbookIndex(pin:{path:string;sha256:string}):Promise<TextbookIndex>{
  const key=pin.path+'\0'+pin.sha256;
  const cached=pinnedCache.get(key);
  if(cached)return cached;
  const {bytes,sha256}=await readPinnedLocalBytes(pin.path,pin.sha256);
  const index=buildTextbookIndex(JSON.parse(bytes.toString('utf8')),sha256);
  pinnedCache.set(key,index);
  return index;
}

export function loadDefaultTextbookIndex(baseDir?:string):TextbookIndex{
  const path=resolveDefaultTextbookStructurePath(baseDir);
  const cached=defaultCache.get(path);
  if(cached)return cached;
  const raw=readFileSync(path);
  const sha256=createHash('sha256').update(raw).digest('hex');
  const index=buildTextbookIndex(JSON.parse(raw.toString('utf8')),sha256);
  defaultCache.set(path,index);
  return index;
}

/** The book's structure, or the units of one chapter whose code in any source (printed minor, middle group, LMS, DailyTest,
 * DailyRecord) is the asked unit; each unit lists the sources that matched (a two-part code can name a minor in one source and a
 * middle group in another). */
function structureFor(filename:string,unit:string|undefined,index:TextbookIndex){
  const s=index.structures.get(filename);if(!s)return null;
  if(!unit)return s;
  const chapter=unit.split('-')[0]!,whole=!unit.includes('-');
  // A code is matched in every chapter: an elementary DailyTest code starts with the term (2-4-5 is 대단원 4).
  const units=s.units.filter(u=>!whole||u.major.no===chapter).map(u=>{
    const by=[['minor',u.minor?.code],['middle',u.middle?.code],...Object.entries(u.codes).map(([k,v])=>[k,v.code])].filter(([,c])=>c===unit).map(([k])=>k as string);
    return {...u,matchedBy:whole?['chapter']:by};
  }).filter(u=>u.matchedBy.length);
  const majors=new Set(units.map(u=>u.major.no));
  return {...s,chapters:s.chapters.filter(c=>majors.has(c.no)),units};
}

export const textbookCatalogTocArgsSchema=z.object({
  book:z.string().trim().min(1).max(200),
  unit:z.string().trim().regex(/^\d{1,2}(?:-\d{1,2}){0,2}$/).optional(),
}).strict();
export const textbookTocInput=textbookCatalogTocArgsSchema;
export const textbookTocDescription='Units, pages and chapter assessments (대단원 총괄평가) of a catalog textbook, from pinned TOC data kept as text: no LMS request, no network, no PDF download, no image read. Use it first whenever a book\'s units or pages are needed. book: a canonical name (가우스 5-1-2, 가우스 중1-1-2, 가우스 공통수학1 1권), an LMS bound-book label as listed for the student, grade and term words (가우스 5학년 1학기 2권, 가우스 중1 1학기), a name without volume (가우스 5-1 gives every volume) or term (중1 가우스 gives every term) or a sample file name. unit: "6", "6-5" or "2-4-5" returns only that chapter; structure (every book) gives the printed hierarchy (대단원, 중단원 or study group, 소단원), the section components and, per unit, the code of each source (lms, dailyTest, dailyRecord) with its basis, and with unit the units whose code in any source is that unit (matchedBy). Answers observed with at most 4 books (toc text, units with code/title/pages, or outline items), or not_found with canonical names to choose from. noTextToc: no TOC text is kept for that book: ask the teacher; do not download the PDF.';

// Natural grade and term names: `5학년 1학기` is `5-1`, `중1 1학기` and `중학교 1학년 1학기` are `중1-1`.
const gradeTermWords=(q:string)=>q.replace(/(?:(초|중|고)(?:등학교|학교|등)?\s*)?(\d)\s*(?:학년)?\s*(\d)\s*학기/g,'$1$2-$3');
function match(query:string,index:TextbookIndex):{found:TocRecord[];suggestions:string[]}{
  const {records,parsed,allSeriesWords}=index;
  const q=gradeTermWords(query.normalize('NFC').replace(/\s+/g,' ').trim()),c=compact(q);
  const exact=records.filter(r=>r.filename===q||r.filename===q+'.pdf'||compact(r.book)===c);
  if(exact.length)return {found:exact,suggestions:[]};
  const named=allSeriesWords.filter(w=>c.includes(compact(w)));
  const gradeTerm=/(초|중|고)?\s*(\d)\s*-\s*(\d)(?:\s*-\s*(\d))?/.exec(q);
  // A grade without a term (중1, 초5, 5학년, 중학교 1학년) names every term of that grade.
  const gradeOnly=gradeTerm?null:/(?:(초|중|고)(?:등학교|학교|등)?\s*(\d)(?![\d-])|(\d)\s*학년)/.exec(q);
  const grade=gradeTerm?{level:gradeTerm[1],grade:gradeTerm[2],term:gradeTerm[3]}:gradeOnly?{level:gradeOnly[1],grade:gradeOnly[2]??gradeOnly[3],term:undefined}:null;
  const volume=gradeTerm?.[4]??/(\d)\s*권/.exec(q)?.[1]??null;
  const brandOk=(r:TocRecord)=>!named.length||seriesWordsOf(r,parsed).some(w=>named.includes(w));
  // 가우스플러스 is a separate workbook with no sample PDF: never answer it with a 가우스 book.
  let found=/플러스/.test(c)?[]:records.filter(r=>{
    const p=parsed.get(r)!;if(!brandOk(r))return false;
    if('grade' in p)return !!grade&&p.grade===grade.grade&&(!grade.term||p.term===grade.term)&&(grade.level==='중')===(p.level==='중')
      &&grade.level!=='고'&&(!volume||!p.volume||p.volume===volume);
    return [p.subject,...r.aliases].some(s=>c.includes(compact(s)))&&(!volume||p.volume===volume);
  });
  // The longest subject named wins: 미적분1 over 미적분.
  const subjectLength=(r:TocRecord)=>{const p=parsed.get(r)!;return 'subject' in p?Math.max(...[p.subject,...r.aliases].filter(s=>c.includes(compact(s))).map(s=>compact(s).length)):0;};
  const longest=Math.max(0,...found.map(subjectLength));found=found.filter(r=>subjectLength(r)===longest);
  if(found.length)return {found,suggestions:[]};
  // Suggestions: the same brand and grade first, then the same grade, then the same brand.
  const sameGrade=(r:TocRecord)=>{const p=parsed.get(r)!;return !!grade&&'grade' in p&&p.grade===grade.grade&&(grade.level==='중')===(p.level==='중');};
  const score=(r:TocRecord)=>(named.length&&brandOk(r)?1:0)+(sameGrade(r)?2:0);
  const suggestions=records.filter(r=>score(r)>0).sort((a,b)=>score(b)-score(a)||(a.book<b.book?-1:a.book>b.book?1:0)).map(r=>r.book).slice(0,20);
  return {found:[],suggestions};
}

/** Only the lines of one chapter: its units, the TOC lines that print them, its outline items. */
function forUnit(record:TocRecord,unit:string){
  const chapter=unit.split('-')[0]!;
  const outline=record.outline.filter(item=>new RegExp('^(?:'+chapter+'-\\d|0?'+chapter+'\\.)').test(item));
  if(!record.units)return {...record,outline,unitFilter:{unit,chapter,applied:'outline_only'}};
  const units=record.units.filter(u=>u.chapter===chapter);
  const toc=record.toc&&record.toc.split('\n').filter(line=>units.some(u=>line.includes(u.title)&&line.includes(u.pages.split('~')[0]!))).join('\n');
  return {...record,toc:toc||null,units,outline,unitFilter:{unit,chapter,applied:'units'}};
}

/** The pinned-TOC answer of one book (and, optionally, one chapter), for callers that merge it with other reads. */
export function lookupTextbookToc(book:string,unit?:string,index?:TextbookIndex){
  const idx=index??loadDefaultTextbookIndex();
  const {found,suggestions}=match(book,idx);
  if(!found.length)return {status:'not_found' as const,book,suggestions};
  const selected=found.slice(0,4).map(r=>({...(unit?forUnit(r,unit):r),structure:structureFor(r.filename,unit,idx)}));
  return {status:'observed' as const,matchCount:found.length,records:selected,...(found.length>4?{otherBooks:found.slice(4).map(r=>r.book)}:{})};
}

export function catalogTocResult(book:string,unit?:string,index?:TextbookIndex,now?:()=>number){
  const toc=lookupTextbookToc(book,unit,index);
  return {
    status:'observed' as const,
    toc,
    coverage:coverageNotice('pinned_toc_only',toc.status==='not_found'?['book_not_in_pinned_toc']:[]),
    sourceRequests:0,
    observedAt:new Date(now?now():Date.now()).toISOString(),
  };
}

const effects={sourceMode:'pinned_toc_data',sourceRequests:0,pdfDownloads:0,imageReads:0,academyWrites:0};
export function registerTextbookTocTool(server:McpServer){
  server.registerTool('academy_textbook_toc_get',{
    title:'Read a textbook TOC (units, pages, chapter assessments) from pinned data',
    description:academyRoutingDescription('academy_textbook_toc_get',textbookTocDescription),
    inputSchema:textbookTocInput,annotations:readOnlyAnnotations,
  },async input=>{
    const idx=loadDefaultTextbookIndex();
    const {found,suggestions}=match(input.book,idx);
    if(!found.length)return toolResult({status:'not_found',book:input.book,suggestions,...effects,
      next:'Choose one of the suggestions, or ask the teacher which book; do not download a PDF for its TOC.'});
    const selected=found.slice(0,4).map(r=>({...(input.unit?forUnit(r,input.unit):r),structure:structureFor(r.filename,input.unit,idx)}));
    return toolResult({status:'observed',...effects,matchCount:found.length,records:selected,
      ...(found.length>4?{otherBooks:found.slice(4).map(r=>r.book)}:{}),
      ...(selected.some(r=>r.noTextToc)?{next:'A book marked noTextToc has no TOC text here: ask the teacher for its units and pages.'}:{})});
  });
}
