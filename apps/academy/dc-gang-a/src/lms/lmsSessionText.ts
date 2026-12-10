/**
 * Dependency-free session-text classifiers shared between `academyHttpClient.ts`,
 * `courseBookReport.ts`, and `academy-mcp/src/clinic-write-tools.ts`.
 *
 * Kept strictly free of `jsdom` and other heavy imports so server bundles built by
 * `install/endpoint_install.py` (`bun build --target=bun`) stay well below `PIN_LIMIT`.
 */

/** A login page, a session-error page or a password form: the session is not (or no longer) the teacher's. */
const sessionPage=/webUserPass|세션이 만료|normal_session_error\.jsp|popup_session_error\.jsp|<input\b[^>]*\btype\s*=\s*["']?password\b|<form\b[^>]*\bname\s*=\s*["']?loginForm\b/i;

export function isLoginOrSessionPage(text:string):boolean{
  return sessionPage.test(text);
}

/** Detects login forms, session-error pages, DayRecord `/error/error.jsp` errform redirects, and inline JS login redirects (e.g. ObjectSelectServlet 162 B redirect). */
export function isStaleSessionText(text:string):boolean{
  if(isLoginOrSessionPage(text))return true;
  if(/c_login\.jsp|SERVER_RET_SESSION_INVALID|SERVER_RET_SESSION_INACTIVE/i.test(text))return true;
  if(/(?:top\.)?location(?:\.href)?\s*=\s*['"][^'"]*(?:login|session_error)/i.test(text))return true;
  if(text.length<=512&&/<script\b/i.test(text)&&/\b(?:top\.)?location(?:\.href)?\s*=/i.test(text))return true;
  if(text.length<=512&&/<form\b[^>]*\baction\s*=\s*['"]?\/error\/error\.jsp\b/i.test(text))return true;
  return false;
}
