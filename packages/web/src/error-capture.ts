import { pages, parseRoute } from './app-navigation.js';
import { reportDetails, type ReportDetails } from './error-report.js';

function browserFamily(agent: string) {
  if (/Edg(?:e|A|iOS)?\//.test(agent)) return 'Edge';
  if (/OPR\//.test(agent)) return 'Opera';
  if (/(?:Firefox|FxiOS)\//.test(agent)) return 'Firefox';
  if (/(?:Chrome|CriOS)\//.test(agent)) return 'Chrome';
  return agent.includes('Safari/') ? 'Safari' : 'Other';
}

export function browserReport(errorCode: string, stackFrames?: string[]): ReportDetails {
  const page = typeof window === 'undefined' ? undefined : parseRoute(window.location?.hash ?? '')?.page;
  return reportDetails({ errorCode, stackFrames, route: page ? pages[page].path : '/',
    browserFamily: browserFamily(globalThis.navigator?.userAgent ?? '') });
}

// Chromium and Firefox/Safari stack formats. Only accept the same-origin
// production app bundle. Drop function names, hashes and the entire URL.
export function appFrames(stack: unknown, origin: string): string[] {
  if (typeof stack !== 'string') return [];
  const frames: string[] = [];
  for (const line of stack.slice(0, 8192).split('\n')) {
    const match = /(?:^|[\s(@])(https?:\/\/[^\s()]+)\/assets\/index-[\w-]+\.js:(\d+):(\d+)\)?$/.exec(line);
    if (match && match[1] === origin) frames.push(`index.js:${match[2]}:${match[3]}`);
    if (frames.length === 5) break;
  }
  return frames;
}

export function listenForExceptions(target: Window, capture: (details: ReportDetails) => void) {
  function report(reason: unknown) {
    if (reason instanceof Error && (reason.name === 'AbortError' || reason.name === 'ApiError' || reason.name === 'QueryError')) return;
    capture(browserReport('CLIENT_EXCEPTION', appFrames(reason instanceof Error ? reason.stack : undefined, target.location.origin)));
  }
  const error = (event: ErrorEvent) => report(event.error);
  const rejection = (event: PromiseRejectionEvent) => report(event.reason);
  target.addEventListener('error', error);
  target.addEventListener('unhandledrejection', rejection);
  return () => {
    target.removeEventListener('error', error);
    target.removeEventListener('unhandledrejection', rejection);
  };
}
