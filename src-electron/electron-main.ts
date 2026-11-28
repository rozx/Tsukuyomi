import { nativeText } from './native-text';
import { registerNativeLocale } from './native-locale';
import { app, BrowserWindow, ipcMain, Menu, shell, dialog, session } from 'electron';
import { randomUUID } from 'node:crypto';
import { join, dirname, resolve } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import puppeteer from 'puppeteer-extra';
import type { Browser, Page } from 'puppeteer';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import pie from 'puppeteer-in-electron';
import { getErrorMessage, toError } from '../src/utils/error-message';
import { getCookieHeaderValue, omitCookieHeader, parseCookieHeader } from './puppeteer-cookies';
import { trackMainFrameStatus } from './main-frame-status';
import { findPageWithRetry } from './puppeteer-page-lookup';
import { claimSingleInstance } from './single-instance';
import { guardMainWindowNavigation, routeNewWindowsToSystemBrowser } from './external-links';
import {
  assertResolvedPublicUrl,
  assertSafeElectronFetchUrl,
  buildDebugErrorScript,
  createPendingExportRegistry,
  createRemoteAddressGuard,
  hasConfiguredSystemProxy,
  installScraperSessionGuards,
  isAllowedMainWindowUrl,
  parseProxyEndpoints,
} from './electron-security';
import { createScraperPinningProxy } from './scraper-pinning-proxy';
import { trustedDesktopSender } from './trusted-sender';
import { VelopackApp } from 'velopack';
import { registerDesktopUpdates } from './desktop-update-ipc';
import { registerElectronMcpIpc } from './mcp-ipc';
import { resolveElectronAssetsPath, resolvePublicPath } from '#q-app/electron/main';

// 必须先处理 Velopack 启动钩子，再获取单实例锁或初始化 Puppeteer。
if (app.isPackaged) VelopackApp.build().setAutoApplyOnStartup(false).run();

// Configure Puppeteer Stealth
puppeteer.use(StealthPlugin());

// ESM 模块中获取 __dirname
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// 保持对窗口对象的全局引用，否则窗口会被自动关闭
let mainWindow: BrowserWindow | null = null;
let splashWindow: BrowserWindow | null = null;
let browserPromise: Promise<Browser> | null = null;
let mcpIpcController: {
  onWindowClosed: () => void;
  onRendererReset: () => void;
  dispose: () => Promise<void>;
} | null = null;

// 同一工作区只允许一个实例，第二次启动改为唤醒已有工作台
const isPrimaryInstance = claimSingleInstance(app, {
  getWindow: () => mainWindow,
  createWindow: () => createWindow(),
});

const pendingExports = createPendingExportRegistry();

if (isPrimaryInstance) {
  // Initialize puppeteer-in-electron（内部会按 127.0.0.1 分配随机空闲端口，不再硬编码固定端口）
  console.log('[Electron] Initializing puppeteer-in-electron...');
  await pie.initialize(app);
  console.log('[Electron] puppeteer-in-electron initialized');
}

// 检测是否为开发环境
// 优先检查 app.isPackaged（Electron 打包后的标志）
// 然后检查环境变量
const isDev = !app.isPackaged && import.meta.env.QUASAR_DEV;
// 调试模式：通过环境变量控制是否打开开发者工具（用于调试构建）
const isDebugMode = process.env.ELECTRON_DEBUG === 'true' || isDev;

// 记录环境信息以便调试
console.log('[Electron] Environment info:', {
  isPackaged: app.isPackaged,
  QUASAR_DEV: import.meta.env.QUASAR_DEV,
  ELECTRON_DEBUG: process.env.ELECTRON_DEBUG,
  isDev,
  isDebugMode,
  platform: process.platform,
  arch: process.arch,
});

// Normal App Logic

// 处理加载错误的辅助函数
function handleLoadError(window: BrowserWindow | null, err: unknown, path: string) {
  console.error('[Electron] Error details:', {
    code: (err as { code?: string }).code,
    message: getErrorMessage(err),
    path,
  });
  // 尝试使用 loadURL 作为备选方案
  if (window) {
    const fileUrl = `file://${path}`;
    console.log(`[Electron] Trying alternative: ${fileUrl}`);
    void window.loadURL(fileUrl).catch((urlErr) => {
      console.error('[Electron] Failed to load via URL:', urlErr);
    });
  }
}

function resolveSplashLogoBase64(): string {
  const candidates = [
    // Quasar 按开发 / 打包两种布局解析 public 与 electron-assets 目录
    resolvePublicPath('icons', 'android-chrome-512x512.png'),
    resolveElectronAssetsPath('icons', 'icon.png'),
    join(__dirname, '..', 'icons', 'android-chrome-512x512.png'),
    join(__dirname, '..', '..', 'public', 'icons', 'android-chrome-512x512.png'),
    join(process.resourcesPath || __dirname, 'icons', 'android-chrome-512x512.png'),
    join(process.resourcesPath || __dirname, 'public', 'icons', 'android-chrome-512x512.png'),
    join(__dirname, 'icons', 'icon.png'),
  ];
  for (const p of candidates) {
    try {
      if (existsSync(p)) return readFileSync(p).toString('base64');
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  return '';
}

function createSplashWindow(): BrowserWindow {
  const splash = new BrowserWindow({
    width: 360,
    height: 380,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    resizable: false,
    skipTaskbar: true,
    show: true,
    backgroundColor: '#00000000',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  const logoBase64 = resolveSplashLogoBase64();
  const logoSrc = logoBase64 ? `data:image/png;base64,${logoBase64}` : '';

  const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; padding: 0; height: 100%; background: transparent; overflow: hidden; user-select: none; -webkit-app-region: drag; }
  .wrap { display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100%; gap: 16px; font-family: 'Noto Serif JP', 'Songti SC', 'Noto Serif SC', serif; color: #e6def5; }
  .logo { width: 168px; height: 168px; border-radius: 50%; background-color: #1a1538; background-size: cover; background-position: center; box-shadow: 0 0 36px rgba(180, 140, 255, 0.45); animation: pulse 2.4s ease-in-out infinite; }
  .title { font-size: 22px; letter-spacing: 8px; font-weight: 600; color: #e6def5; }
  .sub { font-size: 10px; letter-spacing: 4px; opacity: 0.55; font-family: 'JetBrains Mono', Consolas, monospace; color: #c9b4ff; }
  @keyframes pulse {
    0%, 100% { box-shadow: 0 0 24px rgba(180, 140, 255, 0.30); }
    50% { box-shadow: 0 0 48px rgba(180, 140, 255, 0.60); }
  }
</style>
</head>
<body>
  <div class="wrap">
    <div class="logo" style="background-image: url('${logoSrc}')"></div>
    <div class="title">月 詠</div>
    <div class="sub">TSUKUYOMI</div>
  </div>
</body>
</html>`;

  void splash.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  return splash;
}

function closeSplashWindow(): void {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.close();
  }
  splashWindow = null;
}

function resolvePreloadPath(): string | null {
  const candidates = [
    // @quasar/app-vite 3：开发与打包后预加载脚本都与主进程脚本同目录
    join(__dirname, 'electron-preload.cjs'),
    // 旧布局（@quasar/app-vite 2 放在 preload/ 下），保留作兜底
    join(__dirname, 'preload', 'electron-preload.cjs'),
    join(__dirname, 'electron-preload.js'),
    // Fallback relative parent (rare, but keep for safety)
    join(__dirname, '../preload/electron-preload.cjs'),
    join(__dirname, '../electron-preload.cjs'),
    join(__dirname, '../electron-preload.js'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) {
      console.log('[Electron] Using preload script:', p);
      return p;
    }
  }
  console.error('[Electron] No preload script found in candidates:', candidates);
  return null;
}

function resolveConfiguredDevUrl(): string {
  if (import.meta.env.QUASAR_APP_URL) return import.meta.env.QUASAR_APP_URL;
  const port = Number(process.env.PORT) || 9000;
  return `http://localhost:${port}`;
}

function loadDevServer(): void {
  if (!mainWindow) return;
  const devUrl = resolveConfiguredDevUrl();
  console.log(`[Electron] Loading dev server: ${devUrl}`);
  void mainWindow.loadURL(devUrl).catch((err) => {
    console.error('[Electron] Failed to load dev server:', err);
    console.error(`[Electron] Make sure Vite dev server is running at ${devUrl}`);
    if (!mainWindow) return;
    const indexPath = join(__dirname, '../index.html');
    console.log(`[Electron] Falling back to: ${indexPath}`);
    void mainWindow.loadFile(indexPath).catch((fileErr) => {
      console.error('[Electron] Failed to load file:', fileErr);
    });
  });
  if (isDebugMode) mainWindow.webContents.openDevTools();
}

function resolveProductionIndexPaths(): string[] {
  return [
    join(__dirname, 'index.html'),
    join(__dirname, '../index.html'),
    join(process.resourcesPath || __dirname, 'index.html'),
    join(process.resourcesPath || __dirname, '../index.html'),
  ];
}

function logProductionBuildDiagnostics(possiblePaths: string[], indexPath: string): void {
  console.log(`[Electron] Loading production build`);
  console.log(`[Electron] __dirname: ${__dirname}`);
  console.log(`[Electron] process.resourcesPath: ${process.resourcesPath || 'undefined'}`);
  console.log(`[Electron] indexPath: ${indexPath}`);
  console.log(`[Electron] File exists: ${existsSync(indexPath)}`);
  console.log(
    `[Electron] Tried paths:`,
    possiblePaths.map((p) => ({ path: p, exists: existsSync(p) })),
  );
  if (!isDebugMode) return;
  try {
    const files = readdirSync(__dirname);
    console.log(`[Electron] Files in __dirname:`, files.slice(0, 10));
    if (process.resourcesPath && process.resourcesPath !== __dirname) {
      try {
        const resourceFiles = readdirSync(process.resourcesPath);
        console.log(`[Electron] Files in process.resourcesPath:`, resourceFiles.slice(0, 10));
      } catch (e) {
        console.error('[Electron] Failed to read resourcesPath directory:', e);
      }
    }
  } catch (e) {
    console.error('[Electron] Failed to read directory:', e);
  }
}

function showMissingIndexFallback(possiblePaths: string[]): void {
  console.error('[Electron] index.html not found in any of the tried paths!');
  console.error(`[Electron] Tried paths:`, possiblePaths);
  if (!mainWindow) return;
  mainWindow.show();
  if (!isDebugMode) return;
  void mainWindow.webContents.executeJavaScript(
    buildDebugErrorScript(
      'File Not Found',
      [
        'index.html not found in any of the following paths:',
        ...possiblePaths,
        'Check console for more details.',
      ],
      'red',
    ),
  );
}

function openDevToolsDelayed(delayMs: number): void {
  setTimeout(() => {
    if (mainWindow && !mainWindow.webContents.isDevToolsOpened()) {
      mainWindow.webContents.openDevTools();
    }
  }, delayMs);
}

function loadProductionBuild(): void {
  if (!mainWindow) return;
  const possiblePaths = resolveProductionIndexPaths();
  const foundPath = possiblePaths.find((path) => existsSync(path));
  const indexPath = foundPath || possiblePaths[0] || join(__dirname, 'index.html');
  logProductionBuildDiagnostics(possiblePaths, indexPath);

  if (existsSync(indexPath)) {
    void mainWindow.loadFile(indexPath).catch((err) => {
      console.error('[Electron] Failed to load index.html:', err);
      handleLoadError(mainWindow, err, indexPath);
    });
  } else {
    showMissingIndexFallback(possiblePaths);
  }

  if (isDebugMode) openDevToolsDelayed(500);
}

function createWindow() {
  const preloadPath = resolvePreloadPath();
  if (!preloadPath) {
    console.warn('[Electron] Proceeding without preload. electronAPI will be unavailable.');
  }

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    backgroundColor: '#ffffff',
    show: false,
    webPreferences: {
      ...(preloadPath ? { preload: preloadPath } : {}),
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: false,
    },
  });

  // 外部链接（target="_blank" / window.open）与顶层跳离导航改用系统默认浏览器打开，不再开应用内窗口
  const devUrl = resolveConfiguredDevUrl();
  const appFilePrefix = pathToFileURL(resolve(__dirname, '..')).href.replace(/\/?$/, '/');
  routeNewWindowsToSystemBrowser(mainWindow.webContents, (url) => shell.openExternal(url));
  guardMainWindowNavigation(
    mainWindow.webContents,
    (url) => shell.openExternal(url),
    (url) => isAllowedMainWindowUrl(url, { isDev: Boolean(isDev), devUrl, appFilePrefix }),
  );

  if (isDev) loadDevServer();
  else loadProductionBuild();

  // 监听页面加载完成事件
  mainWindow.webContents.on('did-finish-load', () => {
    console.log('[Electron] Page loaded successfully');

    // 检查页面内容
    if (mainWindow && isDebugMode) {
      void mainWindow.webContents.executeJavaScript(`
        console.log('[Page] Document ready state:', document.readyState);
        console.log('[Page] App element exists:', !!document.getElementById('q-app'));
        console.log('[Page] Scripts loaded:', Array.from(document.scripts).map(s => s.src));
        console.log('[Page] Stylesheets loaded:', Array.from(document.styleSheets).length);
      `);
    }
  });

  // 使用 ready-to-show 事件来显示窗口，这是更推荐的做法
  mainWindow.once('ready-to-show', () => {
    console.log('[Electron] Requesting to show window (ready-to-show)');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
    }
    closeSplashWindow();
  });

  // 添加一个安全超时，如果 ready-to-show 没有触发，强制显示窗口
  let forceShowTimeout: NodeJS.Timeout | undefined = setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      console.warn('[Electron] Window did not show within 10s, forcing show');
      mainWindow.show();
    }
    closeSplashWindow();
  }, 10000);

  // 在窗口关闭时清理安全超时，避免在已销毁窗口上调用 show
  mainWindow.on('closed', () => {
    if (forceShowTimeout) {
      clearTimeout(forceShowTimeout);
      forceShowTimeout = undefined;
    }
  });

  // 监听页面加载失败事件（主框架和子资源）
  mainWindow.webContents.on(
    'did-fail-load',
    (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (isMainFrame) {
        console.error('[Electron] Main frame failed to load:', {
          errorCode,
          errorDescription,
          validatedURL,
        });
        if (mainWindow) {
          mainWindow.show(); // 即使加载失败也显示窗口，以便查看错误
          // 在调试模式下，显示错误页面
          if (isDebugMode) {
            void mainWindow.webContents.executeJavaScript(
              buildDebugErrorScript('Electron Load Error', [
                `Error Code: ${errorCode}`,
                `Description: ${errorDescription}`,
                `URL: ${validatedURL}`,
                'Check the console for more details.',
              ]),
            );
          }
        }
      } else {
        console.warn('[Electron] Resource failed to load:', {
          errorCode,
          errorDescription,
          validatedURL,
        });
      }
    },
  );

  // 预加载脚本执行失败时 electronAPI 不可用，渲染进程只会表现为「不是桌面版」，这里留下原因
  mainWindow.webContents.on('preload-error', (_event, failedPath, error) => {
    console.error(`[Electron] Preload script failed: ${failedPath}`, error);
  });

  // 监听 DOM 就绪事件
  mainWindow.webContents.on('dom-ready', () => {
    console.log('[Electron] DOM ready');
  });

  // 监听控制台消息（用于调试）；位置参数自 Electron 35 起弃用，改从事件对象读取
  if (isDebugMode) {
    mainWindow.webContents.on('console-message', ({ level, message, lineNumber, sourceId }) => {
      console.log(`[Electron Console ${level}]:`, message, `(${sourceId}:${lineNumber})`);
    });
  }

  // 强制打开开发者工具（用于调试）
  if (isDebugMode) {
    // 延迟打开，确保窗口已创建
    setTimeout(() => {
      if (mainWindow && !mainWindow.webContents.isDevToolsOpened()) {
        mainWindow.webContents.openDevTools();
      }
    }, 1000);
  }

  // 主框架整页重载或渲染进程崩溃后，旧页面注册的 MCP 请求监听已不存在，需等新页面重新就绪
  mainWindow.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) mcpIpcController?.onRendererReset();
  });
  mainWindow.webContents.on('render-process-gone', () => {
    mcpIpcController?.onRendererReset();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    mcpIpcController?.onWindowClosed();
  });
}

// 创建应用菜单
function createMenu() {
  const isMac = process.platform === 'darwin';

  const template: Electron.MenuItemConstructorOptions[] = [
    // macOS 应用菜单
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              {
                label: nativeText('native.about', { name: app.name }),
                click: () => {
                  app.showAboutPanel();
                },
              },
              { type: 'separator' as const },
              { role: 'services' as const, label: nativeText('native.services') },
              { type: 'separator' as const },
              { role: 'hide' as const, label: nativeText('native.hide', { name: app.name }) },
              { role: 'hideOthers' as const, label: nativeText('native.hideOthers') },
              { role: 'unhide' as const, label: nativeText('native.unhide') },
              { type: 'separator' as const },
              { role: 'quit' as const, label: nativeText('native.quit') },
            ],
          },
        ]
      : []),
    // 文件菜单
    {
      label: nativeText('native.file'),
      submenu: [
        {
          label: nativeText('native.exportSettingsMenu'),
          accelerator: 'CmdOrCtrl+E',
          click: () => {
            void (async () => {
              if (!mainWindow) return;
              const result = await dialog.showSaveDialog(mainWindow, {
                title: nativeText('native.exportSettings'),
                defaultPath: `tsukuyomi-settings-${new Date().toISOString().split('T')[0]}.json`,
                filters: [
                  { name: nativeText('native.jsonFiles'), extensions: ['json'] },
                  { name: nativeText('native.allFiles'), extensions: ['*'] },
                ],
              });

              if (!result.canceled && result.filePath) {
                // 重新检查 mainWindow 是否仍然存在（可能在对话框打开期间窗口被关闭）
                if (!mainWindow) return;
                // 仅允许渲染进程回传本次系统保存框选中的路径
                pendingExports.register(result.filePath);
                // 通过 IPC 请求渲染进程的设置数据
                mainWindow.webContents.send('export-settings-request', result.filePath);
              }
            })();
          },
        },
        {
          label: nativeText('native.importSettingsMenu'),
          accelerator: 'CmdOrCtrl+I',
          click: () => {
            void (async () => {
              if (!mainWindow) return;
              const result = await dialog.showOpenDialog(mainWindow, {
                title: nativeText('native.importSettings'),
                filters: [
                  { name: nativeText('native.jsonFiles'), extensions: ['json'] },
                  { name: nativeText('native.textFiles'), extensions: ['txt'] },
                  { name: nativeText('native.allFiles'), extensions: ['*'] },
                ],
                properties: ['openFile'],
              });

              if (!result.canceled && result.filePaths.length > 0) {
                const filePath = result.filePaths[0];
                if (filePath) {
                  try {
                    const content = readFileSync(filePath, 'utf-8');
                    // 重新检查 mainWindow 是否仍然存在（可能在对话框打开期间窗口被关闭）
                    // 在发送前再次检查，确保窗口仍然存在
                    if (!mainWindow) return;
                    mainWindow.webContents.send('import-settings-data', content);
                  } catch (error) {
                    dialog.showErrorBox(
                      nativeText('native.importFailed'),
                      error instanceof Error ? error.message : nativeText('native.readFailed'),
                    );
                  }
                }
              }
            })();
          },
        },
        { type: 'separator' as const },
        isMac
          ? { role: 'close' as const, label: nativeText('native.close') }
          : { role: 'quit' as const, label: nativeText('native.quit') },
      ],
    },
    // 编辑菜单 (Edit) - 处理复制/粘贴等操作
    {
      label: nativeText('native.edit'),
      submenu: [
        { role: 'undo' as const, label: nativeText('native.undo') },
        { role: 'redo' as const, label: nativeText('native.redo') },
        { type: 'separator' as const },
        { role: 'cut' as const, label: nativeText('native.cut') },
        { role: 'copy' as const, label: nativeText('native.copy') },
        { role: 'paste' as const, label: nativeText('native.paste') },
        ...(isMac
          ? [
              { role: 'pasteAndMatchStyle' as const, label: nativeText('native.pasteStyle') },
              { role: 'delete' as const, label: nativeText('native.delete') },
              { role: 'selectAll' as const, label: nativeText('native.selectAll') },
              { type: 'separator' as const },
              {
                label: nativeText('native.speech'),
                submenu: [
                  { role: 'startSpeaking' as const, label: nativeText('native.startSpeaking') },
                  { role: 'stopSpeaking' as const, label: nativeText('native.stopSpeaking') },
                ],
              },
            ]
          : [
              { role: 'delete' as const, label: nativeText('native.delete') },
              { type: 'separator' as const },
              { role: 'selectAll' as const, label: nativeText('native.selectAll') },
            ]),
      ],
    },
    // 视图菜单
    {
      label: nativeText('native.view'),
      submenu: [
        { role: 'reload' as const, label: nativeText('native.reload') },
        { role: 'forceReload' as const, label: nativeText('native.forceReload') },
        { role: 'toggleDevTools' as const, label: nativeText('native.devTools') },
        { role: 'togglefullscreen' as const, label: nativeText('native.fullScreen') },
      ],
    },
    // 帮助菜单
    {
      label: nativeText('native.help'),
      submenu: [
        {
          label: nativeText('native.learnMore'),
          click: () => {
            void shell.openExternal('https://github.com/rozx/Tsukuyomi');
          },
        },
        ...(!isMac
          ? [
              { type: 'separator' as const },
              {
                label: nativeText('native.about', { name: app.name }),
                click: () => {
                  app.showAboutPanel();
                },
              },
            ]
          : []),
      ],
    },
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

type ElectronFetchOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeout?: number;
};

const ensureBrowserPromise = () => {
  if (browserPromise) return browserPromise;
  // Note: pie.connect returns a Browser instance that controls the Electron app
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  browserPromise = pie.connect(app, puppeteer as any);
  browserPromise.catch((error) => {
    console.error('[Electron Fetch] Browser connection failed:', error);
    browserPromise = null;
  });
  return browserPromise;
};

const createScrapingWindow = (): BrowserWindow => {
  const scrapingWindow = new BrowserWindow({
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      // 独立纯内存临时会话，避免与主窗口共享 Cookie / IndexedDB / localStorage
      partition: `scraper-${randomUUID()}`,
      // 保持同源策略启用，防止被抓取页面的脚本跨域读取本地/内网响应
      webSecurity: true,
    },
  });
  scrapingWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  installScraperSessionGuards(scrapingWindow.webContents.session);
  const blockUnsafeNav = (event: Electron.Event, targetUrl: string) => {
    if (targetUrl === 'about:blank') return;
    try {
      assertSafeElectronFetchUrl(targetUrl);
    } catch {
      event.preventDefault();
    }
  };
  scrapingWindow.webContents.on('will-navigate', blockUnsafeNav);
  scrapingWindow.webContents.on('will-redirect', blockUnsafeNav);
  return scrapingWindow;
};

const isBrowserConnectionError = (err: unknown): boolean => {
  const message = getErrorMessage(err);
  return (
    message.includes('connect') ||
    message.includes('browser') ||
    message.includes('disconnected') ||
    message.includes('target closed')
  );
};

type ElectronFetchResponse = {
  status: number;
  statusText: string;
  headers: Record<string, never>;
  data: string;
};

async function applyRequestCookies(
  page: Page,
  headers: Record<string, string> | undefined,
  url: string,
) {
  const cookieHeader = getCookieHeaderValue(headers);
  if (!cookieHeader) return;
  const cookies = parseCookieHeader(cookieHeader, url);
  if (cookies.length > 0) {
    await page.setCookie(...cookies);
  }
}

async function configureScraperPageRequest(
  page: Page,
  options: ElectronFetchOptions | undefined,
  url: string,
) {
  page.setDefaultNavigationTimeout(options?.timeout || 60000);
  await applyRequestCookies(page, options?.headers, url);
  const headersWithoutCookie = omitCookieHeader(options?.headers);
  if (Object.keys(headersWithoutCookie).length > 0) {
    await page.setExtraHTTPHeaders(headersWithoutCookie);
  }
}

function attachRemoteAddressGuard(
  page: Page,
  window: BrowserWindow,
  allowedProxyEndpoints: ReadonlySet<string>,
) {
  const guard = createRemoteAddressGuard({
    allowedProxyEndpoints,
    onViolation: () => {
      if (!window.isDestroyed()) window.webContents.stop();
    },
  });
  const onResponse = (res: { url(): string; remoteAddress(): { ip?: string; port?: number } }) => {
    guard.checkResponse(res);
  };
  page.on('response', onResponse);
  return {
    assertClean: () => guard.assertClean(),
    dispose: () => page.off('response', onResponse),
  };
}

async function setupScraperProxy(window: BrowserWindow, url: string) {
  const systemProxy = await session.defaultSession.resolveProxy(url);
  if (hasConfiguredSystemProxy(systemProxy)) {
    const allowedProxyEndpoints = await parseProxyEndpoints(systemProxy);
    return { allowedProxyEndpoints, dispose: () => Promise.resolve() };
  }
  const pinningProxy = await createScraperPinningProxy();
  await window.webContents.session.setProxy({ proxyRules: pinningProxy.proxyRules });
  return {
    allowedProxyEndpoints: new Set([`127.0.0.1:${pinningProxy.port}`]),
    dispose: () => pinningProxy.close(),
  };
}

async function fetchUrlViaPuppeteer(
  url: string,
  options: ElectronFetchOptions | undefined,
  window: BrowserWindow,
  allowedProxyEndpoints: ReadonlySet<string>,
): Promise<ElectronFetchResponse> {
  const browser = await ensureBrowserPromise();
  const page = await findPageWithRetry(() => pie.getPage(browser, window));
  await configureScraperPageRequest(page, options, url);
  // 记录最后一次主框架导航响应的状态码，并核验 Chromium 实际连接的远端 IP（兼容系统代理并防私网穿透）
  const mainFrameStatus = trackMainFrameStatus(page);
  const remoteAddressGuard = attachRemoteAddressGuard(page, window, allowedProxyEndpoints);
  try {
    console.log(`[Electron Fetch] Navigating to ${url}`);
    const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
    remoteAddressGuard.assertClean();
    // Wait for content (Stealth handles most Cloudflare checks; small buffer for the rest)
    await new Promise((r) => setTimeout(r, 2000));
    remoteAddressGuard.assertClean();
    const content = await page.content();
    const status = mainFrameStatus.current() ?? response?.status() ?? 200;
    const title = await page.title();
    // 在最后一次异步读取之后、返回 HTML 之前再次校验，避免页面读取窗口期内漏过违规响应
    remoteAddressGuard.assertClean();
    console.log(`[Electron Fetch] Page loaded (${status}): ${title}`);
    return { status, statusText: status < 400 ? 'OK' : 'Error', headers: {}, data: content };
  } catch (error) {
    remoteAddressGuard.assertClean();
    throw error;
  } finally {
    remoteAddressGuard.dispose();
    mainFrameStatus.dispose();
  }
}

function handleElectronFetchError(err: unknown, window: BrowserWindow | null): never {
  console.error('[Electron Fetch] Puppeteer error:', err);
  if (isBrowserConnectionError(err)) {
    console.log('[Electron Fetch] Resetting browserPromise due to connection error');
    browserPromise = null;
  }
  if (window && !window.isDestroyed()) window.close();
  throw toError(err);
}

async function performElectronFetch(
  url: string,
  options: ElectronFetchOptions | undefined,
): Promise<ElectronFetchResponse> {
  console.log(`[Electron Fetch] Launching Puppeteer for ${url}`);
  const window = createScrapingWindow();
  let disposeProxy: (() => Promise<void>) | null = null;
  try {
    const scraperProxy = await setupScraperProxy(window, url);
    disposeProxy = scraperProxy.dispose;
    const response = await fetchUrlViaPuppeteer(
      url,
      options,
      window,
      scraperProxy.allowedProxyEndpoints,
    );
    window.close();
    return response;
  } catch (err) {
    return handleElectronFetchError(err, window);
  } finally {
    if (disposeProxy) await disposeProxy();
  }
}

// IPC handler for electron-fetch using Puppeteer (Stealth)
ipcMain.handle('electron-fetch', async (event, url: string, options?: ElectronFetchOptions) => {
  if (!trustedDesktopSender(event, mainWindow)) {
    throw new Error(nativeText('native.invalidSource'));
  }
  const safeUrl = await assertResolvedPublicUrl(url);
  return performElectronFetch(safeUrl.href, options);
});

// IPC handler for saving exported settings
ipcMain.on('export-settings-save', (event, filePath: string, data: string) => {
  if (!trustedDesktopSender(event, mainWindow) || !pendingExports.consume(filePath)) {
    console.warn('[Electron] Rejected unauthorized settings export save request');
    return;
  }
  try {
    writeFileSync(filePath, data, 'utf-8');
    if (mainWindow) {
      void dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: nativeText('native.exportSuccess'),
        message: nativeText('native.settingsExported'),
        detail: nativeText('native.fileSaved', { path: filePath }),
      });
    }
  } catch (error) {
    if (mainWindow) {
      dialog.showErrorBox(
        nativeText('native.exportFailed'),
        error instanceof Error ? error.message : nativeText('native.saveFailed'),
      );
    }
  }
});

function updateAboutPanel(): void {
  app.setAboutPanelOptions({
    applicationName: 'Tsukuyomi - Moonlit Translator',
    applicationVersion: app.getVersion(),
    version: nativeText('native.version', { version: app.getVersion() }),
    copyright: '© 2025 rozx',
    credits: nativeText('native.credits'),
    website: 'https://github.com/rozx/Tsukuyomi',
  });
}

function startPrimaryInstance(): void {
  const refreshUpdates = registerDesktopUpdates(() => mainWindow);
  mcpIpcController = registerElectronMcpIpc(() => mainWindow);
  registerNativeLocale(
    () => mainWindow,
    () => {
      createMenu();
      updateAboutPanel();
      refreshUpdates?.();
    },
  );
  updateAboutPanel();
  createMenu();
  splashWindow = createSplashWindow();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
}

if (isPrimaryInstance) void app.whenReady().then(startPrimaryInstance);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
