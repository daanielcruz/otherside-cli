import { isIP } from "node:net";

const IPV6_GROUPS = 8;
const HEXTET_MAX = 0xffff;
const OCTET_MAX = 255;
const BITS_PER_OCTET = 8;
const LOW_OCTET_MASK = 0xff;

/**
 * Whether an address lies in a range a socket the model chose must not reach:
 * private, link-local (cloud metadata included), shared carrier space or
 * unspecified. Loopback stays reachable. A value that is no IP literal is not
 * judged here; resolve it first.
 */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isBlockedV4(address);
  if (family === 6) return isBlockedV6(address.toLowerCase());
  return false;
}

function isBlockedV4(address: string): boolean {
  const [a, b] = address.split(".").map(Number);
  if (a === undefined || b === undefined) return false;
  if (a === 127) return false;
  return (
    a === 0 ||
    a === 10 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 168)
  );
}

function isBlockedV6(address: string): boolean {
  if (address === "::1") return false;
  if (address === "::") return true;
  const mapped = mappedIPv4(address);
  if (mapped !== null) return isBlockedV4(mapped);
  if (address.startsWith("fc") || address.startsWith("fd")) return true;
  const firstHextet = address.split(":")[0] ?? "";
  return firstHextet.length === 4 && firstHextet >= "fe80" && firstHextet <= "febf";
}

function trailingV4Hextets(v4: string): number[] | null {
  const octets = v4.split(".").map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > OCTET_MAX)) {
    return null;
  }
  const [a = 0, b = 0, c = 0, d = 0] = octets;
  return [(a << BITS_PER_OCTET) | b, (c << BITS_PER_OCTET) | d];
}

// The eight groups of an IPv6 address, `::` and a trailing dotted IPv4 expanded.
function ipv6Groups(address: string): number[] | null {
  let head = address;
  let tail: number[] = [];
  if (address.includes(".")) {
    const lastColon = address.lastIndexOf(":");
    const v4 = trailingV4Hextets(address.slice(lastColon + 1));
    if (v4 === null) return null;
    tail = v4;
    head = address.slice(0, lastColon);
  }
  const gap = head.indexOf("::");
  const before = gap === -1 ? head.split(":") : head.slice(0, gap).split(":").filter(Boolean);
  const after =
    gap === -1
      ? []
      : head
          .slice(gap + 2)
          .split(":")
          .filter(Boolean);
  const fill = IPV6_GROUPS - tail.length - before.length - after.length;
  if (fill < 0 || (gap === -1 && fill !== 0)) return null;
  const hex = [...before, ...new Array<string>(fill).fill("0"), ...after];
  const groups = hex.map((group) => Number.parseInt(group, 16));
  if (groups.some((group) => Number.isNaN(group) || group < 0 || group > HEXTET_MAX)) return null;
  return [...groups, ...tail];
}

// The IPv4 address inside an IPv4-mapped IPv6 address, in any of its spellings.
function mappedIPv4(address: string): string | null {
  const groups = ipv6Groups(address);
  if (groups === null) return null;
  const isMapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === HEXTET_MAX;
  if (!isMapped) return null;
  const high = groups[6] ?? 0;
  const low = groups[7] ?? 0;
  return [
    high >> BITS_PER_OCTET,
    high & LOW_OCTET_MASK,
    low >> BITS_PER_OCTET,
    low & LOW_OCTET_MASK,
  ].join(".");
}
