/**
 * bun run eval:retrieval
 * 使用 Puppeteer 的临时 Chrome 配置，不访问日常书库。首次需联网获取两个模型。
 * 如使用系统 Chrome，可设置 PUPPETEER_EXECUTABLE_PATH。
 */
import { resolve } from 'node:path';
import puppeteer from 'puppeteer';
import { createServer } from 'vite';

const server = await createServer({
  configFile: false,
  resolve: { alias: { src: resolve('src') } },
  server: { host: '127.0.0.1', port: 0, hmr: false },
  worker: { format: 'es' },
  optimizeDeps: {
    noDiscovery: true,
    include: [
      '@huggingface/transformers',
      'vue',
      'pinia',
      'quasar',
      'lodash',
      'idb',
      'uuid',
      'vue-i18n',
    ],
  },
  plugins: [
    {
      name: 'retrieval-eval',
      configureServer(vite) {
        vite.middlewares.use('/eval.html', (_request, response) => {
          response.setHeader('Content-Type', 'text/html');
          response.end('<title>Retrieval evaluation</title>');
        });
      },
    },
  ],
});

let browser;
try {
  await server.listen();
  browser = await puppeteer.launch({ headless: true, protocolTimeout: 900000 });
  const page = await browser.newPage();
  page.on('console', (message) => console.error(message.text()));
  page.on('pageerror', (error) => console.error(error));
  await page.goto(new URL('/eval.html', server.resolvedUrls.local[0]).href);
  const result = await page.evaluate(async () => {
    const { evaluateRetrieval } = await import('/scripts/embedding-eval/browser-retrieval.ts');
    return evaluateRetrieval();
  });
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser?.close();
  await server.close();
}
