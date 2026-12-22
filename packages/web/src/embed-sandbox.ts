import type { GenerateEmbedUrlForAnonymousUser, GenerateEmbedUrlForRegisteredUser } from '@opensight/embedding-sdk';
import { isHostAction, type EmbedHostAction } from '@opensight/embedding-sdk/events';

export type SandboxConfig = {
  apiBase: string;
  embedOrigin?: string;
  dashboardId: string;
  sessionLifetimeInMinutes?: number;
  appearancePreset?: string;
} & (
  | { mode: 'registered'; userArn: string }
  | { mode: 'anonymous'; namespace: string; authorizedResourceArns: string[] }
);

function apiUrl(raw: string): URL | undefined {
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw) || /[?#\s\\]/.test(raw)) return;
  try {
    const url = new URL(raw);
    if (!url.username && !url.password) return url;
  } catch { return; }
}

export function defaultEmbedOrigin(apiBase: string): string {
  return apiUrl(apiBase)?.origin ?? '';
}

function exactEmbedOrigin(raw: string): boolean {
  const url = apiUrl(raw);
  return !!url && raw === url.origin && (/^[a-z0-9.-]+$/i.test(url.hostname) || /^\[[a-f0-9:]+\]$/i.test(url.hostname))
    && (url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
}

const identifier = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(value);

export function validateSandboxConfig(config: SandboxConfig): (SandboxConfig & { embedOrigin: string }) | string {
  const api = apiUrl(config?.apiBase);
  if (!api) return 'INVALID_API_BASE — Use an HTTP or HTTPS URL without credentials, query or fragment.';
  const embedOrigin = config.embedOrigin ?? api.origin;
  if (!exactEmbedOrigin(embedOrigin)) return 'INVALID_EMBED_ORIGIN — Enter an exact HTTPS or loopback HTTP origin without a path.';
  if (!identifier(config.dashboardId)) return 'INVALID_DASHBOARD_ID — Enter a dashboard ID using letters, digits, underscores or hyphens.';
  const { sessionLifetimeInMinutes: minutes, appearancePreset } = config;
  if (minutes !== undefined && (!Number.isSafeInteger(minutes) || minutes < 15 || minutes > 600)) {
    return 'INVALID_LIFETIME — Use 15 to 600 whole minutes.';
  }
  if (appearancePreset !== undefined && (typeof appearancePreset !== 'string' || !appearancePreset.trim() || appearancePreset.length > 40)) {
    return 'INVALID_APPEARANCE_PRESET — Enter a saved name of 1 to 40 characters.';
  }
  if (config.mode === 'registered') {
    if (typeof config.userArn !== 'string' || !/^urn:opensight:[A-Za-z0-9_-]{1,512}:user\/[A-Za-z0-9_-]{1,512}$/.test(config.userArn)) {
      return 'INVALID_USER_ARN — Use urn:opensight:namespace:user/id.';
    }
  } else if (config.mode === 'anonymous') {
    if (!identifier(config.namespace)) return 'INVALID_NAMESPACE — Enter the anonymous namespace.';
    const resources = config.authorizedResourceArns;
    if (!Array.isArray(resources) || !resources.length || resources.length > 25
      || resources.some(arn => typeof arn !== 'string' || !/^urn:opensight:[A-Za-z0-9_-]{1,512}:dashboard\/[A-Za-z0-9_-]{1,512}$/.test(arn))
      || !resources.some(arn => arn.endsWith('/' + config.dashboardId))) {
      return 'INVALID_RESOURCE_ARNS — Enter 1 to 25 dashboard ARNs including the initial dashboard.';
    }
  } else return 'INVALID_MODE — Choose registered or anonymous.';
  return { ...config, apiBase: api.href.replace(/\/+$/, ''), embedOrigin };
}

export function buildIssuanceRequest(input: SandboxConfig, token: string): { url: string; init: RequestInit } | string {
  const config = validateSandboxConfig(input);
  if (typeof config === 'string') return config;
  if (typeof token !== 'string' || !/^[!-~]+$/.test(token)) return 'INVALID_TOKEN — Enter an API token without the Bearer prefix.';
  const dashboard = {
    ExperienceConfiguration: { Dashboard: { InitialDashboardId: config.dashboardId } },
    SessionLifetimeInMinutes: config.sessionLifetimeInMinutes,
    AppearancePreset: config.appearancePreset,
  };
  const body: GenerateEmbedUrlForRegisteredUser | GenerateEmbedUrlForAnonymousUser = config.mode === 'registered'
    ? { ...dashboard, UserArn: config.userArn }
    : { ...dashboard, Namespace: config.namespace, AuthorizedResourceArns: config.authorizedResourceArns };
  const endpoint = config.mode === 'registered' ? 'GenerateEmbedUrlForRegisteredUser' : 'GenerateEmbedUrlForAnonymousUser';
  return {
    url: `${config.apiBase}/api/embedding/${endpoint}`,
    init: {
      method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    },
  };
}

export interface LogEntry {
  at: number;
  direction: 'in' | 'out' | 'local';
  name: string;
  detail: string;
}

export function sanitize(text: string): string {
  return text.replace(/https?:\/\/\S+|#bootstrap=\S*|\bBearer\s+\S+/gi, '[redacted]');
}

export function appendLog(entries: readonly LogEntry[], entry: LogEntry): LogEntry[] {
  return [...entries.slice(-199), { ...entry, name: sanitize(entry.name), detail: sanitize(entry.detail) }];
}

const markers = { in: '← in', out: '→ out', local: '· local' };
export function formatLogEntry(entry: LogEntry): string {
  const time = new Date(entry.at).toISOString().slice(11, 23);
  return sanitize(`${time}  ${markers[entry.direction]}  ${entry.name}  ${entry.detail}`.trimEnd());
}

export function buildSetFilter(filterId: string, rawValues: string): EmbedHostAction | string {
  if (typeof filterId !== 'string' || !filterId.trim()) return 'INVALID_FILTER_ID — Enter a filter ID.';
  if (typeof rawValues !== 'string') return 'INVALID_FILTER_VALUES — Enter comma-separated values.';
  const values = rawValues.split(',').map(value => value.trim()).filter(Boolean)
    .map(value => /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) ? Number(value) : value);
  const action = { type: 'setFilter', filterId, values };
  if (!values.length) return 'EMPTY_FILTER_VALUES — Enter at least one filter value.';
  return isHostAction(action) ? action : 'INVALID_FILTER — Check the filter ID and use distinct, finite values.';
}

export function buildNavigate(path: string): EmbedHostAction | string {
  const action = { type: 'navigate', path };
  return isHostAction(action) ? action : 'INVALID_PATH — Use an embed route such as /dashboards.';
}

export function buildRefresh(): EmbedHostAction | string {
  const action = { type: 'refresh' };
  return isHostAction(action) ? action : 'INVALID_REFRESH — Refresh is unavailable.';
}
