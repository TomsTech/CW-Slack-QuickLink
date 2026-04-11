/**
 * Parse flexible ticket number input from Slack slash command text.
 *
 * Accepts one or more tokens separated by whitespace, commas, or pipes.
 * Each token may be a bare number or prefixed with #, CW, or cw-.
 *
 * Examples:
 *   "1234567"             -> ["1234567"]
 *   "#123 CW456 cw-789"   -> ["123", "456", "789"]
 *   "123,456|789"         -> ["123", "456", "789"]
 *   "help"                -> []  (caller should show usage)
 */

const MAX_TICKETS = 10;
const TICKET_TOKEN = /^(?:#|cw[-\s]?)?(\d+)$/i;

export interface ParseResult {
  tickets: string[];
  isHelp: boolean;
  truncated: boolean;
  invalid: string[];
}

export function parseTickets(text: string): ParseResult {
  const trimmed = text.trim();

  if (!trimmed || trimmed.toLowerCase() === "help") {
    return { tickets: [], isHelp: true, truncated: false, invalid: [] };
  }

  // Split on any whitespace, comma, or pipe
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

  return { tickets, isHelp: false, truncated, invalid };
}
