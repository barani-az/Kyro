import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Candidate, ExecResult, JsonSchema, PlanStep } from '../types.js';
import { mcpFailure, timed } from '../log.js';
import type { Connector, IssueSummary, SourceFile } from './contract.js';

/**
 * Connector for Atlassian's official Rovo MCP server. Unlike a generic MCP connection it knows
 * the server's lookup tools, so questions get real choices. Response shapes here come from
 * data/rovo-samples.json captured from a real site (read-only calls). Confirmed by a real
 * create: createJiraIssue returns { "data": { "id": "10013", "key": "KAN-4" } }.
 */

/** `?tools=all` exposes the full flat tool list; without it Atlassian serves a different, grouped set. */
export const ROVO_URL = 'https://mcp.atlassian.com/v2/mcp?tools=all';

const SKIPPED = new Set(['project', 'issuetype', 'reporter', 'attachment', 'issuelinks', 'issuerestriction']);
/** Optional fields we know how to ask about; any other optional field is left alone. */
const SUPPORTED_OPTIONAL = new Set(['summary', 'description', 'priority', 'assignee', 'labels', 'components', 'duedate']);
/** Field types the app can fill from what the user said. Others (team, rank, development) are left alone. */
const FILLABLE = new Set(['string', 'date', 'datetime', 'number', 'priority', 'user', 'option', 'version', 'issuelink']);
const FILLABLE_ITEMS = new Set(['string', 'option', 'version', 'component']);
const fillable = (f: RovoField) => (f.schema?.type === 'array' ? FILLABLE_ITEMS.has(f.schema.items ?? '') : FILLABLE.has(f.schema?.type ?? ''));

/** A typed value in the shape Jira's REST API wants for the field. */
function jiraValue(f: RovoField | undefined, v: string): unknown {
  const list = () => v.split(',').map((s) => s.trim()).filter(Boolean);
  switch (f?.schema?.type) {
    case 'number': return Number(v);
    case 'option': return { value: v };
    case 'user': return { accountId: v };
    case 'version': return { name: v };
    case 'priority': return { name: v };
    case 'issuelink': return { key: v };
    case 'array':
      if (f.schema.items === 'option') return list().map((value) => ({ value }));
      if (f.schema.items === 'version' || f.schema.items === 'component') return list().map((name) => ({ name }));
      return list();
    default: return v;
  }
}

const ORDER = ['summary', 'parent', 'priority', 'components', 'description', 'assignee', 'labels'];

interface RovoField {
  fieldId: string;
  name: string;
  required: boolean;
  schema?: { type?: string; items?: string };
  allowedValues?: { id?: string; name?: string; value?: string }[];
}

/** Convert Rovo's field list for one issue type into the JSON Schema the questionnaire uses. */
export function fieldsToSchema(fields: RovoField[]): { properties: Record<string, JsonSchema>; required: string[] } {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const f of fields) {
    if (SKIPPED.has(f.fieldId)) continue;
    if (!f.required && !SUPPORTED_OPTIONAL.has(f.fieldId) && !fillable(f)) continue;
    const prop: JsonSchema = { type: 'string', title: f.name };
    if (f.fieldId === 'assignee' || f.schema?.type === 'user') prop['x-lookup'] = 'user';
    else if (f.fieldId === 'components' || f.schema?.items === 'component') prop['x-lookup'] = 'component';
    else if (f.allowedValues?.length) {
      prop.enum = f.allowedValues.map((v) => v.name ?? v.value).filter((v): v is string => Boolean(v));
    }
    if (f.schema?.type === 'date') Object.assign(prop, { pattern: '^\\d{4}-\\d{2}-\\d{2}$', 'x-question': `What ${f.name.toLowerCase()}? Type it as YYYY-MM-DD.` });
    if (f.schema?.type === 'number') Object.assign(prop, { pattern: '^-?\\d+(\\.\\d+)?$', 'x-question': `What ${f.name.toLowerCase()}? Type a number.` });
    // Checked against real issues, so words like "dashboard not accessible" are never sent to Jira as a key.
    if (f.fieldId === 'parent') Object.assign(prop, { title: 'Parent issue', 'x-lookup': 'parent', 'x-question': 'Which issue does it go under? Type its key or words from its title.' });
    properties[f.fieldId] = prop;
    if (f.required) required.push(f.fieldId);
  }
  const rank = (k: string) => (ORDER.includes(k) ? ORDER.indexOf(k) : ORDER.length);
  required.sort((a, b) => rank(a) - rank(b));
  return { properties, required };
}

/** Changes to an existing issue, besides creating one. */
const UPDATES = [
  { id: 'status', label: 'Change the status' },
  { id: 'comment', label: 'Add a comment' },
  { id: 'edit', label: 'Change fields' },
];
const ACTION: JsonSchema = { type: 'string', title: 'Action', 'x-lookup': 'action' };
const ISSUE: JsonSchema = { type: 'string', title: 'Issue', 'x-lookup': 'issue', 'x-question': 'Which issue? Type its key, for example KAN-12.' };
/** A comment, posted right after a new issue is created; `mention` starts it with an @mention so Jira notifies that person. */
const COMMENT: JsonSchema = { type: 'string', title: 'Comment' };
const MENTION: JsonSchema = { type: 'string', title: 'Notify', 'x-lookup': 'user', 'x-question': 'Who should be notified? Type their name.' };
const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const ISSUE_KEY = /^[A-Z][A-Z0-9]+-\d+$/i;
/** "assign it to me": the signed-in user, not a search for someone called "me". */
const ME = /^(me|myself|i|to me|my ?self)$/i;

export class RovoJiraConnector implements Connector {
  manifest: Connector['manifest'] = { type: 'rovo', keywords: ['rovo', 'atlassian'], idPatterns: [] };
  private site?: { cloudId: string; url: string };
  private typeIds = new Map<string, string>(); // "PROJ/TypeName" -> issue type id
  private meta = new Map<string, RovoField[]>(); // "PROJ/TypeName" -> fields
  private names = new Map<string, string>(); // accountId -> display name, for the text of an @mention
  private issueTypes = new Map<string, string>(); // "KAN-12" -> "KAN/Task", for the fields an edit may change
  private subtaskTypes = new Set<string>(); // "KAN/Subtask": types that go under a normal issue, not an epic

  constructor(private client: Client, private opts: { cloudId?: string; fetch?: typeof fetch } = {}) {}

  private async call(name: string, args: Record<string, unknown> = {}): Promise<any> {
    const res = await timed('rovo', name, () => this.client.callTool({ name, arguments: args }), { args, failed: mcpFailure });
    const text = ((res.content as { type: string; text?: string }[]) ?? [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('\n');
    if (res.isError) throw new Error(text || `${name} failed`);
    let parsed: any = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* plain text */
    }
    // A refusal can also come back as a normal reply, e.g. {"error":"CREATE_FAILED","status":400,"problems":[…]}.
    if (parsed && typeof parsed === 'object' && typeof parsed.error === 'string' && !('data' in parsed)) throw new Error(jiraError(parsed));
    return parsed && typeof parsed === 'object' && 'data' in parsed ? parsed.data : parsed;
  }

  private async ensureSite() {
    if (this.site) return this.site;
    const res = await this.call('getAccessibleAtlassianResources');
    const jiraSites = ((res?.resources ?? []) as any[]).filter((r) => r.products?.some((p: any) => p.id === 'jira'));
    const chosen = this.opts.cloudId ? jiraSites.find((r) => r.cloudId === this.opts.cloudId) : jiraSites[0];
    if (!chosen) throw new Error('No Jira site is available for this sign-in.');
    this.site = { cloudId: chosen.cloudId, url: String(chosen.url).replace(/\/$/, '') };
    this.manifest.live = this.site.url;
    return this.site;
  }

  async testConnection() {
    try {
      const site = await this.ensureSite();
      const me = await this.call('getJiraCurrentUser', { cloudId: site.cloudId });
      return { ok: true as const, actingAs: `${me?.displayName ?? me?.name ?? 'you'} @ ${site.url.replace('https://', '')}` };
    } catch (e) {
      const msg = (e as Error).message;
      return { ok: false as const, error: msg, needsReauth: /401|unauthori[sz]ed|invalid_token/i.test(msg) };
    }
  }

  private async types(project: string) {
    const site = await this.ensureSite();
    const res = await this.call('listJiraProjectIssueTypesMetadata', { cloudId: site.cloudId, projectIdOrKey: project });
    const list = ((res?.issueTypes ?? []) as { id: string; name: string; subtask?: boolean }[]);
    for (const t of list) {
      this.typeIds.set(`${project}/${t.name}`, String(t.id));
      if (t.subtask) this.subtaskTypes.add(`${project}/${t.name}`);
    }
    return list;
  }

  actions() {
    return UPDATES.map((u) => u.id);
  }

  async getSchema(ctx: Record<string, string>): Promise<JsonSchema> {
    if (ctx.action === 'status' || ctx.action === 'comment') return this.updateSchema(ctx.action);
    if (ctx.action === 'edit') return this.editSchema(ctx.issue);
    const base = {
      type: 'object',
      properties: {
        // Optional and first: only a change to an existing issue sets it; a new issue never asks for it.
        action: ACTION,
        project: { type: 'string', title: 'Project', 'x-lookup': 'project' },
        issuetype: { type: 'string', title: 'Issue type', 'x-lookup': 'issuetype' },
      } as Record<string, JsonSchema>,
      required: ['project', 'issuetype'] as string[],
    };
    if (!ctx.project || !ctx.issuetype) return base;

    const cacheKey = `${ctx.project}/${ctx.issuetype}`;
    if (!this.meta.has(cacheKey)) {
      if (!this.typeIds.has(cacheKey)) await this.types(ctx.project);
      const issueTypeId = this.typeIds.get(cacheKey);
      if (!issueTypeId) return base;
      const site = await this.ensureSite();
      const res = await this.call('getJiraIssueTypeMetaWithFields', {
        cloudId: site.cloudId,
        projectIdOrKey: ctx.project,
        issueTypeId,
        requiredFieldsOnly: false,
        maxResults: 200,
      });
      this.meta.set(cacheKey, (res?.fields ?? []) as RovoField[]);
    }
    const { properties, required } = fieldsToSchema(this.meta.get(cacheKey)!);
    return {
      ...base,
      properties: { ...base.properties, ...properties, comment: COMMENT, mention: MENTION },
      required: [...base.required, ...required],
    };
  }

  /** Change an issue's status (optionally with a comment), or comment on it. */
  private async updateSchema(action: 'status' | 'comment'): Promise<JsonSchema> {
    const site = await this.ensureSite();
    const properties: Record<string, JsonSchema> = {
      action: ACTION,
      issue: ISSUE,
    };
    if (action === 'status') properties.status = { type: 'string', title: 'Move to', 'x-lookup': 'transition', 'x-question': 'Which status should it move to?' };
    properties.comment = COMMENT;
    properties.mention = MENTION;
    return {
      type: 'object',
      properties,
      required: ['action', 'issue', action === 'status' ? 'status' : 'comment'],
      title: action === 'status' ? 'Change this issue?' : 'Add this comment?',
      'x-button': action === 'status' ? 'Change status' : 'Add comment',
      'x-many': action === 'status' ? 'Change these {n} issues?' : 'Add these {n} comments?',
      'x-live': `This changes a real issue on ${site.url}.`,
    };
  }

  /** Change an issue's fields: any its type has (due date, priority, assignee, labels…), each matched by name. */
  private async editSchema(issue?: string): Promise<JsonSchema> {
    const site = await this.ensureSite();
    const properties: Record<string, JsonSchema> = { action: ACTION, issue: ISSUE };
    // The description is left out: an edit replaces it whole, and what is there would be lost.
    if (issue) for (const [k, p] of Object.entries(fieldsToSchema(await this.issueFields(issue)).properties)) if (k !== 'description') properties[k] = p;
    return {
      type: 'object',
      properties,
      required: ['action', 'issue'],
      title: 'Change this issue?',
      'x-button': 'Save changes',
      'x-many': 'Change these {n} issues?',
      'x-live': `This changes a real issue on ${site.url}.`,
    };
  }

  /** The fields an existing issue's type has, from its project and type. */
  private async issueFields(issue: string): Promise<RovoField[]> {
    let key = this.issueTypes.get(issue);
    if (!key) {
      const site = await this.ensureSite();
      // By search: the real getJiraIssue leaves out project and issue type, even when they are asked for.
      if (!ISSUE_KEY.test(issue)) return [];
      const res = await this.call('searchJiraIssuesUsingJql', { cloudId: site.cloudId, jql: `key = ${issue.toUpperCase()}`, maxResults: 1, fields: ['project', 'issuetype'] });
      const found = (res?.issues ?? res?.values ?? [])[0];
      const project = found?.fields?.project?.key;
      const type = found?.fields?.issuetype?.name;
      if (!project || !type) return [];
      await this.getSchema({ project, issuetype: type }); // loads that type's fields
      key = `${project}/${type}`;
      this.issueTypes.set(issue, key);
    }
    return this.meta.get(key) ?? [];
  }

  /** Issues found with a JQL search: key, summary, status and link. */
  private async issues(jql: string, maxResults: number): Promise<IssueSummary[]> {
    const site = await this.ensureSite();
    const res = await this.call('searchJiraIssuesUsingJql', { cloudId: site.cloudId, jql, maxResults, fields: ['summary', 'status'] });
    return ((res?.issues ?? res?.values ?? []) as any[])
      .filter((i) => typeof i?.key === 'string')
      .map((i) => ({ key: i.key, summary: String(i.fields?.summary ?? ''), status: String(i.fields?.status?.name ?? ''), url: `${site.url}/browse/${i.key}` }));
  }

  /** Open issues the user reported or is assigned, newest first. Jira refuses a search with no condition. */
  openIssues(): Promise<IssueSummary[]> {
    return this.issues('(reporter = currentUser() OR assignee = currentUser()) AND statusCategory != Done ORDER BY created DESC', 15);
  }

  async lookup(kind: string, text: string, ctx: Record<string, string> = {}): Promise<Candidate[]> {
    const q = text.trim();
    const has = (s: string) => !q || s.toLowerCase().includes(q.toLowerCase());
    const site = await this.ensureSite();
    switch (kind) {
      case 'action':
        return UPDATES;
      case 'issue': {
        // A key is looked up exactly; words search the user's own issues. A key that doesn't exist finds nothing.
        const jql = ISSUE_KEY.test(q)
          ? `key = ${q.toUpperCase()}`
          : `${q ? `text ~ "${q.replace(/["\\]/g, ' ')}" AND ` : ''}(reporter = currentUser() OR assignee = currentUser()) ORDER BY updated DESC`;
        const found = await this.issues(jql, 8).catch(() => []);
        return found.map((i) => ({ id: i.key, label: `${i.key} ${i.summary}`, detail: i.status }));
      }
      case 'parent': {
        // A subtask goes under a normal issue; any other issue goes under an epic. An edit knows the type from its issue.
        const type = ctx.project ? `${ctx.project}/${ctx.issuetype}` : ctx.issue ? this.issueTypes.get(ctx.issue) : undefined;
        if (!type) return [];
        const level = this.subtaskTypes.has(type) ? 'issuetype in standardIssueTypes() AND issuetype != Epic' : 'issuetype = Epic';
        const jql = ISSUE_KEY.test(q)
          ? `key = ${q.toUpperCase()} AND ${level}`
          : `project = "${type.split('/')[0]}" AND ${level}${q ? ` AND text ~ "${q.replace(/["\\]/g, ' ')}"` : ''} ORDER BY updated DESC`;
        const found = await this.issues(jql, 8).catch(() => []);
        return found.map((i) => ({ id: i.key, label: `${i.key} ${i.summary}`, detail: i.status }));
      }
      case 'transition': {
        if (!ctx.issue) return [];
        const res = await this.call('listJiraIssueTransitions', { cloudId: site.cloudId, issueIdOrKey: ctx.issue });
        // Offered by where they lead ("Done"); Jira's transition names are often the same.
        return ((res?.transitions ?? []) as any[])
          .map((t) => ({ id: String(t.id), label: String(t.to?.name ?? t.name), detail: t.name && t.to?.name && t.name !== t.to.name ? String(t.name) : undefined }))
          .filter((t) => has(t.label) || has(t.detail ?? ''));
      }
      case 'project': {
        const res = await this.call('listJiraProjects', { cloudId: site.cloudId, ...(q ? { query: q } : {}) });
        return ((res?.values ?? []) as { key: string; name: string }[]).map((p) => ({ id: p.key, label: p.name, detail: p.key }));
      }
      case 'issuetype': {
        if (!ctx.project) return [];
        return (await this.types(ctx.project)).filter((t) => has(t.name)).map((t) => ({ id: t.name, label: t.name }));
      }
      case 'component': {
        if (!ctx.project) return [];
        const res = await this.call('listJiraProjectComponents', {
          cloudId: site.cloudId,
          projectIdOrKey: ctx.project,
          ...(q ? { query: q } : {}),
        });
        return ((res?.values ?? []) as { name: string }[]).map((c) => ({ id: c.name, label: c.name }));
      }
      case 'user': {
        if (ME.test(q)) {
          const me = await this.call('getJiraCurrentUser', { cloudId: site.cloudId });
          if (me?.accountId) this.names.set(me.accountId, String(me.displayName ?? 'You'));
          return me?.accountId ? [{ id: me.accountId, label: String(me.displayName ?? 'You'), detail: 'you' }] : [];
        }
        // The lookup tool needs a query, so there are no choices until the user types a name.
        if (!q) return [];
        const res = await this.call('lookupJiraAccountId', { cloudId: site.cloudId, query: q, maxResults: 10 });
        const users = (Array.isArray(res) ? res : (res?.users ?? [])) as any[];
        const found = users
          .filter((u) => u.active !== false)
          .map((u) => ({ id: u.accountId, label: u.displayName, detail: u.emailAddress || undefined }));
        for (const u of found) this.names.set(u.id, u.label);
        return found;
      }
      default:
        return [];
    }
  }

  async execute(step: PlanStep): Promise<ExecResult> {
    const p = step.params;
    if (p.action === 'status' || p.action === 'comment') return this.update(p);
    if (p.action === 'edit') return this.edit(p);
    const args: Record<string, unknown> = {
      projectKey: p.project,
      summary: p.summary,
      issueType: p.issuetype,
    };
    const extra: Record<string, unknown> = {};
    const meta = this.meta.get(`${p.project}/${p.issuetype}`) ?? [];
    for (const [k, v] of Object.entries(p)) {
      if (k === 'project' || k === 'issuetype' || k === 'summary' || k === 'comment' || k === 'mention') continue;
      if (['description', 'priority', 'assignee', 'parent'].includes(k)) args[k] = v;
      else if (k === 'labels') args.labels = v.split(',').map((s) => s.trim()).filter(Boolean);
      else if (k === 'components') extra.components = [{ name: v }];
      else extra[k] = jiraValue(meta.find((f) => f.fieldId === k), v);
    }
    if (Object.keys(extra).length) args.additional_fields = extra;

    try {
      const site = await this.ensureSite();
      const res = await this.call('createJiraIssue', { cloudId: site.cloudId, ...args });
      const key = findIssueKey(res);
      if (!key) {
        // Do not mark retryable: the issue may exist, and a retry could create a duplicate.
        return { ok: false, error: `Jira may have created the issue, but its key could not be read: ${JSON.stringify(res).slice(0, 300)}`, retryable: false };
      }
      if (!p.comment && !p.mention) return { ok: true, id: key, url: `${site.url}/browse/${key}` };
      // The issue exists now whatever happens to the comment, so a failed comment is reported, not an error.
      let stamp = p.mention ? `Created, ${this.names.get(p.mention) ?? 'they'} notified in a comment` : 'Created, comment added';
      try {
        await this.postComment(site.cloudId, key, p.comment, p.mention);
      } catch (e) {
        stamp = `Created, but the comment failed: ${(e as Error).message}`;
      }
      return { ok: true, id: key, url: `${site.url}/browse/${key}`, stamp };
    } catch (e) {
      return { ok: false, error: (e as Error).message, retryable: false };
    }
  }

  /** Move an issue to a new status and/or comment on it. Never retried: a repeated comment would post twice. */
  private async update(p: Record<string, string>): Promise<ExecResult> {
    const site = await this.ensureSite();
    let moved = false;
    try {
      if (p.action === 'status') {
        // By id: the tool also takes a transition's name, but that often differs from the status it leads to.
        await this.call('transitionJiraIssue', { cloudId: site.cloudId, issueIdOrKey: p.issue, transitionId: p.status });
        moved = true;
      }
      const commented = Boolean(p.comment || p.mention);
      if (commented) await this.postComment(site.cloudId, p.issue, p.comment, p.mention);
      const stamp = moved ? (commented ? 'Status changed, comment added' : 'Status changed') : 'Comment added';
      return { ok: true, id: p.issue, url: `${site.url}/browse/${p.issue}`, stamp };
    } catch (e) {
      const why = (e as Error).message;
      return { ok: false, error: moved ? `${p.issue} moved, but the comment failed: ${why}` : why, retryable: false };
    }
  }

  /** Set the changed fields of an issue, each in the shape Jira wants for it. */
  private async edit(p: Record<string, string>): Promise<ExecResult> {
    const site = await this.ensureSite();
    const meta = await this.issueFields(p.issue);
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(p)) if (k !== 'action' && k !== 'issue') fields[k] = jiraValue(meta.find((f) => f.fieldId === k), v);
    if (!Object.keys(fields).length) return { ok: false, error: 'Nothing to change: no field was given.', retryable: false };
    try {
      await this.call('editJiraIssue', { cloudId: site.cloudId, issueIdOrKey: p.issue, fields });
      return { ok: true, id: p.issue, url: `${site.url}/browse/${p.issue}`, stamp: 'Updated' };
    } catch (e) {
      return { ok: false, error: (e as Error).message, retryable: false };
    }
  }

  // ---- client launches (src/core/launch.ts) ----

  /** Open launch tickets: labelled kyro-launch and not done. */
  async launches(): Promise<{ key: string; summary: string; labels: string[] }[]> {
    const site = await this.ensureSite();
    const res = await this.call('searchJiraIssuesUsingJql', { cloudId: site.cloudId, jql: 'labels = kyro-launch AND statusCategory != Done ORDER BY created DESC', maxResults: 30, fields: ['summary', 'labels'] });
    return ((res?.issues ?? []) as any[]).map((i) => ({ key: String(i.key), summary: String(i.fields?.summary ?? ''), labels: (i.fields?.labels ?? []) as string[] }));
  }

  /** One ticket's summary, description, labels and assignee, by search (getJiraIssue leaves some of them out). */
  async issueDetail(key: string): Promise<{ key: string; summary: string; description: string; labels: string[]; assignee?: { id: string; name: string }; url: string }> {
    if (!ISSUE_KEY.test(key)) throw new Error(`${key} is not an issue key.`);
    const site = await this.ensureSite();
    const res = await this.call('searchJiraIssuesUsingJql', { cloudId: site.cloudId, jql: `key = ${key.toUpperCase()}`, maxResults: 1, fields: ['summary', 'description', 'labels', 'assignee'] });
    const i = (res?.issues ?? [])[0];
    if (!i) throw new Error(`${key} was not found.`);
    const f = i.fields ?? {};
    const assignee = f.assignee?.accountId ? { id: String(f.assignee.accountId), name: String(f.assignee.displayName ?? 'the assignee') } : undefined;
    if (assignee) this.names.set(assignee.id, assignee.name);
    const description = typeof f.description === 'string' ? f.description : JSON.stringify(f.description ?? '');
    return { key: i.key, summary: String(f.summary ?? ''), description, labels: (f.labels ?? []) as string[], assignee, url: `${site.url}/browse/${i.key}` };
  }

  /** A ticket's comments as text, oldest first. */
  async comments(key: string): Promise<{ text: string }[]> {
    const site = await this.ensureSite();
    const res = await this.call('listJiraIssueComments', { cloudId: site.cloudId, issueIdOrKey: key, orderBy: 'created', maxResults: 100 });
    return ((res?.comments ?? res?.values ?? []) as any[]).map((c) => ({ text: typeof c.body === 'string' ? c.body : JSON.stringify(c.body ?? '') }));
  }

  /** Every file attached to a ticket. */
  async ticketFiles(key: string): Promise<SourceFile[]> {
    const site = await this.ensureSite();
    const res = await this.call('getJiraIssue', { cloudId: site.cloudId, issueIdOrKey: key, fields: ['attachment'], fieldsByKeys: true });
    return ((res?.fields?.attachment ?? []) as any[]).map((a) => ({ id: String(a.id), name: String(a.filename ?? 'file'), contentType: String(a.mimeType ?? 'application/octet-stream'), size: Number(a.size ?? 0) }));
  }

  /**
   * A file's bytes. The tool returns a command holding a short-lived address; the address is read out of it, as
   * for uploads, and fetched only from Atlassian.
   */
  async downloadFile(key: string, id: string): Promise<Buffer> {
    const site = await this.ensureSite();
    const res = await this.call('downloadJiraIssueAttachment', { cloudId: site.cloudId, attachmentId: id });
    const command = String(res?.downloadCommand ?? res?.command ?? '');
    const url = command.match(/curl\s+(?:-[-\w]+\s+)*'([^']+)'/)?.[1] ?? res?.url;
    const allowed = (u: string) => {
      try {
        const h = new URL(u);
        return h.protocol === 'https:' && (/\.atlassian\.(com|net)$/.test(h.hostname) || h.origin === new URL(site.url).origin);
      } catch {
        return false;
      }
    };
    if (!url || !allowed(url)) throw new Error(`Jira did not give a download address for a file on ${key}.`);
    const headers: Record<string, string> = {};
    for (const [, k, v] of command.matchAll(/--header '([^:']+):\s*([^']*)'/g)) headers[k] = v;
    const got = await timed('rovo', 'download file', () => (this.opts.fetch ?? fetch)(url, { headers }), { args: { id } });
    if (!got.ok) throw new Error(`download failed (${got.status})`);
    return Buffer.from(await got.arrayBuffer());
  }

  /** Add a label, keeping the ones there (Jira replaces the whole list). */
  async addLabel(key: string, label: string) {
    const { labels } = await this.issueDetail(key);
    if (labels.includes(label)) return;
    const site = await this.ensureSite();
    await this.call('editJiraIssue', { cloudId: site.cloudId, issueIdOrKey: key, fields: { labels: [...labels, label] } });
  }

  async comment(key: string, text: string, mentionAccountId?: string) {
    const site = await this.ensureSite();
    await this.postComment(site.cloudId, key, text, mentionAccountId);
  }

  /** Move a ticket to Done by whichever transition leads there. Returns the status it reached. */
  async closeIssue(key: string): Promise<string> {
    const site = await this.ensureSite();
    const res = await this.call('listJiraIssueTransitions', { cloudId: site.cloudId, issueIdOrKey: key });
    const t = ((res?.transitions ?? []) as any[]).find((x) => x.to?.statusCategory?.key === 'done' || /^(done|closed|resolved)$/i.test(String(x.to?.name ?? '')));
    if (!t) throw new Error(`${key} has no way to Done from where it is.`);
    await this.call('transitionJiraIssue', { cloudId: site.cloudId, issueIdOrKey: key, transitionId: String(t.id) });
    return String(t.to?.name ?? 'Done');
  }

  /** Post a comment. With `mention` (an account id) it starts with an @mention, which makes Jira notify that person. */
  private async postComment(cloudId: string, issue: string, text = 'Please take a look.', mention?: string) {
    if (!mention) return this.call('addOrEditJiraIssueComment', { cloudId, issueIdOrKey: issue, commentBody: text });
    // A mention needs Jira's HTML format: markdown has no way to say who is meant.
    const paras = text.split(/\n{2,}/).map((p) => escapeHtml(p).replace(/\n/g, '<br>'));
    const at = `<span data-type="mention" data-user-id="${escapeHtml(mention)}">@${escapeHtml(this.names.get(mention) ?? 'user')}</span>`;
    const html = [`<p>${at} ${paras[0]}</p>`, ...paras.slice(1).map((p) => `<p>${p}</p>`)].join('');
    return this.call('addOrEditJiraIssueComment', { cloudId, issueIdOrKey: issue, commentBody: html, contentFormat: 'html' });
  }

  /**
   * Attach a file to an issue. Rovo's uploadAttachmentToJiraIssue works in two calls: the first returns a curl
   * command holding a short-lived upload address and token; that upload returns a file id, which the second
   * call attaches. The command is never run as given: its address and headers are read out of it, and the
   * bytes go only to Atlassian's media service.
   */
  async attach(issueKey: string, file: SourceFile, bytes: Buffer): Promise<void> {
    const site = await this.ensureSite();
    // The name goes into the upload command that is read back below, so quotes and line breaks are removed too.
    const name = file.name.replace(/[\\/'"\r\n]/g, '_');
    // The path only names the file in the command; nothing is read from it.
    const prep = await this.call('uploadAttachmentToJiraIssue', { cloudId: site.cloudId, issueIdOrKey: issueKey, filePath: `/attachments/${name}` });
    const command = String(prep?.uploadCommand ?? '');
    const url = command.match(/curl\s+(?:--location\s+)?'([^']+)'/)?.[1];
    if (!url || !/^https:\/\/api\.media\.atlassian\.com\//.test(url)) throw new Error('Jira did not give an upload address');
    const headers: Record<string, string> = { 'Content-Type': file.contentType };
    for (const [, k, v] of command.matchAll(/--header '([^:']+):\s*([^']*)'/g)) headers[k] = v;
    const res = await timed('rovo', 'upload file', () => (this.opts.fetch ?? fetch)(url, { method: 'POST', headers, body: new Uint8Array(bytes) }), { args: { name, bytes: bytes.length } });
    if (!res.ok) throw new Error(`upload failed (${res.status})`);
    const fileId = ((await res.json()) as any)?.data?.id;
    if (!fileId) throw new Error('the upload returned no file id');
    await this.call('uploadAttachmentToJiraIssue', { cloudId: site.cloudId, issueIdOrKey: issueKey, fileId });
  }

  async close() {
    await this.client.close();
  }
}

/** Jira's refusal in words: its message, then each field's problem ("Parent: Please select a valid parent issue."). */
function jiraError(e: any): string {
  const problems = ((e.problems ?? []) as any[]).map((p) => `${p.name ?? p.field}: ${p.reason ?? p.message ?? 'not valid'}`);
  return [e.message ?? e.error, ...problems].join(' ');
}

function findIssueKey(res: unknown): string | undefined {
  const r = res as any;
  const direct = r?.key ?? r?.issue?.key ?? r?.issueKey ?? r?.issues?.[0]?.key;
  if (typeof direct === 'string') return direct;
  return JSON.stringify(res ?? '').match(/\b[A-Z][A-Z0-9]+-\d+\b/)?.[0];
}
