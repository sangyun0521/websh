const TOKEN_KEY = 'websh-token';

export interface SessionInfo {
  id: string;
  title: string;
  pid: number;
  cwd: string;
  clients: number;
  createdAt: number;
  lastActivity: number;
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Pick up `?token=` from the address bar, remember it, and remove it from the URL. */
export function initToken(): string | null {
  const params = new URLSearchParams(location.search);
  const fromUrl = params.get('token');
  if (fromUrl) {
    localStorage.setItem(TOKEN_KEY, fromUrl);
    params.delete('token');
    const query = params.toString();
    history.replaceState(null, '', location.pathname + (query ? `?${query}` : '') + location.hash);
  }
  return localStorage.getItem(TOKEN_KEY);
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { Authorization: `Bearer ${getToken() ?? ''}` },
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(res.status, body.error ?? res.statusText);
  return body as T;
}

export type AuthState = 'ok' | 'unauthorized' | 'unreachable';

export async function checkAuth(): Promise<AuthState> {
  try {
    await api('/api/ping');
    return 'ok';
  } catch (err) {
    return err instanceof ApiError && err.status === 401 ? 'unauthorized' : 'unreachable';
  }
}

export function listSessions(): Promise<SessionInfo[]> {
  return api<SessionInfo[]>('/api/sessions');
}

/** Resolve `filePath` against the session's cwd on the server and start a browser download. */
export async function downloadFile(sessionId: string | null, filePath: string): Promise<string> {
  const query = new URLSearchParams({ path: filePath });
  if (sessionId) query.set('session', sessionId);
  const link = await api<{ url: string; name: string }>(`/api/download-link?${query}`, { method: 'POST' });
  const a = document.createElement('a');
  a.href = link.url;
  a.download = link.name;
  document.body.append(a);
  a.click();
  a.remove();
  return link.name;
}

/** Upload into the session's current directory. Uses XHR because fetch has no upload progress. */
export function uploadFile(sessionId: string, file: File, onProgress: (fraction: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/upload?${new URLSearchParams({ session: sessionId, name: file.name })}`);
    xhr.setRequestHeader('Authorization', `Bearer ${getToken() ?? ''}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      let body: { path?: string; error?: string } = {};
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        // non-JSON error page
      }
      if (xhr.status === 200 && body.path) resolve(body.path);
      else reject(new ApiError(xhr.status, body.error ?? `upload failed (HTTP ${xhr.status})`));
    };
    xhr.onerror = () => reject(new ApiError(0, 'network error'));
    xhr.send(file);
  });
}
