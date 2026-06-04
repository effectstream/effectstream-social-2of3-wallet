// Google Identity Services wrapper.
//
// Two flows, both via GIS, sharing the same OAuth client_id:
//   - ID flow (sign-in): renderButton + callback → ID token → sub used as the
//     IndexedDB namespace. We do NOT verify the JWT (sub is not secret here).
//   - Token flow (Drive): initTokenClient with scope=drive.appdata → access
//     token used to call the Drive REST API. Implicit grant, ~1h, no refresh
//     token; re-request when expired.

declare global {
  interface Window {
    google?: {
      accounts: {
        id: {
          initialize(opts: {
            client_id: string;
            callback: (resp: { credential: string }) => void;
            auto_select?: boolean;
            cancel_on_tap_outside?: boolean;
          }): void;
          renderButton(
            parent: HTMLElement,
            opts: { theme?: string; size?: string; type?: string; text?: string },
          ): void;
          prompt(): void;
          disableAutoSelect(): void;
          revoke(sub: string, callback: () => void): void;
        };
        oauth2: {
          initTokenClient(opts: {
            client_id: string;
            scope: string;
            callback: (resp: TokenResponse) => void;
            error_callback?: (err: { type: string; message?: string }) => void;
            prompt?: '' | 'consent' | 'none';
          }): TokenClient;
          revoke(token: string, callback: () => void): void;
        };
      };
    };
  }
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

interface TokenClient {
  requestAccessToken(opts?: { prompt?: '' | 'consent' | 'none' }): void;
}

const CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined;
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';

export interface GoogleIdentity {
  sub: string;
  email?: string;
  name?: string;
  idToken: string;
}

interface JwtPayload {
  sub: string;
  email?: string;
  name?: string;
}

function decodeJwtPayload(jwt: string): JwtPayload {
  const parts = jwt.split('.');
  if (parts.length !== 3) throw new Error('not a JWT');
  const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
  const padding = padded.length % 4 ? '='.repeat(4 - (padded.length % 4)) : '';
  const json = atob(padded + padding);
  return JSON.parse(json) as JwtPayload;
}

function waitForGis(): Promise<NonNullable<Window['google']>> {
  return new Promise((resolve, reject) => {
    if (window.google) return resolve(window.google);
    let tries = 0;
    const t = setInterval(() => {
      tries++;
      if (window.google) {
        clearInterval(t);
        resolve(window.google);
      } else if (tries > 100) {
        clearInterval(t);
        reject(new Error('Google Identity Services script did not load'));
      }
    }, 50);
  });
}

function requireClientId(): string {
  if (!CLIENT_ID || CLIENT_ID.startsWith('YOUR_CLIENT_ID')) {
    throw new Error(
      'VITE_GOOGLE_CLIENT_ID is not configured — copy .env.example to .env and fill it in.',
    );
  }
  return CLIENT_ID;
}

let pendingResolve: ((id: GoogleIdentity) => void) | undefined;

export async function initGoogleSignIn(buttonElement: HTMLElement): Promise<void> {
  const clientId = requireClientId();
  const gis = await waitForGis();
  gis.accounts.id.initialize({
    client_id: clientId,
    callback: (resp) => {
      try {
        const payload = decodeJwtPayload(resp.credential);
        const id: GoogleIdentity = {
          sub: payload.sub,
          email: payload.email,
          name: payload.name,
          idToken: resp.credential,
        };
        pendingResolve?.(id);
        pendingResolve = undefined;
      } catch (err) {
        console.error('failed to decode Google ID token:', err);
      }
    },
    auto_select: false,
    cancel_on_tap_outside: false,
  });
  gis.accounts.id.renderButton(buttonElement, {
    theme: 'filled_black',
    size: 'medium',
    type: 'standard',
    text: 'signin_with',
  });
}

export function awaitSignIn(): Promise<GoogleIdentity> {
  return new Promise((resolve) => {
    pendingResolve = resolve;
  });
}

export async function signOut(sub: string | undefined): Promise<void> {
  const gis = await waitForGis().catch(() => undefined);
  if (!gis) return;
  gis.accounts.id.disableAutoSelect();
  if (sub) {
    await new Promise<void>((resolve) => gis.accounts.id.revoke(sub, () => resolve()));
  }
}

// ── Drive token flow ────────────────────────────────────────────────────
// Cached in-memory only; expires_in is honored. Callers MAY pass force=true
// to drop the cache and re-prompt (e.g. after a failed Drive call).

interface CachedToken {
  accessToken: string;
  expiresAt: number; // ms epoch
}
let driveTokenCache: CachedToken | undefined;

export async function requestDriveAccessToken(opts?: {
  force?: boolean;
}): Promise<string> {
  if (
    !opts?.force &&
    driveTokenCache &&
    driveTokenCache.expiresAt > Date.now() + 30_000
  ) {
    return driveTokenCache.accessToken;
  }

  const clientId = requireClientId();
  const gis = await waitForGis();

  return new Promise<string>((resolve, reject) => {
    const client = gis.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: DRIVE_SCOPE,
      callback: (resp) => {
        if (resp.error) {
          reject(new Error(`${resp.error}: ${resp.error_description ?? ''}`));
          return;
        }
        if (!resp.access_token) {
          reject(new Error('no access_token in Drive grant response'));
          return;
        }
        driveTokenCache = {
          accessToken: resp.access_token,
          expiresAt: Date.now() + (resp.expires_in ?? 3000) * 1000,
        };
        resolve(resp.access_token);
      },
      error_callback: (err) => reject(new Error(`Drive auth: ${err.type}`)),
    });
    client.requestAccessToken({ prompt: opts?.force ? 'consent' : '' });
  });
}

export function clearDriveToken(): void {
  driveTokenCache = undefined;
}
