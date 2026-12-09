import { fill, LAUNCH_LABEL, type LaunchStep, type LaunchTemplates, readClient, STEP_LABEL } from '../launch.js';
import { log } from '../log.js';
import type { Candidate, ExecResult, JsonSchema, PlanStep, Understanding } from '../types.js';
import type { Connector, SourceFile } from './contract.js';
import { MAX_ATTACH_BYTES, type Ms365Connector } from './ms365.js';
import type { RovoJiraConnector } from './rovo.js';

/**
 * Steps 2–5 of a client launch, each a card through the usual questionnaire → card → confirm path, so every
 * email and change is confirmed and audited. The client's address is read only from the ticket's Client section.
 */
const EMAIL = '^[^\\s@<>]+@[^\\s@<>]+\\.[^\\s@<>]+$';
const STEPS: Candidate[] = [
  { id: 'docs', label: 'Send tracking docs' },
  { id: 'data', label: 'Request test data' },
  { id: 'reply', label: "Log the client's reply" },
  { id: 'close', label: 'Close the ticket' },
];
const NO_ASSIGNEE = 'nobody (the ticket has no assignee)';

type Ticket = Awaited<ReturnType<RovoJiraConnector['issueDetail']>>;

export class LaunchConnector implements Connector {
  manifest: Connector['manifest'] = { type: 'launch', keywords: [], idPatterns: [], confirmAlways: true };
  private tickets = new Map<string, Ticket>();
  private files = new Map<string, SourceFile[]>();
  private sender?: string;

  constructor(
    private jira: RovoJiraConnector,
    private mail: Ms365Connector,
    private templates: LaunchTemplates,
  ) {}

  private async ticket(key: string, fresh = false) {
    if (fresh || !this.tickets.has(key)) this.tickets.set(key, await this.jira.issueDetail(key));
    return this.tickets.get(key)!;
  }
  private async ticketFiles(key: string, fresh = false) {
    if (fresh || !this.files.has(key)) this.files.set(key, await this.jira.ticketFiles(key));
    return this.files.get(key)!;
  }
  /** The files that fit in one email, and the ones that don't. */
  private split(files: SourceFile[]) {
    const fit: SourceFile[] = [];
    const tooBig: SourceFile[] = [];
    let total = 0;
    for (const f of files) {
      if (total + f.size <= MAX_ATTACH_BYTES) {
        fit.push(f);
        total += f.size;
      } else tooBig.push(f);
    }
    return { fit, tooBig };
  }
  private async signature() {
    if (this.sender === undefined) this.sender = (await this.jira.lookup('user', 'me').catch(() => []))[0]?.label ?? '';
    return this.sender;
  }

  /** Open launch tickets, newest first. */
  launches() {
    return this.jira.launches();
  }
  async ticketLabels(key: string) {
    return (await this.ticket(key, true)).labels;
  }

  /** Read the ticket and return what the step's card starts with. */
  async prepare(step: LaunchStep, key: string): Promise<Understanding> {
    const t = await this.ticket(key, true);
    const client = readClient(t.description);
    const fields: Understanding['fields'] = {};
    const put = (k: string, v?: string) => v && (fields[k] = { value: v, confidence: 0.95 });
    put('action', step);
    put('ticket', t.key);
    if (step === 'docs' || step === 'data') {
      put('to', client.email);
      const vars = { client: client.contact ?? 'there', ticket: t.key, sender: await this.signature(), codes: '' };
      if (step === 'docs') {
        const comments = await this.jira.comments(t.key);
        if (!comments.length) throw new Error(`${t.key} has no comments yet, so there are no tracking docs to send. Add them as a comment on the ticket first.`);
        vars.codes = comments[comments.length - 1].text.trim();
        const files = await this.ticketFiles(t.key, true);
        put('files', files.map((f) => f.name).join(', ') || 'none');
      }
      put('subject', fill(this.templates[step].subject, vars));
      put('body', fill(this.templates[step].body, vars));
    }
    if (step === 'reply') put('notify', t.assignee ? t.assignee.name : NO_ASSIGNEE);
    return { operation: 'create', fields };
  }

  async testConnection() {
    return { ok: true as const, actingAs: 'Jira and Microsoft 365' };
  }

  async getSchema(ctx: Record<string, string>): Promise<JsonSchema> {
    const props: Record<string, JsonSchema> = {
      action: { type: 'string', title: 'Step', 'x-lookup': 'step' },
      ticket: { type: 'string', title: 'Ticket', 'x-lookup': 'ticket' },
    };
    const required = ['action', 'ticket'];
    const schema: JsonSchema = { type: 'object', properties: props, required };
    const add = (k: string, p: JsonSchema, req = true) => {
      props[k] = { type: 'string', ...p };
      if (req) required.push(k);
    };
    const warnings: string[] = [];
    const to = { title: 'To', pattern: EMAIL, 'x-question': "What is the client's email address? Add it to the ticket's Client section too, so later steps find it." };
    switch (ctx.action as LaunchStep | undefined) {
      case 'docs': {
        add('to', to);
        add('subject', { title: 'Subject' });
        add('body', { title: 'Message' });
        add('files', { title: 'Files' }, false);
        if (ctx.ticket) {
          const { tooBig } = this.split(await this.ticketFiles(ctx.ticket));
          if (tooBig.length) warnings.push(`Too large to email, so the message links the ticket instead: ${tooBig.map((f) => f.name).join(', ')}`);
        }
        Object.assign(schema, { title: 'Send the tracking docs?', 'x-button': 'Send to client' });
        warnings.push("Goes to the client straight away and can't be unsent.");
        break;
      }
      case 'data':
        add('to', to);
        add('subject', { title: 'Subject' });
        add('body', { title: 'Message' });
        Object.assign(schema, { title: 'Ask the client for test data?', 'x-button': 'Send to client' });
        warnings.push("Goes to the client straight away and can't be unsent.");
        break;
      case 'reply':
        add('email', { title: 'Client email', 'x-lookup': 'email', 'x-question': "Which of the client's emails is the reply?" });
        add('notify', { title: 'Notify' }, false);
        if (ctx.notify === NO_ASSIGNEE) warnings.push('The ticket has no assignee, so the comment notifies nobody.');
        Object.assign(schema, { title: "Log the client's reply?", 'x-button': 'Add to ticket' });
        break;
      case 'close':
        Object.assign(schema, { title: 'Close this launch?', 'x-button': 'Close ticket' });
        break;
    }
    if (warnings.length) schema['x-warnings'] = warnings;
    return schema;
  }

  async lookup(kind: string, text: string, ctx: Record<string, string> = {}): Promise<Candidate[]> {
    if (kind === 'step') return STEPS;
    if (kind === 'ticket') {
      const key = (text || ctx.ticket || '').trim().toUpperCase();
      if (!key) return [];
      const t = await this.ticket(key).catch(() => undefined);
      return t ? [{ id: t.key, label: `${t.key} ${t.summary}` }] : [];
    }
    if (kind === 'email') {
      // Only the client's own emails, found by their address on the ticket.
      const client = ctx.ticket ? readClient((await this.ticket(ctx.ticket)).description).email : undefined;
      if (!client) return [];
      const found = await this.mail.lookup('email', text || client);
      return found.filter((m) => !text || m.label.toLowerCase().includes(text.toLowerCase()));
    }
    return [];
  }

  async execute(step: PlanStep): Promise<ExecResult> {
    const p = step.params;
    try {
      const t = await this.ticket(p.ticket, true);
      const date = new Date().toISOString().slice(0, 10);
      // The address on the card must still be the ticket's, unless the ticket has none and the user typed one.
      const onTicket = readClient(t.description).email;
      if ((p.action === 'docs' || p.action === 'data') && onTicket && p.to.toLowerCase() !== onTicket) {
        return { ok: false, error: `The ticket's client address is ${onTicket}; the card said ${p.to}. Nothing was sent.`, retryable: false };
      }
      const after = async (label: string, note: string) => {
        // The email has gone, whatever happens here, so a failure is reported, not an error.
        try {
          await this.jira.comment(t.key, note);
          await this.jira.addLabel(t.key, label);
          return '';
        } catch (e) {
          log('launch', `${t.key}: recorded only in part: ${(e as Error).message}`);
          return `, but the ticket could not be updated: ${(e as Error).message}`;
        }
      };
      switch (p.action as LaunchStep) {
        case 'docs': {
          const { fit, tooBig } = this.split(await this.ticketFiles(t.key, true));
          const files = [];
          let total = 0;
          for (const f of fit) {
            const bytes = await this.jira.downloadFile(t.key, f.id);
            // Jira's stated size can be wrong; what was actually downloaded decides.
            if (total + bytes.length > MAX_ATTACH_BYTES) {
              tooBig.push(f);
              continue;
            }
            total += bytes.length;
            files.push({ name: f.name, contentType: f.contentType, bytes });
          }
          const body = tooBig.length ? `${p.body}\n\nSome files are too large to email. They are on the ticket: ${t.url}` : p.body;
          await this.mail.sendMail({ to: p.to, subject: p.subject, body, files });
          const sent = files.map((f) => f.name).join(', ') || 'no files';
          const rest = await after(STEP_LABEL.docs, `Tracking docs sent to ${p.to} on ${date} (${sent}).`);
          return { ok: true, id: t.key, url: t.url, stamp: `Tracking docs sent${rest}` };
        }
        case 'data': {
          await this.mail.sendMail({ to: p.to, subject: p.subject, body: p.body, files: [] });
          const rest = await after(STEP_LABEL.data, `Test data requested from ${p.to} on ${date}.`);
          return { ok: true, id: t.key, url: t.url, stamp: `Test data requested${rest}` };
        }
        case 'reply': {
          const reply = await this.mail.read('email', p.email);
          await this.jira.comment(t.key, `The client replied (${reply.title}):\n\n${reply.text}`, t.assignee?.id);
          // The comment is on the ticket now: anything failing after this is reported, never turned into an error,
          // so nobody logs the reply twice.
          const missed: string[] = [];
          for (const f of reply.files ?? []) {
            try {
              await this.jira.attach(t.key, f, await this.mail.download(reply, f));
            } catch (e) {
              log('launch', `${t.key}: could not attach ${f.name}: ${(e as Error).message}`);
              missed.push(f.name);
            }
          }
          const rest = await this.jira.addLabel(t.key, STEP_LABEL.reply).then(
            () => '',
            (e) => `, but the ticket's label could not be set: ${(e as Error).message}`,
          );
          const stamp = t.assignee ? `Reply logged, ${t.assignee.name} notified` : 'Reply logged';
          return { ok: true, id: t.key, url: t.url, stamp: `${stamp}${missed.length ? `; not attached: ${missed.join(', ')}` : ''}${rest}` };
        }
        case 'close':
          await this.jira.closeIssue(t.key);
          return { ok: true, id: t.key, url: t.url, stamp: 'Closed' };
        default:
          return { ok: false, error: `Unknown launch step: ${p.action}`, retryable: false };
      }
    } catch (e) {
      // Never retried: an email may have gone out.
      return { ok: false, error: (e as Error).message, retryable: false };
    }
  }
}

export { LAUNCH_LABEL };
