import type { Candidate, ExecResult, JsonSchema, PlanStep } from '../types.js';

/** One contract per tool. A Connection is one configured instance of a connector. */
export interface Connector {
  manifest: {
    type: string;
    keywords: string[];
    idPatterns: RegExp[];
    basic?: boolean;
    /** Set for connections to a real site: shown on the confirmation card before any write. */
    live?: string;
    /** Every write shows the card, even with "create without asking" on (messages can't be unsent). */
    confirmAlways?: boolean;
  };
  testConnection(): Promise<
    { ok: true; actingAs: string } | { ok: false; error: string; needsReauth?: boolean }
  >;
  /**
   * JSON Schema of the fields needed for the next write. `ctx` holds the ids already chosen
   * (e.g. project, issuetype); the schema grows as those are known. Properties may carry
   * `enum`, `default` and `x-lookup` (a lookup kind the connector can resolve to real values).
   */
  getSchema(ctx: Record<string, string>): Promise<JsonSchema>;
  lookup(kind: string, text: string, ctx?: Record<string, string>): Promise<Candidate[]>;
  execute(step: PlanStep): Promise<ExecResult>;
  /** Read an email or chat the user picked, so a ticket can be drafted from it. */
  read?(kind: 'email' | 'chat', id: string): Promise<SourceContent>;
  /** The bytes of a file attached to an email (Microsoft 365). */
  download?(source: SourceContent, file: SourceFile): Promise<Buffer>;
  /** Attach a file to an issue this connection created (Jira). */
  attach?(issueKey: string, file: SourceFile, bytes: Buffer): Promise<void>;
  /** The actions this connection can take besides creating an issue, e.g. ['status', 'comment'] or ['task', 'email']. */
  actions?(): string[];
  /** The user's open issues, newest first (Jira), so the reasoning step can refer to them. */
  openIssues?(): Promise<IssueSummary[]>;
  close?(): Promise<void>;
}

export interface SourceContent {
  id: string;
  kind: 'email' | 'chat';
  title: string;
  /** Who sent it (or the chat's name). */
  from: string;
  fromAddress?: string;
  /** Who an email went to: its To and Cc addresses. */
  to?: string[];
  text: string;
  link?: string;
  /** Files attached to an email, copied onto a ticket made from it. */
  files?: SourceFile[];
  /** Links in the email's body, listed on a ticket made from it. */
  links?: string[];
}

export interface IssueSummary {
  key: string;
  summary: string;
  status: string;
  url: string;
}

export interface SourceFile {
  id: string;
  name: string;
  contentType: string;
  size: number;
}

export interface Connection {
  id: string;
  name: string;
  readOnly: boolean;
  connector: Connector;
}
