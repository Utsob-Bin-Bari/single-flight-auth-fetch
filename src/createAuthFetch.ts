export class AuthRefreshError extends Error {
  constructor(cause: unknown) {
    super('Token refresh failed', { cause });
    this.name = 'AuthRefreshError';
  }
}

export type AuthFetchOptions = {
  fetch?: typeof fetch;
  getAccessToken: () => string | null | Promise<string | null>;
  refresh: () => Promise<string>;
  onLogout?: (reason: unknown) => void;
  isUnauthorized?: (res: Response) => boolean;
};

/**
 * Returns a fetch that adds a bearer token and, on a 401, refreshes it once
 * (shared by all concurrent requests) and replays the request once.
 * `refresh` must persist the new token so `getAccessToken` returns it.
 */
export function createAuthFetch(options: AuthFetchOptions): typeof fetch {
  const { getAccessToken, refresh, onLogout } = options;
  const isUnauthorized = options.isUnauthorized ?? ((res: Response) => res.status === 401);
  const baseFetch: typeof fetch = options.fetch ?? ((...args) => globalThis.fetch(...args));

  let tokenVersion = 0;
  let loggedOutVersion = -1;
  let inflight: Promise<string> | null = null;

  const refreshOnce = (): Promise<string> => {
    inflight ??= Promise.resolve()
      .then(refresh)
      .then(
        (token) => {
          tokenVersion++;
          return token;
        },
        (error: unknown) => {
          onLogout?.(error);
          throw new AuthRefreshError(error);
        },
      )
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };

  return async (input, init) => {
    const template = new Request(input, init);

    const send = (token: string | null) => {
      const request = template.clone();
      if (token) request.headers.set('Authorization', `Bearer ${token}`);
      return baseFetch(request);
    };

    const sentVersion = tokenVersion;
    const response = await send(await getAccessToken());
    if (!isUnauthorized(response)) return response;

    if (template.signal.aborted) throw template.signal.reason ?? new Error('Aborted');

    const token = tokenVersion === sentVersion ? await refreshOnce() : await getAccessToken();
    const replayed = await send(token);
    if (isUnauthorized(replayed) && loggedOutVersion !== tokenVersion) {
      loggedOutVersion = tokenVersion;
      onLogout?.(replayed);
    }
    return replayed;
  };
}
