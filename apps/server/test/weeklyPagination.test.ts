import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'patchright';
import { expect, it, vi } from 'vitest';
import { parseHtmlWithAdapters } from '../src/scraper/commercialApiEngine';
import { loadScraperConfig } from '../src/scraper/config';
import { runPatchrightScrape } from '../src/scraper/patchrightEngine';
import { planWeek } from '../src/weekly';
import { runWeeklyAgent } from '../src/weeklyAgent';
import { setupTestEnv } from './helpers';

const root = 'https://www.ebay.com/b/Test/185098/bn_114990355';
const next = (n: number) => '<a class="pagination__next" href="' + root + '?_pgn=' + n + '">Next</a>';
function fixture(page: number, pager: string) {
  const cards = Array.from({ length: 25 }, (_, i) =>
    '<div class="su-card-container"><a class="su-item-card__title" href="https://www.ebay.com/itm/' +
    (235426011000 + i + (page >= 3 ? 25 : 0)) + '">Synthetic item ' + i +
    '</a><span class="su-item-card__price">US $10.00</span></div>',
  ).join('');
  return '<!doctype html><title>Offline list</title><style>div{height:13px;font-size:9px}</style>' + cards + pager;
}

// Only the browser's HTTP boundary is replaced. Keep the real pager, adapter, worker, hub and database.
it.each([
  { name: 'duplicate middle page', pager: [next(2), next(3), ''], maxPages: 3, publish: false },
  { name: 'page limit with another link', pager: [next(2)], maxPages: 1, publish: false },
  { name: 'cross-market link', pager: ['<a class="pagination__next" href="https://www.ebay.ca/b/test">Next</a>'], maxPages: 3, publish: false },
  { name: 'cross-platform link', pager: ['<a class="pagination__next" href="https://www.amazon.com/test">Next</a>'], maxPages: 3, publish: false },
  { name: 'stalled load more', pager: ['<button>Load more</button>'], maxPages: 1, publish: false },
  { name: 'active self-link', pager: ['<a class="pagination__next" href="' + root + '">Next</a>'], maxPages: 1, publish: false },
  { name: 'natural end', pager: [''], maxPages: 3, publish: true },
  { name: 'natural end after a working next link', pager: [next(2), ''], maxPages: 3, publish: true },
])('weekly publication handles $name', async ({ pager, maxPages, publish }) => {
  const token = randomBytes(32).toString('hex');
  const sha256 = createHash('sha256').update(token).digest('hex');
  const env = await setupTestEnv({
    weeklyEnabled: true, weeklyWorkers: JSON.stringify([{ id: 'lab', executor: 'agent', sha256 }]),
  });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'radar-pager-'));
  vi.stubEnv('SCRAPER_PROFILES_DIR', dir);
  const visits: number[] = [];
  let unrelatedNavigations = 0;
  const launch = chromium.launchPersistentContext.bind(chromium);
  const hook = vi.spyOn(chromium, 'launchPersistentContext').mockImplementation(async (profile, options) => {
    const ctx = await launch(profile, { ...options, serviceWorkers: 'block' });
    await ctx.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin + url.pathname !== root) {
        if (route.request().isNavigationRequest()) unrelatedNavigations++;
        return route.abort();
      }
      const n = Number(url.searchParams.get('_pgn') ?? 1);
      visits.push(n);
      return route.fulfill({ status: 200, contentType: 'text/html', body: fixture(publish && n === 2 ? 3 : n, pager[n - 1] ?? '') });
    });
    return ctx;
  });
  try {
    const address = await env.app.listen({ host: 'localhost', port: 0 });
    await env.db.query(
      `INSERT INTO tracks(platform,site,name,url,target_count,max_pages,weekly_executor,weekly_worker)
       VALUES('ebay','US','offline',$1,80,$2,'agent','lab')`, [root, maxPages],
    );
    await planWeek(env.db, env.config.timeZone);
    const cfg = await loadScraperConfig(env.db);
    const status = await runWeeklyAgent('http://localhost:' + new URL(address).port, token, (input) =>
      runPatchrightScrape({
        ...input, weekly: true, proxyUrl: null, profileKey: 'offline',
        pacing: { ...input.pacing, idleScrollsBeforeEnd: 2, waitMinMs: 800, waitMaxMs: 1500 },
        config: { ...cfg, sessionWarmup: false, manualIntervention: false, headless: true, persistProfile: true },
      }));
    expect(unrelatedNavigations).toBe(0);
    expect(visits).toEqual(pager.length >= 2 ? [1, 2] : [1]);
    const count = pager.length === 2 ? 50 : 25;
    expect(status).toBe(publish ? 'published' : 'incomplete');
    const summary = (await env.db.query(
      `SELECT outcome,actual_count,exhausted,(SELECT count(*) FROM run_ranks) AS ranks,
              (SELECT count(*) FROM observations) AS observations FROM weekly_tasks`,
    )).rows[0];
    expect(summary).toEqual(publish
      ? { outcome: 'published', actual_count: count, exhausted: true, ranks: count, observations: count }
      : { outcome: null, actual_count: null, exhausted: false, ranks: 0, observations: 0 });
  } finally {
    hook.mockRestore();
    vi.unstubAllEnvs();
    await env.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 65_000);

it.each(['', '#', 'https://listado.mercadolibre.com.mx/test'])('does not invent a weekly offset for an unresolvable MX pager (%s)', (href) => {
  const url = 'https://listado.mercadolibre.com.mx/test';
  const page = '<div class="andes-pagination"><a title="Siguiente" href="' + href + '">Siguiente</a></div>';
  expect(parseHtmlWithAdapters(page, url, [], 1).nextPageUrl).toContain('_Desde_49');
  expect(parseHtmlWithAdapters(page, url, [], 1, true).nextPageUrl).toBeNull();
});
