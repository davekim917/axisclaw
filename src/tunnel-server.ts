import http from 'http';

/** Above the 90 s cloudflared keeps an idle origin connection for reuse. Node's own 5 s closes one just as the tunnel sends the next request on it, which the caller sees as a 502. */
const KEEP_ALIVE_MS = 100_000;

/** An HTTP server that takes its requests from the Cloudflare tunnel. */
export function createTunnelServer(onRequest: http.RequestListener): http.Server {
  return http.createServer({ keepAliveTimeout: KEEP_ALIVE_MS }, onRequest);
}
