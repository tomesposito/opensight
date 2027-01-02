import { pages } from './pages.js';

// Public vocabulary shared with the API. Never interpolate a server message,
// exception, URL, function name or guessed "safe-looking" identifier.
const templates = {
  MANUAL_REPORT: 'Something on this page did not work as expected.',
  UI_ERROR: 'The page displayed an error.',
  CLIENT_EXCEPTION: 'An unexpected error occurred in the browser.',
  NETWORK_ERROR: 'The browser could not reach the server.',
  API_RESPONSE_INVALID: 'The server returned an unreadable response.',
  API_REQUEST_FAILED: 'The request could not be completed.',
  INTERNAL_ERROR: 'The server could not complete the request.',
  RESOURCE_NOT_FOUND: 'The requested item could not be found.',
  UPLOAD_EXPIRED: 'The upload expired.',
  QUERY_FAILED: 'The query failed.',
  QUERY_TIMEOUT: 'The query took too long.',
  ANALYSIS_SAVE_FAILED: 'The analysis could not be saved.',
  ANALYSIS_RESPONSE_INVALID: 'The analysis response was incomplete.',
  DASHBOARD_RESPONSE_INVALID: 'The dashboard response was incomplete.',
  DATASET_NOT_FOUND: 'The dataset could not be found.',
  NOTEBOOK_NOT_FOUND: 'The notebook could not be found.',
  AI_NOT_CONFIGURED: 'The AI Assistant is unavailable.',
  WORKSPACE_UNAVAILABLE: 'The workspace is unavailable.',
  CONTROL_PAYLOAD_TOO_LARGE: 'The request exceeded the workspace size limit.',
} as const;
type Code = keyof typeof templates;
const browsers = ['Chrome', 'Edge', 'Firefox', 'Safari', 'Opera', 'Other'] as const;
export interface ReportDetails {
  errorCode: Code;
  messageTemplate: string;
  route: string;
  browserFamily: typeof browsers[number];
  stackFrames?: string[];
}
export interface ReportStamp { appVersion: string; timestamp: string; reportId: string }
export type PublicReport = ReportDetails & ReportStamp;
export type ReportResult = { status: 'filed' | 'commented'; issueNumber: number } | { status: 'stored' | 'disabled' };

export function reportDetails(input: Record<string, unknown>): ReportDetails {
  const errorCode = typeof input.errorCode === 'string' && Object.hasOwn(templates, input.errorCode)
    ? input.errorCode as Code : 'API_REQUEST_FAILED';
  const route = Object.values(pages).find(page => page.path === input.route)?.path ?? '/';
  const browserFamily = browsers.find(name => name === input.browserFamily) ?? 'Other';
  // Only normalized locations in the application bundle, never arbitrary
  // script paths, third-party libraries, bundle hashes or stack text.
  const frames = errorCode === 'CLIENT_EXCEPTION' && Array.isArray(input.stackFrames)
    ? input.stackFrames.filter((frame): frame is string => typeof frame === 'string'
      && /^index\.js:[1-9]\d{0,5}:[1-9]\d{0,6}$/.test(frame)).slice(0, 5) : [];
  return { errorCode, messageTemplate: templates[errorCode], route, browserFamily,
    ...(frames.length ? { stackFrames: frames } : {}) };
}
