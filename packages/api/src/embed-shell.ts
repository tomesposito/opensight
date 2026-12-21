import { MetadataError } from './metadata-db.js';

export interface EmbedShellVersion {
  version: string;
  status: 'current' | 'supported';
}

export const EMBED_SHELL_VERSIONS: readonly EmbedShellVersion[] = [
  { version: '1', status: 'current' },
];

function supportedVersion(version: unknown, registry: readonly EmbedShellVersion[]): string {
  if (typeof version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(version)
    || !registry.some(entry => entry.version === version)) {
    throw new MetadataError('EMBED_SHELL_VERSION_UNSUPPORTED', 422);
  }
  return version;
}

export function currentEmbedShellVersion(registry = EMBED_SHELL_VERSIONS): string {
  return supportedVersion(registry.find(entry => entry.status === 'current')?.version, registry);
}

export function resolveEmbedShellVersion(pin: unknown, registry = EMBED_SHELL_VERSIONS): string {
  return pin === undefined ? currentEmbedShellVersion(registry) : supportedVersion(pin, registry);
}

export function embedShellTemplateKind(version: string, fullApp: { landingRoute: string } | undefined,
  registry = EMBED_SHELL_VERSIONS): 'full-app' | 'fixed' {
  supportedVersion(version, registry);
  // All supported versions currently share one pair of built templates.
  return fullApp ? 'full-app' : 'fixed';
}
