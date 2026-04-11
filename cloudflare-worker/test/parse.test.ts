import { describe, expect, it } from "vitest";
import { parseTickets } from "../src/parse";

describe("parseTickets", () => {
  describe("help", () => {
    it("returns help for empty input", () => {
      expect(parseTickets("").kind).toBe("help");
    });

    it("returns help for whitespace only", () => {
      expect(parseTickets("   ").kind).toBe("help");
    });

    it("returns help for 'help'", () => {
      expect(parseTickets("help").kind).toBe("help");
    });

    it("returns help for 'HELP' (case insensitive)", () => {
      expect(parseTickets("HELP").kind).toBe("help");
    });
  });

  describe("search", () => {
    it("detects 'search' prefix", () => {
      const result = parseTickets("search network outage");
      expect(result.kind).toBe("search");
      expect(result.searchQuery).toBe("network outage");
    });

    it("detects 'find' prefix", () => {
      const result = parseTickets("find router");
      expect(result.kind).toBe("search");
      expect(result.searchQuery).toBe("router");
    });

    it("strips surrounding quotes", () => {
      const result = parseTickets('search "disk full"');
      expect(result.kind).toBe("search");
      expect(result.searchQuery).toBe("disk full");
    });

    it("rejects single-char queries", () => {
      const result = parseTickets("search a");
      expect(result.kind).toBe("error");
    });

    it("rejects overly long queries", () => {
      const result = parseTickets("search " + "x".repeat(200));
      expect(result.kind).toBe("error");
    });
  });

  describe("lookup", () => {
    it("parses a single bare number", () => {
      const result = parseTickets("1234567");
      expect(result.kind).toBe("lookup");
      expect(result.tickets).toEqual(["1234567"]);
    });

    it("strips # prefix", () => {
      expect(parseTickets("#123").tickets).toEqual(["123"]);
    });

    it("strips CW prefix", () => {
      expect(parseTickets("CW123").tickets).toEqual(["123"]);
    });

    it("strips cw- prefix (case insensitive)", () => {
      expect(parseTickets("cw-123").tickets).toEqual(["123"]);
    });

    it("handles multi-ticket with spaces", () => {
      expect(parseTickets("100 200 300").tickets).toEqual(["100", "200", "300"]);
    });

    it("handles mixed formats", () => {
      expect(parseTickets("#100 CW200 cw-300 400").tickets).toEqual([
        "100",
        "200",
        "300",
        "400",
      ]);
    });

    it("handles commas and pipes as separators", () => {
      expect(parseTickets("100,200|300").tickets).toEqual(["100", "200", "300"]);
    });

    it("dedupes while preserving order", () => {
      expect(parseTickets("100 200 100 300").tickets).toEqual(["100", "200", "300"]);
    });

    it("truncates to 10 tickets", () => {
      const input = Array.from({ length: 15 }, (_, i) => String(1000 + i)).join(" ");
      const result = parseTickets(input);
      expect(result.tickets).toHaveLength(10);
      expect(result.truncated).toBe(true);
    });

    it("does not flag truncation at exactly 10", () => {
      const input = Array.from({ length: 10 }, (_, i) => String(1000 + i)).join(" ");
      const result = parseTickets(input);
      expect(result.tickets).toHaveLength(10);
      expect(result.truncated).toBe(false);
    });

    it("separates valid from invalid tokens", () => {
      const result = parseTickets("100 not-a-ticket 200");
      expect(result.tickets).toEqual(["100", "200"]);
      expect(result.invalid).toEqual(["not-a-ticket"]);
    });

    it("returns error when no valid tickets", () => {
      const result = parseTickets("banana");
      expect(result.kind).toBe("error");
      expect(result.errorMessage).toContain("banana");
    });
  });
});
