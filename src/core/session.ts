import {
  type ActionKind,
  actionUnderstanding,
  type Advice,
  advise,
  type AdvisorContext,
  type DraftContext,
  type SourceRequest,
  type TicketProposal,
  toUnderstanding,
  type Turn,
  JIRA_ACTIONS,
} from './advisor.js';
import { type AssignmentData, type Complexity, findClient, looksNetwork, type Person, rank, type Task, warningsFor } from './assignment.js';
import type { Connection, SourceContent } from './connectors/contract.js';
import type { LaunchConnector } from './connectors/launch.js';
import { clientSection, LAUNCH_LABEL, type LaunchDetails, type LaunchStep, nextStep, parseWelcome, STEP_NAME } from './launch.js';
import { type AuditLog, buildPlan, executePlan, type Plan } from './executor.js';
import type { LlmGateway } from './llm.js';
import { clip, log } from './log.js';
import { matchAnswer } from './matcher.js';
import { Questionnaire, type Profile } from './questionnaire.js';
import { route } from './router.js';
import type { Candidate, ConfirmationCard, Fields, HintedField, JsonSchema, Question, Understanding } from './types.js';
import { understand } from './understand.js';

export type UiToCore =
  | { type: 'submit'; text: string; images?: string[] }
  | { type: 'answer'; choiceId?: string; text?: string }
  | { type: 'stop' }
  | { type: 'confirm' }
  | { type: 'cancel' }
  | { type: 'fallback'; option: 'answer-one' | 'save-draft' }
  /** Sent by the window right after a sign-in card: resolves when the user has finished signing in. */
  | { type: 'wait' }
  /** Start a fresh conversation: forget the draft and what was said. */
  | { type: 'new' };

// Words that confirm or drop a draft. Matched by rule, never by the model, so the AI cannot trigger a write.
const YES = /^\s*(yes( please)?|yep|yeah|ok(ay)?|sure|create( it| the ticket)?|confirm|go ahead|do it|submit|looks good|lgtm)[\s.!]*$/i;
const CANCEL = /^\s*(cancel( it)?|discard( it)?|never ?mind|drop it|forget it|don'?t create( it)?)[\s.!]*$/i;
const NO = /^\s*(no|nope)[\s.!]*$/i;
// Small talk is answered here at once: no model call, no waiting, nothing sent anywhere.
const GREETING = /^\s*(hi|hii+|hello|hey|yo|good (morning|afternoon|evening))( there)?[\s.!]*$/i;
const THANKS = /^\s*(thanks|thank you|thx|ty)( so much| a lot)?[\s.!]*$/i;
// Asking for an assignee is matched by rule too, so the team's records never reach the model.
const SUGGEST = /^\s*(who should (take|do|handle|own|get|work on) (this|it)( (task|ticket))?|suggest (an? )?(assignee|owner)|suggest someone)\s*[?.!]*\s*$/i;
const WARNING: Record<string, string> = {
  'on leave': 'is on leave',
  'no network skill': 'has no network skill',
  'level too low': 'may be too junior for this',
  'too many open tickets': 'has too many open tickets',
};
const MAX_SUGGESTED = 5;
// Replies to the suggestion, read by rule: "go ahead", "give it to Priya", "leave unassigned".
const ACCEPT = /^(((yes( please)?|yep|yeah|ok(ay)?|sure)[, ]*)?((please )?(proceed|go ahead|go|do it|assign( it| them)?|use|pick|choose)( (with|to))?( the)?( recommended( (one|person))?| them| it| that)?)?|yes( please)?|yep|yeah|ok(ay)?|sure|looks good|lgtm|(the )?recommended( (one|person))?)( please)?$/;
const NAMING = /^((yes|ok(ay)?)[, ]+)?(please )?(assign( (it|this))?( to)? |give (it|this) to |go (ahead )?with |proceed with |pick |choose |select |use )?/;
const MYSELF = /^(me|myself|(i'?ll|i will|let me) (take|do|handle) (it|this))$/;
const UNASSIGNED = /^(leave (it )?unassigned|unassigned|no ?one|nobody|don'?t assign( it| anyone)?)$/;
const COMPLEXITY = /^(?:(?:set|change|make) )?(?:the |it |it's )?(?:complexity (?:is |to )?(low|medium|high)|(low|medium|high) complexity)$/;
const NETWORK = /^(?:this is |it'?s |it is )?(not )?a network (task|issue)$/;


export type CoreToUi =
  | { type: 'info'; text: string }
  /** `action: 'screenshot'` means the assistant is asking permission to look at the user's screen. */
  | { type: 'assistant'; text: string; reasoning?: string; suggestions?: string[]; action?: 'screenshot' }
  | { type: 'question'; question: Question }
  | { type: 'draft'; connection: string; rows: { field: string; value: string; assumed: boolean }[] }
  | { type: 'card'; card: ConfirmationCard; canConfirm: boolean; unresolved: string[]; options: string[]; errors: string[]; canSuggest?: boolean }
  | { type: 'result'; ok: boolean; text: string; url?: string; stamp?: string; linkText?: string; suggestions?: string[] }
  | { type: 'signin'; tool: ConnectTool; service: string; how: 'browser' | 'code'; text: string; url?: string; code?: string; alt?: Candidate }
  | { type: 'error'; message: string };

/** The tools /connect can sign in to. */
export type ConnectTool = 'm365' | 'jira';

export interface ToolStatus {
  tool: ConnectTool;
  connected: boolean;
  /** e.g. "connected as priya@contoso.com", "not connected", "needs sign-in again". */
  detail: string;
}

/** How a sign-in goes on: the service's page opens in the browser, or the user enters a code there. `ready`: already signed in. */
export type SignInStart = { how: 'browser'; url?: string } | { how: 'code'; url: string; code: string } | { how: 'ready' };

/** Signing in is the app's job (it opens browsers and starts servers); the session only drives the conversation. */
export interface ConnectHooks {
  status(): Promise<ToolStatus[]>;
  start(tool: ConnectTool, opts: { work?: boolean; deviceCode?: boolean }): Promise<SignInStart>;
  /** Resolves with who is now connected, once the user has finished signing in. */
  finish(tool: ConnectTool): Promise<string>;
  cancel(tool: ConnectTool): void;
  /** Disconnect and forget the sign-in. */
  signOut(tool: ConnectTool): Promise<void>;
  /** Whether a browser sign-in is possible (default yes). Microsoft 365 needs our own app registration for it. */
  canUseBrowser?(tool: ConnectTool): boolean;
}

const SERVICE: Record<ConnectTool, { name: string; owner: string }> = {
  m365: { name: 'Microsoft 365', owner: 'Microsoft' },
  jira: { name: 'Jira Cloud', owner: 'Atlassian' },
};

const NO_JIRA: CoreToUi = { type: 'assistant', text: "Jira isn't connected yet. Run /connect to sign in, then ask again.", suggestions: ['/connect'] };

// When Microsoft 365 can't do what was asked, these replace the model's reply, with a next step to click.
const NOT_CONNECTED: CoreToUi = {
  type: 'assistant',
  text: "Microsoft 365 isn't connected yet. Run /connect to sign in, then ask again.",
  suggestions: ['/connect'],
};
const CHATS_NEED_WORK_ACCOUNT: CoreToUi = {
  type: 'assistant',
  text: "I can't read Teams chats with a personal Microsoft account: Microsoft only allows that for work or school accounts. I can make the ticket from an email instead, or you can describe the problem here. To use Teams, run /connect and sign in with a work or school account.",
  suggestions: ['Make a ticket from an email instead', '/connect'],
};
const TEAMS_NEEDS_WORK_ACCOUNT: CoreToUi = {
  type: 'assistant',
  text: "I can't send Teams messages with a personal Microsoft account: Microsoft only allows that for work or school accounts. I can send it as an email instead, or run /connect to sign in with a work or school account.",
  suggestions: ['Send it as an email instead', '/connect'],
};

/** Sign-in errors in plain words. The raw codes (AADSTS…) mean nothing to most people. */
export function signInError(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/AADSTS(65001|90094|90095)|admin (approval|consent)|need(s)? admin/i.test(m)) {
    return 'Your organisation needs an admin to approve this app before you can connect. Ask IT to approve it (the request is in docs/decisions.md), then try again.';
  }
  if (/AADSTS(50020|700016|50194)/i.test(m)) return "This account can't sign in to this app. Try the other account type, or ask IT for the company's own app registration.";
  if (/access failed: 403/i.test(m)) return 'You signed in, but Microsoft refused access to your account (403). Run /connect and sign in again to approve the missing permission.';
  if (/access_denied|declined|denied/i.test(m)) return 'Access was not approved, so nothing was connected.';
  if (/cancel/i.test(m)) return 'Sign-in was cancelled. Nothing was connected.';
  if (/timed? ?out|expired/i.test(m)) return 'Sign-in timed out. Run /connect to try again.';
  return `Could not connect: ${m}`;
}

/** One action of several asked for at once. `answers` are what the user gave when this one asked. */
interface BatchItem {
  conn: Connection;
  u: Understanding;
  answers: Record<string, HintedField>;
}

type State =
  | { kind: 'idle' }
  /**
   * Several actions from one request ("a To Do task for each issue"), settled one by one and confirmed on one card.
   * `shared` holds answers to values an item was missing, keyed "kind:field", reused by its siblings.
   */
  | { kind: 'batch'; request: string; items: BatchItem[]; shared: Record<string, HintedField>; asking?: { item: BatchItem; qn: Questionnaire; field: string }; plans?: { conn: Connection; plan: Plan }[] }
  | { kind: 'tool'; request: string; understanding: Understanding; candidates: Candidate[]; source?: SourceContent }
  | { kind: 'source'; request: string; from: SourceRequest['kind']; conn: Connection; candidates: Candidate[]; then: 'ticket' | 'open' }
  | { kind: 'opened'; request: string; conn: Connection; content: SourceContent; candidates: Candidate[] }
  | { kind: 'asking'; request: string; conn: Connection; qn: Questionnaire; source?: SourceContent; shots?: string[] }
  | { kind: 'confirming'; request: string; conn: Connection; qn: Questionnaire; plan: Plan; unresolved: string[]; source?: SourceContent; shots?: string[] }
  | { kind: 'connect'; step: 'tool' | 'account' | 'retry' | 'manage'; tool?: ConnectTool; work?: boolean; choices: Candidate[]; connected?: ConnectTool[] }
  | { kind: 'signing-in'; tool: ConnectTool; work?: boolean; how: 'browser' | 'code' }
  /** Choosing an assignee for an open draft, in plain replies. The draft is kept until something is picked. */
  /** /automate: picking a workflow, a launch, its step, a welcome email, or the client's address. */
  | { kind: 'automate'; step: 'workflow' | 'launch' | 'step' | 'welcome' | 'client'; choices: Candidate[]; key?: string; welcome?: { content: SourceContent; details: LaunchDetails } }
  | { kind: 'suggest'; draft: Draft; step: 'client' | 'rank'; task: Task; ranked: Person[]; recommended?: Person };

/** A ticket draft: still being asked about, or on its confirmation card. */
type Draft = Extract<State, { kind: 'asking' | 'confirming' }>;

export interface SessionDeps {
  connections: Connection[];
  audit: AuditLog;
  profile?: Profile;
  prefs?: Fields;
  llm?: LlmGateway;
  /** Let the LLM reason about each request (answer, ask, or propose a ticket). On by default when an LLM is set. */
  advisor?: boolean;
  /**
   * When true, a draft that is complete and valid is created straight away, without the confirm
   * click. Questions for missing values are still asked. Read on every request so it can be toggled.
   * Connections marked `confirmAlways` (Microsoft 365: messages can't be unsent) always show the card.
   */
  autoCreate?: () => boolean;
  /** Sign-in for /connect. Without it, /connect says it is not available. */
  connect?: ConnectHooks;
  /** Team and client records used to suggest an assignee. Without them, nothing is suggested. */
  assignment?: AssignmentData;
  /** The client launch workflow, when Jira and Microsoft 365 are both connected. Asked each time, as connections change. */
  launch?: () => LaunchDeps | undefined;
}

/** A subject or sender as the model sees it: one short line that can't open or close a quoted block. */
const oneLine = (s: unknown) => String(s ?? '').replace(/<<<|>>>/g, '').replace(/\s+/g, ' ').trim().slice(0, 200);
export interface LaunchDeps {
  connector: LaunchConnector;
  connection: Connection;
  /** Words that find welcome emails. */
  welcomeSearch: string;
  /** Our own email domains, so the client is told apart from us among the welcome email's recipients. */
  ownDomains: string[];
  /** The project launch tickets go in; asked when not set. */
  project?: string;
}

// A launch step asked for in words, matched by rule.
const TYPED_STEP: [RegExp, LaunchStep][] = [
  [/^\s*send (?:the )?tracking docs (?:for|to|on) ([a-z][a-z0-9]+-\d+)\s*[.!]?\s*$/i, 'docs'],
  [/^\s*(?:request|ask for) (?:the )?test data (?:for|on) ([a-z][a-z0-9]+-\d+)\s*[.!]?\s*$/i, 'data'],
  [/^\s*log (?:the )?(?:client'?s )?reply (?:for|on|to) ([a-z][a-z0-9]+-\d+)\s*[.!]?\s*$/i, 'reply'],
];
const STEP_CHOICES: Candidate[] = (['docs', 'data', 'reply', 'close'] as LaunchStep[]).map((id) => ({ id, label: STEP_NAME[id].replace(/^./, (c) => c.toUpperCase()) }));

const pad = (n: number) => String(n).padStart(2, '0');
/** The action an understanding is for ("task", "status", …), if it is one. */
const a0 = (u: Understanding) => u.fields.action?.value;
const fileSize = (bytes: number) => (bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`);

/** The whole conversation flow. No UI code: it takes typed messages in and returns typed messages out. */
export class Session {
  private state: State = { kind: 'idle' };
  readonly drafts: { connection: string; fields: Fields }[] = [];
  /** The conversation so far, so a follow-up like "make it high priority" has something to refer to. */
  private history: Turn[] = [];
  private projects?: { at: number; list: string[] };
  /** The user's open Jira issues as the reasoning step sees them; dropped after any write. */
  private issueCache?: { at: number; list: string[] };
  /** The email or chat last opened or drafted from, so "reply to them" has a target. */
  private lastSource?: SourceContent;
  /** A screenshot that was only looked at, kept for one turn so "make a ticket for this" can attach it. */
  private lookedAt?: string[];
  private lastQuestion?: Question;
  private lastCard?: CoreToUi;
  /** True while a draft came out of a conversation: then it is never created without the user saying so. */
  private conversational = false;
  /** Who was ranked for the open draft, kept for the card's warnings and the audit log. */
  private suggested?: { names: string[]; complexity: Complexity };

  constructor(private deps: SessionDeps) {}

  private get reasoning() {
    return Boolean(this.deps.llm) && this.deps.advisor !== false;
  }

  private m365() {
    return this.deps.connections.find((c) => c.connector.manifest.type === 'ms365');
  }
  private m365Actions(): string[] {
    return this.m365()?.connector.actions?.() ?? [];
  }
  /** The connection that does an action: Jira for changes to an issue, Microsoft 365 for the rest. */
  private connFor(kind: ActionKind) {
    if (!JIRA_ACTIONS.includes(kind)) return this.m365();
    return this.deps.connections.find((c) => c.connector.manifest.type !== 'ms365' && c.connector.actions?.().includes(kind));
  }

  /** The user's open Jira issues, for the reasoning step. Kept two minutes, and dropped after any write. */
  private async openIssues(): Promise<string[]> {
    const now = Date.now();
    if (this.issueCache && now - this.issueCache.at < 2 * 60_000) return this.issueCache.list;
    const list: string[] = [];
    for (const c of this.deps.connections) {
      try {
        for (const i of (await c.connector.openIssues?.()) ?? []) list.push(`${i.key} ${i.summary} [${i.status}] ${i.url}`);
      } catch {
        /* an unhealthy connection simply contributes nothing */
      }
    }
    this.issueCache = { at: now, list };
    return list;
  }

  /** What the reasoning step may know: the connected tools, their real projects, and recent tickets. */
  private async context(): Promise<AdvisorContext> {
    const now = Date.now();
    if (!this.projects || now - this.projects.at > 5 * 60_000) {
      const list: string[] = [];
      for (const c of this.deps.connections) {
        try {
          for (const p of (await c.connector.lookup('project', '')).slice(0, 12)) list.push(`${p.id}: ${p.label}`);
        } catch {
          /* an unhealthy connection simply contributes nothing */
        }
      }
      this.projects = { at: now, list: [...new Set(list)] };
    }
    const recent = this.deps.audit
      .list(10)
      .filter((a) => a.result.ok && a.step.params.summary)
      .slice(0, 5)
      .map((a) => {
        const r = a.result as { id: string; url: string };
        return `${r.id} ${a.step.params.summary} ${r.url ?? ''}`.trim();
      });
    const d = new Date();
    const src = this.lastSource;
    // The sender's address too, so "invite them" or "email them" has a recipient without asking.
    const sender = src?.fromAddress && src.fromAddress !== src.from ? `${oneLine(src.from)} <${oneLine(src.fromAddress)}>` : oneLine(src?.from);
    return {
      today: d.toISOString().slice(0, 10),
      now: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}, ${d.toLocaleDateString('en-US', { weekday: 'long' })}`,
      connections: this.deps.connections.map((c) => c.name),
      projects: this.projects.list,
      recent,
      actions: this.m365Actions(),
      jiraActions: [...new Set(this.deps.connections.filter((c) => c.connector.manifest.type !== 'ms365').flatMap((c) => c.connector.actions?.() ?? []))],
      issues: await this.openIssues(),
      source: src ? `the ${src.kind} "${oneLine(src.title)}" from ${sender}` : undefined,
    };
  }

  /** Ask the reasoning layer. Returns undefined when there is no LLM or it fails, so the plain flow takes over. */
  private async consult(text: string, images?: string[], draft?: DraftContext, source?: SourceContent): Promise<Advice | undefined> {
    if (!this.deps.llm || this.deps.advisor === false) return undefined;
    const advice = await advise(this.history, text, await this.context(), this.deps.llm, images, draft, source);
    if (advice) {
      // Images are not kept in the history (too big); a marker tells the model one was sent.
      this.history.push({ role: 'user', text: images?.length ? `${text} [screenshot attached]` : text }, { role: 'assistant', text: advice.reply });
      this.history = this.history.slice(-10);
    }
    return advice;
  }

  private queue: Promise<unknown> = Promise.resolve();

  /**
   * One message at a time, so a "confirm" never acts on a draft that another message is still changing.
   * A sign-in's "wait" stays open for minutes, so it and "cancel" go straight in.
   */
  handle(msg: UiToCore): Promise<CoreToUi[]> {
    if (msg.type === 'wait' || msg.type === 'cancel') return this.process(msg);
    const run = this.queue.then(() => this.process(msg));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Every message from the window and every reply, in the log. */
  private async process(msg: UiToCore): Promise<CoreToUi[]> {
    const t0 = Date.now();
    log('session', `← ${describeIn(msg)}`);
    const out = await this.dispatch(msg);
    for (const m of out) log('session', `→ ${describeOut(m)}`);
    log('session', `  (${Date.now() - t0} ms, now ${this.state.kind})`);
    return out;
  }

  private async dispatch(msg: UiToCore): Promise<CoreToUi[]> {
    try {
      switch (msg.type) {
        case 'submit':
          return await this.submit(msg.text, msg.images);
        case 'answer':
          return await this.answer(msg);
        case 'stop':
          return await this.stop();
        case 'confirm':
          return await this.confirm();
        case 'cancel':
          if (this.state.kind === 'signing-in') this.deps.connect?.cancel(this.state.tool);
          this.state = { kind: 'idle' };
          this.conversational = false;
          return [{ type: 'info', text: 'Cancelled. Nothing was changed.' }];
        case 'wait':
          return await this.finishSignIn();
        case 'fallback':
          return await this.fallback(msg.option);
        case 'new':
          this.state = { kind: 'idle' };
          this.history = [];
          this.lastSource = undefined; // a new chat knows nothing of the last email
          this.lookedAt = undefined;
          this.suggested = undefined;
          this.conversational = false;
          return [];
      }
    } catch (e) {
      return [{ type: 'error', message: (e as Error).message }];
    }
  }

  /** The question or card that is still waiting, so it can be shown again under a chat reply. */
  private repeatPrompt(): CoreToUi[] {
    if (this.state.kind === 'asking' && this.lastQuestion) return [{ type: 'question', question: this.lastQuestion }];
    if (this.state.kind === 'confirming' && this.lastCard) return [this.lastCard];
    if (this.state.kind === 'batch') {
      if (this.state.plans && this.lastCard) return [this.lastCard];
      if (this.state.asking && this.lastQuestion) return [{ type: 'question', question: this.lastQuestion }];
    }
    return [];
  }

  private drop(): CoreToUi[] {
    this.state = { kind: 'idle' };
    this.conversational = false;
    this.history.push({ role: 'assistant', text: 'The draft was discarded. Nothing was created.' });
    return [{ type: 'assistant', text: 'Okay, I dropped that draft. Nothing was created.' }];
  }

  /** A change to a draft keeps everything already settled and applies only what the model returned. */
  private revise(fields: Fields, proposed: Understanding, said: string): Understanding {
    const merged: Understanding['fields'] = {};
    for (const [key, v] of Object.entries(fields)) merged[key] = { value: v.label, confidence: 0.95 };
    for (const [key, hint] of Object.entries(proposed.fields)) {
      // The project only moves when the user names a new one; the model re-guessing it does not.
      if (key === 'project' && merged.project && hint.confidence < 0.7) continue;
      merged[key] = hint;
    }
    return { operation: 'create', fields: merged };
  }

  private async submit(text: string, images?: string[]): Promise<CoreToUi[]> {
    // Commands are handled here and never reach the LLM.
    const command = text.trim().match(/^\/(\w+)/)?.[1]?.toLowerCase();
    if (command === 'connect') return this.connectMenu();
    if (command === 'automate') return this.automateMenu();
    if (command) return [{ type: 'info', text: `Unknown command /${command}. Try /connect or /automate.` }];
    for (const [re, step] of TYPED_STEP) {
      const key = !images?.length && this.deps.launch ? text.match(re)?.[1] : undefined;
      if (key) return this.launchStep(step, key.toUpperCase());
    }
    if (this.state.kind === 'suggest') {
      if (!images?.length) {
        if (CANCEL.test(text)) return this.drop();
        const replied = await this.onSuggestReply(text);
        if (replied) return replied;
      }
      this.state = this.state.draft; // anything else is about the draft itself
    }
    if (this.deps.assignment && !images?.length && SUGGEST.test(text)) return this.startSuggestion();
    const live = this.state.kind === 'asking' || this.state.kind === 'confirming' ? this.state : undefined;
    if (live && !images?.length) {
      if (CANCEL.test(text) || (live.kind === 'confirming' && NO.test(text))) return this.drop();
      if (live.kind === 'confirming' && YES.test(text)) return this.confirm();
    }
    if (this.state.kind === 'batch' && !images?.length) {
      if (CANCEL.test(text) || NO.test(text)) return this.drop();
      if (this.state.plans && YES.test(text)) return this.confirm();
    }
    if (!images?.length && (GREETING.test(text) || THANKS.test(text))) {
      const reply = THANKS.test(text) ? "You're welcome." : 'Hi. Tell me what you need: a problem, a task or a question.';
      return [{ type: 'assistant', text: reply }, ...this.repeatPrompt()];
    }
    const draft: DraftContext | undefined =
      live && this.reasoning
        ? {
            connection: live.conn.name,
            // People and components are never sent to the model (docs/decisions.md, decision 3). They are kept
            // in the draft by revise(), so the model does not need to see them to leave them unchanged.
            fields: Object.entries(live.qn.fields)
              .filter(([k]) => k !== 'assignee' && k !== 'components' && k !== 'mention')
              .map(([k, v]) => `${k}: ${v.label}`),
            question: live.kind === 'asking' ? this.lastQuestion?.text : undefined,
            available: live.qn.fields.action
              ? undefined
              : Object.entries(((await live.qn.schema()).properties ?? {}) as Record<string, JsonSchema>)
                  .filter(([k]) => !['action', 'project', 'issuetype', 'summary', 'description', 'assignee', 'components', 'comment', 'mention'].includes(k))
                  .map(([, p]) => (p.enum ? `${p.title} (${(p.enum as string[]).join(', ')})` : String(p.title))),
          }
        : undefined;
    const advice = await this.consult(text, images, draft);
    const lookedAt = this.lookedAt;
    this.lookedAt = advice?.intent === 'answer' && images?.length ? images : undefined;
    if (advice) {
      const said: CoreToUi = {
        type: 'assistant',
        text: advice.reply,
        reasoning: advice.reasoning,
        suggestions: advice.suggestions,
        // Ask for permission only once: with an image already attached there is nothing more to capture.
        ...(advice.intent === 'screenshot' && !images?.length ? { action: 'screenshot' as const } : {}),
      };
      if (advice.intent === 'action' && advice.action) {
        // Each action goes to the tool that does it. Nothing starts unless every one of them can.
        const items: BatchItem[] = [];
        for (const a of advice.actions ?? [advice.action]) {
          const conn = this.connFor(a.kind);
          if (!conn) return [JIRA_ACTIONS.includes(a.kind) ? NO_JIRA : NOT_CONNECTED];
          // The model may plan a Teams message that this account can't send: say so instead of its plan.
          if (conn === this.m365() && !this.m365Actions().includes(a.kind)) return [TEAMS_NEEDS_WORK_ACCOUNT];
          items.push({ conn, u: actionUnderstanding(a), answers: {} });
        }
        this.conversational = true;
        if (items.length > 1) {
          this.state = { kind: 'batch', request: text, items, shared: {} };
          return [said, ...(await this.resolveBatch())];
        }
        const { conn, u } = items[0];
        // Changing a message being drafted keeps what was settled, like a ticket draft; a different action starts afresh.
        if (live && live.conn === conn && live.qn.fields.action?.id === a0(u)) return [said, ...(await this.startFlow(live.request, conn, this.revise(live.qn.fields, u, text)))];
        return [said, ...(await this.startFlow(text, conn, u))];
      }
      if (advice.from) return this.askSource(text, advice.from, said, advice.intent === 'ticket' ? 'ticket' : 'open');
      if (advice.intent !== 'ticket' || !advice.ticket) {
        // Chatting about a draft leaves it where it was.
        if (live) return [said, ...this.repeatPrompt()];
        this.state = { kind: 'idle' };
        return [said];
      }
      // A proposed ticket goes through the same checks as any request: routing, lookups, the questionnaire.
      this.conversational = true;
      const proposed = toUnderstanding(advice.ticket, text);
      if (live) return [said, ...(await this.startFlow(live.request, live.conn, this.revise(live.qn.fields, proposed, text), undefined, images?.length ? [...(live.shots ?? []), ...images] : undefined))];
      return [said, ...(await this.toTicketTool(text, proposed, undefined, images?.length ? images : lookedAt))];
    }
    if (live && this.reasoning) {
      return [
        { type: 'assistant', text: 'I could not work that out just now. Use the choices or buttons, or say "create it" or "cancel".' },
        ...this.repeatPrompt(),
      ];
    }
    this.conversational = false;
    const understanding = await understand(text, this.deps.llm);
    if (understanding.operation === 'read') {
      return [{ type: 'info', text: 'Reads are not part of this demo. Try "create a bug for ...".' }];
    }
    const routed = route(text, this.deps.connections);
    if ('ask' in routed) return this.askWhichTool(text, understanding, routed.ask);
    return this.startFlow(text, routed.connection, understanding);
  }

  /** A ticket goes to a ticket tool, never to Microsoft 365. */
  private async toTicketTool(request: string, understanding: Understanding, source?: SourceContent, shots?: string[]): Promise<CoreToUi[]> {
    const tools = this.deps.connections.filter((c) => c.connector.manifest.type !== 'ms365');
    const routed = route(request, tools);
    // ponytail: with two ticket tools the screenshot isn't carried through "which tool?"; thread it there if that setup appears.
    if ('ask' in routed) return this.askWhichTool(request, understanding, routed.ask, source);
    return this.startFlow(request, routed.connection, understanding, source, shots);
  }

  private askWhichTool(request: string, understanding: Understanding, candidates: Candidate[], source?: SourceContent): CoreToUi[] {
    if (!candidates.length) return [NO_JIRA];
    this.state = { kind: 'tool', request, understanding, candidates, source };
    return [this.pickQuestion('tool', '__tool', 'Which tool should this go to?', candidates)];
  }

  private pickQuestion(id: string, field: string, text: string, choices: Candidate[]): CoreToUi {
    return { type: 'question', question: { id, source: 1, blocking: true, field, text, choices, allowFreeText: true } };
  }

  /**
   * "Check mails from Priya" or "make a ticket from Priya's email": list the matching emails or chats to pick
   * from. `then` is what picking one does: open it, or draft a ticket from it. The model's reply ("select the chat below") is shown only when there is a list to pick from. When there
   * is not, a plain explanation with a next step replaces it, so the window never promises what can't happen.
   */
  private async askSource(request: string, from: SourceRequest, said?: CoreToUi, then: 'ticket' | 'open' = 'ticket'): Promise<CoreToUi[]> {
    const conn = this.m365();
    const noun = from.kind === 'email' ? 'emails' : 'chats';
    if (!conn) return [NOT_CONNECTED];
    if (!this.m365Actions().includes(from.kind)) return [CHATS_NEED_WORK_ACCOUNT];
    const candidates = (await conn.connector.lookup(from.kind, from.query)).slice(0, 8);
    if (!candidates.length) {
      const words = from.kind === 'email' ? "the sender's name or a word from the subject" : "a person's name or the chat's topic";
      return [{ type: 'assistant', text: `I couldn't find any ${noun} matching "${from.query}". Try again with ${words}.` }];
    }
    this.state = { kind: 'source', request, from: from.kind, conn, candidates, then };
    return [...(said ? [said] : []), this.pickQuestion('source', '__source', from.kind === 'email' ? 'Which email?' : 'Which chat?', candidates)];
  }

  /** Show the picked email or chat, then offer what to do with it. Nothing reaches the model until one is chosen. */
  private openSource(request: string, conn: Connection, content: SourceContent): CoreToUi[] {
    this.lastSource = content;
    const acts = this.m365Actions();
    const choices: Candidate[] = [{ id: 'ticket', label: 'Make a ticket from it' }];
    if (content.kind === 'email' && acts.includes('reply')) choices.push({ id: 'reply', label: 'Reply' });
    if (content.kind === 'chat' && acts.includes('chat')) choices.push({ id: 'chat', label: 'Reply in the chat' });
    this.state = { kind: 'opened', request, conn, content, candidates: choices };
    this.history.push({ role: 'assistant', text: `Showed the ${content.kind} "${oneLine(content.title)}" from ${oneLine(content.from)}.` });
    const head = content.kind === 'email' ? `From: ${content.fromAddress && content.fromAddress !== content.from ? `${content.from} <${content.fromAddress}>` : content.from}\nSubject: ${content.title}` : `Chat: ${content.title}`;
    // An email reads from the top; a chat transcript's latest messages are at the end.
    const MAX = 1000;
    const text = content.text.length <= MAX ? content.text : content.kind === 'email' ? `${content.text.slice(0, MAX)}…` : `…${content.text.slice(-MAX)}`;
    const extras = [
      content.files?.length ? `Attachments: ${content.files.map((f) => `${f.name} (${fileSize(f.size)})`).join(', ')}` : '',
      content.links?.length ? `Links: ${content.links.length}` : '',
    ].filter(Boolean);
    return [
      { type: 'assistant', text: `${head}\n\n${text}${extras.length ? `\n\n${extras.join('\n')}` : ''}` },
      this.pickQuestion('opened', '__opened', 'What would you like to do with it?', choices),
    ];
  }

  /** Draft a ticket from the picked email or chat, and continue to the ticket tool. */
  private async fromSource(request: string, content: SourceContent): Promise<CoreToUi[]> {
    const kind = content.kind;
    this.lastSource = content;
    const out: CoreToUi[] = [];
    // What they asked ("…and assign it to me") goes along, not just "draft a ticket".
    const advice = await this.consult(`Draft a ticket from this ${kind}. What the user asked: ${request}`, undefined, undefined, content);
    let proposal: TicketProposal;
    // Text from an email or chat is other people's: it is never created without the user's yes.
    this.conversational = true;
    if (advice?.intent === 'ticket' && advice.ticket) {
      out.push({ type: 'assistant', text: advice.reply, reasoning: advice.reasoning, suggestions: advice.suggestions });
      proposal = advice.ticket;
    } else {
      // No model (or it failed): the subject becomes the title and the text the description.
      proposal = { summary: content.title.slice(0, 80), description: content.text.slice(0, 1500) };
    }
    // The email's links are listed as they are, not left to the model. Its files are attached once the ticket exists.
    const links = (content.links ?? []).filter((l) => !proposal.description?.includes(l));
    if (links.length) proposal = { ...proposal, description: `${proposal.description ? `${proposal.description}\n\n` : ''}## Links\n${links.map((l) => `- ${l}`).join('\n')}` };
    return [...out, ...(await this.toTicketTool(request, toUnderstanding(proposal, request), content))];
  }

  /**
   * `source` and `shots` default to the open draft's, so revising a ticket made from an email or a
   * screenshot keeps the email's files and the screenshot to attach.
   */
  private async startFlow(
    request: string,
    conn: Connection,
    understanding: Understanding,
    source = this.state.kind === 'asking' || this.state.kind === 'confirming' ? this.state.source : undefined,
    shots = this.state.kind === 'asking' || this.state.kind === 'confirming' ? this.state.shots : undefined,
  ): Promise<CoreToUi[]> {
    if (conn.connector.manifest.type === 'ms365') this.aimAtSource(understanding);
    const qn = new Questionnaire(conn, understanding, this.deps.profile ?? 'guided', this.deps.prefs ?? {});
    if (this.state.kind !== 'asking' && this.state.kind !== 'confirming') this.suggested = undefined; // a new draft
    // Only a ticket keeps a screenshot: an email or a To Do task made next isn't about it.
    this.state = { kind: 'asking', request, conn, qn, source, shots: conn.connector.attach ? shots : undefined };
    return [{ type: 'info', text: `Using ${conn.name}.` }, ...(await this.advance())];
  }

  /** "Reply to them" or "tell the chat" means the email or chat the last ticket came from. */
  private aimAtSource(u: Understanding) {
    const src = this.lastSource;
    const kind = u.fields.action?.value;
    if (!src) return;
    if (kind === 'reply' && src.kind === 'email' && !u.fields.email) u.fields.email = { value: src.id, confidence: 0.9 };
    if (kind === 'chat' && src.kind === 'chat') {
      const named = u.fields.chat?.value.toLowerCase();
      const title = src.title.toLowerCase();
      if (!named || title.includes(named) || named.includes(title)) u.fields.chat = { value: src.id, confidence: 0.9 };
    }
  }

  private async advance(): Promise<CoreToUi[]> {
    const s = this.state;
    if (s.kind !== 'asking') return [];
    const next = await s.qn.next();
    const out: CoreToUi[] = [this.draftMessage(s.conn, s.qn)];
    if (next === 'done') return [...out, ...(await this.toCard(s.request, s.conn, s.qn, await s.qn.unresolved(), s.source))];
    this.lastQuestion = next;
    return [...out, { type: 'question', question: next }];
  }

  private draftMessage(conn: Connection, qn: Questionnaire): CoreToUi {
    return {
      type: 'draft',
      connection: conn.name,
      rows: Object.entries(qn.fields).map(([field, v]) => ({ field, value: v.label, assumed: Boolean(v.assumed) })),
    };
  }

  private async answer(msg: { choiceId?: string; text?: string }): Promise<CoreToUi[]> {
    const s = this.state;
    if (s.kind === 'signing-in') {
      // "Use a code instead" on the browser sign-in card.
      if (s.tool === 'm365' && msg.choiceId === 'code') {
        this.deps.connect?.cancel('m365');
        return this.beginSignIn('m365', { work: s.work, deviceCode: true });
      }
      return [{ type: 'info', text: 'Finish signing in first, or press Cancel.' }];
    }
    if (s.kind === 'suggest') return msg.text ? this.submit(msg.text) : [{ type: 'info', text: 'Name who should take it, or say "go ahead".' }];
    if (s.kind === 'automate') {
      const m = matchAnswer(msg.text ?? '', s.choices);
      const chosen = s.choices.find((c) => c.id === msg.choiceId) ?? (m.kind === 'one' ? m.matches[0] : undefined);
      if (chosen) return this.onAutomate(s, chosen.id);
      if (s.step === 'client' && msg.text && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(msg.text.trim())) return this.onAutomate(s, msg.text.trim().toLowerCase());
      return msg.text ? this.submit(msg.text) : [{ type: 'info', text: 'Please pick one of the listed options.' }];
    }
    if (this.deps.assignment && msg.text && !msg.choiceId && SUGGEST.test(msg.text)) return this.startSuggestion();
    if (s.kind === 'connect') {
      const m = matchAnswer(msg.text ?? '', s.choices);
      const chosen = s.choices.find((c) => c.id === msg.choiceId) ?? (m.kind === 'one' ? m.matches[0] : undefined);
      // Typing something that names no option leaves the menu: it is a new request.
      if (!chosen && msg.text && m.kind === 'none') {
        this.state = { kind: 'idle' };
        return this.submit(msg.text);
      }
      if (!chosen) return [{ type: 'info', text: 'Please pick one of the listed options.' }];
      return this.onConnectChoice(s, chosen.id);
    }
    if (s.kind === 'batch') {
      if (!s.asking) return msg.text ? this.submit(msg.text) : [{ type: 'info', text: 'Confirm or cancel the card first.' }];
      const { item, qn, field } = s.asking;
      await qn.answer(msg);
      const v = qn.fields[field];
      if (!v) {
        const again = await qn.next(); // a value that didn't fit is asked again
        if (again !== 'done' && again.field === field) return [{ type: 'question', question: (this.lastQuestion = again) }];
        this.state = { kind: 'idle' };
        return [{ type: 'info', text: 'Stopped without that value. Nothing was changed.' }];
      }
      const hint = { value: v.label, confidence: 0.95 };
      item.answers[field] = hint;
      // A pick the item was missing (which To Do list) holds for its siblings too. A corrected value, or typed
      // text such as a title, belongs to this item only.
      const kind = a0(item.u) ?? '';
      if (!item.u.fields[field] && this.lastQuestion?.choices.length) s.shared[`${kind}:${field}`] = hint;
      s.asking = undefined;
      return this.resolveBatch();
    }
    if (s.kind === 'tool' || s.kind === 'source' || s.kind === 'opened') {
      const chosen =
        s.candidates.find((c) => c.id === msg.choiceId) ??
        (() => {
          const m = matchAnswer(msg.text ?? '', s.candidates);
          return m.kind === 'one' ? m.matches[0] : undefined;
        })();
      // With an email open, anything typed ("reply that I'll look at it today") goes to the model, the email in focus.
      if (!chosen && s.kind === 'opened' && msg.text) return this.submit(msg.text);
      if (!chosen) return [{ type: 'info', text: s.kind === 'tool' ? 'Please pick one of the listed tools.' : 'Please pick one of the listed items.' }];
      if (s.kind === 'source') {
        const content = await s.conn.connector.read!(s.from, chosen.id);
        return s.then === 'open' ? this.openSource(s.request, s.conn, content) : this.fromSource(s.request, content);
      }
      if (s.kind === 'opened') {
        this.state = { kind: 'idle' };
        if (chosen.id === 'ticket') return this.fromSource(s.request, s.content);
        // The reply is aimed at the open email or chat (aimAtSource); the questionnaire asks for the message.
        return this.startFlow(s.request, s.conn, actionUnderstanding({ kind: chosen.id as 'reply' | 'chat', fields: {} }));
      }
      const conn = this.deps.connections.find((c) => c.id === chosen.id)!;
      return this.startFlow(s.request, conn, s.understanding, s.source);
    }
    if (s.kind !== 'asking') {
      if (msg.text) return this.submit(msg.text);
      return [{ type: 'info', text: 'Start with a request, e.g. "create a bug for the login page crashing".' }];
    }
    const q = this.lastQuestion;
    if (msg.text && !msg.choiceId) {
      if (CANCEL.test(msg.text)) return this.drop();
      // "yes" to "I took X. Correct?" picks X; anything that is not one of the choices is conversation.
      if (q?.source === 6 && YES.test(msg.text) && q.choices[0]) {
        await s.qn.answer({ choiceId: q.choices[0].id });
        return this.advance();
      }
      if (this.reasoning && q && q.choices.length && matchAnswer(msg.text, q.choices).kind === 'none') return this.submit(msg.text);
    }
    await s.qn.answer(msg);
    return this.advance();
  }

  private async stop(): Promise<CoreToUi[]> {
    const s = this.state;
    if (s.kind !== 'asking') return [{ type: 'info', text: 'Nothing to stop.' }];
    const { unresolvedRequired } = await s.qn.stop();
    return [this.draftMessage(s.conn, s.qn), ...(await this.toCard(s.request, s.conn, s.qn, unresolvedRequired, s.source))];
  }

  private async toCard(request: string, conn: Connection, qn: Questionnaire, unresolved: string[], source?: SourceContent): Promise<CoreToUi[]> {
    const schema = await qn.schema();
    const plan = buildPlan(conn, qn.fields, schema);
    const shots = this.state.kind === 'asking' || this.state.kind === 'confirming' ? this.state.shots : undefined;
    this.state = { kind: 'confirming', request, conn, qn, plan, unresolved, source, shots };
    const ready = unresolved.length === 0 && plan.errors.length === 0 && !conn.readOnly;
    if (ready && !this.conversational && !conn.connector.manifest.confirmAlways && this.deps.autoCreate?.()) {
      const summary = plan.card.rows.map((r) => `${r.title}: ${r.value}`).join(' · ');
      return [{ type: 'info', text: `Creating on ${conn.name}: ${summary}` }, ...(await this.confirm())];
    }
    const titles = unresolved.map((k) => String(schema.properties?.[k]?.title ?? k));
    const files = conn.connector.attach ? (source?.files ?? []) : [];
    const notes = [
      files.length ? `Also attaches ${files.length === 1 ? 'the file' : `${files.length} files`} from the email: ${files.map((f) => f.name).join(', ')}` : '',
      !qn.fields.action && shots?.length ? `Also attaches ${shots.length === 1 ? 'the screenshot' : `${shots.length} screenshots`}` : '',
      // A value the user gave that has nowhere to go here is said, not silently dropped.
      (!qn.fields.action || qn.fields.action.id === 'edit') && qn.unused().length ? `Not set, there is no field for: ${qn.unused().join(', ')}` : '',
      ...(await this.assigneeNotes(conn, qn, request)),
    ].filter(Boolean);
    this.lastCard = {
      type: 'card',
      ...(this.deps.assignment && !qn.fields.action && schema.properties?.assignee ? { canSuggest: true } : {}),
      card: notes.length ? { ...plan.card, warnings: [...plan.card.warnings, ...notes] } : plan.card,
      canConfirm: unresolved.length === 0 && plan.errors.length === 0 && !conn.readOnly,
      unresolved: titles,
      options: unresolved.length ? ['answer-one', 'save-draft'] : [],
      errors: plan.errors,
    };
    return [this.lastCard];
  }

  /**
   * Settle every item of a batch. A value one is missing or got wrong is asked about that item; a missing one
   * is then reused by its siblings of the same kind, so "which To Do list?" is asked once, not once per task.
   */
  private async resolveBatch(): Promise<CoreToUi[]> {
    const s = this.state;
    if (s.kind !== 'batch') return [];
    const plans: { conn: Connection; plan: Plan }[] = [];
    for (const item of s.items) {
      const kind = a0(item.u) ?? '';
      if (item.conn.connector.manifest.type === 'ms365') this.aimAtSource(item.u);
      const shared = Object.fromEntries(Object.entries(s.shared).filter(([k]) => k.startsWith(`${kind}:`)).map(([k, v]) => [k.slice(kind.length + 1), v]));
      const qn = new Questionnaire(item.conn, { ...item.u, fields: { ...shared, ...item.u.fields, ...item.answers } }, this.deps.profile ?? 'guided', this.deps.prefs ?? {});
      const next = await qn.next();
      if (next !== 'done') {
        s.asking = { item, qn, field: next.field };
        const siblings = s.items.filter((i) => a0(i.u) === kind && !i.u.fields[next.field]).length;
        const shared = siblings > 1 && !item.u.fields[next.field] && next.choices.length > 0;
        this.lastQuestion = shared ? { ...next, text: `${next.text} (for all ${siblings})` } : next;
        return [{ type: 'question', question: this.lastQuestion }];
      }
      plans.push({ conn: item.conn, plan: buildPlan(item.conn, qn.fields, await qn.schema()) });
    }
    s.plans = plans;
    this.lastCard = batchCard(plans);
    return [this.lastCard];
  }

  private async confirm(): Promise<CoreToUi[]> {
    const s = this.state;
    if (s.kind === 'batch') return this.confirmBatch();
    if (s.kind !== 'confirming') return [{ type: 'info', text: 'Nothing to confirm.' }];
    if (s.unresolved.length) return [{ type: 'error', message: 'Required values are missing, so this cannot be sent.' }];
    // Settled before the write starts, so a second press (a double-click) while Jira works finds nothing to confirm.
    this.state = { kind: 'idle' };
    this.conversational = false;
    const suggestion = this.suggested && !s.qn.fields.action ? { suggested: this.suggested.names, chosen: s.qn.fields.assignee?.label ?? 'unassigned' } : undefined;
    this.suggested = undefined;
    const result = await executePlan(s.conn, s.plan, s.request, this.deps.audit, suggestion);
    this.issueCache = undefined;
    if (!result.ok) return [{ type: 'result', ok: false, text: result.error }];
    // A new issue, not a change to one or a Microsoft 365 action: only it gets follow-ups and the email's files.
    const ticket = s.conn.connector.manifest.type !== 'ms365' && !s.plan.step.params.action;
    // Remember what was done, so "add a comment to that one" or "tell them about the meeting" has something to refer to.
    this.history.push({ role: 'assistant', text: ticket ? `Created ${result.id}: ${s.plan.step.params.summary ?? ''}` : `${result.stamp ?? 'Done'}: ${result.id}` });
    return [
      {
        type: 'result',
        ok: true,
        text: result.stamp ? result.id : `Created ${result.id}`,
        url: result.url || undefined,
        stamp: result.stamp,
        linkText: result.linkText,
        suggestions: ticket ? this.followUps(result.id, s.source) : [],
      },
      ...(ticket && s.source?.files?.length ? await this.copyFiles(s.conn, result.id, s.source) : []),
      ...(ticket && s.shots?.length ? await this.attachShots(s.conn, result.id, s.shots) : []),
    ];
  }

  /** Run every action of a confirmed batch, in order. One failing doesn't stop the rest; each is reported. */
  private async confirmBatch(): Promise<CoreToUi[]> {
    const s = this.state;
    if (s.kind !== 'batch' || !s.plans) return [{ type: 'info', text: 'Nothing to confirm yet.' }];
    this.state = { kind: 'idle' };
    this.conversational = false;
    this.issueCache = undefined;
    const out: CoreToUi[] = [];
    for (const { conn, plan } of s.plans) {
      const r = await executePlan(conn, plan, s.request, this.deps.audit);
      this.history.push({ role: 'assistant', text: r.ok ? `${r.stamp ?? 'Created'}: ${r.id}` : `Failed: ${r.error}` });
      out.push(r.ok ? { type: 'result', ok: true, text: r.stamp ? r.id : `Created ${r.id}`, url: r.url || undefined, stamp: r.stamp, linkText: r.linkText } : { type: 'result', ok: false, text: r.error });
    }
    return out;
  }

  /** Copy an email's files onto the ticket made from it. A file that fails is named; the ticket stays as it is. */
  private async copyFiles(conn: Connection, key: string, source: SourceContent): Promise<CoreToUi[]> {
    const from = this.m365()?.connector;
    if (!conn.connector.attach || !from?.download) return [];
    const done: string[] = [];
    const failed: string[] = [];
    for (const file of source.files ?? []) {
      try {
        await conn.connector.attach(key, file, await from.download(source, file));
        done.push(file.name);
      } catch (e) {
        failed.push(`${file.name} (${(e as Error).message})`);
      }
    }
    return [
      ...(done.length ? [{ type: 'info' as const, text: `Attached from the email: ${done.join(', ')}` }] : []),
      ...(failed.length ? [{ type: 'error' as const, message: `Couldn't attach from the email: ${failed.join('; ')}` }] : []),
    ];
  }

  /** Attach the screenshots a ticket was drafted from. One that fails is named; the ticket stays as it is. */
  private async attachShots(conn: Connection, key: string, shots: string[]): Promise<CoreToUi[]> {
    if (!conn.connector.attach) return [];
    const done: string[] = [];
    const failed: string[] = [];
    for (const [i, url] of shots.entries()) {
      const m = url.match(/^data:(image\/(png|jpeg|gif|webp));base64,(.+)$/s);
      if (!m) continue; // only real images; a drawn test image (svg) has nothing to upload
      const name = `screenshot${shots.length > 1 ? `-${i + 1}` : ''}.${m[2] === 'jpeg' ? 'jpg' : m[2]}`;
      const bytes = Buffer.from(m[3], 'base64');
      try {
        await conn.connector.attach(key, { id: name, name, contentType: m[1], size: bytes.length }, bytes);
        done.push(name);
      } catch (e) {
        failed.push(`${name} (${(e as Error).message})`);
      }
    }
    return [
      ...(done.length ? [{ type: 'info' as const, text: `Attached: ${done.join(', ')}` }] : []),
      ...(failed.length ? [{ type: 'error' as const, message: `Couldn't attach: ${failed.join('; ')}` }] : []),
    ];
  }

  /**
   * After a ticket: tell the reporter and the team. Each one is a new request with its own card, since
   * messages can't be unsent. ponytail: not the spec's "one plan, confirmed once"; add multi-step plans when asked.
   */
  private followUps(key: string, source?: SourceContent): string[] {
    const acts = this.m365Actions();
    const out: string[] = [];
    if (source?.kind === 'email' && acts.includes('reply')) out.push(`Reply to ${source.from} that it's logged as ${key}`);
    if (source?.kind === 'chat' && acts.includes('chat')) out.push(`Tell the ${source.title} chat it's logged as ${key}`);
    if (acts.includes('channel')) out.push(`Post ${key} in a Teams channel`);
    if (acts.includes('email')) out.push(`Email someone about ${key}`);
    if (acts.includes('task')) out.push(`Remind me to follow up on ${key} on Friday`);
    return out.slice(0, 3);
  }

  /** What the draft says about the task: first guesses the user can change on screen. */
  private taskOf(qn: Questionnaire, request: string): Task {
    const text = `${qn.fields.summary?.label ?? ''} ${qn.fields.description?.label ?? ''} ${request}`;
    return { client: findClient(this.deps.assignment!, text)?.key, network: looksNetwork(text), complexity: 'Medium' };
  }

  private async startSuggestion(): Promise<CoreToUi[]> {
    const s = this.state;
    if ((s.kind !== 'asking' && s.kind !== 'confirming') || s.qn.fields.action) {
      return [{ type: 'info', text: 'Draft a ticket first, then ask who should take it.' }];
    }
    if (!(await s.qn.schema()).properties?.assignee) {
      const why = s.qn.fields.project && s.qn.fields.issuetype ? 'This kind of issue has no assignee field.' : 'Choose the project and issue type first, then ask who should take it.';
      return [{ type: 'info', text: why }, ...this.repeatPrompt()];
    }
    const task = this.taskOf(s.qn, s.request);
    return task.client ? this.showRanking(s, task) : this.askClient(s, task);
  }

  private askClient(draft: Draft, task: Task): CoreToUi[] {
    this.state = { kind: 'suggest', draft, step: 'client', task, ranked: [] };
    const names = this.deps.assignment!.clients.map((c) => c.name);
    return [{ type: 'assistant', text: 'Which client is this for? Name one, or say "no client".', suggestions: [...names, 'No client'] }];
  }

  /** The ranking as a chat reply: who fits, why, and who is recommended. */
  private showRanking(draft: Draft, task: Task): CoreToUi[] {
    const data = this.deps.assignment!;
    const r = rank(data, task);
    const client = data.clients.find((c) => c.key === task.client);
    const about = client ? [client.tier, client.region, client.responseHours != null ? `${client.responseHours}-hour response` : ''].filter(Boolean).join(', ') : '';
    const top = r.ranked.slice(0, MAX_SUGGESTED);
    const best = r.nobodyFits ? undefined : top[0]?.person;
    this.state = { kind: 'suggest', draft, step: 'rank', task, ranked: top.map((x) => x.person), recommended: best };

    const lines = top.map(({ person: p, score, warnings }, i) => {
      const facts = [
        p.openTickets != null ? `${p.openTickets} open ticket${p.openTickets === 1 ? '' : 's'}` : '',
        client && p.solved ? `solved ${p.solved[client.key] ?? 0} for ${client.name}` : '',
        client?.region && p.region ? (p.region === client.region ? 'same region' : 'other region') : '',
        ...warnings,
      ].filter(Boolean);
      return `${i + 1}. ${p.name} (score ${score})${facts.length ? `: ${facts.join(', ')}` : ''}`;
    });

    let verdict = 'I cannot recommend anyone: nobody passes the checks.';
    if (best) {
      // Only strengths the numbers show, compared with the others listed.
      const others = top.slice(1).map((x) => x.person);
      const solved = (p: Person) => (client ? (p.solved?.[client.key] ?? 0) : 0);
      const why = [
        client && solved(best) > 0 && others.every((p) => solved(p) < solved(best)) ? `most ${client.name} tickets solved` : '',
        best.openTickets != null && others.length && others.every((p) => (p.openTickets ?? Infinity) > best.openTickets!) ? 'fewest open tickets' : '',
        client?.region && best.region === client.region ? 'same region as the client' : '',
      ].filter(Boolean);
      verdict = `I recommend ${best.self ? 'you take it' : best.name}: ${why.join(', ') || 'the highest score overall'}.`;
      if (r.similar) verdict += ` It is close, though: ${top[1].person.name} scores almost the same.`;
    }
    const go = best ? `Say "go ahead" to assign ${best.self ? 'yourself' : best.name}, name someone else, or say "leave unassigned".` : 'Name who should take it, or say "leave unassigned".';

    const text = [
      `I looked at the team for this ticket${data.sample ? ' (sample data, not your real team)' : ''}.`,
      [
        `Task: ${client ? `${client.name}${about ? ` (${about})` : ''}` : 'no client'}, ${task.network ? 'network task' : 'not a network task'}, ${task.complexity} complexity.`,
        r.urgent ? ` ${client!.name} is urgent, so past experience counts for more.` : '',
      ].join(''),
      '',
      ...lines,
      '',
      r.removed.length ? `Not suggested: ${r.removed.map((x) => `${x.person.name} (${x.reasons.join(', ')})`).join(', ')}` : '',
      r.unknown.length ? `Unknown: ${r.unknown.join(', ')}` : '',
      verdict,
      go,
    ];
    // Blank lines separate the parts; a part with nothing to say leaves no gap.
    const body = text.filter((line, i) => line || text[i - 1]).join('\n');
    const suggestions = [
      ...(best && !best.self ? [`Go with ${best.name}`] : []),
      'Assign to me',
      'Leave unassigned',
    ];
    return [{ type: 'assistant', text: body, suggestions }];
  }

  /** What the user said back to the suggestion, or undefined when it is about something else. */
  private async onSuggestReply(said: string): Promise<CoreToUi[] | undefined> {
    const s = this.state;
    if (s.kind !== 'suggest') return;
    const data = this.deps.assignment!;
    const { draft, task } = s;
    const text = said.trim().toLowerCase().replace(/[\s.!?]+$/, '');
    if (!text) return;

    const named = text.replace(/^(?:(?:the )?client is |for )/, '');
    const client = data.clients.find((c) => c.name.toLowerCase() === named);
    if (client) return this.showRanking(draft, { ...task, client: client.key });
    if (text === 'no client') return this.showRanking(draft, { ...task, client: undefined });
    if (s.step === 'client') return;

    const complexity = text.match(COMPLEXITY);
    if (complexity) {
      const level = complexity[1] ?? complexity[2];
      return this.showRanking(draft, { ...task, complexity: (level[0].toUpperCase() + level.slice(1)) as Complexity });
    }
    const network = text.match(NETWORK);
    if (network) return this.showRanking(draft, { ...task, network: !network[1] });

    const who = 'Name them, or say "leave unassigned".';
    if (NO.test(text)) return [{ type: 'assistant', text: `Who should take it instead? ${who}` }];
    if (ACCEPT.test(text)) return s.recommended ? this.assignTo(s.recommended) : [{ type: 'assistant', text: `Who should take it? ${who}` }];
    if (UNASSIGNED.test(text)) return this.assignTo('nobody');
    if (/^some(one|body) else$/.test(text)) return this.assignTo('ask');

    const name = text.replace(NAMING, '').replace(/ (please|instead)$/, '');
    if (MYSELF.test(name)) return this.assignTo('me');
    if (/^[1-9]$/.test(name)) return s.ranked[Number(name) - 1] ? this.assignTo(s.ranked[Number(name) - 1]) : undefined;
    // A full name, or a first name only one person has. Anyone on the team can be named, suggested or not.
    const full = data.team.filter((p) => p.name.toLowerCase() === name);
    const found = full.length ? full : data.team.filter((p) => p.name.toLowerCase().split(' ')[0] === name);
    return found.length === 1 ? this.assignTo(found[0]) : undefined;
  }

  /** Put the pick on the draft and carry on to its card; nothing is created without a confirm. */
  private async assignTo(pick: Person | 'me' | 'nobody' | 'ask'): Promise<CoreToUi[]> {
    const s = this.state;
    if (s.kind !== 'suggest') return [];
    const { request, conn, qn, source, shots } = s.draft;
    this.state = { kind: 'asking', request, conn, qn, source, shots };
    this.conversational = true;
    this.suggested = { names: s.ranked.map((p) => p.name), complexity: s.task.complexity };
    if (pick === 'ask') {
      qn.change('assignee');
      this.lastQuestion = await qn.reopen('assignee');
      return [{ type: 'question', question: this.lastQuestion }];
    }
    if (pick === 'nobody') qn.change('assignee');
    else if (pick === 'me' || pick.self) qn.change('assignee', (await conn.connector.lookup('user', 'me'))[0] ?? 'me');
    else qn.change('assignee', pick.jiraAccountId ? { id: pick.jiraAccountId, label: pick.name } : pick.name);
    return this.advance();
  }

  /** Warnings for the card about whoever is assigned, picked from a suggestion or named by the user. */
  private async assigneeNotes(conn: Connection, qn: Questionnaire, request: string): Promise<string[]> {
    const data = this.deps.assignment;
    const chosen = qn.fields.assignee;
    if (!data || !chosen || qn.fields.action) return [];
    const out = this.suggested && data.sample ? ["The ranking used sample data, not your team's real records."] : [];
    let person = data.team.find((p) => p.jiraAccountId === chosen.id) ?? data.team.find((p) => p.name.toLowerCase() === chosen.label.toLowerCase());
    const self = data.team.find((p) => p.self);
    if (!person && self) {
      const me = await conn.connector.lookup('user', 'me').catch(() => []);
      if (me[0]?.id === chosen.id) person = self;
    }
    if (person) {
      const task = this.taskOf(qn, request);
      const why = warningsFor(data, person, { ...task, complexity: this.suggested?.complexity ?? task.complexity });
      if (why.length) out.push(`Check the assignee: ${chosen.label} ${why.map((w) => WARNING[w] ?? w).join(' and ')}${data.sample ? ' (sample data)' : ''}.`);
    }
    return out;
  }

  /** /automate: the workflows Kyro can run, each step on request. */
  private automateMenu(): CoreToUi[] {
    if (!this.deps.launch?.()) {
      return [{ type: 'assistant', text: 'Client launch needs both Jira and Microsoft 365. Run /connect to sign in to whichever is missing.', suggestions: ['/connect'] }];
    }
    const choices = [{ id: 'launch', label: 'Client launch', detail: 'welcome email to closed ticket' }];
    this.state = { kind: 'automate', step: 'workflow', choices };
    return [this.pickQuestion('automate', '__automate', 'Which workflow?', choices)];
  }

  private async onAutomate(s: Extract<State, { kind: 'automate' }>, id: string): Promise<CoreToUi[]> {
    const launch = this.deps.launch?.();
    if (!launch) return this.automateMenu();
    const ask = (step: Extract<State, { kind: 'automate' }>['step'], text: string, choices: Candidate[], extra: Partial<Extract<State, { kind: 'automate' }>> = {}): CoreToUi[] => {
      this.state = { kind: 'automate', step, choices, ...extra };
      return [this.pickQuestion('automate', '__automate', text, choices)];
    };
    switch (s.step) {
      case 'workflow': {
        const open = await launch.connector.launches();
        return ask('launch', 'Which launch?', [
          { id: 'new', label: 'Start a new launch', detail: 'from a welcome email' },
          ...open.map((l) => ({ id: l.key, label: `${l.key} ${l.summary}`, detail: `next: ${STEP_NAME[nextStep(l.labels)]}` })),
        ]);
      }
      case 'launch': {
        if (id !== 'new') {
          const next = nextStep((await launch.connector.ticketLabels(id)) ?? []);
          return ask('step', `${id}: what now?`, [...STEP_CHOICES.filter((c) => c.id === next), ...STEP_CHOICES.filter((c) => c.id !== next)], { key: id });
        }
        const mail = this.m365();
        const found = mail ? (await mail.connector.lookup('email', launch.welcomeSearch)).slice(0, 8) : [];
        if (!found.length) {
          this.state = { kind: 'idle' };
          return [{ type: 'assistant', text: `I found no welcome email matching "${launch.welcomeSearch}". Check that it is in your mailbox, then try again.` }];
        }
        return ask('welcome', 'Which welcome email?', found);
      }
      case 'step':
        return this.launchStep(id as LaunchStep, s.key!);
      case 'welcome': {
        const content = await this.m365()!.connector.read!('email', id);
        const details = parseWelcome(content.text, content.to ?? [], launch.ownDomains);
        if (details.clientEmails.length === 1) return this.draftLaunch(content, details);
        const choices = details.clientEmails.map((e) => ({ id: e, label: e }));
        const why = choices.length ? 'The welcome email went to several addresses.' : "I couldn't find the client's address among the welcome email's recipients.";
        return ask('client', `${why} Which is the client's? Pick one or type it.`, choices, { welcome: { content, details } });
      }
      case 'client':
        return this.draftLaunch(s.welcome!.content, { ...s.welcome!.details, clientEmails: [id] });
    }
  }

  /** Step 1: a ticket drafted from the welcome email, always shown on a card. */
  private async draftLaunch(content: SourceContent, details: LaunchDetails): Promise<CoreToUi[]> {
    const launch = this.deps.launch!()!;
    this.lastSource = content;
    this.conversational = true; // created only when the user confirms
    const hint = (value: string) => ({ value, confidence: 0.95 });
    const fields: Understanding['fields'] = {
      summary: hint(`Launch: ${details.contact ?? content.title}`.slice(0, 120)),
      description: hint(`${clientSection(details)}\n\n## Welcome email\n${content.text.slice(0, 3000)}`),
      labels: hint(LAUNCH_LABEL),
    };
    if (launch.project) fields.project = hint(launch.project);
    return this.toTicketTool(`Client launch: ${content.title}`, { operation: 'create', fields }, content);
  }

  /** Steps 2–5 of a launch: the card for one step of one ticket. */
  private async launchStep(step: LaunchStep, key: string): Promise<CoreToUi[]> {
    const launch = this.deps.launch?.();
    if (!launch) return this.automateMenu();
    let understanding: Understanding;
    try {
      understanding = await launch.connector.prepare(step, key);
    } catch (e) {
      this.state = { kind: 'idle' };
      return [{ type: 'assistant', text: (e as Error).message }];
    }
    this.conversational = true;
    return this.startFlow(`${STEP_NAME[step]} for ${key}`, launch.connection, understanding);
  }

  /** /connect: which tool, with each one's live status. */
  private async connectMenu(): Promise<CoreToUi[]> {
    const hooks = this.deps.connect;
    if (!hooks) return [{ type: 'info', text: 'Connecting tools is not available here.' }];
    const status = await hooks.status();
    const detail = (t: ConnectTool) => status.find((x) => x.tool === t)?.detail ?? 'not connected';
    const choices: Candidate[] = [
      { id: 'm365', label: SERVICE.m365.name, detail: detail('m365') },
      { id: 'jira', label: SERVICE.jira.name, detail: detail('jira') },
      { id: 'other', label: 'Other connectors', detail: 'coming later' },
    ];
    this.state = { kind: 'connect', step: 'tool', choices, connected: status.filter((x) => x.connected).map((x) => x.tool) };
    return [this.pickQuestion('connect', '__connect', 'Connect which tool?', choices)];
  }

  private async onConnectChoice(s: Extract<State, { kind: 'connect' }>, id: string): Promise<CoreToUi[]> {
    if (s.step === 'tool') {
      if (id === 'other') {
        this.state = { kind: 'idle' };
        return [{ type: 'info', text: 'Other connectors are coming in a later version.' }];
      }
      const tool = id as ConnectTool;
      if (s.connected?.includes(tool)) {
        const choices: Candidate[] = [
          { id: 'again', label: 'Sign in again', detail: 'for example with another account' },
          { id: 'signout', label: 'Sign out', detail: 'disconnect and forget the sign-in' },
          { id: 'keep', label: 'Keep it as it is' },
        ];
        this.state = { kind: 'connect', step: 'manage', tool, choices };
        const detail = s.choices.find((c) => c.id === tool)?.detail ?? 'connected';
        return [this.pickQuestion('manage', '__connect', `${SERVICE[tool].name} is ${detail}. What would you like to do?`, choices)];
      }
      return tool === 'm365' ? this.askAccount() : this.beginSignIn('jira', {});
    }
    if (s.step === 'account') return this.beginSignIn('m365', { work: id === 'work' });
    if (s.step === 'manage') {
      const tool = s.tool!;
      if (id === 'keep') {
        this.state = { kind: 'idle' };
        return [{ type: 'info', text: 'Nothing changed.' }];
      }
      await this.deps.connect!.signOut(tool);
      this.projects = undefined;
      if (id === 'again') return tool === 'm365' ? this.askAccount() : this.beginSignIn('jira', {});
      this.state = { kind: 'idle' };
      return [{ type: 'result', ok: true, stamp: 'Signed out', text: `of ${SERVICE[tool].name}` }];
    }
    // step 'retry', after a failed sign-in
    if (id === 'code' || id === 'browser') return this.beginSignIn(s.tool!, { work: s.work, deviceCode: id === 'code' });
    this.state = { kind: 'idle' };
    return [{ type: 'info', text: 'Cancelled. Nothing was changed.' }];
  }

  private askAccount(): CoreToUi[] {
    const choices: Candidate[] = [
      { id: 'work', label: 'Work or school account', detail: 'Outlook, calendar, To Do and Teams' },
      { id: 'personal', label: 'Personal account', detail: 'Outlook.com or Hotmail, no Teams' },
    ];
    this.state = { kind: 'connect', step: 'account', choices };
    return [this.pickQuestion('account', '__connect', 'Which kind of Microsoft account?', choices)];
  }

  private async beginSignIn(tool: ConnectTool, opts: { work?: boolean; deviceCode?: boolean }): Promise<CoreToUi[]> {
    let start: SignInStart;
    try {
      start = await this.deps.connect!.start(tool, opts);
    } catch (e) {
      this.state = { kind: 'idle' };
      return [{ type: 'result', ok: false, text: signInError(e) }];
    }
    this.state = { kind: 'signing-in', tool, work: opts.work, how: start.how === 'code' ? 'code' : 'browser' };
    if (start.how === 'ready') return this.finishSignIn();
    const { name, owner } = SERVICE[tool];
    const text =
      start.how === 'code'
        ? `Enter this code on ${owner}'s sign-in page. This window updates when you're done.`
        : `Your browser is opening ${owner}'s sign-in page. Sign in and approve access there; this window updates when you're done.`;
    // If the browser sign-in doesn't work out (a blocked redirect, no browser), a code is the way in.
    const alt = tool === 'm365' && start.how === 'browser' ? { id: 'code', label: 'Use a code instead' } : undefined;
    return [{ type: 'signin', tool, service: name, how: start.how, text, url: start.url, ...(start.how === 'code' ? { code: start.code } : {}), ...(alt ? { alt } : {}) }];
  }

  private async finishSignIn(): Promise<CoreToUi[]> {
    const s = this.state;
    if (s.kind !== 'signing-in') return [];
    try {
      const who = await this.deps.connect!.finish(s.tool);
      if (this.state !== s) return []; // cancelled meanwhile
      this.state = { kind: 'idle' };
      this.projects = undefined; // a new connection brings new projects
      return [{ type: 'result', ok: true, stamp: 'Connected', text: who }];
    } catch (e) {
      if (this.state !== s) return [];
      const failed: CoreToUi = { type: 'result', ok: false, text: signInError(e) };
      if (/cancel/i.test(String((e as Error)?.message))) {
        this.state = { kind: 'idle' };
        return [failed];
      }
      // Offer another way in: a code works when the browser sign-in can't (Microsoft 365 only).
      const cancel = { id: 'cancel', label: 'Cancel' };
      const browser = this.deps.connect!.canUseBrowser?.(s.tool) ?? true;
      const choices: Candidate[] =
        s.tool !== 'm365'
          ? [{ id: 'browser', label: 'Try again' }, cancel]
          : s.how === 'code'
            ? [{ id: 'code', label: 'Get a new code' }, ...(browser ? [{ id: 'browser', label: 'Use the browser instead' }] : []), cancel]
            : [{ id: 'code', label: 'Sign in with a code instead' }, { id: 'browser', label: 'Try the browser again' }, cancel];
      this.state = { kind: 'connect', step: 'retry', tool: s.tool, work: s.work, choices };
      return [failed, this.pickQuestion('retry', '__connect', 'Try again?', choices)];
    }
  }

  private async fallback(option: 'answer-one' | 'save-draft'): Promise<CoreToUi[]> {
    const s = this.state;
    if (s.kind !== 'confirming') return [];
    if (option === 'save-draft') {
      this.drafts.push({ connection: s.conn.name, fields: { ...s.qn.fields } });
      this.state = { kind: 'idle' };
      return [{ type: 'info', text: `Draft saved (${this.drafts.length} in this session). Nothing was sent.` }];
    }
    const key = s.unresolved[0];
    if (!key) return [];
    const question = await s.qn.reopen(key);
    this.state = { kind: 'asking', request: s.request, conn: s.conn, qn: s.qn, source: s.source, shots: s.shots };
    return [{ type: 'question', question }];
  }
}

function describeIn(m: UiToCore): string {
  switch (m.type) {
    case 'submit':
      return `submit "${clip(m.text, 120)}"${m.images?.length ? ` + ${m.images.length} image(s)` : ''}`;
    case 'answer':
      return m.choiceId !== undefined ? `answer: choice ${m.choiceId}` : `answer: "${clip(m.text, 120)}"`;
    case 'fallback':
      return `fallback: ${m.option}`;
    default:
      return m.type;
  }
}

/** One card for several actions: the rows they share once, then a line per item. */
function batchCard(plans: { conn: Connection; plan: Plan }[]): CoreToUi {
  const cards = plans.map((p) => p.plan.card);
  const n = cards.length;
  const valueOf = (c: ConfirmationCard, field: string) => c.rows.find((r) => r.field === field)?.value;
  const shared = cards[0].rows.filter((r) => cards.every((c) => valueOf(c, r.field) === r.value));
  const isShared = (field: string) => shared.some((r) => r.field === field);
  const sameKind = new Set(cards.map((c) => c.title)).size === 1;
  return {
    type: 'card',
    card: {
      title: sameKind && cards[0].many ? cards[0].many.replace('{n}', String(n)) : `Do these ${n} things?`,
      connectionName: [...new Set(plans.map((p) => p.conn.name))].join(' and '),
      rows: [
        ...shared,
        ...cards.map((c, i) => {
          const own = c.rows.filter((r) => !isShared(r.field));
          return { field: `item${i + 1}`, title: sameKind ? String(i + 1) : c.title.replace(/\?$/, ''), value: own.map((r) => r.value).join(' · '), assumed: own.some((r) => r.assumed), app: c.connectionName };
        }),
      ],
      warnings: [...new Set(cards.flatMap((c) => c.warnings))],
      button: sameKind ? `${cards[0].button} (${n})` : `Do all ${n}`,
      guard: cards.some((c) => c.guard),
      ...(cards.some((c) => c.final) ? { final: true } : {}),
    },
    canConfirm: plans.every((p) => !p.plan.errors.length && !p.conn.readOnly),
    unresolved: [],
    options: [],
    errors: [...new Set(plans.flatMap((p) => p.plan.errors))],
  };
}

function describeOut(m: CoreToUi): string {
  switch (m.type) {
    case 'info':
      return `info: ${clip(m.text)}`;
    case 'assistant':
      return `assistant: ${clip(m.text)}${m.action ? ` [asks for a ${m.action}]` : ''}`;
    case 'question':
      return `question (${m.question.field}): ${clip(m.question.text, 100)} [${m.question.choices.length} choices]`;
    case 'draft':
      return `draft on ${m.connection}: ${m.rows.map((r) => `${r.field}=${clip(r.value, 40)}${r.assumed ? ' (assumed)' : ''}`).join(', ')}`;
    case 'card':
      return `card: ${m.card.title} ${m.canConfirm ? '(ready to confirm)' : '(cannot confirm)'}${m.unresolved.length ? ` missing: ${m.unresolved.join(', ')}` : ''}${m.errors.length ? ` errors: ${m.errors.join('; ')}` : ''}`;
    case 'result':
      return `result ${m.ok ? 'OK' : 'FAILED'}: ${m.stamp ? `${m.stamp} ` : ''}${clip(m.text)}${m.url ? ` ${m.url}` : ''}`;
    case 'signin':
      return `sign-in to ${m.service} by ${m.how}${m.url ? ` at ${m.url}` : ''}`;
    case 'error':
      return `error: ${m.message}`;
  }
}
