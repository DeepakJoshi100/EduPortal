// Small shared settings accessor.
import { HttpError } from './http.js';

export async function getSetting(sb, key, fallback = null) {
  const { data, error } = await sb.from('settings').select('value').eq('key', key).maybeSingle();
  if (error) return fallback;
  return data?.value ?? fallback;
}

export { HttpError };
