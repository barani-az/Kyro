import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { discoverOAuthServerInfo, UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { privateDir, privateFile } from '../core/private.js';

interface Stored {
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
}

/** The operating system's encryption (Electron's safeStorage in the app). */
export interface TokenCipher {
  encrypt(plain: string): Buffer;
  decrypt(data: Buffer): string;
}

/**
 * OAuth state for one remote MCP server, kept in a local file (git-ignored). With a cipher, which the
 * desktop app gives, it is encrypted for this user of this machine; without one (developer scripts) it is
 * plain JSON, and such a script can neither read nor overwrite an encrypted file. Never log this file.
 */
export class FileOAuthProvider implements OAuthClientProvider {
  constructor(
    private file: string,
    private redirect: string,
    private onRedirect: (url: URL) => void,
    private cipher?: TokenCipher,
  ) {}

  /** The value this sign-in sends and expects back, so a code from anywhere else is ignored. */
  expectedState?: string;
  state() {
    return (this.expectedState = randomBytes(16).toString('hex'));
  }

  private file_(): (Stored & { enc?: string }) | undefined {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return undefined;
    }
  }
  private read(): Stored {
    const found = this.file_();
    if (!found) return {};
    if (typeof found.enc !== 'string') {
      if (this.cipher) this.save(found); // a plain file from an older version
      return found;
    }
    try {
      return this.cipher ? (JSON.parse(this.cipher.decrypt(Buffer.from(found.enc, 'base64'))) as Stored) : {};
    } catch {
      return {}; // another user's or machine's file: sign in again
    }
  }
  private save(data: Stored) {
    privateDir(path.dirname(this.file));
    const text = JSON.stringify(data);
    fs.writeFileSync(this.file, this.cipher ? JSON.stringify({ enc: this.cipher.encrypt(text).toString('base64') }) : text, { mode: 0o600 });
    privateFile(this.file); // the mode above only applies to a new file
  }
  private write(patch: Partial<Stored>) {
    if (!this.cipher && this.file_()?.enc) throw new Error(`The saved sign-in is encrypted by the app. Sign in from the app, or delete ${this.file}.`);
    this.save({ ...this.read(), ...patch });
  }

  get redirectUrl() {
    return this.redirect;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Kyro', // shown on Atlassian's consent page; an existing sign-in keeps its registration
      redirect_uris: [this.redirect],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }
  clientInformation() {
    return this.read().clientInformation;
  }
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.write({ clientInformation: info });
  }
  tokens() {
    return this.read().tokens;
  }
  saveTokens(tokens: OAuthTokens) {
    this.write({ tokens });
  }
  redirectToAuthorization(url: URL) {
    this.onRedirect(url);
  }
  saveCodeVerifier(codeVerifier: string) {
    this.write({ codeVerifier });
  }
  codeVerifier() {
    const v = this.read().codeVerifier;
    if (!v) throw new Error('No code verifier saved.');
    return v;
  }
  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    if (scope === 'all') return this.write({ clientInformation: undefined, tokens: undefined, codeVerifier: undefined });
    if (scope === 'client') return this.write({ clientInformation: undefined });
    if (scope === 'tokens') return this.write({ tokens: undefined });
    if (scope === 'verifier') return this.write({ codeVerifier: undefined });
  }
}

/** The code from the callback, only if it carries the state this sign-in sent. */
export function codeFromCallback(url: URL, state: string | undefined): string | undefined {
  return state && url.searchParams.get('state') === state ? (url.searchParams.get('code') ?? undefined) : undefined;
}

/** Only web pages are opened: an address from a server must not start a program or open a file. */
export function isSafeToOpen(address: string): boolean {
  try {
    const url = new URL(address);
    return url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
  } catch {
    return false;
  }
}

/**
 * Ask for fewer permissions than the server offers. With no scope in the server's sign-in challenge, the sign-in
 * library asks for everything its metadata lists (scopes_supported); this trims that list to `scopes`.
 */
export function narrowScopes(scopes: string[], f: typeof fetch = fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await f(input, init);
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!res.ok || !new URL(url).pathname.startsWith('/.well-known/oauth-protected-resource')) return res;
    const meta = (await res.json()) as { scopes_supported?: unknown };
    if (Array.isArray(meta.scopes_supported)) meta.scopes_supported = meta.scopes_supported.filter((s) => scopes.includes(s));
    return new Response(JSON.stringify(meta), { status: res.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

/**
 * Cancel the saved sign-in with the service itself (OAuth token revocation, RFC 7009), so a copy of the tokens
 * stops working too. True when the service confirmed it; false when it offers no way to cancel, nothing is saved,
 * or the request failed. The caller deletes the copy on this machine either way.
 */
export async function revokeSignIn(opts: { url: string; storeFile: string; cipher?: TokenCipher; fetchFn?: typeof fetch }): Promise<boolean> {
  const saved = new FileOAuthProvider(opts.storeFile, '', () => undefined, opts.cipher);
  const tokens = saved.tokens();
  const clientId = saved.clientInformation()?.client_id;
  if (!tokens?.access_token || !clientId) return false;
  try {
    const { authorizationServerMetadata: server } = await discoverOAuthServerInfo(new URL(opts.url), { fetchFn: opts.fetchFn });
    // Only the OAuth form of the server's settings can name one; the OpenID form has no such field.
    const endpoint = server && 'revocation_endpoint' in server ? server.revocation_endpoint : undefined;
    if (!endpoint) return false;
    // The refresh token first: cancelling it also ends the access tokens made from it.
    const cancel = async (token: string, hint: string) =>
      (await (opts.fetchFn ?? fetch)(endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token, token_type_hint: hint, client_id: clientId }) })).ok;
    const refreshed = tokens.refresh_token ? await cancel(tokens.refresh_token, 'refresh_token') : true;
    const accessed = await cancel(tokens.access_token, 'access_token');
    return refreshed && accessed;
  } catch {
    return false;
  }
}

/** Loopback listener that receives the OAuth redirect (http://127.0.0.1:<port>/callback). */
function listenForCode(port: number, state: () => string | undefined): Promise<{ code: Promise<string>; close: () => void; abort: (e: Error) => void }> {
  return new Promise((resolve, reject) => {
    let deliver!: (code: string) => void;
    let fail!: (e: Error) => void;
    const code = new Promise<string>((res, rej) => {
      deliver = res;
      fail = rej;
    });
    code.catch(() => undefined); // avoid unhandled rejection if nobody awaits
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      // A request without our state is not from this sign-in: refuse it and keep waiting.
      if (!state() || url.searchParams.get('state') !== state()) {
        res.writeHead(400).end();
        return;
      }
      const c = codeFromCallback(url, state());
      const err = url.searchParams.get('error');
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(c ? '<p>Signed in. You can close this tab and return to the terminal.</p>' : '<p>Sign-in failed. You can close this tab.</p>');
      if (c) deliver(c);
      else fail(new Error(`Authorization failed: ${err ?? 'no code returned'}`));
    });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const timer = setTimeout(() => fail(new Error('Timed out waiting for sign-in (5 minutes).')), 5 * 60_000);
      resolve({
        code,
        close: () => {
          clearTimeout(timer);
          server.close();
        },
        abort: (e: Error) => fail(e),
      });
    });
  });
}

function openInBrowser(url: string) {
  if (!isSafeToOpen(url)) return;
  if (process.platform === 'win32') spawn('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' }).unref();
  else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
}

export interface RemoteOptions {
  url: string;
  /** Where OAuth client info and tokens are kept. */
  storeFile: string;
  callbackPort?: number;
  log?: (line: string) => void;
  /** Default true. When false, never open a browser: fail if the saved sign-in is missing or expired. */
  interactive?: boolean;
  /** Called with the sign-in page's address, so a UI can offer it if the browser did not open. */
  onUrl?: (url: string) => void;
  /** Aborting stops waiting for the sign-in and frees the callback port. */
  signal?: AbortSignal;
  /** Encrypts the saved sign-in. */
  cipher?: TokenCipher;
  /** Ask for only these permissions, out of all the server offers. */
  scopes?: string[];
}

/**
 * Connect to a remote (streamable HTTP) MCP server with OAuth. The first run opens the system
 * browser for sign-in; later runs reuse the saved tokens.
 */
export async function connectRemoteMcp(opts: RemoteOptions): Promise<Client> {
  const log = opts.log ?? (() => undefined);
  const port = opts.callbackPort ?? 8976;
  const interactive = opts.interactive !== false;
  let provider: FileOAuthProvider | undefined;
  const listener = interactive
    ? await listenForCode(port, () => provider?.expectedState)
    : { code: Promise.reject(new Error('not interactive')), close: () => undefined, abort: () => undefined };
  listener.code.catch(() => undefined);
  opts.signal?.addEventListener('abort', () => listener.abort(new Error('Sign-in cancelled.')), { once: true });
  const signIn = new FileOAuthProvider(opts.storeFile, `http://127.0.0.1:${port}/callback`, (url) => {
    if (!interactive || !isSafeToOpen(url.toString())) return;
    log(`Opening your browser to sign in. If nothing opens, visit:\n${url.toString()}`);
    opts.onUrl?.(url.toString());
    openInBrowser(url.toString());
  }, opts.cipher);
  provider = signIn;
  const make = () => ({
    client: new Client({ name: 'assistant', version: '0.0.1' }),
    transport: new StreamableHTTPClientTransport(new URL(opts.url), { authProvider: signIn, ...(opts.scopes ? { fetch: narrowScopes(opts.scopes) } : {}) }),
  });

  try {
    let { client, transport } = make();
    try {
      await client.connect(transport);
      return client;
    } catch (e) {
      if (!(e instanceof UnauthorizedError)) throw e;
      if (!interactive) throw new Error('Sign-in required. Run `npm run mcp:discover` to sign in again.');
    }
    await transport.finishAuth(await listener.code);
    ({ client, transport } = make());
    await client.connect(transport);
    return client;
  } finally {
    listener.close();
  }
}
