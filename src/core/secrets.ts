// Keys and tokens with a known shape, hidden wherever they appear.
const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google
  /\bsk-[A-Za-z0-9_-]{20,}/g, // OpenAI and others
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, // GitHub
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS
  /\bATATT[A-Za-z0-9_=-]{20,}/g, // Atlassian API token
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // a signed token (JWT)
];
const LABEL = String.raw`\b(pass(?:word|wd)?|pwd|secret|api[ _-]?key|access[ _-]?token|client[ _-]?secret|token)`;
// "password: x" or "api_key=x": the value after the label.
const LABELLED = new RegExp(`${LABEL}(\\s*[:=]\\s*)(\\S{3,})`, 'gi');
// "my password is x": only a value that looks like one (six or more characters with a digit or symbol), so
// "the password is too short" stays as it is.
const SAID = new RegExp(`${LABEL}(\\s+is\\s+)(?=\\S*[\\d\\W])(\\S{6,})`, 'gi');

/**
 * Hide passwords, keys and tokens before text goes to the AI or into the audit log. A ticket needs the problem,
 * not the secret someone pasted with it. Screenshots can't be read here, so they go as they are.
 */
export function maskSecrets(text: string): string {
  let out = text;
  for (const re of SECRETS) out = out.replace(re, '[hidden]');
  return out
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 [hidden]')
    .replace(LABELLED, '$1$2[hidden]')
    .replace(SAID, '$1$2[hidden]');
}

/** The same for every piece of text inside a value (an audit entry, a tool's arguments). */
export function maskDeep<T>(value: T): T {
  if (typeof value === 'string') return maskSecrets(value) as T;
  if (Array.isArray(value)) return value.map(maskDeep) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v)])) as T;
  return value;
}
