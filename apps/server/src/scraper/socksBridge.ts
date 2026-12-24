import http from 'node:http';
import net from 'node:net';
import { parseProxySpec } from '../services/proxySpec';

export interface LocalProxyBridge {
  /** 供 Patchright/Chromium 使用的本机 HTTP 代理地址（例如 http://127.0.0.1:51234） */
  localProxyUrl: string;
  close: () => Promise<void>;
}

function createSocketReader(socket: net.Socket) {
  let buf: Buffer = Buffer.alloc(0);
  let closed = false;
  let fatalErr: Error | null = null;
  let waiter: { n: number; resolve: (b: Buffer) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null = null;

  const tryFulfill = () => {
    if (!waiter) return;
    if (buf.length >= waiter.n) {
      const w = waiter;
      waiter = null;
      clearTimeout(w.timer);
      const out = buf.subarray(0, w.n);
      buf = buf.subarray(w.n);
      w.resolve(out);
      return;
    }
    if (fatalErr) {
      const w = waiter;
      waiter = null;
      clearTimeout(w.timer);
      w.reject(fatalErr);
      return;
    }
    if (closed) {
      const w = waiter;
      waiter = null;
      clearTimeout(w.timer);
      w.reject(new Error('SOCKS5 代理提前断开连接'));
    }
  };

  const onData = (chunk: Buffer) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    tryFulfill();
  };
  const onError = (err: Error) => {
    fatalErr = err;
    tryFulfill();
  };
  const onClose = () => {
    closed = true;
    tryFulfill();
  };

  socket.on('data', onData);
  socket.once('error', onError);
  socket.once('close', onClose);

  return {
    read(n: number, timeoutMs = 15_000): Promise<Buffer> {
      if (buf.length >= n) {
        const out = buf.subarray(0, n);
        buf = buf.subarray(n);
        return Promise.resolve(out);
      }
      if (fatalErr) return Promise.reject(fatalErr);
      if (closed) return Promise.reject(new Error('SOCKS5 代理提前断开连接'));
      return new Promise<Buffer>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (waiter?.resolve === resolve) waiter = null;
          reject(new Error('SOCKS5 握手超时'));
        }, timeoutMs);
        waiter = { n, resolve, reject, timer };
      });
    },
    detach(): Buffer {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      const rest = buf;
      buf = Buffer.alloc(0);
      return rest;
    },
  };
}

/** 通过 RFC 1928 / RFC 1929 SOCKS5 协议（域名远端解析，防 DNS 泄露）连接到目标 host:port。 */
export async function connectViaSocks5(
  proxy: { host: string; port: number; username: string; password: string },
  targetHost: string,
  targetPort: number,
  timeoutMs = 15_000,
): Promise<net.Socket> {
  const sock = net.createConnection({ host: proxy.host, port: proxy.port });
  sock.setNoDelay(true);

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`连接 SOCKS5 代理 ${proxy.host}:${proxy.port} 超时`));
    }, timeoutMs);
    sock.once('connect', () => {
      clearTimeout(timer);
      resolve();
    });
    sock.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  const reader = createSocketReader(sock);
  try {
    const hasAuth = Boolean(proxy.username || proxy.password);
    sock.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    const greet = await reader.read(2, timeoutMs);
    if (greet[0] !== 0x05) throw new Error('上游不是有效的 SOCKS5 代理');
    const method = greet[1];
    if (method === 0xff) throw new Error('SOCKS5 代理拒绝了认证方式');

    if (method === 0x02) {
      const uBuf = Buffer.from(proxy.username, 'utf8');
      const pBuf = Buffer.from(proxy.password, 'utf8');
      const authReq = Buffer.concat([
        Buffer.from([0x01, uBuf.length]),
        uBuf,
        Buffer.from([pBuf.length]),
        pBuf,
      ]);
      sock.write(authReq);
      const authRep = await reader.read(2, timeoutMs);
      if (authRep[1] !== 0x00) throw new Error('SOCKS5 代理用户名或密码认证失败');
    }

    const hostBuf = Buffer.from(targetHost, 'utf8');
    if (hostBuf.length > 255) throw new Error('目标域名过长');
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));

    const head = await reader.read(4, timeoutMs);
    if (head[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT 被拒绝（错误码 0x${head[1]!.toString(16)}）`);
    }
    const atyp = head[3];
    if (atyp === 0x01) {
      await reader.read(4 + 2, timeoutMs);
    } else if (atyp === 0x03) {
      const lenBuf = await reader.read(1, timeoutMs);
      await reader.read(lenBuf[0]! + 2, timeoutMs);
    } else if (atyp === 0x04) {
      await reader.read(16 + 2, timeoutMs);
    }
    const trailing = reader.detach();
    if (trailing.length > 0) sock.unshift(trailing);
    return sock;
  } catch (err) {
    reader.detach();
    sock.destroy();
    throw err;
  }
}

/**
 * 为 Chromium/Patchright 提供进程内零依赖本地 HTTP-CONNECT → SOCKS5(含账号密码) 隧道：
 *   - 解决 Chromium 原生不支持带认证 SOCKS5 代理的历史限制；
 *   - 监听 127.0.0.1 随机端口，启动耗时 < 2ms，任务结束即刻销毁零残留。
 */
export async function createLocalSocksBridge(rawProxyUrl: string): Promise<LocalProxyBridge> {
  const parsed = parseProxySpec(rawProxyUrl);
  const proxy = {
    host: parsed.host,
    port: parsed.port,
    username: parsed.username,
    password: parsed.password,
  };
  const activeSockets = new Set<net.Socket>();
  let closed = false;

  const trackSocket = (sock: net.Socket, idleMs = 90_000) => {
    if (closed) {
      sock.destroy();
      return;
    }
    activeSockets.add(sock);
    sock.setTimeout(idleMs, () => {
      sock.destroy();
    });
    sock.once('close', () => activeSockets.delete(sock));
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const target = new URL(req.url || 'http://localhost/');
        const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
        const upstream = await connectViaSocks5(proxy, target.hostname, port);
        trackSocket(upstream, 60_000);

        const pathAndQuery = `${target.pathname}${target.search}`;
        const headerLines: string[] = [`${req.method} ${pathAndQuery} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const k = req.rawHeaders[i]!;
          const v = req.rawHeaders[i + 1] ?? '';
          if (k.toLowerCase().startsWith('proxy-')) continue;
          headerLines.push(`${k}: ${v}`);
        }
        headerLines.push('Connection: close', '', '');
        upstream.write(headerLines.join('\r\n'));
        req.pipe(upstream);
        upstream.pipe(req.socket);
        const tearDownHttp = () => {
          if (!upstream.destroyed) upstream.destroy();
          if (!req.socket.destroyed) req.socket.destroy();
        };
        upstream.once('close', tearDownHttp);
        req.socket.once('close', tearDownHttp);
        upstream.once('error', () => {
          try {
            res.writeHead(502);
            res.end();
          } catch {
            /* ignore */
          }
          tearDownHttp();
        });
      } catch (err) {
        try {
          res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`Proxy bridge error: ${(err as Error).message}`);
        } catch {
          /* ignore */
        }
      }
    })();
  });

  server.on('connection', (sock) => {
    trackSocket(sock, 90_000);
  });

  server.on('connect', (req, clientSocket, head) => {
    const cSock = clientSocket as net.Socket;
    trackSocket(cSock, 90_000);

    const [host, rawPort] = (req.url || '').split(':');
    const port = Number(rawPort || 443);
    if (!host || !Number.isFinite(port)) {
      cSock.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      cSock.destroy();
      return;
    }

    void connectViaSocks5(proxy, host, port)
      .then((upstream) => {
        if (closed || cSock.destroyed) {
          upstream.destroy();
          return;
        }
        trackSocket(upstream, 90_000);
        cSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length > 0) upstream.write(head);
        upstream.pipe(cSock);
        cSock.pipe(upstream);

        let tornDown = false;
        const tearDown = () => {
          if (tornDown) return;
          tornDown = true;
          if (!upstream.destroyed) upstream.destroy();
          if (!cSock.destroyed) cSock.destroy();
        };
        upstream.once('error', tearDown);
        cSock.once('error', tearDown);
        upstream.once('close', tearDown);
        cSock.once('close', tearDown);
      })
      .catch(() => {
        try {
          cSock.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        } catch {
          /* ignore */
        }
        cSock.destroy();
      });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const localPort = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    localProxyUrl: `http://127.0.0.1:${localPort}`,
    close: async () => {
      if (closed) return;
      closed = true;
      for (const s of [...activeSockets]) {
        try {
          s.destroy();
        } catch {
          /* ignore */
        }
      }
      activeSockets.clear();
      server.closeAllConnections?.();
      await Promise.race([
        new Promise<void>((resolve) => server.close(() => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 2000)),
      ]);
    },
  };
}

/** 实测一条代理 IP（支持 SOCKS5 / HTTP 含账号密码）的延迟、真实出口 IP 与国家。 */
export async function testProxyConnectivity(rawProxyUrl: string): Promise<{
  ok: boolean;
  latencyMs: number;
  exitIp: string | null;
  country: string | null;
  message: string;
}> {
  const parsed = parseProxySpec(rawProxyUrl);
  const t0 = Date.now();
  try {
    let rawResp = '';
    if (parsed.proxyType === 'socks5') {
      const sock = await connectViaSocks5(
        { host: parsed.host, port: parsed.port, username: parsed.username, password: parsed.password },
        'ip-api.com',
        80,
        12_000,
      );
      try {
        sock.write(
          'GET /json/?fields=status,country,countryCode,query HTTP/1.1\r\nHost: ip-api.com\r\nUser-Agent: SelectionRadar/3.0\r\nConnection: close\r\n\r\n',
        );
        rawResp = await new Promise<string>((resolve, reject) => {
          const bufs: Buffer[] = [];
          const timer = setTimeout(() => {
            sock.destroy();
            reject(new Error('读取出口 IP 响应超时'));
          }, 12_000);
          sock.on('data', (c) => bufs.push(c));
          sock.once('end', () => {
            clearTimeout(timer);
            resolve(Buffer.concat(bufs).toString('utf8'));
          });
          sock.once('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });
      } finally {
        sock.destroy();
      }
      const bodyStart = rawResp.indexOf('\r\n\r\n');
      const jsonText = bodyStart >= 0 ? rawResp.slice(bodyStart + 4).trim() : rawResp;
      const jsonMatch = jsonText.match(/\{[\s\S]*\}/);
      const data = jsonMatch ? (JSON.parse(jsonMatch[0]) as { query?: string; countryCode?: string; country?: string }) : {};
      const latencyMs = Date.now() - t0;
      return {
        ok: true,
        latencyMs,
        exitIp: data.query ?? parsed.host,
        country: data.countryCode ?? null,
        message: `代理连通成功！出口 IP ${data.query ?? parsed.host}${data.countryCode ? ` (${data.countryCode})` : ''}，延迟 ${latencyMs}ms`,
      };
    }

    // HTTP/HTTPS 代理测试
    const authHeader =
      parsed.username || parsed.password
        ? `Basic ${Buffer.from(`${parsed.username}:${parsed.password}`).toString('base64')}`
        : undefined;
    const data = await new Promise<{ query?: string; countryCode?: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: parsed.host,
          port: parsed.port,
          method: 'GET',
          path: 'http://ip-api.com/json/?fields=status,country,countryCode,query',
          headers: {
            Host: 'ip-api.com',
            ...(authHeader ? { 'Proxy-Authorization': authHeader } : {}),
          },
          timeout: 12_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            try {
              const txt = Buffer.concat(chunks).toString('utf8');
              if ((res.statusCode ?? 500) >= 400) return reject(new Error(`HTTP 代理返回 ${res.statusCode}`));
              resolve(JSON.parse(txt) as { query?: string; countryCode?: string });
            } catch (e) {
              reject(e);
            }
          });
        },
      );
      req.once('timeout', () => {
        req.destroy();
        reject(new Error('HTTP 代理连接超时'));
      });
      req.once('error', reject);
      req.end();
    });
    const latencyMs = Date.now() - t0;
    return {
      ok: true,
      latencyMs,
      exitIp: data.query ?? parsed.host,
      country: data.countryCode ?? null,
      message: `代理连通成功！出口 IP ${data.query ?? parsed.host}${data.countryCode ? ` (${data.countryCode})` : ''}，延迟 ${latencyMs}ms`,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      exitIp: null,
      country: null,
      message: (err as Error).message,
    };
  }
}
