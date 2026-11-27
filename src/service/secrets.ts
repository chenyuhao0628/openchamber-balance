export const sanitizeSecrets = <T>(value: T, secrets: Iterable<string>): T => {
  const values = [...new Set(secrets)].filter(Boolean).sort((a, b) => b.length - a.length);
  const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = values.map(secret => new RegExp(Array.from(secret, char => {
    const encoded = [...Buffer.from(char)].map(byte => `%${byte.toString(16).padStart(2, '0').replace(/[a-f]/g, hex => `[${hex}${hex.toUpperCase()}]`)}`).join('');
    return `(?:${escape(char)}|${encoded}${char === ' ' ? '|\\+' : ''})`;
  }).join(''), 'g'));
  const redact = (text: string): string => patterns.reduce((result, pattern) => result.replace(pattern, '{key}'), text);
  const visit = (entry: unknown): unknown => {
    if (typeof entry === 'string') return redact(entry);
    if (typeof entry === 'number' && values.includes(String(entry))) return null;
    if (Array.isArray(entry)) return entry.map(visit);
    if (entry && typeof entry === 'object') {
      return Object.fromEntries(Object.entries(entry).map(([key, item]) => [redact(key), visit(item)]));
    }
    return entry;
  };
  return visit(value) as T;
};
