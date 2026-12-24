/**
 * 离线样本诊断工具（无需启动数据库、后端或浏览器）。
 *
 * 用法：
 *   pnpm inspect                                    # 回放全部内置平台样本
 *   pnpm inspect temu                               # 只回放 temu/samples/ 下的样本
 *   pnpm inspect C:\Downloads\radar-sample-xxx.json # 诊断刚从插件「保存页面样本」导出的文件
 */
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { observationSchema, PLATFORMS, type Observation } from '@radar/contracts';
import { adapterForUrl, buildContext, detectRisk, type Extraction } from '../src';

interface SavedSample {
  url: string;
  title?: string;
  capturedAt?: string;
  platform?: string;
  html?: string;
  nextData?: unknown;
  rawDataStore?: unknown;
  responses?: Array<{ url: string; at?: string; json: unknown }>;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '../src');

async function resolveTargets(arg: string | undefined): Promise<string[]> {
  const target = (arg ?? 'all').trim();
  if (target === 'all') {
    const out: string[] = [];
    for (const p of PLATFORMS) out.push(...(await samplesInPlatform(p)));
    return out;
  }
  if ((PLATFORMS as readonly string[]).includes(target)) {
    return samplesInPlatform(target);
  }
  const abs = path.resolve(process.cwd(), target);
  if (!existsSync(abs)) {
    throw new Error(`找不到样本文件或平台名：${target}`);
  }
  return [abs];
}

async function samplesInPlatform(platform: string): Promise<string[]> {
  const dir = path.join(srcDir, platform, 'samples');
  if (!existsSync(dir)) return [];
  const files = (await readdir(dir)).filter((f) => f.endsWith('.json')).sort();
  return files.map((f) => path.join(dir, f));
}

function summarizeExtraction(label: string, ext: Extraction): boolean {
  const total = ext.items.length;
  let invalid = 0;
  for (const item of ext.items) {
    const parsed = observationSchema.safeParse(item);
    if (!parsed.success) {
      invalid++;
      console.error(`    ✗ 契约校验失败 [${item.externalId}]:`, parsed.error.issues);
    }
  }
  const ratio = (fn: (o: Observation) => boolean) => `${ext.items.filter(fn).length}/${total}`;
  console.log(
    `  ▶ ${label} [zone=${ext.zone ?? '?'}, source=${ext.source}] 共 ${total} 条` +
      ` | 价格 ${ratio((o) => o.price != null)}` +
      ` · 图片 ${ratio((o) => o.image != null)}` +
      ` · 链接 ${ratio((o) => o.url != null)}` +
      ` · 销量 ${ratio((o) => o.sold != null || o.recentSold != null)}` +
      ` · 评论 ${ratio((o) => o.reviews != null)}` +
      ` · 评分 ${ratio((o) => o.rating != null)}` +
      ` · 位置 ${ratio((o) => o.position != null)}`,
  );
  for (const o of ext.items.slice(0, 8)) {
    const pos = o.position ? `P${o.position.page}#${o.position.index + 1}` : '接口';
    const price = o.price ? `${o.price.currency} ${o.price.amount}` : '⚠缺价格';
    const sold = o.sold
      ? `${o.sold.precision === 'approx' ? '约' : ''}${o.sold.value}${o.sold.capped ? '(封顶)' : ''}`
      : o.recentSold
        ? `近${o.recentSold.days}天${o.recentSold.value}+`
        : '—';
    const rev = o.rating != null || o.reviews != null ? `★${o.rating ?? '-'} (${o.reviews ?? '-'})` : '—';
    const ad = o.sponsored ? ' [广告]' : '';
    console.log(`    ${pos.padEnd(6)} | ${o.externalId.padEnd(16)} | ${price.padEnd(12)} | 销:${sold.padEnd(10)} | ${rev.padEnd(13)} | ${o.title.slice(0, 42)}${ad}`);
  }
  if (total > 8) console.log(`    ... 其余 ${total - 8} 条省略`);
  const missingPrice = ext.items.filter((o) => !o.price).length;
  if (missingPrice > 0) console.warn(`    ⚠ 注意：有 ${missingPrice} 条商品未提取到价格，请检查对应平台的 list.ts / detail.ts`);
  return invalid === 0;
}

async function inspectFile(file: string): Promise<boolean> {
  const raw = JSON.parse(await readFile(file, 'utf8')) as SavedSample;
  const url = new URL(raw.url);
  const adapter = adapterForUrl(url);
  console.log(`\n════════════════════════════════════════════════════════════════`);
  console.log(`样本：${path.relative(process.cwd(), file)}`);
  console.log(`网址：${raw.url}`);
  if (!adapter) {
    console.error(`✗ 没有匹配 ${url.hostname} 的平台适配器`);
    return false;
  }

  const win = new Window({ url: raw.url });
  win.document.write(raw.html ?? '<html><body></body></html>');
  if (raw.title && !win.document.title) win.document.title = raw.title;
  if (raw.nextData && !win.document.getElementById('__NEXT_DATA__')) {
    const s = win.document.createElement('script');
    s.id = '__NEXT_DATA__';
    s.type = 'application/json';
    s.textContent = JSON.stringify(raw.nextData);
    win.document.body.appendChild(s);
  }
  if (raw.rawDataStore) {
    (win as unknown as Record<string, unknown>).rawData = { store: raw.rawDataStore };
  }

  const doc = win.document as unknown as Document;
  const ctx = buildContext(adapter, url, doc, win as unknown as globalThis.Window);
  const risk = detectRisk(adapter, url, doc, []);
  console.log(`识别：平台=${adapter.label} (${adapter.platform}) · 站点=${ctx.site} · 默认币种=${ctx.currency} · 页码=${ctx.page}`);
  if (risk) {
    console.warn(`⚠ 命中风控页识别：${risk}`);
    return true;
  }

  let ok = true;
  let anyExtracted = false;

  const pageRes = adapter.fromPage(ctx);
  if (pageRes?.items.length) {
    anyExtracted = true;
    ok = summarizeExtraction('页面扫描 (fromPage)', pageRes) && ok;
  } else {
    console.log(`  · 页面扫描 (fromPage)：0 条`);
  }

  for (const [i, r] of (raw.responses ?? []).entries()) {
    if (!adapter.wantsResponse(r.url)) continue;
    const netRes = adapter.fromNetwork(r.url, r.json, ctx);
    if (netRes?.items.length) {
      anyExtracted = true;
      ok = summarizeExtraction(`接口响应 #${i + 1} (${new URL(r.url, raw.url).pathname})`, netRes) && ok;
    }
  }

  if (!anyExtracted) {
    console.error(`✗ 页面扫描和接口响应均未提取到任何商品，请检查该平台的 list.ts / detail.ts`);
    return false;
  }
  return ok;
}

async function main() {
  const files = await resolveTargets(process.argv[2]);
  if (!files.length) {
    console.log('没有找到任何样本文件。');
    return;
  }
  let allOk = true;
  for (const f of files) {
    allOk = (await inspectFile(f)) && allOk;
  }
  console.log(`\n诊断完成：共检查 ${files.length} 个样本，状态=${allOk ? '全部通过 ✓' : '存在异常 ✗'}`);
  if (!allOk) process.exitCode = 1;
}

main().catch((err) => {
  console.error('诊断执行失败：', (err as Error).message);
  process.exit(1);
});
