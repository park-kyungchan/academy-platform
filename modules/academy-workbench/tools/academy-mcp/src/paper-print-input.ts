/**
 * The mode checks of academy_paper_print_pdf_get that need no LMS read (specs/academy-mcp/pc-paper-executor.md R3, R3a), shared by the
 * entity surface and the neutral bridge so that a wrong mix is refused before any roster read or pc_render identity check.
 */
export interface PaperPrintInputRefusal {reasonCode:string;checked:string[];nextAction:string}
type PaperPrintArgs={paperNo?:unknown;printCase?:unknown;testingNo?:unknown;attemptId?:unknown;savedClinic?:unknown;studentKey?:unknown;studentName?:unknown};
const has=(v:unknown)=>v!==undefined;

export function paperPrintInputRefusal(args:PaperPrintArgs):PaperPrintInputRefusal|null{
  if(args.savedClinic===true){
    const extra=(['attemptId','paperNo','printCase'] as const).filter(k=>has(args[k]));
    if(extra.length)return {reasonCode:'paper_print_mode_conflict',checked:['savedClinic',...extra],nextAction:'savedClinic takes testingNo (the source attempt) with the student only.'};
    if(!has(args.testingNo))return {reasonCode:'required_member_missing:testingNo',checked:['testingNo'],nextAction:'savedClinic needs testingNo (the clinic\'s source attempt) with the student.'};
    return null;
  }
  if(has(args.attemptId)&&(has(args.paperNo)||has(args.testingNo))){
    return {reasonCode:'paper_print_mode_conflict',checked:['attemptId',...(has(args.paperNo)?['paperNo']:[]),...(has(args.testingNo)?['testingNo']:[])],
      nextAction:'Give paperNo, testingNo with the student, or attemptId (clinic reprint), not more than one.'};
  }
  if(has(args.paperNo)&&has(args.testingNo)){
    return {reasonCode:'paper_no_testing_no_conflict',checked:['paperNo','testingNo'],nextAction:'Give paperNo (print the paper) or testingNo with the student (print that attempt\'s score paper), not both.'};
  }
  return null;
}

/** savedClinic reads only the owner-private reprint cache (R3a): a studentKey given without a name is used as given (0 LMS requests);
 * only a studentName (alone or with the key) is resolved through the roster. */
export async function savedClinicStudentKey(args:{studentKey?:string|undefined;studentName?:string|undefined},resolve:()=>Promise<{studentKey:string}>):Promise<string>{
  if(args.studentKey!==undefined&&(args.studentName===undefined||args.studentName===''))return args.studentKey;
  return (await resolve()).studentKey;
}
