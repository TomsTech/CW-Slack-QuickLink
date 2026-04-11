import { describe, expect, it } from "vitest";
import { isIpAllowed, parseAllowlist } from "../src/ipcheck";

describe("parseAllowlist", () => {
  it("returns empty for undefined", () => {
    expect(parseAllowlist(undefined)).toEqual([]);
  });

  it("returns empty for empty string", () => {
    expect(parseAllowlist("")).toEqual([]);
  });

  it("parses a bare IP as /32", () => {
    const parsed = parseAllowlist("192.168.1.1");
    expect(parsed).toHaveLength(1);
  });

  it("parses a CIDR", () => {
    const parsed = parseAllowlist("10.0.0.0/8");
    expect(parsed).toHaveLength(1);
  });

  it("parses multiple entries", () => {
    const parsed = parseAllowlist("10.0.0.0/8, 192.168.1.0/24, 1.2.3.4");
    expect(parsed).toHaveLength(3);
  });

  it("skips malformed entries", () => {
    const parsed = parseAllowlist("garbage, 10.0.0.0/8, 999.999.999.999");
    expect(parsed).toHaveLength(1);
  });
});

describe("isIpAllowed", () => {
  it("allows everything when allowlist is empty", () => {
    expect(isIpAllowed("8.8.8.8", [])).toBe(true);
  });

  it("allows exact match for /32", () => {
    const list = parseAllowlist("1.2.3.4");
    expect(isIpAllowed("1.2.3.4", list)).toBe(true);
    expect(isIpAllowed("1.2.3.5", list)).toBe(false);
  });

  it("allows IP inside a /24", () => {
    const list = parseAllowlist("192.168.1.0/24");
    expect(isIpAllowed("192.168.1.1", list)).toBe(true);
    expect(isIpAllowed("192.168.1.255", list)).toBe(true);
    expect(isIpAllowed("192.168.2.1", list)).toBe(false);
  });

  it("allows IP inside a /8", () => {
    const list = parseAllowlist("10.0.0.0/8");
    expect(isIpAllowed("10.1.2.3", list)).toBe(true);
    expect(isIpAllowed("10.255.255.255", list)).toBe(true);
    expect(isIpAllowed("11.0.0.0", list)).toBe(false);
  });

  it("rejects invalid client IPs when allowlist is set", () => {
    const list = parseAllowlist("10.0.0.0/8");
    expect(isIpAllowed("not-an-ip", list)).toBe(false);
  });

  it("fails open for IPv6 (skip check)", () => {
    const list = parseAllowlist("10.0.0.0/8");
    expect(isIpAllowed("2001:db8::1", list)).toBe(true);
  });

  it("handles multiple CIDRs", () => {
    const list = parseAllowlist("10.0.0.0/8, 192.168.0.0/16");
    expect(isIpAllowed("10.1.1.1", list)).toBe(true);
    expect(isIpAllowed("192.168.5.5", list)).toBe(true);
    expect(isIpAllowed("172.16.0.1", list)).toBe(false);
  });
});
