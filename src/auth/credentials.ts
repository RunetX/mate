import { createHash } from 'node:crypto';
import { Connection, DEFAULT_URL } from '../api/provider';

export function credentialKey(profile: Connection): string {
  if (profile.kind === 'naparnik' && profile.baseUrl === DEFAULT_URL) return 'mate1c.apiKey';
  const key = createHash('sha256').update(JSON.stringify([profile.kind, profile.id, profile.baseUrl])).digest('hex');
  return 'mate1c.apiKey.' + key;
}
