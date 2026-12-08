// Deep links and universal links (T-1256). Everything the system hands the app (the `zuz` scheme, https links on the link host)
// passes through `systemPathFor`, which answers a path from a short allowlist or `/` (home, where the guard decides).
// Never an arbitrary route; never a token in a route for a request link; nothing is logged, because a URL carries tokens.

/** The one host in `applinks` and the Android intent filter. The same for every build. */
export const LINK_HOST = 'zuzime.com';

const MAX_URL_LENGTH = 2048;
const HOME = '/';

export interface LinkOptions {
  readonly linkHost: string;
}

/** `/invite` and `/join` take one parameter: the token. expo-router groups such as `(auth)` are not part of a URL. */
const TOKEN_ROUTES: ReadonlySet<string> = new Set(['invite', 'join']);

function routeFor(segments: readonly string[], search: URLSearchParams): string {
  const [first, second, ...rest] = segments;
  if (first === undefined) return HOME;
  if (TOKEN_ROUTES.has(first) && second === undefined) {
    const token = search.get('token');
    return token ? `/${first}?token=${encodeURIComponent(token)}` : `/${first}`;
  }
  if (first === 'connect' && second && rest.length === 0) {
    // The id must decode (a malformed escape throws, caught by the caller), and goes back out encoded.
    return `/connect/${encodeURIComponent(decodeURIComponent(second))}`;
  }
  return HOME;
}

/**
 * The expo-router path for a system URL. Request links (`https://<host>/r#<token>`) answer `/`: the token lives in the fragment,
 * the request-link holder (T-1136) reads the full URL from `Linking`, and no route or query string ever carries it.
 */
export function systemPathFor(url: string, { linkHost }: LinkOptions): string {
  try {
    if (typeof url !== 'string' || url.length === 0 || url.length > MAX_URL_LENGTH) return HOME;
    const u = new URL(url);
    if (u.username !== '' || u.password !== '' || u.port !== '') return HOME;
    if (u.protocol === 'zuz:') {
      // zuz://invite?token=… : the first piece is parsed as the host, the rest as the path.
      if (u.hostname === '') return HOME;
      const rest = u.pathname === '' ? [] : u.pathname.split('/').slice(1);
      return routeFor([u.hostname, ...rest], u.searchParams);
    }
    if (u.protocol === 'https:' && u.hostname === linkHost) {
      if (u.pathname === '/r' || u.pathname.startsWith('/r/')) return HOME;
      return routeFor(u.pathname.split('/').slice(1), u.searchParams);
    }
    return HOME;
  } catch {
    return HOME;
  }
}
