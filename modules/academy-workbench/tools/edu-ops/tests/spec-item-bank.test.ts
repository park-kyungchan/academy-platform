import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AcademyCredential,
  AcademyPrincipal,
  SourceTransport,
} from '../../../../../apps/academy/dc-gang-a/src/lms/academyHttpClient.ts';
import { requestEffect } from '../../../../../apps/academy/dc-gang-a/src/lms/readModeGuard.ts';
import { runCli, type CliRuntimeOverrides } from '../src/cli.ts';
import { computeItemCardPreviews, computeItemCardUrl } from '../src/item-bank.ts';
import { EXIT_OK, EXIT_REFUSED } from '../src/types.ts';

// All identities and payloads below are invented.
const PRINCIPAL: AcademyPrincipal = { teacherLabel: 'Synthetic Teacher', teacherKey: '99001', collegeKey: '88001' };
const credential = (): AcademyCredential => ({ username: 'synthetic-teacher', password: ['syn', 'pw'].join('-') });

const LOGIN_HTML =
  '<form id="loginForm" name="loginForm" method="post">' +
  '<input name="p_process"><input name="p_prino"><input name="p_groupno">' +
  '<input name="userpwd"><input name="userid"><input name="cf_pc"><input name="cf_user">' +
  '<input name="autoLoginCheck"><input name="autoLoginKey"></form>' +
  '<script>document.loginForm.action = "/servlet/controller.login.LoginServlet"; document.loginForm.p_process.value = "c_login";</script>';
const PRINCIPAL_HTML =
  '<a href="/logout">Synthetic Teacher- [로그아웃]</a>' +
  '<form name="userForm"><input name="pri_no" value="99001"></form>' +
  '<form name="form1"><input name="g_pri_no" value="99001"><input name="g_clg_no" value="88001"><input name="g_mem_type" value="teacher"></form>';
const SELECTOR_HTML =
  '<html><body><input name="category_iden" value="1"><input name="make_school_key" value="88001">' +
  '<input name="test_type" value="0"><script>' +
  'var make_school_key = "88001"; var category_iden = "1"; var categ_type = "1";' +
  '$("#dbExamListGrid").jqGrid({rowNum:50,jsonReader:{root:"rows"}});' +
  'var g_examtype_filter="all"; var searchConditionDifficulty=0; var searchConditionBehAreaNo=0;' +
  'url="/servlet/controller.common.TestPageShowExServlet?p_process=GetTypeTotal&category_iden="+c+"&cl1="+a+"&cl2="+b+"&cl3="+c+"&cl4="+d+"&make_school_key="+s;' +
  'url="/servlet/controller.common.TestPageShowExServlet?p_process=GetExamList&category_iden="+c+"&make_school_key="+s+"&cl1="+a+"&cl2="+b+"&cl3="+c+"&cl4="+d+"&exam_type="+e+"&difficulty="+f+"&pat_no="+p+"&beh_no="+h;' +
  '</script></body></html>';

const loader=`var loadPaperOptions = function() {
 var param={p_process:"getTestOption",stage_id:"",ass_type:""};
 $.ajax({type:"GET",url:"/servlet/controller.common.TestpageSelectExServlet",data:param,
 success:function(data){if(data.result=="ok"){paperOptions=data;}else{alert(data.message);}},
 error:function(xhr,status,error){alert(error);}});
};`;
const tab='<script>var inputPath="'+'/common/testpage/testpage_lecture_input_hwp.jsp'+'";'+loader+'globalThis.nativePaperScriptExecuted=true;fetch("https://fictional.invalid/never");</script>';

const selectedInput='<script>'+String.raw`
function checkValidate(item) {
 if (item == null || item == undefined || item == "") { return "EMPTY"; }
 if (item.match(/^[0-9]+$/) == null) { return "ONLY_DIGITS"; }
 if (item.length > 9) { return "OVER_LENGTH"; }
 return "OK";
}
function lecture_info() {
 var lecture_list = document.form1.lecture_list.value;
 if (lecture_list == "") { alert("강의번호를 입력해야 합니다."); return; }
 lecture_list = replaceAll(lecture_list, ".", ",");
 lecture_list = replaceAll(lecture_list, "\r\n", ",");
 lecture_list = replaceAll(lecture_list, "\n", ",");
 lecture_list = replaceAll(lecture_list, "\t", ",");
 lecture_list = replaceAll(lecture_list, " ", ",");
`+Array.from({length:10},()=>`lecture_list = replaceAll(lecture_list, ",,", ",");`).join('\n')+String.raw`
 var firstChar = lecture_list.charAt(0);
 if (firstChar == ",") { lecture_list = lecture_list.substring(1); }
 var lastChar = lecture_list.charAt(lecture_list.length - 1);
 if (lastChar == ",") { lecture_list = lecture_list.slice(0, -1); }
 var itemArray = lecture_list.split(",");
 for (var i=0; i<itemArray.length; i++) {
  var item = itemArray[i];
  var checkResult = checkValidate(item);
  if (checkResult == "EMPTY") { alert("공백없이 강의번호를 입력해야 합니다."); return; }
  else if (checkResult == "ONLY_DIGITS") { alert("강의번호는 숫자로만 입력해야 합니다."); return; }
  else if (checkResult == "OVER_LENGTH") { alert("강의번호는 10자리 이상일 수 없습니다."); return; }
  if (checkResult != "OK") { alert("알수없는 에러."); return; }
 }
 var str_lecture_list = itemArray.join(",");
 var uniq = new Date();
 uniq = uniq.getTime();
 var url = "/servlet/controller.common.TestPageShowExServlet?p_process=GetLectureList&lecture_list="+str_lecture_list+"&uniq="+uniq;
 IFRAME__GET_EXAM_LIST.document.location.href = url;
}
function onResultGetExamList() {
 var jsonStr = IFRAME__GET_EXAM_LIST.document.body.innerHTML;
 IFRAME__GET_EXAM_LIST.document.body.innerHTML = "";
 if (jsonStr != "") {
  var format = detectFormat(jsonStr);
  if (format != "json") { alert("문항 목록 구하기 실패. parse."); return; }
  var result = MODULE.Util.JsonStrToObject(jsonStr);
  if (result == undefined) { alert("문항 목록 구하기 실패. 1"); return; }
  if (result.result == "OK") {
   var rows = result.rows;
   $(top.window).scrollTop(0);
   parent.resultFrame(rows);
  } else { alert("문항 목록 구하기 실패. 2"); }
 } else { }
}
globalThis.nativeSelectedInputExecuted=true;
`+'</script>';

const usageTabFunctions=String.raw`function getTextExamList() {
	var examList = "";

	var ids = jQuery('#gridList').getDataIDs();

	for (var i=0; i<ids.length; i++) {
		var rowId = ids[i];
		var currRow = jQuery('#gridList').getRowData(rowId);

		if (examList != "") {
			examList = examList + "<BR>";
		}

		examList = examList +"1|,|"+currRow.lecture_key;
	}

	return examList;
}

function saveUseLog() {
	var def = jQuery.Deferred();

	var keyworkTitle = document.regist_form.keyword_title.value;
	var examList = getTextExamList();

	var param = {
		reqCmd: "SaveLectureUseLog",
		keyword_title: keyworkTitle,
		exam_list: examList
	}

	MODULE.XmlRequest.request({
		type: "POST",
		url: "/servlet/controller.common.TestpageSelectServlet",
		data: param,
		contentType: "application/x-www-form-urlencoded; charset=UTF-8"
	}).then(function (xmlObject) {

		var result = xmlObject.find("result").first().text();
		def.resolve();

	}).fail(function (fail_message) {
		return def.reject(fail_message).promise();
		//MODULE.DialogBox.message("알림", fail_message);
	});

	return def.promise();
}

function showUseLog(element, lectureKey) {
	g_ap = getAbsolutePosition(element);

	var url = "/servlet/controller.common.TestPageShowExServlet?p_process=GetLectureListLog&lecture_key="+lectureKey;

	jsRequest5.open("GET", url, true);
	jsRequest5.onreadystatechange = onGetUseLogResult;
	jsRequest5.send(null);
}

function onGetUseLogResult() {

	if (jsRequest5.readyState == 4) {
		if (jsRequest5.status == 200) {

			try {
				var html = "";

				var w_resultXML = jsRequest5.responseXML;
				if (w_resultXML == null) {
					return 0;
				}

				var w_result = w_resultXML.getElementsByTagName("result");
				var w_result_data = w_result[0].childNodes[0].data;

				if (w_result_data == "result_ok") {

					var w_result = w_resultXML.getElementsByTagName("lectureList");
					var w_result_data = w_result[0].childNodes[0].data;

					var ass_type = "";

					var return_result= " {mans : ["+ w_result_data +"]}" ;

					eval("resultJson="+return_result)

					html += ("<table width='270' border='0' cellpadding='0' cellspacing='0'>");

					html += ("<tr>");
					html += ("<td width='260' height='22' align='center' valign='middle' background='/image/testpage/fimg_01.png'>&nbsp;</td>");
					html += ("</tr>");

					html += ("<tr>");
					html += ("<td height='22' align='center' valign='middle' background='/image/testpage/fimg_02.png'>");

					html += ("<table width='260' height='40' border='0' cellpadding='0' cellspacing='0'>");

					for (var i=0; i<resultJson.mans.length; i++) {
						if (resultJson.mans[i].ass_no == "1000") {
							ass_type = "진단";
						} else if (resultJson.mans[i].ass_no == "1001") {
							ass_type = "형성";
						} else if (resultJson.mans[i].ass_no == "1002") {
							ass_type = "수시";
						} else {
							ass_type = "문제지";
						}

						html += ("<tr>");
						html += ("<td width='43' height='26' align='center'><span class='style2'>"+ass_type+"</span></td>");
						html += ("<td align='center'><span class='style2'>"+resultJson.mans[i].title+"</span></td>");
						html += ("<td width='80' align='center'><span class='style2'>"+resultJson.mans[i].use_date+"</span></td>");
						html += ("</tr>");

						if (i < (resultJson.mans.length-1)) {
							html += ("<tr>");
							html += ("<td height='1' colspan='3' align='center' background='/image/testpage/fimg_04.png'></td>");
							html += ("</tr>");
						}
					}

					html += ("</table>");

					html += ("</td>");
					html += ("</tr>");

					html += ("<tr>");
					html += ("<td height='15' align='center' valign='middle' background='/image/testpage/fimg_03.png'></td>");
					html += ("</tr>");

					html += ("</table>");


					var useLogLayer  = document.getElementById( "use_log_layer" );
					var scrollPosition = jQuery("#gridList").closest(".ui-jqgrid-bdiv").scrollTop();

					useLogLayer.innerHTML = html;

					useLogLayer.style.left = (g_ap.x + 30) + 'px';
					useLogLayer.style.top = (g_ap.y + 10 - scrollPosition ) + 'px';
					useLogLayer.style.display = "block";
				} else {
					alert("로그가 없습니다.");
				}
			} catch (e) {
				alert("실패했습니다.#2");
			}
		}
	}
}`;

interface Req { method: string; path: string; process: string | null; pageSize: string | null; effect: 'read' | 'write' }

function fakeLms() {
  const requests: Req[] = [];
  const cookie = ['JSESSIONID', 'syn-session-cookie'].join('=') + '; Path=/';
  const html = (b: string, extra: Record<string, string> = {}) =>
    new Response(b, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', ...extra } });
  const transport: SourceTransport = async (url, init) => {
    const u = new URL(url);
    requests.push({
      method: (init.method ?? 'GET').toUpperCase(),
      path: u.pathname,
      process: u.searchParams.get('p_process'),
      pageSize: u.searchParams.get('rows') ?? u.searchParams.get('pageSize'),
      effect: requestEffect(init.method, u, init.body),
    });
    if (u.pathname === '/c_login.jsp' || u.pathname === '/') return html(LOGIN_HTML, { 'Set-Cookie': cookie });
    if (u.pathname === '/servlet/controller.login.LoginServlet') return html(PRINCIPAL_HTML, { 'Set-Cookie': cookie });
    if (u.pathname === '/common/main.jsp' || u.pathname.includes('MainFrame')) return html(PRINCIPAL_HTML);
    if (u.pathname === '/common/etest_pool.jsp') return html(tab.replace('</script>', usageTabFunctions + '</script>').replace('<script>', '<form name="regist_form"><input name="keyword_title"></form><script>'));
    if (u.pathname === '/common/testpage/testpage_lecture_input_hwp.jsp') return html(selectedInput);
    if (u.pathname === '/common/testpage/testpage_select_hwp.jsp') return html(SELECTOR_HTML);
    if (u.pathname === '/servlet/controller.coursemanage.CourseManageServlet') return html(PRINCIPAL_HTML);
    const proc = u.searchParams.get('p_process');
    if (u.pathname === '/servlet/controller.common.TestPageShowServlet' && proc === 'CategoryList') {
      return Response.json([
        { key: '101', title: 'Synthetic Unit 1', cl1: 3, cl2: 10, cl3: 0, cl4: 0, isFolder: true, isLazy: true },
        { key: '102', title: 'Synthetic Unit 2', cl1: 3, cl2: 11, cl3: 0, cl4: 0, isFolder: true, isLazy: true },
      ]);
    }
    if (u.pathname === '/servlet/controller.common.TestPageShowExServlet') {
      if (proc === 'GetTypeTotal') {
        return html(
          '<html><body>##START_DATA##' +
            JSON.stringify({ result: 'OK', pat_list: [{ pat_no: 23, pat_name: 'Pattern Alpha', cnt: 12 }] }) +
            '##END_DATA##</body></html>',
        );
      }
      if (proc === 'GetExamList') {
        return Response.json({
          page: 1, total: 1, records: 1,
          rows: [{
            lecture_key: 1234567, outer_lecture_key: 'OUT-1', pat_no: 23, pat_name: 'Pattern Alpha',
            unit_name: 'Synthetic Unit 1', difficulty: '3', answer: '4', use_cnt: 5,
            obj_option: 'Y', sbj_option: 'N', des_option: 'D',
          }],
        });
      }
      if (proc === 'GetLectureListLog') return new Response('<response><result>result_fail</result><lectureList></lectureList></response>');
      if (proc === 'GetLectureList') {
        return Response.json({
          result: 'OK',
          rows: [{
            id: 1234567, lecture_key: 1234567, outer_lecture_key: 9234567, answer: '4',
            unit_name: 'Synthetic Unit 1', pat_name: 'Pattern Alpha', difficulty: 3, play_seconds: 120,
            obj_option: 'Y', des_option: 'D',
          }],
        });
      }
    }
    return new Response('not found', { status: 404 });
  };
  return { transport, requests };
}

const dirs: string[] = [];
const tempStore = () => {
  const d = mkdtempSync(join(tmpdir(), 'edu-ops-ib-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

// spec: specs/edu-ops/cli-and-cache.md#R4
describe('edu_ops_r4_item_bank_reads_and_card_urls', () => {
  test('successful reads and card URLs', async () => {
    const storeDir = tempStore();
    const { transport, requests } = fakeLms();
    const o: CliRuntimeOverrides = { storeDir, principal: PRINCIPAL, credential, transport };
    const run = (args: string[]) => runCli(['item-bank', ...args, '--store-dir', storeDir], o);

    // Deterministic card URL formula.
    expect(computeItemCardUrl('1234567', 'obj')).toBe(
      'https://storage.studyq.net/data/contents/exam/d6-001/d4-23/d2-45/ek-1234567/1234567-examcard-obj.png',
    );
    expect(computeItemCardUrl('1234567', 'des')).toMatch(
      /^https:\/\/storage\.studyq\.net\/data\/contents\/exam\/.+-examcard-des\.png$/,
    );
    expect(
      computeItemCardPreviews('12345678', { obj_option: 'Y', sbj_option: 'N', des_option: 'D' }).map((p) => p.url),
    ).toEqual([
      'https://storage.studyq.net/data/contents/exam/d6-012/d4-34/d2-56/ek-12345678/12345678-examcard-obj.png',
      'https://storage.studyq.net/data/contents/exam/d6-012/d4-34/d2-56/ek-12345678/12345678-examcard-des.png',
    ]);

    const cat = await run(['categories', '--cl1', '3']);
    expect(cat.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(cat.stdout).data.categories).toHaveLength(2);

    const totals = await run(['totals', '--cl1', '3', '--cl2', '10', '--cl3', '101']);
    expect(totals.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(totals.stdout).data.types).toHaveLength(1);

    const list = await run(['list', '--cl1', '3', '--cl2', '10', '--cl3', '101', '--pat-no', '23']);
    expect(list.exitCode).toBe(EXIT_OK);
    const items = JSON.parse(list.stdout).data.items;
    expect(items).toHaveLength(1);
    expect(items[0].cardUrl).toBe(
      'https://storage.studyq.net/data/contents/exam/d6-001/d4-23/d2-45/ek-1234567/1234567-examcard-obj.png',
    );

    const lectures = await run(['lectures', '1234567']);
    expect(lectures.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(lectures.stdout).data.items[0].cardUrl).toBe(items[0].cardUrl);

    const usage = await run(['usage', '--date', '2026-10-19', '--memo', 'x', '1234567']);
    expect(usage.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(usage.stdout).data.histories).toHaveLength(1);

    expect(Object.fromEntries(['CategoryList', 'GetTypeTotal', 'GetExamList', 'GetLectureList', 'GetLectureListLog'].map(
      (process) => [process, requests.filter((r) => r.process === process).length],
    ))).toEqual({ CategoryList: 1, GetTypeTotal: 2, GetExamList: 1, GetLectureList: 1, GetLectureListLog: 1 });
    expect(requests.find((r) => r.process === 'GetExamList')?.pageSize).toBe('50');
    expect(requests.filter((r) => r.effect === 'write')).toHaveLength(0);
  });

  test('refusals send zero requests', async () => {
    const storeDir = tempStore();
    const { transport, requests } = fakeLms();
    const o: CliRuntimeOverrides = { storeDir, principal: PRINCIPAL, credential, transport };
    const run = (args: string[]) => runCli(['item-bank', ...args, '--store-dir', storeDir], o);

    const cases: Array<[string[], string]> = [
      [['list', '--cl1', '3', '--cl2', '10', '--limit', '51'], 'limit_invalid'],
      [['lectures', 'abc'], 'lecture_key_invalid'],
      [['lectures', '1234567', '--cache-only'], 'cache_miss'],
      [['usage', '--date', '2026-10-19', '--memo', 'x', '1234567', '--cache-only'], 'cache_miss'],
      [['usage', '--date', 'not-a-date', '--memo', 'x', '1234567'], 'invalid_date'],
      [['usage', '--date', '2026-10-19', '--memo', ' ', '1234567'], 'memo_required'],
      [['usage', '--date', '2026-10-19', '--memo', 'x', 'abc'], 'lecture_key_invalid'],
    ];
    for (const [args, code] of cases) {
      const res = await run(args);
      expect(res.exitCode).toBe(EXIT_REFUSED);
      expect(res.stdout + res.stderr).toContain(code);
    }
    expect(requests).toHaveLength(0);
  });
});
