/**
 * Parse flexible slash command input.
 *
 * Recognised forms:
 *   ""                     → help
 *   "help"                 → help
 *   "search <query>"       → search query
 *   "find <query>"         → search query (alias)
 *   "1234567"              → lookup single ticket
 *   "#123 CW456 cw-789"    → lookup multiple tickets
 *   "123,456|789"          → lookup multiple tickets
 */

const MAX_TICKETS = 10;
const MAX_SEARCH_LEN = 100;
const TICKET_TOKEN = /^(?:#|cw[-\s]?)?(\d+)$/i;

export interface ParseResult {
  kind: "help" | "search" | "lookup" | "error";
  tickets: string[];
  searchQuery: string;
  truncated: boolean;
  invalid: string[];
  errorMessage?: string;
}

function emptyResult(): ParseResult {
  return {
    kind: "help",
    tickets: [],
    searchQuery: "",
    truncated: false,
    invalid: [],
  };
}

export function parseTickets(text: string): ParseResult {
  const trimmed = text.trim();

  if (!trimmed || trimmed.toLowerCase() === "help") {
    return emptyResult();
  }

  // Search prefix
  const searchMatch = /^(?:search|find)\s+(.+)$/i.exec(trimmed);
  if (searchMatch) {
    const query = searchMatch[1].trim().replace(/^["']|["']$/g, "");
    if (!query || query.length < 2) {
      return {
        kind: "error",
        tickets: [],
        searchQuery: "",
        truncated: false,
        invalid: [],
        errorMessage: "Search query must be at least 2 characters.",
      };
    }
    if (query.length > MAX_SEARCH_LEN) {
      return {
        kind: "error",
        tickets: [],
        searchQuery: "",
        truncated: false,
        invalid: [],
        errorMessage: `Search query too long (max ${MAX_SEARCH_LEN} characters).`,
      };
    }
    return {
      kind: "search",
      tickets: [],
      searchQuery: query,
      truncated: false,
      invalid: [],
    };
  }

  // Ticket lookup — split on whitespace, comma, or pipe
  const tokens = trimmed
    .split(/[\s,|]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const valid: string[] = [];
  const invalid: string[] = [];

  for (const token of tokens) {
    const match = TICKET_TOKEN.exec(token);
    if (match) {
      valid.push(match[1]);
    } else {
      invalid.push(token);
    }
  }

  // Dedupe while preserving order
  const seen = new Set<string>();
  const deduped = valid.filter((n) => {
    if (seen.has(n)) return false;
    seen.add(n);
    return true;
  });

  const truncated = deduped.length > MAX_TICKETS;
  const tickets = deduped.slice(0, MAX_TICKETS);

  return {
    kind: tickets.length > 0 ? "lookup" : "error",
    tickets,
    searchQuery: "",
    truncated,
    invalid,
    errorMessage:
      tickets.length === 0 && invalid.length > 0
        ? `Couldn't parse ticket numbers from: ${invalid.join(", ")}`
        : undefined,
  };
}
