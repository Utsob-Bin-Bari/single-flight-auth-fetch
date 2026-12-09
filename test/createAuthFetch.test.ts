import { describe, expect, it, vi } from 'vitest';
import { AuthRefreshError, createAuthFetch } from '../src/createAuthFetch';

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const flush = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};

type Sent = { url: string; auth: string | null; body: string };

function setup(
  options: {
    respond?: (request: Request, auth: string | null) => Response | Promise<Response>;
    refresh?: () => Promise<string>;
    initialToken?: string | null;
  } = {},
) {
  let token = options.initialToken === undefined ? 'old' : options.initialToken;
  const sent: Sent[] = [];

  const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
    const request = input as Request;
    const auth = request.headers.get('Authorization');
    sent.push({ url: request.url, auth, body: await request.clone().text() });
    return options.respond
      ? options.respond(request, auth)
      : new Response(null, { status: auth === 'Bearer new' ? 200 : 401 });
  });

  const refresh = vi.fn(
    options.refresh ??
      (async () => {
        token = 'new';
        return 'new';
      }),
  );
  const onLogout = vi.fn();
  const authFetch = createAuthFetch({
    fetch: fakeFetch as unknown as typeof fetch,
    getAccessToken: () => token,
    refresh,
    onLogout,
  });

  return { authFetch, sent, refresh, onLogout, setToken: (t: string) => (token = t) };
}

const URL_A = 'https://api.test/a';

describe('createAuthFetch', () => {
  it('1. adds the bearer token, from a sync or async getAccessToken, and none when null', async () => {
    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      return new Response((input as Request).headers.get('Authorization') ?? 'none');
    });
    const make = (getAccessToken: () => string | null | Promise<string | null>) =>
      createAuthFetch({
        fetch: fakeFetch as unknown as typeof fetch,
        getAccessToken,
        refresh: async () => 't',
      });

    expect(await (await make(() => 'abc')(URL_A)).text()).toBe('Bearer abc');
    expect(await (await make(async () => 'xyz')(URL_A)).text()).toBe('Bearer xyz');
    expect(await (await make(() => null)(URL_A)).text()).toBe('none');
  });

  it('2. refreshes once on a 401 and replays once with the new token', async () => {
    const { authFetch, sent, refresh } = setup();

    const res = await authFetch(URL_A);

    expect(res.status).toBe(200);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(sent.map((s) => s.auth)).toEqual(['Bearer old', 'Bearer new']);
  });

  it('3. shares one refresh between 5 parallel 401s and replays all 5', async () => {
    const gate = deferred<string>();
    const { authFetch, sent, refresh, setToken } = setup({ refresh: () => gate.promise });

    const results = Promise.all([1, 2, 3, 4, 5].map((n) => authFetch(`${URL_A}/${n}`)));
    await flush();
    expect(sent).toHaveLength(5);
    expect(refresh).toHaveBeenCalledTimes(1);

    setToken('new');
    gate.resolve('new');
    const responses = await results;

    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(sent.slice(5).map((s) => s.auth)).toEqual(Array(5).fill('Bearer new'));
  });

  it('4. replays a stale-token 401 with the current token without refreshing again', async () => {
    const slow = deferred<Response>();
    const { authFetch, sent, refresh } = setup({
      respond: (request, auth) =>
        request.url.endsWith('/slow') && auth === 'Bearer old'
          ? slow.promise
          : new Response(null, { status: auth === 'Bearer new' ? 200 : 401 }),
    });

    const slowResult = authFetch(`${URL_A}/slow`);
    await flush();
    await authFetch(`${URL_A}/fast`);
    expect(refresh).toHaveBeenCalledTimes(1);

    slow.resolve(new Response(null, { status: 401 }));
    const res = await slowResult;

    expect(res.status).toBe(200);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(sent.filter((s) => s.url.endsWith('/slow')).map((s) => s.auth)).toEqual([
      'Bearer old',
      'Bearer new',
    ]);
  });

  it('5. does not refresh again when the replay also 401s, returns it and logs out', async () => {
    const { authFetch, sent, refresh, onLogout } = setup({
      respond: () => new Response(null, { status: 401 }),
    });

    const res = await authFetch(URL_A);

    expect(res.status).toBe(401);
    expect(sent).toHaveLength(2);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onLogout).toHaveBeenCalledTimes(1);
    expect(onLogout).toHaveBeenCalledWith(res);
  });

  it('4b. does not refresh again when a refresh finishes while the request is still reading its token', async () => {
    let token = 'old';
    const gate = deferred<string>();
    let calls = 0;
    const refresh = vi.fn(async () => {
      token = 'new';
      return 'new';
    });
    const authFetch = createAuthFetch({
      fetch: (async (input: RequestInfo | URL) =>
        new Response(null, {
          status: (input as Request).headers.get('Authorization') === 'Bearer new' ? 200 : 401,
        })) as typeof fetch,
      getAccessToken: () => (calls++ === 0 ? gate.promise : token),
      refresh,
    });

    const slowRead = authFetch(URL_A);
    await authFetch(`${URL_A}/other`);
    gate.resolve('old');

    expect((await slowRead).status).toBe(200);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('5b. logs out once when parallel replays all 401 again', async () => {
    const { authFetch, refresh, onLogout } = setup({
      respond: () => new Response(null, { status: 401 }),
    });

    await Promise.all(Array.from({ length: 3 }, () => authFetch(URL_A)));

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onLogout).toHaveBeenCalledTimes(1);
  });

  it('6. rejects every waiter with AuthRefreshError and calls onLogout once per failed refresh', async () => {
    const gate = deferred<string>();
    const { authFetch, refresh, onLogout } = setup({ refresh: () => gate.promise });
    const cause = new Error('refresh token revoked');

    const results = Promise.allSettled([1, 2, 3].map((n) => authFetch(`${URL_A}/${n}`)));
    await flush();
    gate.reject(cause);
    const settled = await results;

    for (const outcome of settled) {
      expect(outcome.status).toBe('rejected');
      const reason = (outcome as PromiseRejectedResult).reason;
      expect(reason).toBeInstanceOf(AuthRefreshError);
      expect(reason.cause).toBe(cause);
    }
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onLogout).toHaveBeenCalledTimes(1);
    expect(onLogout).toHaveBeenCalledWith(cause);
  });

  it('6b. starts a fresh refresh on the next 401 after a failed one', async () => {
    const { authFetch, refresh, onLogout } = setup({
      refresh: async () => {
        throw new Error('nope');
      },
    });

    await expect(authFetch(URL_A)).rejects.toBeInstanceOf(AuthRefreshError);
    await expect(authFetch(URL_A)).rejects.toBeInstanceOf(AuthRefreshError);

    expect(refresh).toHaveBeenCalledTimes(2);
    expect(onLogout).toHaveBeenCalledTimes(2);
  });

  it('7. replays a POST body intact', async () => {
    const { authFetch, sent } = setup();

    const res = await authFetch(URL_A, { method: 'POST', body: JSON.stringify({ amount: 42 }) });

    expect(res.status).toBe(200);
    expect(sent.map((s) => s.body)).toEqual(['{"amount":42}', '{"amount":42}']);
  });

  it('7b. replays a streamed body intact', async () => {
    const { authFetch, sent } = setup();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('streamed payload'));
        controller.close();
      },
    });

    const res = await authFetch(URL_A, { method: 'POST', body, duplex: 'half' } as RequestInit);

    expect(res.status).toBe(200);
    expect(sent.map((s) => s.body)).toEqual(['streamed payload', 'streamed payload']);
  });

  it('8. passes the AbortSignal through and never refreshes an aborted request', async () => {
    const controller = new AbortController();
    const { authFetch, refresh } = setup({
      respond: (request) =>
        new Promise<Response>((_, reject) =>
          request.signal.addEventListener('abort', () => reject(request.signal.reason)),
        ),
    });

    const result = authFetch(URL_A, { signal: controller.signal });
    await flush();
    controller.abort();

    await expect(result).rejects.toBeDefined();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('8b. does not refresh when the request is aborted as its 401 arrives', async () => {
    const controller = new AbortController();
    const { authFetch, refresh } = setup({
      respond: () => {
        controller.abort();
        return new Response(null, { status: 401 });
      },
    });

    await expect(authFetch(URL_A, { signal: controller.signal })).rejects.toBeDefined();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('9. honours a custom isUnauthorized', async () => {
    let token = 'old';
    const refresh = vi.fn(async () => (token = 'new'));
    const fakeFetch = vi.fn(
      async (input: RequestInfo | URL) =>
        new Response(null, {
          status: (input as Request).headers.get('Authorization') === 'Bearer new' ? 200 : 403,
        }),
    );
    const authFetch = createAuthFetch({
      fetch: fakeFetch as unknown as typeof fetch,
      getAccessToken: () => token,
      refresh,
      isUnauthorized: (res) => res.status === 403,
    });

    expect((await authFetch(URL_A)).status).toBe(200);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
