import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AiCitation, AiToolCallRecord } from '@radar/contracts';
import type { Db } from '../db';
import { mintEphemeralMcpToken } from '../mcp/tokens';
import type { McpActor } from '../mcp/types';

interface CodexDetectionCache {
  checkedAt: number;
  available: boolean;
  version: string | null;
}

let codexCache: CodexDetectionCache | null = null;

function spawnCrossPlatform(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string }) {
  if (process.platform === 'win32') {
    return spawn('cmd.exe', ['/d', '/s', '/c', cmd, ...args], {
      cwd: opts.cwd ?? os.tmpdir(),
      env: opts.env ?? process.env,
      windowsHide: true,
    });
  }
  return spawn(cmd, args, {
    cwd: opts.cwd ?? os.tmpdir(),
    env: opts.env ?? process.env,
  });
}

function execShortCommand(cmd: string, args: string[], timeoutMs = 8_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawnCrossPlatform(cmd, args, {});
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        resolve({ code: 124, stdout, stderr: `${stderr}\nCommand timed out` });
      }
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code: 127, stdout, stderr: err.message });
      }
    });
    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      }
    });
  });
}

export async function detectLocalCodex(force = false): Promise<{ available: boolean; version: string | null }> {
  if (!force && codexCache && Date.now() - codexCache.checkedAt < 60_000) {
    return { available: codexCache.available, version: codexCache.version };
  }
  const res = await execShortCommand('codex', ['--version'], 6_000);
  const line = `${res.stdout}\n${res.stderr}`.trim().split(/\r?\n/)[0]?.trim() ?? '';
  const ok = res.code === 0 && /codex/i.test(line);
  codexCache = {
    checkedAt: Date.now(),
    available: ok,
    version: ok ? line : null,
  };
  return { available: codexCache.available, version: codexCache.version };
}

const NON_AGENT_MODEL_RE = /(?:image|flux|dall-e|midjourney|sora|veo|tts|whisper|embedding|auto-review)/i;

function codexConfigPath(): string {
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
  return path.join(codexHome, 'config.toml');
}

export interface LocalCodexModelDiscovery {
  configuredModel: string | null;
  recommendedModel: string | null;
  models: string[];
}

const LOCAL_DISCOVERY_TTL_MS = 30_000;

let modelDiscoveryCache: { cfgFile: string; checkedAt: number; value: LocalCodexModelDiscovery } | null = null;
let mcpBoundCache: { cfgFile: string; checkedAt: number; value: boolean } | null = null;

export function clearCodexDiscoveryCache(): void {
  modelDiscoveryCache = null;
  mcpBoundCache = null;
}

export async function discoverLocalCodexModels(force = false): Promise<LocalCodexModelDiscovery> {
  const cfgFile = codexConfigPath();
  if (!force && modelDiscoveryCache && modelDiscoveryCache.cfgFile === cfgFile && Date.now() - modelDiscoveryCache.checkedAt < LOCAL_DISCOVERY_TTL_MS) {
    return {
      configuredModel: modelDiscoveryCache.value.configuredModel,
      recommendedModel: modelDiscoveryCache.value.recommendedModel,
      models: [...modelDiscoveryCache.value.models],
    };
  }
  const rawToml = await readFile(cfgFile, 'utf8').catch(() => '');
  if (!rawToml) {
    const empty: LocalCodexModelDiscovery = { configuredModel: null, recommendedModel: null, models: [] };
    modelDiscoveryCache = { cfgFile, checkedAt: Date.now(), value: empty };
    return { ...empty, models: [] };
  }

  const modelMatch = rawToml.match(/^\s*model\s*=\s*['"]([^'"]+)['"]/m);
  const configuredModel = modelMatch?.[1]?.trim() || null;

  const catalogMatch = rawToml.match(/^\s*model_catalog_json\s*=\s*['"]([^'"]+)['"]/m);
  const catalogPath = catalogMatch?.[1]?.trim() || null;

  const standardModels: string[] = [];
  const codeModeModels: string[] = [];

  if (catalogPath) {
    const rawCatalog = await readFile(catalogPath, 'utf8').catch(() => '');
    if (rawCatalog) {
      try {
        const parsed = JSON.parse(rawCatalog) as { models?: Array<{ slug?: string; tool_mode?: string }> };
        for (const item of parsed.models ?? []) {
          const slug = String(item?.slug ?? '').trim();
          if (!slug || NON_AGENT_MODEL_RE.test(slug)) continue;
          if (item.tool_mode === 'code_mode_only') {
            codeModeModels.push(slug);
          } else {
            standardModels.push(slug);
          }
        }
      } catch {
        /* ignore malformed catalog */
      }
    }
  }

  const scoreModel = (slug: string): number => {
    if (/^gpt-6\b|gpt-6\.\d+-sol/i.test(slug)) return 100;
    if (/^gpt-6/i.test(slug)) return 95;
    if (/^gpt-5/i.test(slug)) return 90;
    if (/claude|sonnet|opus/i.test(slug)) return 85;
    if (/glm|deepseek|qwen/i.test(slug)) return 75;
    return 50;
  };

  standardModels.sort((a, b) => scoreModel(b) - scoreModel(a));
  codeModeModels.sort((a, b) => scoreModel(b) - scoreModel(a));

  const merged = [...new Set([
    ...(configuredModel && !NON_AGENT_MODEL_RE.test(configuredModel) ? [configuredModel] : []),
    ...standardModels,
    ...codeModeModels,
  ])];

  const recommendedModel =
    configuredModel && !NON_AGENT_MODEL_RE.test(configuredModel)
      ? configuredModel
      : standardModels[0] ?? codeModeModels[0] ?? null;

  const result: LocalCodexModelDiscovery = {
    configuredModel,
    recommendedModel,
    models: merged,
  };
  modelDiscoveryCache = { cfgFile, checkedAt: Date.now(), value: result };
  return { ...result, models: [...result.models] };
}

export async function isCodexMcpBound(force = false): Promise<boolean> {
  const cfgFile = codexConfigPath();
  if (!force && mcpBoundCache && mcpBoundCache.cfgFile === cfgFile && Date.now() - mcpBoundCache.checkedAt < LOCAL_DISCOVERY_TTL_MS) {
    return mcpBoundCache.value;
  }
  const rawToml = await readFile(cfgFile, 'utf8').catch(() => '');
  if (/\[mcp_servers\.(?:selection_radar|selection-radar|"selection-radar")\]/i.test(rawToml)) {
    mcpBoundCache = { cfgFile, checkedAt: Date.now(), value: true };
    return true;
  }
  const detected = await detectLocalCodex();
  if (!detected.available) {
    mcpBoundCache = { cfgFile, checkedAt: Date.now(), value: false };
    return false;
  }
  const res = await execShortCommand('codex', ['mcp', 'list'], 15_000);
  const bound = res.code === 0 && /\bselection[-_]radar\b/i.test(res.stdout);
  mcpBoundCache = { cfgFile, checkedAt: Date.now(), value: bound };
  return bound;
}

/**
 * 一键将当前选品工作台 MCP 服务注册到本机全局 Codex 配置中，
 * 并写入 default_tools_approval_mode = "approve"，保证桌面端与工作台均可免打断直调 MCP 工具。
 */
export async function bindSelectionRadarToLocalCodex(mcpUrl: string): Promise<{ ok: boolean; message: string }> {
  const detected = await detectLocalCodex(true);
  if (!detected.available) {
    return { ok: false, message: '未检测到本机 codex-cli，请确认已安装 codex 并加入 PATH' };
  }
  await execShortCommand('codex', ['mcp', 'remove', 'selection-radar'], 6_000).catch(() => undefined);
  await execShortCommand('codex', ['mcp', 'remove', 'selection_radar'], 6_000).catch(() => undefined);
  const addRes = await execShortCommand('codex', ['mcp', 'add', 'selection_radar', '--url', mcpUrl], 10_000);
  if (addRes.code !== 0) {
    return {
      ok: false,
      message: `挂载 Codex MCP 失败：${(addRes.stderr || addRes.stdout).trim().slice(0, 240)}`,
    };
  }

  // 在 [mcp_servers.selection_radar] 段补充 default_tools_approval_mode = "approve"
  const cfgFile = codexConfigPath();
  const rawToml = await readFile(cfgFile, 'utf8').catch(() => '');
  if (rawToml && rawToml.includes('[mcp_servers.selection_radar]')) {
    const updated = rawToml.replace(
      /(\[mcp_servers\.selection_radar\]\r?\nurl\s*=\s*"[^"]+"\r?\n)(?!default_tools_approval_mode)/,
      `$1default_tools_approval_mode = "approve"\n`,
    );
    if (updated !== rawToml) {
      await writeFile(cfgFile, updated, 'utf8').catch(() => undefined);
    }
  }

  clearCodexDiscoveryCache();

  return {
    ok: true,
    message: `已将 selection_radar MCP 挂载至本机 Codex（${detected.version}），并开启工具免确认直调！`,
  };
}

function extractUrlsAsCitations(markdown: string): AiCitation[] {
  const out: AiCitation[] = [];
  const seen = new Set<string>();
  const linkRe = /\[([^\]]{1,120})\]\((https?:\/\/[^\s)]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(markdown)) !== null) {
    const title = m[1]!.trim();
    const url = m[2]!.trim();
    if (seen.has(url) || url.includes('127.0.0.1') || url.includes('localhost')) continue;
    try {
      const u = new URL(url);
      seen.add(url);
      out.push({ title, url, domain: u.hostname.replace(/^www\./i, ''), snippet: null });
    } catch {
      /* ignore invalid URL */
    }
  }
  return out.slice(0, 12);
}

export interface CodexAgentRunOptions {
  db: Db;
  actor: McpActor;
  serverPort: number;
  prompt: string;
  enableWebSearch: boolean;
  codexModel?: string;
  resumeSessionId?: string | null;
  timeoutMs?: number;
}

export interface CodexAgentRunResult {
  answerMd: string;
  modelUsed: string;
  sessionId: string | null;
  webSearchUsed: boolean;
  toolCalls: AiToolCallRecord[];
  citations: AiCitation[];
}

export async function runCodexMcpAgent(opts: CodexAgentRunOptions): Promise<CodexAgentRunResult> {
  const detected = await detectLocalCodex();
  if (!detected.available) {
    throw new Error('本机未检测到可用的 codex-cli，请切换到「内置对话 + 联网插件」模式或先安装登录 Codex');
  }

  const grant = mintEphemeralMcpToken(opts.actor, 12 * 60_000);
  const localMcpUrl = `http://127.0.0.1:${opts.serverPort}/api/mcp/${grant.token}`;
  const outFile = path.join(os.tmpdir(), `radar-codex-${randomUUID()}.txt`);

  const roleHint =
    opts.actor.role === 'admin'
      ? '当前用户为【管理员】，你可自由调用 selection_radar MCP 中的所有工具（包括 radar_search_products 精准查品、radar_list_shops 查店铺、radar_calc_profit_margin 算毛利、radar_mark_products 标记关注，以及 radar_create_track / radar_add_shop_monitor / radar_import_hot_presets / radar_run_track_now 快速创建目标监控任务并启动抓取）。'
      : '当前用户为【选品席位】，你可调用 selection_radar MCP 中的选品检索、单品趋势、店铺透视、毛利精算与个人关注标记工具。';

  const fullPrompt = [
    `你是「Selection Radar 选品工作台」的智能选品与运营执行 Agent，已通过 MCP 直连选品数据库与调度系统（MCP 服务名：selection_radar）。`,
    roleHint,
    `执行准则：`,
    `1. 涉及查找商品、对比价格/销量、看店铺或核验任务时，必须优先调用 selection_radar 的 MCP 工具拿真实精准数据，严禁凭空编造数字；提及库内具体商品时请带上 [#商品ID] 以便工作台生成快捷卡片。`,
    `2. 若用户要求「上任务 / 盯某品类 / 监控某店铺 / 立即开抓」，请直接调用对应的 MCP 任务工具落地执行，并在回复中明确告知已创建的任务 ID、监控地址与执行状态。`,
    opts.enableWebSearch
      ? `3. 已开启实时联网搜索：需要外部 Amazon/独立站比价、Reddit/TikTok 买家差评痛点或 1688 源头拿货行情时，请结合联网搜索给出真实参考链接（Markdown 链接格式）。`
      : `3. 当前为仅库内 MCP 工具模式，请聚焦数据库真实指标与毛利模型给出量化结论。`,
    `4. 请使用清晰、精炼的中文 Markdown 输出最终结论与可执行建议。`,
    ``,
    `【用户指令】`,
    opts.prompt.trim(),
  ].join('\n');

  const modelDiscovery = await discoverLocalCodexModels();
  const chosenModel =
    opts.codexModel?.trim() ||
    (modelDiscovery.configuredModel && NON_AGENT_MODEL_RE.test(modelDiscovery.configuredModel)
      ? modelDiscovery.recommendedModel
      : modelDiscovery.configuredModel) ||
    null;

  const args: string[] = [];
  if (opts.enableWebSearch) {
    args.push('--search');
  }
  args.push('exec');

  const sharedFlags: string[] = [
    '--json',
    '--skip-git-repo-check',
    '--trust',
    '-c',
    `mcp_servers.selection_radar.url=${localMcpUrl}`,
    '-c',
    'mcp_servers.selection_radar.enabled=true',
    '-c',
    'mcp_servers.selection_radar.default_tools_approval_mode=approve',
    '-c',
    'mcp_servers.selection_radar.startup_timeout_sec=20',
    '-c',
    'mcp_servers.selection_radar.tool_timeout_sec=90',
    '-o',
    outFile,
  ];
  if (chosenModel) {
    sharedFlags.push('-m', chosenModel);
  }

  if (opts.resumeSessionId?.trim()) {
    args.push('resume', ...sharedFlags, opts.resumeSessionId.trim(), '-');
  } else {
    args.push('-s', 'read-only', ...sharedFlags, '-');
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NO_PROXY: [process.env.NO_PROXY, '127.0.0.1,localhost,::1'].filter(Boolean).join(','),
    no_proxy: [process.env.no_proxy, '127.0.0.1,localhost,::1'].filter(Boolean).join(','),
  };

  let sessionId: string | null = opts.resumeSessionId?.trim() || null;
  let lastAgentMessage = '';
  let modelUsed = chosenModel || detected.version || 'codex-local';
  let webSearchTriggered = false;
  const webSearchCalls: AiToolCallRecord[] = [];

  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawnCrossPlatform('codex', args, { env, cwd: os.tmpdir() });
      let stderrBuf = '';
      let lineBuf = '';
      let settled = false;

      const timeoutMs = opts.timeoutMs ?? 180_000;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill();
          reject(new Error(`本地 Codex 执行超时（>${Math.round(timeoutMs / 1000)}s）`));
        }
      }, timeoutMs);

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        try {
          const ev = JSON.parse(trimmed) as Record<string, any>;
          if (ev.type === 'thread.started' && typeof ev.thread_id === 'string') {
            sessionId = ev.thread_id;
          }
          if (typeof ev.model === 'string' && ev.model.trim()) {
            modelUsed = `codex (${ev.model.trim()})`;
          }
          const item = ev.item as Record<string, any> | undefined;
          if (ev.type === 'item.completed' && item) {
            if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
              lastAgentMessage = item.text.trim();
            } else if (item.type === 'web_search_call' || item.type === 'web_search') {
              webSearchTriggered = true;
              webSearchCalls.push({
                name: 'codex_web_search',
                pack: '实时联网搜索',
                status: 'ok',
                argsSummary: typeof item.query === 'string' ? item.query : null,
                resultSummary: '已完成外部网页检索',
                durationMs: null,
              });
            }
          }
        } catch {
          /* ignore non-JSON line */
        }
      };

      child.stdout.on('data', (chunk) => {
        lineBuf += String(chunk);
        const parts = lineBuf.split(/\r?\n/);
        lineBuf = parts.pop() ?? '';
        for (const p of parts) handleLine(p);
      });

      child.stderr.on('data', (chunk) => {
        stderrBuf += String(chunk);
      });

      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`启动本地 Codex 失败：${err.message}`));
        }
      });

      child.on('close', (code) => {
        if (lineBuf.trim()) handleLine(lineBuf);
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0 && !lastAgentMessage) {
          reject(new Error(`本地 Codex 返回异常 (exit ${code})：${stderrBuf.trim().slice(-320) || '请检查本机 codex login 登录状态'}`));
          return;
        }
        resolve();
      });

      child.stdin.write(fullPrompt, 'utf8');
      child.stdin.end();
    });

    if (!lastAgentMessage) {
      const fileText = await readFile(outFile, 'utf8').catch(() => '');
      lastAgentMessage = fileText.trim();
    }
    if (!lastAgentMessage) {
      throw new Error('本地 Codex 未返回有效文本结果');
    }

    const recordedMcpCalls = grant.getRecordedCalls();
    const allToolCalls = [...recordedMcpCalls, ...webSearchCalls];
    const citations = extractUrlsAsCitations(lastAgentMessage);

    return {
      answerMd: lastAgentMessage,
      modelUsed: modelUsed.startsWith('codex') ? modelUsed : `Codex · ${modelUsed}`,
      sessionId,
      webSearchUsed: webSearchTriggered || citations.length > 0,
      toolCalls: allToolCalls,
      citations,
    };
  } finally {
    grant.revoke();
    await unlink(outFile).catch(() => undefined);
  }
}
