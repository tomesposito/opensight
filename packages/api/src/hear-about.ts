import { MetadataError, type SqlRow } from './metadata-db.js';

const sources = ['github', 'ai-assistant', 'search', 'docs', 'invited', 'community', 'other'];
type InvalidCode = 'ACCESS_REQUEST_INVALID' | 'SIGNUP_INVALID' | 'METADATA_INVALID';
export interface HearAboutInput { hearAbout?: unknown; hearAboutPrompt?: unknown }
export interface HearAbout { hearAbout: string | null; hearAboutPrompt: string | null }

export function parseHearAbout(input: HearAboutInput, code: InvalidCode): HearAbout {
  function invalid(field: keyof HearAbout): never {
    throw new MetadataError(code, 400, code === 'METADATA_INVALID' ? { field } : undefined);
  }
  const source = input.hearAbout ?? '';
  if (typeof source !== 'string') invalid('hearAbout');
  const hearAbout = source.trim() || null;
  if (hearAbout && !sources.includes(hearAbout)) invalid('hearAbout');
  if (hearAbout !== 'ai-assistant') return { hearAbout, hearAboutPrompt: null };

  const prompt = input.hearAboutPrompt ?? '';
  if (typeof prompt !== 'string' || prompt.trim().length > 500 || prompt.includes('\0')) invalid('hearAboutPrompt');
  return { hearAbout, hearAboutPrompt: prompt.trim() || null };
}

export function storedHearAbout(row: SqlRow): HearAbout {
  return {
    hearAbout: row.hear_about == null ? null : String(row.hear_about),
    hearAboutPrompt: row.hear_about_prompt == null ? null : String(row.hear_about_prompt),
  };
}
