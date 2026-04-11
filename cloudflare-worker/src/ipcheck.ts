/**
 * Optional IP allowlist check.
 *
 * If SLACK_IP_ALLOWLIST is set (comma-separated CIDRs or bare IPs),
 * requests from IPs outside the list are rejected.
 * If empty/unset, IP checks are skipped (signing secret is the sole auth).
 *
 * Supports IPv4 only. IPv6 requests fail open (allowed) to avoid
 * accidentally blocking legitimate Slack traffic.
 */

function ipToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    const byte = parseInt(part, 10);
    if (Number.isNaN(byte) || byte < 0 || byte > 255) return null;
    n = (n << 8) | byte;
  }
  return n >>> 0;
}

interface Cidr {
  base: number;
  mask: number;
}

function parseCidr(entry: string): Cidr | null {
  const trimmed = entry.trim();
  if (!trimmed) return null;

  const [ip, bitsStr] = trimmed.split("/");
  const base = ipToInt(ip);
  if (base === null) return null;

  const bits = bitsStr === undefined ? 32 : parseInt(bitsStr, 10);
  if (Number.isNaN(bits) || bits < 0 || bits > 32) return null;

  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { base: base & mask, mask };
}

export function parseAllowlist(value: string | undefined): Cidr[] {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => parseCidr(s))
    .filter((c): c is Cidr => c !== null);
}

export function isIpAllowed(clientIp: string, allowlist: Cidr[]): boolean {
  if (allowlist.length === 0) return true;
  if (clientIp.includes(":")) return true; // IPv6 fails open
  const ip = ipToInt(clientIp);
  if (ip === null) return false;
  return allowlist.some(({ base, mask }) => (ip & mask) === base);
}
