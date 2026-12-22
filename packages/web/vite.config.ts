import { request } from 'node:http';
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  plugins: [{
    name: 'embed-sandbox-issuance',
    // H6 requires backend issuance. Only the loopback dev server acts as the
    // sandbox's backend. Keep /api intact and forward no ambient credentials.
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url || !/^\/api\/embedding\/GenerateEmbedUrlFor(Registered|Anonymous)User$/.test(req.url)) return next();
        const { host, origin, authorization } = req.headers;
        if (req.method !== 'POST' || req.socket.remoteAddress !== '127.0.0.1'
          || host !== `127.0.0.1:${req.socket.localPort}` || origin !== `http://${host}`
          || req.headers['content-type'] !== 'application/json' || !authorization?.startsWith('Bearer ')) {
          res.writeHead(403).end();
          return;
        }
        const upstream = request({
          host: '127.0.0.1', port: 3000, path: req.url, method: 'POST',
          headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        }, response => {
          res.writeHead(response.statusCode ?? 502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          response.on('error', () => res.destroy()).pipe(res);
        });
        upstream.on('error', () => {
          if (!res.headersSent) res.writeHead(502).end();
          else res.destroy();
        });
        res.on('close', () => upstream.destroy());
        req.pipe(upstream);
      });
    },
  }],
  // The local node:http API has no CORS. Browser requests stay same-origin.
  server: { proxy: { '/api': { target: 'http://127.0.0.1:3000', rewrite: path => path.replace(/^\/api/, '') } } },
  build: {
    rolldownOptions: {
      output: {
        comments: { legal: true },
        codeSplitting: { groups: [{ name: 'echarts', test: /node_modules\/(echarts|zrender)\// }] },
      },
    },
  },
});
