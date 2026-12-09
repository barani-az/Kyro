import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { fieldsToSchema, RovoJiraConnector } from '../src/core/connectors/rovo.js';
import { AuditLog } from '../src/core/executor.js';
import { Session, type CoreToUi } from '../src/core/session.js';
import type { LlmCall, LlmGateway } from '../src/core/llm.js';
import { CLOUD_ID, createFakeRovo, type FakeRovo, SITE } from './helpers/fakeRovo.js';

let fake: FakeRovo;
let rovo: RovoJiraConnector;
let client: Client;

beforeEach(async () => {
  fake = createFakeRovo();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await fake.server.connect(b);
  client = new Client({ name: 'assistant', version: '0' });
  await client.connect(a);
  rovo = new RovoJiraConnector(client);
});

const questionOf = (msgs: CoreToUi[]) => (msgs.find((m) => m.type === 'question') as any)?.question;
const cardOf = (msgs: CoreToUi[]) => msgs.find((m) => m.type === 'card') as Extract<CoreToUi, { type: 'card' }>;

describe('changing existing issues', () => {
  const scripted = (replies: unknown[]) => {
    const calls: LlmCall[] = [];
    let i = 0;
    const gw: LlmGateway = { extractJson: async (o) => (calls.push(o), replies[Math.min(i++, replies.length - 1)]) };
    return { gw, calls };
  };
  const session = (gw: LlmGateway) =>
    new Session({
      connections: [{ id: 'rovo', name: 'Atlassian Rovo (live)', readOnly: false, connector: rovo }],
      audit: new AuditLog(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rovo-')), 'a.jsonl')),
      llm: gw,
    });

  it('puts each value the user gave in its own Jira field, typed the way Jira wants, and says what had no field', async () => {
    const draft = (fields: Record<string, string>) => ({ intent: 'ticket', reply: 'Drafted.', suggestions: [], ticket: { issuetype: 'Task', summary: 'Fix login for beta users', priority: 'High', project: 'SAM1', fields } });
    const { gw, calls } = scripted([draft({ 'Due date': '2026-12-01', 'story points': '3', Flagged: 'Impediment', Team: 'Platform' }), draft({ duedate: '2026-12-03' })]);
    const s = session(gw);
    let card = cardOf(await s.handle({ type: 'submit', text: 'fix login for beta users in SAM1, due 1st december, 3 points, flag it, team platform' }));
    const rows = () => Object.fromEntries(card.card.rows.map((r) => [r.title, r.value]));
    expect(rows()).toMatchObject({ 'Due date': '2026-12-01', 'Story point estimate': '3', Flagged: 'Impediment' });
    expect(card.card.warnings).toContain('Not set, there is no field for: Team (Platform)');
    // A change keeps the draft, and the model is told which fields the ticket has.
    card = cardOf(await s.handle({ type: 'submit', text: 'make it due the 3rd instead' }));
    expect(calls[1].user).toContain('Fields this ticket can have: Labels, Priority (High, Medium, Low), Due date, Start date, Story point estimate, Flagged (Impediment)');
    expect(rows()['Due date']).toBe('2026-12-03');
    await s.handle({ type: 'confirm' });
    const create = fake.calls.filter((c) => c.name === 'createJiraIssue').at(-1)!;
    expect(create.args.additional_fields).toEqual({ duedate: '2026-12-03', customfield_10016: 3, customfield_10021: [{ value: 'Impediment' }] });
  });

  it('attaches the screenshot a ticket was drafted from, even after the draft is changed', async () => {
    const sent: string[] = [];
    const fetcher = (async (url: string) => (sent.push(url), new Response(JSON.stringify({ data: { id: 'file-7' } }), { status: 201 }))) as unknown as typeof fetch;
    const draft = (summary: string) => ({ intent: 'ticket', reply: 'From the screenshot.', suggestions: [], ticket: { issuetype: 'Task', summary, project: 'KAN' } });
    const { gw } = scripted([draft('Checkout shows error 502'), draft('Checkout shows error 502 for every user')]);
    const s = new Session({
      connections: [{ id: 'rovo', name: 'Atlassian Rovo (live)', readOnly: false, connector: new RovoJiraConnector(client, { fetch: fetcher }) }],
      audit: new AuditLog(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rovo-')), 'a.jsonl')),
      llm: gw,
    });
    const shot = `data:image/jpeg;base64,${Buffer.from('jpeg-bytes').toString('base64')}`;
    expect(cardOf(await s.handle({ type: 'submit', text: 'log this error in KAN', images: [shot] })).card.warnings).toContain('Also attaches the screenshot');
    expect(cardOf(await s.handle({ type: 'submit', text: 'it happens for every user' })).card.warnings).toContain('Also attaches the screenshot');
    const out = await s.handle({ type: 'confirm' });
    expect(out).toContainEqual({ type: 'info', text: 'Attached: screenshot.jpg' });
    const key = (out[0] as any).text.replace('Created ', '');
    expect(fake.calls.filter((c) => c.name === 'uploadAttachmentToJiraIssue').map((c) => c.args)).toEqual([
      { cloudId: CLOUD_ID, issueIdOrKey: key, filePath: '/attachments/screenshot.jpg' },
      { cloudId: CLOUD_ID, issueIdOrKey: key, fileId: 'file-7' },
    ]);
    expect(sent).toHaveLength(1);
  });

  it('comments on a new ticket right after creating it, @mentioning the person so Jira notifies them', async () => {
    const { gw } = scripted([
      { intent: 'ticket', reply: 'Drafted, with a comment for Arjun.', suggestions: [], ticket: { issuetype: 'Task', summary: 'Login returns 500', project: 'KAN', comment: 'Can you take a look & retest?', mention: 'arjun kumar' } },
      { intent: 'action', reply: 'Commenting.', suggestions: [], action: { kind: 'comment', fields: { issue: 'KAN-3', comment: 'Fixed now.', mention: 'arjun kumar' } } },
    ]);
    const s = session(gw);
    const card = cardOf(await s.handle({ type: 'submit', text: 'log the login 500 in KAN and notify arjun kumar in the comments' }));
    expect(card.card.rows.map((r) => [r.title, r.value])).toEqual(expect.arrayContaining([['Comment', 'Can you take a look & retest?'], ['Notify', 'Arjun Kumar']]));
    const [done] = await s.handle({ type: 'confirm' });
    expect(done).toMatchObject({ type: 'result', ok: true, stamp: 'Created, Arjun Kumar notified in a comment' });
    const create = fake.calls.filter((c) => c.name === 'createJiraIssue').at(-1)!;
    expect(create.args.additional_fields).toBeUndefined(); // the comment is not an issue field
    const html = '<p><span data-type="mention" data-user-id="acc-1">@Arjun Kumar</span> Can you take a look &amp; retest?</p>';
    expect(fake.calls.filter((c) => c.name === 'addOrEditJiraIssueComment').at(-1)!.args).toMatchObject({ issueIdOrKey: (done as any).text, commentBody: html, contentFormat: 'html' });
    // The same on an existing issue.
    cardOf(await s.handle({ type: 'submit', text: 'tell arjun kumar on KAN-3 that it is fixed' }));
    expect(await s.handle({ type: 'confirm' })).toMatchObject([{ type: 'result', ok: true, stamp: 'Comment added' }]);
    expect(fake.calls.filter((c) => c.name === 'addOrEditJiraIssueComment').at(-1)!.args).toMatchObject({
      issueIdOrKey: 'KAN-3',
      commentBody: '<p><span data-type="mention" data-user-id="acc-1">@Arjun Kumar</span> Fixed now.</p>',
    });
  });

  it('changes any field of an existing issue by its Jira name, in the shape Jira wants', async () => {
    const { gw } = scripted([
      { intent: 'action', reply: 'Changing SAM1-7.', suggestions: [], action: { kind: 'edit', fields: { issue: 'SAM1-7', 'Due date': '2026-12-03', Priority: 'High', 'story points': 5, Assignee: 'arjun kumar', Team: 'Platform' } } },
    ]);
    const s = session(gw);
    const card = cardOf(await s.handle({ type: 'submit', text: 'SAM1-7: due 3 dec, high priority, 5 points, give it to arjun kumar, team platform' }));
    expect(card.card).toMatchObject({ title: 'Change this issue?', button: 'Save changes' });
    expect(Object.fromEntries(card.card.rows.map((r) => [r.title, r.value]))).toMatchObject({
      Action: 'Change fields',
      Issue: 'SAM1-7 Billing export fails',
      'Due date': '2026-12-03',
      Priority: 'High',
      'Story point estimate': '5',
      Assignee: 'Arjun Kumar',
    });
    expect(card.card.warnings).toEqual([`This changes a real issue on ${SITE}.`, 'Not set, there is no field for: Team (Platform)']);
    expect(await s.handle({ type: 'confirm' })).toMatchObject([{ type: 'result', ok: true, text: 'SAM1-7', stamp: 'Updated' }]);
    expect(fake.calls.find((c) => c.name === 'editJiraIssue')!.args).toEqual({
      cloudId: CLOUD_ID,
      issueIdOrKey: 'SAM1-7',
      fields: { duedate: '2026-12-03', priority: { name: 'High' }, customfield_10016: 5, assignee: { accountId: 'acc-1' } },
    });
  });

  it('only looks at a screenshot sent with no request, then attaches it to the ticket asked for next', async () => {
    const { gw } = scripted([
      { intent: 'answer', reply: 'The page shows a 404 for /dashboard. Want a ticket for it?', suggestions: ['Make a ticket for this'] },
      { intent: 'ticket', reply: 'Drafted.', suggestions: [], ticket: { issuetype: 'Task', summary: 'Dashboard returns 404', project: 'KAN' } },
    ]);
    const s = session(gw);
    const shot = `data:image/jpeg;base64,${Buffer.from('jpeg').toString('base64')}`;
    expect(await s.handle({ type: 'submit', text: 'Here is a screenshot of what I see.', images: [shot] })).toEqual([
      expect.objectContaining({ type: 'assistant', suggestions: ['Make a ticket for this'] }),
    ]);
    const asked = questionOf(await s.handle({ type: 'submit', text: 'Make a ticket for this' }));
    expect(asked.field).toBe('project'); // a guessed project is confirmed first
    expect(cardOf(await s.handle({ type: 'answer', choiceId: 'KAN' })).card.warnings).toContain('Also attaches the screenshot');
  });

  it('moves an issue to Done and comments on it, on one card that says it changes a real issue', async () => {
    const { gw, calls } = scripted([
      { intent: 'action', reply: 'Moving KAN-3 to Done.', suggestions: [], action: { kind: 'status', fields: { issue: 'KAN-3', status: 'done', comment: 'The issue has been fixed in prior.' } } },
    ]);
    const s = session(gw);
    const msgs = await s.handle({ type: 'submit', text: 'mark KAN-3 as done and comment that it was fixed' });
    // The model saw the user's open issues and the changes it may propose.
    expect(calls[0].user).toContain(`Open Jira issues (yours, newest first):\n- KAN-3 Login page crashes on Safari [To Do] ${SITE}/browse/KAN-3`);
    expect(calls[0].user).toContain('Jira actions: status, comment');
    const card = cardOf(msgs);
    expect(card.card).toMatchObject({ title: 'Change this issue?', button: 'Change status', guard: true, warnings: [`This changes a real issue on ${SITE}.`] });
    expect(card.card.rows.map((r) => [r.title, r.value])).toEqual([
      ['Action', 'Change the status'],
      ['Issue', 'KAN-3 Login page crashes on Safari'],
      ['Move to', 'Done'],
      ['Comment', 'The issue has been fixed in prior.'],
    ]);
    expect(await s.handle({ type: 'confirm' })).toMatchObject([{ type: 'result', ok: true, text: 'KAN-3', url: `${SITE}/browse/KAN-3`, stamp: 'Status changed, comment added', suggestions: [] }]);
    expect(fake.calls.filter((c) => c.name === 'transitionJiraIssue' || c.name === 'addOrEditJiraIssueComment').map((c) => c.args)).toEqual([
      { cloudId: CLOUD_ID, issueIdOrKey: 'KAN-3', transitionId: '31' },
      { cloudId: CLOUD_ID, issueIdOrKey: 'KAN-3', commentBody: 'The issue has been fixed in prior.' },
    ]);
  });

  it('asks which status when the one named is not a move this issue can make', async () => {
    const { gw } = scripted([{ intent: 'action', reply: 'ok', suggestions: [], action: { kind: 'status', fields: { issue: 'KAN-3', status: 'Archived' } } }]);
    const q = questionOf(await session(gw).handle({ type: 'submit', text: 'archive KAN-3' }));
    expect(q).toMatchObject({ field: 'status', source: 5 });
    expect(q.choices.map((c: any) => c.label)).toEqual(['To Do', 'In Progress', 'Done']);
  });

  it('finds issues by key or by words, and nothing for a key that does not exist', async () => {
    expect((await rovo.lookup('issue', 'kan-4')).map((c) => c.label)).toEqual(['KAN-4 Update the onboarding checklist']);
    expect((await rovo.lookup('issue', 'onboarding')).map((c) => c.id)).toEqual(['KAN-4']);
    expect(await rovo.lookup('issue', 'KAN-999')).toEqual([]);
  });

  it('assigns to the signed-in user for "me" or "myself", not to someone called Me', async () => {
    for (const q of ['me', 'myself', 'Me']) expect(await rovo.lookup('user', q)).toEqual([{ id: 'me', label: 'Priya Nair', detail: 'you' }]);
    expect(fake.calls.some((c) => c.name === 'lookupJiraAccountId')).toBe(false);
  });
});

describe('attach', () => {
  const file = { id: 'att-1', name: 'safari-error.png', contentType: 'image/png', size: 3 };
  const recording = () => {
    const sent: { url: string; init: RequestInit }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return new Response(JSON.stringify({ data: { id: 'file-9' } }), { status: 201 });
    }) as unknown as typeof fetch;
    return { sent, fetcher };
  };

  it("uploads the bytes to the address Rovo gives, with its headers, then attaches the file id", async () => {
    const { sent, fetcher } = recording();
    await new RovoJiraConnector(client, { fetch: fetcher }).attach('KAN-1', file, Buffer.from('png'));
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://api.media.atlassian.com/file/binary?collection=upload-user-collection--1&name=safari-error.png');
    expect(sent[0].init).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'image/png', Accept: 'application/json', Authorization: 'Bearer media-token', 'X-Client-Id': 'client-1' },
    });
    expect(Buffer.from(sent[0].init.body as Uint8Array).toString()).toBe('png');
    const uploads = fake.calls.filter((c) => c.name === 'uploadAttachmentToJiraIssue').map((c) => c.args);
    expect(uploads).toEqual([
      { cloudId: CLOUD_ID, issueIdOrKey: 'KAN-1', filePath: '/attachments/safari-error.png' },
      { cloudId: CLOUD_ID, issueIdOrKey: 'KAN-1', fileId: 'file-9' },
    ]);
  });

  it("refuses to send the file anywhere but Atlassian's media service", async () => {
    const { sent, fetcher } = recording();
    await expect(new RovoJiraConnector(client, { fetch: fetcher }).attach('EVIL-1', file, Buffer.from('png'))).rejects.toThrow('Jira did not give an upload address');
    expect(sent).toEqual([]);
  });
});

describe('fieldsToSchema', () => {
  it('keeps required fields and the optional ones we can ask about, and drops the rest', () => {
    const { properties, required } = fieldsToSchema([
      { fieldId: 'summary', name: 'Summary', required: true },
      { fieldId: 'reporter', name: 'Reporter', required: true },
      { fieldId: 'customfield_10019', name: 'Rank', required: false },
      { fieldId: 'attachment', name: 'Attachment', required: false },
      { fieldId: 'assignee', name: 'Assignee', required: false },
      { fieldId: 'duedate', name: 'Due date', required: false },
    ]);
    expect(Object.keys(properties)).toEqual(['summary', 'assignee', 'duedate']);
    expect(required).toEqual(['summary']);
  });

  it('turns allowed values into an enum and a required unknown field into free text', () => {
    const { properties, required } = fieldsToSchema([
      { fieldId: 'priority', name: 'Priority', required: true, allowedValues: [{ id: '1', name: 'High' }, { id: '2', value: 'Low' }] },
      { fieldId: 'customfield_9', name: 'Cost centre', required: true },
    ]);
    expect(properties.priority.enum).toEqual(['High', 'Low']);
    expect(properties.customfield_9.enum).toBeUndefined();
    expect(required).toEqual(['priority', 'customfield_9']);
  });
});

describe('RovoJiraConnector', () => {
  it('resolves the Jira site, labels the connection live, and reports who it acts as', async () => {
    expect(await rovo.testConnection()).toEqual({ ok: true, actingAs: 'Priya Nair @ example.atlassian.net' });
    expect(rovo.manifest.live).toBe(SITE);
  });

  it('passes the cloudId on every call after the first lookup', async () => {
    await rovo.lookup('project', '');
    expect(fake.calls.filter((c) => c.name !== 'getAccessibleAtlassianResources').every((c) => c.args.cloudId === CLOUD_ID)).toBe(true);
  });

  it('looks up projects, and issue types for a project', async () => {
    expect((await rovo.lookup('project', '')).map((p) => p.id)).toEqual(['KAN', 'SAM1']);
    expect((await rovo.lookup('project', 'billing')).map((p) => p.id)).toEqual(['SAM1']);
    expect((await rovo.lookup('issuetype', '', { project: 'KAN' })).map((t) => t.id)).toEqual(['Epic', 'Subtask', 'Task', 'Story']);
  });

  it('asks only project and issue type until both are known, then builds the schema from the real field list', async () => {
    // `action` is optional: it is set only for a change to an existing issue, never asked for a new one.
    const first = await rovo.getSchema({});
    expect(Object.keys(first.properties)).toEqual(['action', 'project', 'issuetype']);
    expect(first.required).toEqual(['project', 'issuetype']);
    const task = await rovo.getSchema({ project: 'KAN', issuetype: 'Task' });
    expect(task.required).toEqual(['project', 'issuetype', 'summary']);
    expect(task.properties.priority).toBeUndefined(); // this project has no priority field
    const sub = await rovo.getSchema({ project: 'KAN', issuetype: 'Subtask' });
    expect(sub.required).toEqual(['project', 'issuetype', 'summary', 'parent']);
    const sam = await rovo.getSchema({ project: 'SAM1', issuetype: 'Task' });
    expect(sam.properties.priority.enum).toEqual(['High', 'Medium', 'Low']);
  });

  it('finds active people only, and returns nothing until the user types a name', async () => {
    expect(await rovo.lookup('user', '')).toEqual([]);
    expect((await rovo.lookup('user', 'arjun')).map((u) => u.label)).toEqual(['Arjun Kumar', 'Arjun Rao']);
  });

  it('creates an issue with the tool arguments Rovo expects', async () => {
    const res = await rovo.execute({
      connectionId: 'rovo',
      op: 'create',
      params: { project: 'SAM1', issuetype: 'Task', summary: 'Fix login', priority: 'High', assignee: 'acc-1', components: 'Frontend', labels: 'a, b', duedate: '2026-12-01' },
    });
    expect(res).toMatchObject({ ok: true, url: expect.stringContaining(`${SITE}/browse/SAM1-`) });
    const call = fake.calls.find((c) => c.name === 'createJiraIssue')!;
    expect(call.args).toMatchObject({
      cloudId: CLOUD_ID,
      projectKey: 'SAM1',
      issueType: 'Task',
      summary: 'Fix login',
      priority: 'High',
      assignee: 'acc-1',
      labels: ['a', 'b'],
      additional_fields: { components: [{ name: 'Frontend' }], duedate: '2026-12-01' },
    });
  });

  it("returns the tool's own error and does not mark it retryable (no duplicate risk)", async () => {
    const res = await rovo.execute({ connectionId: 'rovo', op: 'create', params: { project: 'KAN', issuetype: 'Subtask', summary: 'x' } });
    expect(res).toEqual({ ok: false, error: 'parent is required for sub-tasks', retryable: false });
  });
});

describe('Rovo through the questionnaire', () => {
  let session: Session;
  let audit: AuditLog;
  beforeEach(() => {
    audit = new AuditLog(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rovo-')), 'a.jsonl'));
    session = new Session({ connections: [{ id: 'rovo', name: 'Atlassian Rovo (live)', readOnly: false, connector: rovo }], audit });
  });

  it('creates one issue when Confirm arrives twice at once (a double-click)', async () => {
    await session.handle({ type: 'submit', text: 'Create a task for the billing export' });
    await session.handle({ type: 'answer', choiceId: 'KAN' });
    const [first, second] = await Promise.all([session.handle({ type: 'confirm' }), session.handle({ type: 'confirm' })]);
    expect(first[0]).toMatchObject({ type: 'result', ok: true });
    expect(second).toEqual([{ type: 'info', text: 'Nothing to confirm.' }]);
    expect(fake.calls.filter((c) => c.name === 'createJiraIssue')).toHaveLength(1);
    expect(audit.list()).toHaveLength(1);
  });

  it('creates a task after one question, with a live-site warning on the card', async () => {
    let msgs = await session.handle({ type: 'submit', text: 'Create a task for the billing export' });
    const q = questionOf(msgs);
    expect(q.field).toBe('project');
    expect(q.choices.map((c: any) => c.id)).toEqual(['KAN', 'SAM1']);
    msgs = await session.handle({ type: 'answer', choiceId: 'KAN' });
    const card = cardOf(msgs);
    expect(card.canConfirm).toBe(true);
    expect(card.card.warnings[0]).toBe(`This creates a real issue on ${SITE}.`);
    msgs = await session.handle({ type: 'confirm' });
    expect(msgs[0]).toMatchObject({ type: 'result', ok: true, text: expect.stringMatching(/^Created KAN-/) });
    expect(audit.list()).toHaveLength(1);
  });

  it('asks for the parent when creating a subtask', async () => {
    const msgs = await session.handle({ type: 'submit', text: 'Create a subtask in KAN for write tests' });
    // "subtask" is not one of the rule-based types, so the type is asked first
    expect(questionOf(msgs).field).toBe('issuetype');
    const next = await session.handle({ type: 'answer', choiceId: 'Subtask' });
    expect(questionOf(next).field).toBe('parent');
    expect(questionOf(next).choices.map((c: any) => c.id)).toContain('KAN-3');
    // Words that match no issue are asked again, never sent to Jira as a key; words that match one pick it.
    expect(questionOf(await session.handle({ type: 'answer', text: 'dashboard not accessible' })).field).toBe('parent');
    const card = cardOf(await session.handle({ type: 'answer', text: 'login page' }));
    expect(card.card.rows.find((r) => r.field === 'parent')!.value).toBe('KAN-3 Login page crashes on Safari');
  });

  it("reports Jira's refusal in words, not as a possible create", async () => {
    const res = await rovo.execute({ connectionId: 'rovo', op: 'create', params: { project: 'KAN', issuetype: 'Subtask', summary: 'x', parent: 'dashboard not accessible' } });
    expect(res).toEqual({ ok: false, error: 'Jira rejected the create request for project KAN. Parent: Please select a valid parent issue.', retryable: false });
  });

  it('asks which person when a typed name matches two, never picking one', async () => {
    const msgs = await session.handle({ type: 'submit', text: 'Create a task in KAN for billing export, assign to Arjun' });
    const q = questionOf(msgs);
    expect(q).toMatchObject({ source: 4, field: 'assignee' });
    expect(q.choices.map((c: any) => c.label)).toEqual(['Arjun Kumar', 'Arjun Rao']);
  });
});

describe('client launches in Jira', () => {
  const download = (bytes: string) => (async (url: string) => (url.startsWith('https://api.media.atlassian.com/') ? new Response(bytes) : new Response('no', { status: 403 }))) as unknown as typeof fetch;
  const jira = () => new RovoJiraConnector(client, { fetch: download('pdf') });

  it('lists open launches only', async () => {
    expect((await jira().launches()).map((l) => [l.key, l.labels])).toEqual([
      ['KAN-50', ['kyro-launch']],
      ['KAN-51', ['kyro-launch', 'launch-docs-sent']],
      ['KAN-53', ['kyro-launch', 'launch-docs-sent', 'launch-data-requested']],
    ]);
  });

  it('reads a launch ticket: description, labels, assignee and link', async () => {
    expect(await jira().issueDetail('KAN-50')).toMatchObject({
      key: 'KAN-50',
      summary: 'Launch: Jane',
      labels: ['kyro-launch'],
      assignee: { id: 'acc-1', name: 'Arjun Kumar' },
      url: `${SITE}/browse/KAN-50`,
    });
    expect((await jira().issueDetail('KAN-50')).description).toContain('Email: jane@acme.example');
  });

  it('reads comments oldest first, and the ticket\'s files', async () => {
    expect((await jira().comments('KAN-50')).map((c) => c.text)).toEqual(['Kickoff booked.', 'Tracking docs attached. Tracking code: TRK-777']);
    expect(await jira().ticketFiles('KAN-50')).toEqual([{ id: '9001', name: 'tracking-guide.pdf', contentType: 'application/pdf', size: 3 }]);
  });

  it('downloads a file only from Atlassian', async () => {
    expect((await jira().downloadFile('KAN-50', '9001')).toString()).toBe('pdf');
    await expect(jira().downloadFile('KAN-50', '666')).rejects.toThrow(/download address/);
  });

  it('adds a label to the ones already there', async () => {
    await jira().addLabel('KAN-50', 'launch-docs-sent');
    const edit = fake.calls.find((c) => c.name === 'editJiraIssue')!;
    expect(edit.args.fields).toEqual({ labels: ['kyro-launch', 'launch-docs-sent'] });
  });

  it('comments, with an @mention when asked', async () => {
    await jira().comment('KAN-50', 'Reply logged.', 'acc-1');
    const posted = fake.calls.filter((c) => c.name === 'addOrEditJiraIssueComment').at(-1)!;
    expect(posted.args.commentBody).toContain('data-user-id="acc-1"');
  });

  it('closes by the transition that leads to Done, and says when there is none', async () => {
    expect(await jira().closeIssue('KAN-50')).toBe('Done');
    expect(fake.calls.find((c) => c.name === 'transitionJiraIssue')!.args.transitionId).toBe('31');
    await expect(jira().closeIssue('NODONE-1')).rejects.toThrow(/Done/);
  });
});
