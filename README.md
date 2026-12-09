# single-flight-auth-fetch

A `fetch` wrapper that adds a bearer token and, on a `401`, refreshes it **once** and replays the request, however many requests fail at the same time. No runtime dependencies; works in React Native, browsers and Node 18+.

It is a standalone re-implementation of a pattern used in production apps, written from scratch.

## The problem

A screen fires several requests in parallel while the access token has just expired. Every one gets a `401`, and every one starts its own refresh. The result:

- a token race: the last refresh to finish wins, and requests replay with a token that has already been replaced;
- refresh-token reuse errors, because servers that rotate refresh tokens reject the second use of the same one;
- logout loops: a failed or rejected refresh logs the user out once per waiting request, and a replay that `401`s again triggers yet another refresh.

## How it works

1. Each request records the token it was sent with and the current token version.
2. On a `401`, if the version is unchanged, the request calls `refresh()`. If a refresh is already in flight it joins that promise instead, so N parallel `401`s share one refresh and all N replay with the new token.
3. If the version has changed (a refresh finished after this request was sent), the token it used is stale: it replays with the current token and does not refresh.
4. A replay is sent once. If it `401`s again, that response is returned and `onLogout` is called, once however many replays fail together; there is no second refresh.
5. If `refresh()` rejects, every waiting request rejects with `AuthRefreshError` (original error in `cause`) and `onLogout` is called once for that refresh.

Request bodies are replayable because the request is built once and cloned for every attempt.

## Usage

```ts
import { createAuthFetch } from 'single-flight-auth-fetch';

const authFetch = createAuthFetch({
  getAccessToken: () => tokenStore.access,
  refresh: async () => {
    const { access, refreshToken } = await api.refresh(tokenStore.refreshToken);
    tokenStore.set(access, refreshToken);
    return access;
  },
  onLogout: () => session.signOut(),
});

// plain screen
const orders = await authFetch('https://api.example.com/orders').then((r) => r.json());

// TanStack Query
const { data } = useQuery({
  queryKey: ['orders'],
  queryFn: ({ signal }) => authFetch('https://api.example.com/orders', { signal }).then((r) => r.json()),
});
```

`refresh` must persist the new token so that `getAccessToken` returns it afterwards; requests that were sent with an older token read it from there. `onLogout` receives the `AuthRefreshError` cause, or the final `401` response when a replay is rejected.

Options: `fetch` (defaults to the global one), `getAccessToken`, `refresh`, `onLogout?`, `isUnauthorized?` (defaults to `res.status === 401`).

The package ships TypeScript source (no build step); Metro, Vite and Bun consume it directly.

## Guarantees and the tests that pin them

| Guarantee | Test |
| --- | --- |
| Adds `Authorization: Bearer <token>` from a sync or async `getAccessToken`, nothing when `null` | 1 |
| A `401` refreshes once and replays once with the new token | 2 |
| 5 parallel `401`s call `refresh` once and all 5 replay | 3 |
| A `401` for a token that was already replaced replays without refreshing, even when the refresh finished while the token was being read | 4, 4b |
| A replay that `401`s again is returned, not refreshed again; `onLogout` is called once, however many replays fail together | 5, 5b |
| A failed refresh rejects every waiter with `AuthRefreshError` and calls `onLogout` once; the next `401` can try again | 6, 6b |
| POST bodies, including streams, are replayed intact | 7, 7b |
| `AbortSignal` passes through; an aborted request never refreshes | 8, 8b |
| `isUnauthorized` can be overridden | 9 |

Tests use a fake `fetch` and deferred promises, no timers or network.

## Run it

```sh
bun install
bun run test
bun run typecheck
```

## License

MIT
