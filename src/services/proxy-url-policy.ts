function parseIpv4Octets(input: string): [number, number, number, number] | null {
  const parts = input.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    // 拒绝前导零（如 0177.0.0.1），避免不同解析器对八进制 IPv4 产生分歧
    if (part.length > 1 && part.startsWith('0')) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    nums.push(value);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPrivateIpv4([a, b]: [number, number, number, number]): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function parseHexGroupList(raw: string): number[] | null {
  if (!raw) return [];
  const groups: number[] = [];
  for (const part of raw.split(':')) {
    if (!/^[\da-f]{1,4}$/i.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

/** 按 RFC 4291 解析任意合法 IPv6 文本（含压缩、前导零与内嵌 IPv4）为 8 个 16-bit 整数 */
function parseIpv6Groups(input: string): number[] | null {
  const zoneIdx = input.indexOf('%');
  let normalized = zoneIdx === -1 ? input : input.slice(0, zoneIdx);
  if (!normalized.includes(':')) return null;

  let trailingGroups: number[] = [];
  if (normalized.includes('.')) {
    const lastColon = normalized.lastIndexOf(':');
    const ipv4 = parseIpv4Octets(normalized.slice(lastColon + 1));
    if (!ipv4) return null;
    trailingGroups = [(ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]];
    normalized = normalized.slice(0, lastColon);
    // 兼容 ::127.0.0.1 切片后剩下单冒号 ':'
    if (normalized === ':') normalized = '::';
  }

  const targetCount = 8 - trailingGroups.length;
  const doubleColonParts = normalized.split('::');
  if (doubleColonParts.length > 2) return null;

  if (doubleColonParts.length === 1) {
    const groups = parseHexGroupList(normalized);
    if (!groups || groups.length !== targetCount) return null;
    return [...groups, ...trailingGroups];
  }

  const left = parseHexGroupList(doubleColonParts[0]!);
  const right = parseHexGroupList(doubleColonParts[1]!);
  if (!left || !right) return null;
  const missing = targetCount - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right, ...trailingGroups];
}

function embeddedIpv4FromGroups(g: number[], startIndex: number): [number, number, number, number] {
  const hi = g[startIndex]!;
  const lo = g[startIndex + 1]!;
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
}

function allZeroRange(g: number[], from: number, toExclusive: number): boolean {
  for (let i = from; i < toExclusive; i++) {
    if (g[i] !== 0) return false;
  }
  return true;
}

function isPrivateEmbeddedIpv4Ipv6(g: number[]): boolean {
  const zero5 = allZeroRange(g, 0, 5);
  // IPv4-mapped ::ffff:0:0/96 与已废弃的 IPv4-compatible ::/96
  if (zero5 && (g[5] === 0xffff || g[5] === 0)) {
    return isPrivateIpv4(embeddedIpv4FromGroups(g, 6));
  }
  // IPv4-translated ::ffff:0:0:0/96 (RFC 2765)
  if (allZeroRange(g, 0, 4) && g[4] === 0xffff && g[5] === 0) {
    return isPrivateIpv4(embeddedIpv4FromGroups(g, 6));
  }
  // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052) 与 local-use 64:ff9b:1::/48 (RFC 8215)
  if (g[0] === 0x0064 && g[1] === 0xff9b) {
    if (g[2] === 1) return true;
    if (allZeroRange(g, 2, 6)) return isPrivateIpv4(embeddedIpv4FromGroups(g, 6));
  }
  // 6to4 2002::/16 内嵌 IPv4
  return g[0] === 0x2002 && isPrivateIpv4(embeddedIpv4FromGroups(g, 1));
}

function isPrivateIpv6Prefix(g: number[]): boolean {
  // Teredo 2001:0000::/32 与 Discard 0100::/64
  if (g[0] === 0x2001 && g[1] === 0) return true;
  if (g[0] === 0x0100 && allZeroRange(g, 1, 4)) return true;
  // 唯一本地 fc00::/7、链路本地 fe80::/10、已废弃站点本地 fec0::/10、组播 ff00::/8
  const first = g[0]!;
  return (
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80 ||
    (first & 0xffc0) === 0xfec0 ||
    (first & 0xff00) === 0xff00
  );
}

function isPrivateIpv6(g: number[]): boolean {
  // 未指定 :: 与回环 ::1
  if (allZeroRange(g, 0, 7) && (g[7] === 0 || g[7] === 1)) return true;
  return isPrivateEmbeddedIpv4Ipv6(g) || isPrivateIpv6Prefix(g);
}

/** 检测非标准数字/八进制/十六进制 IPv4 伪装（如 0177.0.0.1、2130706433、0x7f000001） */
function isAmbiguousNumericHost(host: string): boolean {
  if (/^(?:0x[\da-f]+|\d+)$/i.test(host)) return true;
  const parts = host.split('.');
  if (
    parts.length >= 2 &&
    parts.length <= 4 &&
    parts.every((p) => /^(?:0x[\da-f]+|\d+)$/i.test(p))
  ) {
    return parseIpv4Octets(host) === null;
  }
  return false;
}

export function isLocalHostname(hostname: string): boolean {
  const raw = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!raw) return true;
  const host = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return true;
  }
  const ipv4 = parseIpv4Octets(host);
  if (ipv4) return isPrivateIpv4(ipv4);
  if (host.includes(':')) {
    const ipv6 = parseIpv6Groups(host);
    // 含冒号但无法合法解析为 IPv6 的主机名一律保守拦截
    return ipv6 ? isPrivateIpv6(ipv6) : true;
  }
  if (isAmbiguousNumericHost(host)) return true;
  return false;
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
