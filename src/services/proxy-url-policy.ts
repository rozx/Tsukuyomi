export function isLocalHostname(hostname: string): boolean {
  const raw = hostname.trim().toLowerCase().replace(/\.$/, '');
  const unwrapped = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  let host = unwrapped;
  // IPv4 映射的 IPv6 地址可能是十六进制（URL 规范化结果）或点分十进制（dns.lookup 结果）
  const mappedHex = /^::ffff:([\da-f]+):([\da-f]+)$/i.exec(host);
  if (mappedHex) {
    const high = parseInt(mappedHex[1]!, 16);
    const low = parseInt(mappedHex[2]!, 16);
    host = [high >> 8, high & 255, low >> 8, low & 255].join('.');
  } else if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(host)) {
    host = host.slice('::ffff:'.length);
  }
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '::1' ||
    host === '::' ||
    /^(?:0\.|10\.|127\.|192\.168\.|169\.254\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(
      host,
    ) ||
    /^(?:f[cd][\da-f]{2}|fe[89ab][\da-f]):/i.test(host)
  );
}

/** 仅放行公网 HTTP / HTTPS 目标（排除本地回环、私网、CGNAT 及非 HTTP 协议） */
export function isPublicHttpUrl(url: string): boolean {
  try {
    const target = new URL(url);
    return (
      (target.protocol === 'http:' || target.protocol === 'https:') &&
      Boolean(target.hostname) &&
      !isLocalHostname(target.hostname)
    );
  } catch {
    return false;
  }
}

/** 同源请求无需代理；本机与局域网目标必须由当前设备访问，不能交给远端服务器。 */
export function shouldBypassExternalProxy(url: string, appOrigin?: string): boolean {
  try {
    // Electron 的 file:// 页面 origin 为 "null"，不能作为 URL 解析的 base。
    const target = new URL(url, appOrigin === 'null' ? undefined : appOrigin);
    return (
      (target.protocol !== 'http:' && target.protocol !== 'https:') ||
      target.origin === appOrigin ||
      isLocalHostname(target.hostname)
    );
  } catch {
    // 无法解析的 URL 留给原始请求报错，避免把无效目标发给代理。
    return true;
  }
}
