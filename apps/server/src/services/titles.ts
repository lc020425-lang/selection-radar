import { Converter } from 'opencc-js';
import type { Db } from '../db';

const simplify = Converter({ from: 'tw', to: 'cn' });
const hasHan = /\p{Script=Han}/u;
const otherScript = /[^\p{Script=Han}\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u;

/** 只采到了平台名（如「Temu」）的标题，不能覆盖已有标题，也不必翻译。 */
export function isGenericTitle(title: string): boolean {
  return /^(?:temu|walmart|ebay|amazon|mercado\s*li[bv]re)(?:\.[a-z.]+)?$/i.test(title.trim());
}

/**
 * 原文本身就是中文时直接用（繁体转简体）。对中英混排和很短的纯汉字标题保守处理
 * （日文汉字标题会被误判成中文）。
 */
export function chineseTitleFromSource(source: string): string | null {
  const text = source.trim();
  if (!hasHan.test(text) || otherScript.test(text) || /[ー々ヶ]/u.test(text)) return null;
  const han = text.match(/\p{Script=Han}/gu)!.length;
  const words = text.match(/\p{Script=Latin}{2,}/gu) ?? [];
  if (words.length > Math.max(2, Math.floor(han / 3))) return null;
  if (words.filter((w) => w !== w.toUpperCase()).length > Math.max(1, Math.floor(han / 5))) return null;
  if (han <= 8 && !/[的与與带帶宠寵绳繩碗个個套装裝垫墊]/u.test(text)) return null;
  return simplify(text);
}

export function normalizeChineseTitle(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000) return null;
  const text = value.trim();
  if (!hasHan.test(text) || otherScript.test(text) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) return null;
  const han = text.match(/\p{Script=Han}/gu)!.length;
  const latinWords = text.match(/\p{Script=Latin}{3,}/gu) ?? [];
  if (latinWords.length > Math.max(3, han / 2)) return null;
  return simplify(text);
}

/** 翻译结果不可用，需要人工校正（不再自动重试）。 */
export class NeedsReview extends Error {}

export async function translateTitle(baseUrl: string, source: string): Promise<string> {
  const response = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(60_000),
    body: JSON.stringify({
      model: 'radar-title',
      temperature: 0,
      max_tokens: 1024,
      grammar: String.raw`root ::= [\u0020-\u007e\u00a0-\u024f\u2000-\u206f\u20a0-\u20cf\u2100-\u22ff\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff01-\uff60]+`,
      messages: [
        {
          role: 'user',
          content: `将下面的电商商品标题翻译成简体中文，只输出商品标题。保留品牌、型号、数量和计量单位。\n\n${source}`,
        },
      ],
    }),
  });
  if (response.status === 400 || response.status === 413) throw new NeedsReview('title exceeds model limits');
  if (!response.ok) throw new Error(`translator HTTP ${response.status}`);
  const data = (await response.json()) as { choices?: { message?: { content?: string }; finish_reason?: string }[] };
  const choice = data.choices?.[0];
  const result = choice?.message?.content?.trim();
  if (choice?.finish_reason !== 'stop' || !result) throw new NeedsReview('incomplete translation');
  const chinese = normalizeChineseTitle(result);
  if (chinese) return chinese;
  if (/^(?=[A-Z0-9./-]*\d)[A-Z0-9][A-Z0-9./-]{1,31}$/.test(source.trim())) return `商品型号 ${source.trim()}`;
  throw new NeedsReview('translation did not contain Chinese');
}

type Translate = (source: string) => Promise<string>;

/**
 * 处理一条待翻译标题。先用短语句「领取」（把重试时间推后 90 秒），推理时不持有行锁；
 * 写回时核对标题和领取时间没变，防止覆盖期间更新过的标题。
 */
export async function processNextTitle(db: Db, translate: Translate): Promise<boolean> {
  const claim = await db.query<{ id: number; title: string; lease: string; title_attempts: number }>(
    `WITH next_job AS (
       SELECT id FROM products WHERE title_zh IS NULL AND title_retry_at <= now()
       ORDER BY title_retry_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     UPDATE products p SET title_retry_at = now() + interval '90 seconds'
     FROM next_job WHERE p.id = next_job.id
     RETURNING p.id, p.title, p.title_retry_at::text AS lease, p.title_attempts`,
  );
  const job = claim.rows[0];
  if (!job) return false;
  const guard = 'WHERE id = $1 AND title = $2 AND title_retry_at = $3::timestamptz AND title_zh IS NULL';
  const args = [job.id, job.title, job.lease];
  const markReview = () => db.query(`UPDATE products SET title_retry_at = 'infinity' ${guard}`, args);
  if (isGenericTitle(job.title)) {
    await markReview();
    return true;
  }
  try {
    const zh = await translate(job.title);
    await db.query(`UPDATE products SET title_zh = $4, title_zh_source = 'machine', title_attempts = 0 ${guard}`, [...args, zh]);
  } catch (err) {
    if (err instanceof NeedsReview) {
      await markReview();
    } else {
      const retrySec = Math.min(6 * 3600, 60 * 2 ** Math.min(job.title_attempts, 9));
      await db.query(
        `UPDATE products SET title_attempts = title_attempts + 1, title_retry_at = now() + $4 * interval '1 second' ${guard}`,
        [...args, retrySec],
      );
      throw err;
    }
  }
  return true;
}
