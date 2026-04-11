import { describe, expect, it } from "vitest";
import {
  buildBlockKitResponse,
  buildErrorResponse,
  buildHelpResponse,
  buildPlainResponse,
  buildRateLimitResponse,
  buildSearchResponse,
} from "../src/slack";
import type { LookupResult, TicketInfo } from "../src/types";

const BASE_URL = "https://cw.example.com/ticket?id=";

function makeInfo(overrides: Partial<TicketInfo> = {}): TicketInfo {
  return {
    id: "1234",
    summary: "Test ticket",
    status: "New",
    company: "Acme",
    priority: "Priority 3",
    owner: "Alice",
    url: BASE_URL + "1234",
    ...overrides,
  };
}

describe("buildPlainResponse", () => {
  it("uses CW_BASE_URL without adding separators", () => {
    const r = buildPlainResponse(["123"], BASE_URL);
    expect(r.response_type).toBe("in_channel");
    expect(r.text).toContain("https://cw.example.com/ticket?id=123");
    expect(r.text).not.toContain("id=/123");
  });

  it("joins multiple tickets", () => {
    const r = buildPlainResponse(["123", "456"], BASE_URL);
    expect(r.text).toContain("123");
    expect(r.text).toContain("456");
  });
});

describe("buildBlockKitResponse", () => {
  it("uses singular header for 1 ticket", () => {
    const results: LookupResult[] = [{ number: "1234", info: makeInfo(), cached: false }];
    const r = buildBlockKitResponse(results, BASE_URL);
    const header = r.blocks?.[0] as { text: { text: string } };
    expect(header.text.text).toBe("ConnectWise ticket");
  });

  it("uses plural header for multiple tickets", () => {
    const results: LookupResult[] = [
      { number: "1", info: makeInfo({ id: "1" }), cached: false },
      { number: "2", info: makeInfo({ id: "2" }), cached: false },
      { number: "3", info: makeInfo({ id: "3" }), cached: false },
    ];
    const r = buildBlockKitResponse(results, BASE_URL);
    const header = r.blocks?.[0] as { text: { text: string } };
    expect(header.text.text).toBe("3 ConnectWise tickets");
  });

  it("includes context block with cache info", () => {
    const results: LookupResult[] = [{ number: "1", info: makeInfo(), cached: true }];
    const r = buildBlockKitResponse(results, BASE_URL);
    const last = r.blocks?.[r.blocks.length - 1] as {
      type: string;
      elements: Array<{ text: string }>;
    };
    expect(last.type).toBe("context");
    expect(last.elements[0].text).toContain("from cache");
  });

  it("flags stale refreshing items", () => {
    const results: LookupResult[] = [
      { number: "1", info: makeInfo(), cached: true, stale: true },
    ];
    const r = buildBlockKitResponse(results, BASE_URL);
    const last = r.blocks?.[r.blocks.length - 1] as {
      elements: Array<{ text: string }>;
    };
    expect(last.elements[0].text).toContain("refreshing");
  });

  it("adds a fallback block when info is null", () => {
    const results: LookupResult[] = [
      { number: "1", info: null, cached: false, error: "Not found" },
    ];
    const r = buildBlockKitResponse(results, BASE_URL);
    const section = r.blocks?.[1] as { text: { text: string } };
    expect(section.text.text).toContain("#1");
    expect(section.text.text).toContain("Not found");
  });

  it("puts a divider between tickets but not after the last one", () => {
    const results: LookupResult[] = [
      { number: "1", info: makeInfo({ id: "1" }), cached: false },
      { number: "2", info: makeInfo({ id: "2" }), cached: false },
    ];
    const r = buildBlockKitResponse(results, BASE_URL);
    const dividers = r.blocks?.filter((b) => b.type === "divider") ?? [];
    expect(dividers).toHaveLength(1);
  });
});

describe("buildSearchResponse", () => {
  it("returns an ephemeral no-results message when empty", () => {
    const r = buildSearchResponse({ query: "xyz", tickets: [], totalMatches: 0 });
    expect(r.response_type).toBe("ephemeral");
    expect(r.text).toContain("xyz");
  });

  it("returns ephemeral blocks with search results", () => {
    const r = buildSearchResponse({
      query: "network",
      tickets: [makeInfo({ id: "1", summary: "Network outage" })],
      totalMatches: 1,
    });
    expect(r.response_type).toBe("ephemeral");
    const header = r.blocks?.[0] as { text: { text: string } };
    expect(header.text.text).toContain("network");
  });
});

describe("other builders", () => {
  it("buildHelpResponse is ephemeral", () => {
    expect(buildHelpResponse().response_type).toBe("ephemeral");
  });

  it("buildErrorResponse is ephemeral", () => {
    const r = buildErrorResponse("oops");
    expect(r.response_type).toBe("ephemeral");
    expect(r.text).toBe("oops");
  });

  it("buildRateLimitResponse includes retry seconds", () => {
    const r = buildRateLimitResponse(42);
    expect(r.response_type).toBe("ephemeral");
    expect(r.text).toContain("42");
  });
});
