import { badRequest } from '../http';

export interface ParsedProxy {
  proxyType: 'socks5' | 'http' | 'https' | 'ssh';
  host: string;
  port: number;
  username: string;
  password: string;
  canonicalUrl: string;
  maskedLabel: string;
}

const ALLOWED_SCHEMES = new Set(['socks5', 'http', 'https', 'ssh']);

/**
 * 解析常见跨境代理格式：
 * 1) socks5://user:pass@203.0.113.20:50101 或 http://1.2.3.4:8080
 * 2) socks5:203.0.113.20:50101:user:pass
 * 3) 203.0.113.20:50101:user:pass 或 203.0.113.20:50101（默认按 socks5）
 */
export function parseProxySpec(rawInput: string): ParsedProxy {
  const raw = rawInput.trim();
  if (!raw) throw badRequest('代理地址不能为空');

  let proxyType: ParsedProxy['proxyType'] = 'socks5';
  let host = '';
  let port = 0;
  let username = '';
  let password = '';

  if (raw.includes('://')) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw badRequest('代理 URL 格式不正确，示例：socks5://账号:密码@IP:端口');
    }
    const scheme = u.protocol.replace(/:$/, '').toLowerCase();
    if (!ALLOWED_SCHEMES.has(scheme)) {
      throw badRequest(`不支持的代理协议「${scheme}」，仅支持 socks5 / http / https / ssh`);
    }
    proxyType = scheme as ParsedProxy['proxyType'];
    host = u.hostname;
    port = Number(u.port);
    username = decodeURIComponent(u.username || '');
    password = decodeURIComponent(u.password || '');
  } else {
    const parts = raw.split(':');
    let offset = 0;
    if (parts.length >= 3 && ALLOWED_SCHEMES.has(parts[0]!.toLowerCase())) {
      proxyType = parts[0]!.toLowerCase() as ParsedProxy['proxyType'];
      offset = 1;
    }
    const rest = parts.slice(offset);
    if (rest.length === 2) {
      [host, port] = [rest[0]!.trim(), Number(rest[1])];
    } else if (rest.length >= 4) {
      host = rest[0]!.trim();
      port = Number(rest[1]);
      username = rest[2]!.trim();
      password = rest.slice(3).join(':');
    } else {
      throw badRequest('代理格式不正确，支持 socks5://账号:密码@IP:端口 或 IP:端口:账号:密码');
    }
  }

  if (!host || /\s/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw badRequest('代理 IP 或端口无效（端口范围 1~65535）');
  }

  const authPart = username ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@` : '';
  const canonicalUrl = `${proxyType}://${authPart}${host}:${port}`;
  const maskedUser = username ? `${username.slice(0, 3)}***@` : '';
  const maskedLabel = `${proxyType}://${maskedUser}${host}:${port}`;

  return { proxyType, host, port, username, password, canonicalUrl, maskedLabel };
}
