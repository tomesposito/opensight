import { S3Client } from '@aws-sdk/client-s3';
import { AIError, estimateTokens, providerAdapters, type Completion, type ProviderConfig } from './ai-providers.js';
import { aiEndpoint, aiProviderConfig, hostedAISettingsChange, type AiMeter } from './ai-settings.js';
import type { BedrockOptions } from './ai-bedrock.js';
import type { DeliveredCompletion } from './o-generative.js';
import { encryptMetadataSecret, decryptMetadataSecret } from './metadata-secrets.js';
import { MetadataError } from './metadata-db.js';
import { aiConsent, aiConsentKey, type AIConsent } from './metadata-resources.js';
import type { TenantContext, TenantMetadata } from './metadata.js';
import { record, invalid } from './schedule.js';

export type AIMode = 'managed' | 'byo' | 'off';
export interface HostedAIOptions { fetcher?: typeof fetch; bedrock?: BedrockOptions }
const configKey = { kind: 'ai-config' as const, id: 'provider' }, secretKey = { kind: 'secret' as const, id: 'ai-provider' };
function requireManagedConsent({ mode, consent }: { mode: AIMode; consent: AIConsent | null }): void {
  if (mode !== 'managed' || consent?.mode !== 'managed') throw new AIError(403, 'AI_CONSENT_REQUIRED', 'A workspace administrator must consent to managed AI');
  if (consent.decision !== 'granted') throw new AIError(403, 'AI_CONSENT_DECLINED', 'A workspace administrator declined managed AI');
}
/** Only deployment configuration can select Bedrock or the deterministic test provider. */
export function managedAI(env: NodeJS.ProcessEnv, injected?: BedrockOptions) {
  const managed = env.OPENSIGHT_AI_MANAGED;
  if (!managed) {
    if (env.OPENSIGHT_AI_BEDROCK_MODEL || env.OPENSIGHT_AI_TEST_STUB) throw new MetadataError('AI_MANAGED_CONFIG_INVALID', 503);
    return undefined;
  }
  if (managed === 'stub' && env.NODE_ENV === 'test' && env.OPENSIGHT_AI_TEST_STUB === '1') return { provider: 'stub' as const, model: 'persona-grounded' };
  const model = env.OPENSIGHT_AI_BEDROCK_MODEL, region = env.AWS_REGION;
  if (managed !== 'bedrock' || env.OPENSIGHT_AI_TEST_STUB || !model?.trim() || model.length > 2048 || /[\x00-\x20]/.test(model) || !region || !/^(?:us|eu|ap|ca|sa|me|af|il|mx)-(?:[a-z]+-)+\d$/.test(region)) throw new MetadataError('AI_MANAGED_CONFIG_INVALID', 503);
  const credentials = async () => {
    if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) return { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}) };
    // Reuse the already-shipped SDK's standard credential chain, without any S3 request.
    const client = new S3Client({ region });
    try { return await client.config.credentials(); } finally { client.destroy(); }
  };
  return { provider: 'bedrock' as const, model, bedrock: injected ?? { region, credentials } };
}
export class HostedAISettings {
  readonly managed;
  readonly allowed: readonly string[];
  private readonly adapters;
  constructor(private readonly metadata: TenantMetadata, private readonly encryptionKey: string, env: NodeJS.ProcessEnv,
    private readonly meter?: AiMeter, options: HostedAIOptions = {}) {
    this.managed = managedAI(env, options.bedrock);
    this.allowed = env.OPENSIGHT_AI_COMPATIBLE_URL ? [aiEndpoint(env.OPENSIGHT_AI_COMPATIBLE_URL)] : [];
    this.adapters = providerAdapters(options.fetcher, this.managed && 'bedrock' in this.managed ? this.managed.bedrock : undefined);
  }
  private async saved(context: TenantContext) {
    // Read the mode and latest decision under the same tenant lock.
    const rows = await this.metadata.list(context, configKey.kind);
    const config = rows.find(row => row.id === configKey.id), decision = rows.find(row => row.id === aiConsentKey.id);
    return { config, mode: this.mode(config?.body), consent: aiConsent(decision?.body), consentVersion: decision?.version ?? 0 };
  }
  private mode(body?: Record<string, unknown>): AIMode { return body?.mode as AIMode ?? (body?.provider ? 'byo' : this.managed ? 'managed' : 'off'); }
  private provider(body: Record<string, unknown>): ProviderConfig {
    return aiProviderConfig({ provider: body.provider, model: body.model, ...(body.baseUrl ? { baseUrl: body.baseUrl } : {}) }, this.allowed);
  }
  private async key(context: TenantContext, body: Record<string, unknown>): Promise<string | undefined> {
    if (!body.secretId) return undefined;
    const secret = await this.metadata.get(context, { kind: 'secret', id: String(body.secretId) });
    return decryptMetadataSecret(String(secret.body.ciphertext), this.encryptionKey, context, secret);
  }
  async summary(context: TenantContext) {
    const { config, mode, consent } = await this.saved(context), body = config?.body;
    const credits = this.meter?.credits ? await this.meter.credits(context.namespaceId) : null;
    const hasKey = !!body && !!await this.key(context, body);
    const managedAvailable = !!this.managed && credits !== null && credits.limit !== null;
    const managedGranted = managedAvailable && consent?.mode === 'managed' && consent.decision === 'granted';
    const configured = mode === 'managed' ? managedGranted && credits.remaining > 0
      : mode === 'byo' && !!body?.provider && body.provider !== 'bedrock' && hasKey;
    const state = mode === 'managed' && managedGranted && credits.remaining === 0 ? 'credit-limit'
      : configured ? 'configured' : mode === 'byo' && body?.provider === 'bedrock' ? 'needs-approval' : 'not-configured';
    return { mode, configured, state, credits, managedAvailable, consent,
      provider: mode === 'managed' ? 'bedrock' : body?.provider ?? null, model: mode === 'managed' ? this.managed?.model ?? '' : body?.model ?? '',
      ...(body?.baseUrl ? { baseUrl: body.baseUrl } : {}), hasKey, keyStorage: 'encrypted-metadata', canSaveKey: true, compatibleBaseUrls: this.allowed };
  }
  /** The non-secret identity of the same provider selected by complete(). */
  async configurationIdentity(context: TenantContext) {
    const { config, mode } = await this.saved(context);
    const provider = mode === 'managed' ? this.managed : mode === 'byo' && config ? this.provider(config.body) : undefined;
    if (!provider) throw new AIError(503, 'AI_NOT_CONFIGURED', 'AI provider is not configured');
    return { mode, provider: provider.provider, model: provider.model, version: config?.version ?? 0 };
  }
  async status(context: TenantContext) {
    const { mode, configured, state, credits, managedAvailable } = await this.summary(context);
    return { mode, configured, state, credits, managedAvailable };
  }
  async save(context: TenantContext, raw: unknown) {
    const change = hostedAISettingsChange(raw, this.allowed);
    const { config: current, consent: existing, consentVersion } = await this.saved(context);
    const actor = { by: context.userId, at: new Date().toISOString() };
    if (change.consent === 'declined') {
      return this.metadata.put(context, aiConsentKey, { ...actor, decision: 'declined', mode: 'managed' }, consentVersion);
    }
    if (change.consent === 'granted') {
      // The explicit re-grant action (#567): the only save that may reverse a
      // recorded decline. A plain mode/provider re-save never does.
      if (!this.managed) throw new AIError(503, 'AI_MANAGED_UNAVAILABLE', 'Managed AI is not enabled for this deployment');
      return this.metadata.put(context, aiConsentKey, { ...actor, decision: 'granted', mode: 'managed' }, consentVersion);
    }
    const { mode, provider: next } = change;
    if (mode === 'managed' && !this.managed) throw new AIError(503, 'AI_MANAGED_UNAVAILABLE', 'Managed AI is not enabled for this deployment');
    if (next?.provider === 'bedrock') throw new AIError(409, 'AI_BEDROCK_APPROVAL_REQUIRED', 'Amazon Bedrock is managed only');
    const retain = !next || current?.body.provider === next.provider && current.body.baseUrl === next.baseUrl;
    const savedBody = next ? { ...next, mode, ...(retain && current?.body.secretId ? { secretId: current.body.secretId } : {}) } : { ...current?.body, mode };
    if (mode === 'off') return this.metadata.put(context, configKey, savedBody, current?.version ?? 0);
    // A recorded managed decline is sticky (#567, cold review): no mode or
    // provider save — including a BYO detour and back — may overwrite it.
    // The configuration itself still updates; only the explicit grant
    // action above can reverse the decision.
    if (existing?.mode === 'managed' && existing.decision === 'declined') {
      return this.metadata.put(context, configKey, savedBody, current?.version ?? 0);
    }
    // An unchanged save keeps the recorded decision exactly as it stands
    // (#567): re-saving the mode/provider already in effect must not grant
    // over a decline, nor manufacture a grant where none was recorded. The
    // first explicit save (no consent on record) still grants, as does any
    // actual change of mode or provider.
    const sameConfig = !!current && mode === this.mode(current.body) && (!next
      || current.body.provider === next.provider && current.body.model === next.model && current.body.baseUrl === next.baseUrl);
    const unchanged = existing && (sameConfig || existing.mode === 'managed' && !next && mode === 'managed');
    if (unchanged) return this.metadata.put(context, configKey, savedBody, current?.version ?? 0);
    const consent: AIConsent = next
      ? { ...actor, decision: 'granted', mode: 'byo', provider: next.provider }
      : { ...actor, decision: 'granted', mode: 'managed' };
    await this.metadata.batch(context, [
      { key: configKey, body: savedBody, expectedVersion: current?.version ?? 0 },
      { key: aiConsentKey, body: consent, expectedVersion: consentVersion },
    ]);
  }
  async saveKey(context: TenantContext, raw: unknown) {
    const body = record(raw, ['key']), { config: saved } = await this.saved(context);
    if (!saved?.body.provider) throw new AIError(409, 'AI_NOT_CONFIGURED', 'Save provider and model before saving a key');
    if (saved.body.provider === 'bedrock') throw new AIError(409, 'AI_BEDROCK_APPROVAL_REQUIRED', 'Amazon Bedrock is managed only');
    if (typeof body.key !== 'string' || !body.key.length || body.key.length > 4096 || /[\x00-\x20]/.test(body.key)) invalid('$.key', 'expected a nonempty API key without whitespace');
    let version = 0;
    try { version = (await this.metadata.get(context, secretKey)).version; } catch (e) { if (!(e instanceof MetadataError && e.code === 'RESOURCE_NOT_FOUND')) throw e; }
    await this.metadata.batch(context, [
      { key: secretKey, body: encryptMetadataSecret(body.key, this.encryptionKey, context, secretKey), expectedVersion: version },
      { key: configKey, body: { ...saved.body, secretId: secretKey.id }, expectedVersion: saved.version },
    ]);
  }
  /** Charge a validated answer, including a pending receipt retry, without recording token spend again. */
  async commitReceipt(context: TenantContext, count: number, managed: boolean): Promise<void> {
    if (!managed) return;
    requireManagedConsent(await this.saved(context));
    if (!this.meter?.commit) throw new AIError(503, 'AI_MANAGED_UNAVAILABLE', 'Managed AI is unavailable for this workspace');
    await this.meter.commit(context.namespaceId, 0, false, count);
  }
  async complete(context: TenantContext, input: Completion, test = false): Promise<DeliveredCompletion> {
    const settings = await this.saved(context), { config: saved, mode } = settings;
    let key = '', config: ProviderConfig, adapter;
    if (mode === 'managed') {
      requireManagedConsent(settings);
      if (!this.managed || !this.meter?.commit || !this.meter.credits || (await this.meter.credits(context.namespaceId)).limit === null) throw new AIError(503, 'AI_MANAGED_UNAVAILABLE', 'Managed AI is unavailable for this workspace');
      config = { provider: 'bedrock', model: this.managed.model }; adapter = this.adapters[this.managed.provider];
      // Connection tests are credit-free, not cost-free: the pre-call gate
      // (monthly credits + daily spend cap) applies to them too (#217).
      await this.meter.check(context.namespaceId, true);
      // An admin may have withdrawn consent while the credit and spend checks ran.
      requireManagedConsent(await this.saved(context));
    } else if (mode === 'byo' && saved) {
      config = this.provider(saved.body);
      if (config.provider === 'bedrock') throw new AIError(409, 'AI_BEDROCK_APPROVAL_REQUIRED', 'Amazon Bedrock is managed only');
      key = await this.key(context, saved.body) ?? '';
      if (!key) throw new AIError(503, 'AI_NOT_CONFIGURED', 'Provider API key is not configured');
      adapter = this.adapters[config.provider];
    } else throw new AIError(503, 'AI_NOT_CONFIGURED', 'AI provider is not configured');
    const result = await adapter.complete(config, key, input);
    // Token spend is an operator cost even when grammar/policy later rejects delivery.
    // Count zero leaves the monthly delivered-answer allowance untouched.
    // Connection tests commit the same way (#217): their tokens land in the
    // spend ledger so the daily cap accounts for them, still at zero credits.
    if (mode === 'managed') await this.meter!.commit!(context.namespaceId, result.tokens ?? estimateTokens(input.system, input.prompt, result.text), result.tokens === undefined, 0);
    let committed = false;
    return { managed: mode === 'managed', text: key ? result.text.split(key).join('[redacted]') : result.text, remaining: async () => mode === 'managed' ? (await this.meter!.credits!(context.namespaceId)).remaining : Infinity, commit: async (count = 1) => {
      if (committed || test || mode !== 'managed') return;
      await this.commitReceipt(context, count, true);
      committed = true;
    } };
  }
}
