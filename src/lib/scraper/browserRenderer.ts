import fs from 'node:fs';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import { assertSafePublicUrl } from '@/lib/scraper/ssrfGuard';
import { withBrowserSlot } from '@/lib/server/rateLimit';

const CANDIDATE_EXECUTABLES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
];

const CAPTCHA_GATE_RE =
  /verify you are human|enter the characters you see below|cf-turnstile|g-recaptcha|h-captcha|robot check|sorry, we just need to make sure you're not a robot/i;

export function findLocalBrowserExecutable(): string | null {
  const custom = process.env.CHROME_EXECUTABLE_PATH?.trim();
  if (custom && fs.existsSync(custom)) return custom;

  for (const p of CANDIDATE_EXECUTABLES) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function hasBrowserSupport(): boolean {
  return Boolean(process.env.BROWSER_WS_ENDPOINT?.trim() || findLocalBrowserExecutable());
}

export interface BrowserRenderResult {
  finalUrl: string;
  html: string;
  renderMs: number;
  captchaBlocked: boolean;
}

export async function renderFullDomWithBrowser(
  rawUrl: string,
  options: { scrollPasses?: number; timeoutMs?: number } = {}
): Promise<BrowserRenderResult> {
  const wsEndpoint = process.env.BROWSER_WS_ENDPOINT?.trim() || null;
  const executablePath = wsEndpoint ? null : findLocalBrowserExecutable();
  if (!wsEndpoint && !executablePath) {
    throw new Error('No local Chromium or Edge browser executable found on this host.');
  }

  return withBrowserSlot(async () => {
    const start = performance.now();
    const safeStartUrl = (await assertSafePublicUrl(rawUrl)).toString();
    const scrollPasses = Math.min(Math.max(options.scrollPasses ?? 2, 0), 4);
    const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 20000, 5000), 30000);

    let browser: Browser | null = null;
    let context: BrowserContext | null = null;
    try {
      browser = wsEndpoint
        ? await chromium.connectOverCDP(wsEndpoint, { timeout: timeoutMs })
        : await chromium.launch({
            headless: true,
            executablePath: executablePath!,
            args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
          });

      context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Raw2Dataset/1.0',
    });

    const page = await context.newPage();

    // Block heavy media/fonts and guard subresources against private/loopback SSRF
    await page.route('**/*', async (route) => {
      const req = route.request();
      const resourceType = req.resourceType();
      if (resourceType === 'font' || resourceType === 'media') {
        await route.abort();
        return;
      }
      const reqUrl = req.url();
      if (reqUrl.startsWith('data:') || reqUrl.startsWith('blob:') || reqUrl === 'about:blank') {
        await route.continue();
        return;
      }
      try {
        await assertSafePublicUrl(reqUrl);
        await route.continue();
      } catch {
        await route.abort();
      }
    });

    await page.goto(safeStartUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    try {
      await page.waitForLoadState('networkidle', { timeout: 4000 });
    } catch {
      // Streaming or analytics sockets can keep networkidle pending; proceed cleanly
    }

    for (let i = 0; i < scrollPasses; i += 1) {
      await page.evaluate(() => {
        window.scrollTo(0, document.body.scrollHeight);
      });
      await page.waitForTimeout(450);
    }

    const html = await page.content();
    const finalUrl = page.url();
    const visibleSample = await page.evaluate(() => {
      return `${document.title}\n${(document.body?.innerText ?? '').slice(0, 1500)}`;
    });

    const hasCaptchaWidget =
      CAPTCHA_GATE_RE.test(visibleSample) ||
      /class=["'][^"']*(cf-turnstile|g-recaptcha|h-captcha)/i.test(html);

    if (hasCaptchaWidget && (visibleSample.length < 1800 || /verify you are human|enter the characters|robot check/i.test(visibleSample))) {
      return {
        finalUrl,
        html: '',
        renderMs: Math.round((performance.now() - start) * 10) / 10,
        captchaBlocked: true,
      };
    }

    return {
      finalUrl,
      html,
      renderMs: Math.round((performance.now() - start) * 10) / 10,
      captchaBlocked: false,
    };
    } finally {
      if (context) {
        await context.close().catch(() => {});
      }
      if (browser && !wsEndpoint) {
        await browser.close().catch(() => {});
      }
    }
  });
}
