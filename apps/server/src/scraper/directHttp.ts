import http from 'node:http';
import https from 'node:https';

export interface DirectJsonPostOptions {
  headers?: Record<string, string>;
  body: unknown;
  timeoutMs?: number;
}

function formatTransportError(err: NodeJS.ErrnoException, hostPort: string): string {
  const code = err.code || (err.cause as NodeJS.ErrnoException | undefined)?.code || '';
  const detail = err.message || '网络异常';
  switch (code) {
    case 'ECONNREFUSED':
      return `无法连接云端主库 ${hostPort}（ECONNREFUSED：目标端口未监听或服务未启动）`;
    case 'ETIMEDOUT':
    case 'ESOCKETTIMEDOUT':
      return `连接云端主库 ${hostPort} 超时（${code}：请检查网络连通性或防火墙策略）`;
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return `无法路由至云端主库 ${hostPort}（${code}：网络不可达）`;
    case 'ENOTFOUND':
      return `无法解析云端主库域名 ${hostPort}（ENOTFOUND：DNS 解析失败）`;
    case 'ECONNRESET':
      return `云端主库 ${hostPort} 中断了连接（ECONNRESET）`;
    default:
      return code
        ? `连接云端主库 ${hostPort} 失败（${code}：${detail}）`
        : `连接云端主库 ${hostPort} 失败（${detail}）`;
  }
}

/**
 * 零代理直连 JSON POST 客户端（基于原生 node:http / node:https）：
 * 彻底绕过 Undici fetch 与 `NODE_USE_ENV_PROXY=1` / `HTTP_PROXY=socks5://...` 环境变量污染，
 * 确保采集机 Worker 与云端主库 Hub 的心跳/领单/回传始终直连且暴露真实底层错误码。
 */
export function directJsonPost<T>(rawUrl: string, opts: DirectJsonPostOptions): Promise<T> {
  const timeoutMs = Math.max(1000, opts.timeoutMs ?? 15_000);
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return Promise.reject(new Error(`云端主库地址无效：${rawUrl}`));
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return Promise.reject(new Error(`云端主库仅支持 http:// 或 https:// 协议：${rawUrl}`));
  }

  const payloadStr = JSON.stringify(opts.body ?? {});
  const payloadBuf = Buffer.from(payloadStr, 'utf8');
  const isHttps = url.protocol === 'https:';
  const port = url.port ? Number(url.port) : isHttps ? 443 : 80;
  const hostPort = `${url.hostname}:${port}`;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finishOk = (val: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    const transport = isHttps ? https : http;
    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port,
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        agent: false,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(payloadBuf.byteLength),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('error', (err) => {
          finishErr(new Error(formatTransportError(err as NodeJS.ErrnoException, hostPort)));
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            finishErr(new Error(`云端主库 HTTP ${status}${text ? `: ${text.slice(0, 140)}` : ''}`));
            return;
          }
          if (!text.trim()) {
            finishOk({} as T);
            return;
          }
          try {
            finishOk(JSON.parse(text) as T);
          } catch {
            finishErr(new Error(`云端主库响应非合法 JSON（HTTP ${status}）：${text.slice(0, 120)}`));
          }
        });
      },
    );

    const timer = setTimeout(() => {
      const timeoutErr = Object.assign(new Error(`请求超时（${timeoutMs}ms）`), { code: 'ETIMEDOUT' });
      req.destroy(timeoutErr);
      finishErr(new Error(formatTransportError(timeoutErr, hostPort)));
    }, timeoutMs);
    timer.unref?.();

    req.on('error', (err) => {
      finishErr(new Error(formatTransportError(err as NodeJS.ErrnoException, hostPort)));
    });

    req.write(payloadBuf);
    req.end();
  });
}
