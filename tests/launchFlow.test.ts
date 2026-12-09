import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Connection } from '../src/core/connectors/contract.js';
import { LaunchConnector } from '../src/core/connectors/launch.js';
import { MAX_ATTACH_BYTES, Ms365Connector } from '../src/core/connectors/ms365.js';
import { RovoJiraConnector } from '../src/core/connectors/rovo.js';
import { AuditLog, buildPlan, executePlan } from '../src/core/executor.js';
import { loadTemplates, type LaunchStep } from '../src/core/launch.js';
import { Questionnaire } from '../src/core/questionnaire.js';
import { Session, type CoreToUi } from '../src/core/session.js';
import { createFakeMs365, type FakeMs365 } from './helpers/fakeMs365.js';
import { createFakeRovo, type FakeRovo } from './helpers/fakeRovo.js';

export const TEMPLATES = loadTemplates([path.resolve('config/launch-templates.json')]);

export async function launchSetup(fileBytes = 'pdf') {
  const jiraFake = createFakeRovo();
  const mailFake = createFakeMs365({ signedIn: true, login: 'browser', launch: true });
  const pair = async (server: FakeRovo['server'] | FakeMs365['server']) => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    const c = new Client({ name: 'assistant', version: '0' });
    await c.connect(a);
    return c;
  };
  const sent: string[] = [];
  const fetcher = (async (url: string) => {
    sent.push(url);
    return new Response(fileBytes);
  }) as unknown as typeof fetch;
  const jira = new RovoJiraConnector(await pair(jiraFake.server), { fetch: fetcher });
  const mail = new Ms365Connector(await pair(mailFake.server), { work: true });
  const launch = new LaunchConnector(jira, mail, TEMPLATES);
  const conn: Connection = { id: 'launch', name: 'Client launch', readOnly: false, connector: launch };
  return {
    jiraFake,
    mailFake,
    jira,
    mail,
    launch,
    conn,
    connections: [
      { id: 'rovo', name: 'Atlassian Rovo (live)', readOnly: false, connector: jira },
      { id: 'm365', name: 'Microsoft 365', readOnly: false, connector: mail },
      conn,
    ] as Connection[],
  };
}

/** Prepare a step, answer any question with its first choice, and build its card. */
async function card(setup: Awaited<ReturnType<typeof launchSetup>>, step: LaunchStep, key: string) {
  const qn = new Questionnaire(setup.conn, await setup.launch.prepare(step, key));
  for (let next = await qn.next(); next !== 'done'; next = await qn.next()) {
    if (!next.choices.length) return { plan: undefined, question: next, qn };
    await qn.answer({ choiceId: next.choices[0].id });
  }
  return { plan: buildPlan(setup.conn, qn.fields, await qn.schema()), question: undefined, qn };
}
const rows = (plan: ReturnType<typeof buildPlan>) => Object.fromEntries(plan.card.rows.map((r) => [r.title, r.value]));
const audit = () => new AuditLog(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'launch-')), 'a.jsonl'));
const sends = (s: Awaited<ReturnType<typeof launchSetup>>) => s.mailFake.calls.filter((c) => c.name === 'send-mail');

let s: Awaited<ReturnType<typeof launchSetup>>;
beforeEach(async () => (s = await launchSetup()));

describe('step 2: send the tracking docs', () => {
  it('shows a card to the client on the ticket, with the comment\'s codes and the files', async () => {
    const { plan } = await card(s, 'docs', 'KAN-50');
    expect(rows(plan!)).toMatchObject({ Ticket: 'KAN-50 Launch: Jane', To: 'jane@acme.example', Files: 'tracking-guide.pdf' });
    expect(rows(plan!).Message).toContain('Tracking code: TRK-777');
    expect(rows(plan!).Message).toContain('Hi Jane');
    expect(plan!.card.final).toBe(true);
    expect(sends(s)).toHaveLength(0);
  });

  it('on confirm sends one email with the file, comments and labels the ticket', async () => {
    const { plan } = await card(s, 'docs', 'KAN-50');
    const result = await executePlan(s.conn, plan!, 'send docs', audit());
    expect(result).toMatchObject({ ok: true, stamp: 'Tracking docs sent' });
    expect(sends(s)).toHaveLength(1);
    const msg = sends(s)[0].args.body.Message;
    expect(msg.toRecipients).toEqual([{ emailAddress: { address: 'jane@acme.example' } }]);
    expect(msg.attachments.map((a: any) => a.name)).toEqual(['tracking-guide.pdf']);
    expect(s.jiraFake.calls.find((c) => c.name === 'editJiraIssue')!.args.fields.labels).toContain('launch-docs-sent');
    expect(s.jiraFake.calls.filter((c) => c.name === 'addOrEditJiraIssueComment').at(-1)!.args.commentBody).toContain('jane@acme.example');
  });

  it('refuses to start when the ticket has no comments yet', async () => {
    await expect(s.launch.prepare('docs', 'KAN-51')).rejects.toThrow(/no comments/i);
  });

  it('asks for the client address when the ticket has none, and accepts only an address', async () => {
    const { question, qn } = await card(s, 'data', 'KAN-51');
    expect(question!.field).toBe('to');
    await qn.answer({ text: 'jane at acme' });
    expect((await qn.next()) !== 'done' && (await qn.next())).toBeTruthy();
    expect(qn.fields.to).toBeUndefined();
  });

  it('lists a file too large to email, and links the ticket instead', async () => {
    const big = await launchSetup('x'.repeat(MAX_ATTACH_BYTES + 1));
    const { plan } = await card(big, 'docs', 'KAN-50');
    await executePlan(big.conn, plan!, 'send docs', audit());
    const msg = sends(big)[0].args.body.Message;
    expect(msg.attachments).toBeUndefined();
    expect(msg.body.content).toContain('/browse/KAN-50');
  });
});

describe('step 3: request test data', () => {
  it('sends the template to the client and labels the ticket', async () => {
    const { plan } = await card(s, 'data', 'KAN-50');
    expect(rows(plan!).Message).toMatch(/multi-use discount code/i);
    await executePlan(s.conn, plan!, 'request data', audit());
    expect(sends(s)[0].args.body.Message.toRecipients[0].emailAddress.address).toBe('jane@acme.example');
    expect(s.jiraFake.calls.find((c) => c.name === 'editJiraIssue')!.args.fields.labels).toContain('launch-data-requested');
  });
});

describe('step 4: log the client\'s reply', () => {
  it('offers the client\'s emails, comments the reply and notifies the assignee', async () => {
    const { plan } = await card(s, 'reply', 'KAN-50');
    expect(rows(plan!)).toMatchObject({ 'Client email': 'RE: Test order details for your launch', Notify: 'Arjun Kumar' });
    await executePlan(s.conn, plan!, 'log reply', audit());
    const posted = s.jiraFake.calls.filter((c) => c.name === 'addOrEditJiraIssueComment').at(-1)!.args.commentBody;
    expect(posted).toContain('data-user-id="acc-1"');
    expect(posted).toContain('Coupon code: TEST10');
    expect(sends(s)).toHaveLength(0);
  });

  it('comments without a mention, and says so, when nobody is assigned', async () => {
    const { plan } = await card(s, 'reply', 'KAN-53');
    expect(rows(plan!).Notify).toBe('nobody (the ticket has no assignee)');
    expect(plan!.card.warnings.join(' ')).toMatch(/no assignee/i);
    await executePlan(s.conn, plan!, 'log reply', audit());
    const posted = s.jiraFake.calls.filter((c) => c.name === 'addOrEditJiraIssueComment').at(-1)!.args;
    expect(posted.commentBody).not.toContain('data-user-id');
  });
});

describe('a file that fails after the comment', () => {
  it('still reports the reply as logged, since the comment is already on the ticket', async () => {
    const { plan } = await card(s, 'reply', 'KAN-50');
    const result = await executePlan(s.conn, plan!, 'log reply', audit());
    expect(result).toMatchObject({ ok: true });
    expect((result as { stamp: string }).stamp).toMatch(/order-notes.docx/);
    expect(s.jiraFake.calls.find((c) => c.name === 'editJiraIssue')!.args.fields.labels).toContain('launch-reply-logged');
  });
});

describe('step 5: close', () => {
  it('closes the ticket on confirm', async () => {
    const { plan } = await card(s, 'close', 'KAN-50');
    expect(plan!.card.title).toBe('Close this launch?');
    expect(await executePlan(s.conn, plan!, 'close', audit())).toMatchObject({ ok: true, stamp: 'Closed' });
    expect(s.jiraFake.calls.find((c) => c.name === 'transitionJiraIssue')!.args.transitionId).toBe('31');
  });
});

describe('/automate in the conversation', () => {
  const session = (launch = true) =>
    new Session({
      connections: s.connections.filter((c) => c.id !== 'launch'),
      audit: audit(),
      launch: launch ? () => ({ connector: s.launch, connection: s.conn, welcomeSearch: 'Ready to get your program live', ownDomains: ['contoso.example'] }) : undefined,
    });
  const question = (m: CoreToUi[]) => (m.find((x) => x.type === 'question') as Extract<CoreToUi, { type: 'question' }> | undefined)?.question;
  const cardOf = (m: CoreToUi[]) => m.find((x) => x.type === 'card') as Extract<CoreToUi, { type: 'card' }> | undefined;
  const pick = (q: { choices: { id: string; label: string }[] }, label: string | RegExp) =>
    q.choices.find((c) => (typeof label === 'string' ? c.label === label : label.test(c.label)))!.id;

  it('lists the open launches with their next step', async () => {
    const t = session();
    let out = await t.handle({ type: 'submit', text: '/automate' });
    out = await t.handle({ type: 'answer', choiceId: pick(question(out)!, 'Client launch') });
    expect(question(out)!.choices.map((c) => [c.label, c.detail])).toEqual([
      ['Start a new launch', 'from a welcome email'],
      ['KAN-50 Launch: Jane', 'next: send tracking docs'],
      ['KAN-51 Launch: Globex', 'next: request test data'],
      ['KAN-53 Launch: Hooli', "next: log the client's reply"],
    ]);
  });

  it('starts a launch from the welcome email: a ticket with the client\'s details and the launch label', async () => {
    const t = session();
    let out = await t.handle({ type: 'submit', text: '/automate' });
    out = await t.handle({ type: 'answer', choiceId: pick(question(out)!, 'Client launch') });
    out = await t.handle({ type: 'answer', choiceId: 'new' });
    out = await t.handle({ type: 'answer', choiceId: pick(question(out)!, /Welcome to your affiliate program launch/) });
    for (let i = 0; i < 4 && question(out); i++) out = await t.handle({ type: 'answer', choiceId: pick(question(out)!, /My Software Team|^Task$/) });
    const c = cardOf(out)!;
    const row = (title: string) => c.card.rows.find((r) => r.title === title)?.value ?? '';
    expect(row('Summary')).toBe('Launch: Jane');
    expect(row('Description')).toContain('Email: jane@acme.example');
    expect(row('Description')).toContain('MID: 12345');
    expect(row('Labels')).toBe('kyro-launch');
    expect(s.jiraFake.calls.filter((x) => x.name === 'createJiraIssue')).toHaveLength(0);
    await t.handle({ type: 'confirm' });
    expect(s.jiraFake.calls.find((x) => x.name === 'createJiraIssue')!.args.labels).toEqual(['kyro-launch']);
  });

  it('opens a launch\'s next step first, then its card', async () => {
    const t = session();
    let out = await t.handle({ type: 'submit', text: '/automate' });
    out = await t.handle({ type: 'answer', choiceId: pick(question(out)!, 'Client launch') });
    out = await t.handle({ type: 'answer', choiceId: 'KAN-50' });
    expect(question(out)!.choices[0].label).toBe('Send tracking docs');
    out = await t.handle({ type: 'answer', choiceId: question(out)!.choices[0].id });
    expect(cardOf(out)!.card.title).toBe('Send the tracking docs?');
  });

  it('understands a typed step, by rule', async () => {
    const out = await session().handle({ type: 'submit', text: 'send the tracking docs for KAN-50' });
    expect(cardOf(out)!.card.title).toBe('Send the tracking docs?');
    expect(cardOf(await session().handle({ type: 'submit', text: 'request test data for kan-50' }))!.card.title).toBe('Ask the client for test data?');
  });

  it('says why a step cannot start', async () => {
    const out = await session().handle({ type: 'submit', text: 'send the tracking docs for KAN-51' });
    expect(JSON.stringify(out)).toMatch(/no comments yet/);
  });

  it('names what to connect when it cannot run', async () => {
    const out = await session(false).handle({ type: 'submit', text: '/automate' });
    expect(JSON.stringify(out)).toMatch(/Jira and Microsoft 365/);
  });
});
