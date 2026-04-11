/**
 * Type definitions for the CW-Slack-QuickLink Worker.
 */

export interface Env {
  // Secrets (set via `wrangler secret put`)
  SLACK_SIGNING_SECRET: string;
  SLACK_SIGNING_SECRET_OLD?: string;
  CW_PUBLIC_KEY?: string;
  CW_PRIVATE_KEY?: string;

  // Vars (set in wrangler.toml [vars])
  CW_BASE_URL: string;
  CW_API_URL?: string;
  CW_COMPANY_ID?: string;
  CW_CLIENT_ID?: string; // CW integration client GUID (required for Cloud instances)
  ALLOWED_TEAM_IDS?: string; // comma-separated
  VERSION?: string;

  // Bindings
  CW_TICKET_CACHE: KVNamespace;
}

export interface TicketInfo {
  id: string;
  summary: string;
  status: string;
  company: string;
  priority: string;
  owner: string;
  url: string;
}

export interface CWTicketResponse {
  id: number;
  summary: string;
  status?: { name?: string };
  company?: { name?: string };
  priority?: { name?: string };
  owner?: { name?: string };
}

export interface SlackSlashPayload {
  token: string;
  team_id: string;
  team_domain: string;
  channel_id: string;
  channel_name: string;
  user_id: string;
  user_name: string;
  command: string;
  text: string;
  response_url: string;
  trigger_id: string;
}

export interface SlackBlock {
  type: string;
  [key: string]: unknown;
}

export interface SlackResponse {
  response_type: "in_channel" | "ephemeral";
  text?: string;
  blocks?: SlackBlock[];
}

export interface LookupResult {
  number: string;
  info: TicketInfo | null;
  cached: boolean;
  error?: string;
}
