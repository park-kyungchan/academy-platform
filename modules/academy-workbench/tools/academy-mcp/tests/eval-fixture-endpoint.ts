import './network-deny.ts';
import {appendFileSync,existsSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {writeForbiddenTransport} from './network-deny.ts';
import {McpServer} from '@modelcontextprotocol/server';
import {StdioServerTransport} from '@modelcontextprotocol/server/stdio';
import {z} from 'zod';

// The synthetic endpoint of the eval tests (tests/eval-record.test.ts, tests/eval-neutrality.test.ts,
// tests/eval-replay.test.ts), in the style of tests/tool-surface-fixture.ts: it registers the 21 endpoint tools of the
// 22-tool surface (the bridge's own academy_runtime_identity excluded) under their own names with invented answers, and for
// each call one LMS request of the route that tool reads, sent through the write_forbidden transport of
// tests/network-deny.ts and recorded as `<class> <route>` (specs/academy-mcp/eval-replay.md R13). A tool that this table
// does not name sends a request of a route classed write. When the busy marker file exists the endpoint ends at start with
// flock's conflict exit 75, so the bridge answers owner_account_busy.
// Usage: bun eval-fixture-endpoint.ts <endpoint> <events file> <LMS requests file> <busy marker>
const [endpoint,events,lms,busy]=process.argv.slice(2) as [string,string,string,string];
if(existsSync(busy))process.exit(75);
const server=new McpServer({name:'fictional-'+endpoint,version:'1.0.0'});
const surface=JSON.parse(readFileSync(resolve(import.meta.dir,'../release/surface.json'),'utf8')) as {tools:{name:string}[]};
const names=endpoint==='dailyrecord'?surface.tools.map(t=>t.name).filter(n=>n!=='academy_runtime_identity'):[];
// Permissive schemas, except that academy_item_info_get requires its labels, so a call without them is refused as tool_input_invalid.
const schemas:Record<string,z.ZodType>={academy_item_info_get:z.looseObject({labels:z.array(z.string()).min(1)})};
const answers:Record<string,(input:any)=>Record<string,unknown>>={
 academy_prestudy_get:input=>({student:{studentKey:'77001',displayName:input.studentName??'Invented Student'},
  waiting:[{unitLabel:'Invented unit 1',prestudyKey:'5001'}],completed:[{unitLabel:'Invented unit 2',prestudyKey:'5002'}],summary:[]}),
 academy_attendance_get:()=>({rows:[],groups:[],observedAt:'2040-01-16T09:00:00.000Z',coverage:{complete:true,basis:'invented_fixture_page'}}),
};
const servlet='/servlet/controller.';
/** The LMS request of each endpoint tool; null for a tool that reads local sources only. */
const lmsRoutes:Record<string,string|null>={
 academy_student_get:servlet+'coursemanage.CourseManageServlet?reqCmd=StudyCourse',
 academy_textbook_results_get:servlet+'coursemanage.TextBookManageServlet?reqCmd=getTextBookProgress',
 academy_assessment_results_get:servlet+'dailyzerotest.DailyZeroTestServlet?reqCmd=DtResultSearch',
 academy_paper_get:servlet+'common.TestPageShowExServlet?p_process=GetLectureList',
 academy_item_info_get:null,academy_textbook_catalog_get:null,
 academy_prestudy_get:servlet+'coursemanage.CourseManageServlet?reqCmd=WebUnPreStudy',
 academy_dailyrecord_get:servlet+'cct.tutor.DayRecordServlet?p_process=Main',
 academy_dailyrecord_review:servlet+'cct.tutor.DayRecordServlet?p_process=Main',
 academy_dailyrecord_save:servlet+'cct.tutor.DayRecordServlet?p_process=udtPrg',
 academy_cism_get:servlet+'cct.common.CourseCommonServlet?reqCmd=CismChartMain',
 academy_cism_weekly_review:servlet+'cct.common.CourseCommonServlet?reqCmd=CismChartMain',
 academy_cism_weekly_save:servlet+'cct.common.CourseCommonServlet?reqCmd=SetCismContentData',
 academy_attendance_get:servlet+'cct.tutor.AttendanceServlet?p_process=Main',
 academy_alimtalk_get:servlet+'appui.alimtalk.AlimtalkServlet?p_process=AlimtalkList',
 academy_clinic_paper_save:servlet+'common.TestpageSelectServlet?p_process=SaveMunhang',
 academy_exam_paper_save:servlet+'tutor.fa.TestPageRegServlet?p_process=Save',
};
const guard=writeForbiddenTransport(()=>new Response('invented'));
async function sendLms(name:string){
 const route=Object.hasOwn(lmsRoutes,name)?lmsRoutes[name]:servlet+'invented.Servlet?p_process=Main';
 if(!route)return;
 await guard.transport('https://lms.invalid'+route);
 const sent=guard.requests.at(-1)!;
 appendFileSync(lms,`${sent.role} ${sent.route}\n`);
}
for(const name of names){
 server.registerTool(name,{inputSchema:(schemas[name]??z.looseObject({})) as unknown as z.ZodObject},async(input:any)=>{
  // The bridge's observed caller attribution varies per call; it is not part of the request.
  const {attribution:_attribution,...request}=input;
  appendFileSync(events,`${endpoint} ${name} ${JSON.stringify(request)}\n`);
  await sendLms(name);
  const data={tool:name,endpoint,received:request,status:'observed',...answers[name]?.(request)};
  return {content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data};
 });
}
await server.connect(new StdioServerTransport());
