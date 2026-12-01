import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadAssignment, type AssignmentData } from '../src/core/assignment.js';
import type { Connection } from '../src/core/connectors/contract.js';
import { RovoJiraConnector } from '../src/core/connectors/rovo.js';
import { AuditLog } from '../src/core/executor.js';
import type { LlmCall, LlmGateway } from '../src/core/llm.js';
import { Questionnaire } from '../src/core/questionnaire.js';
import { Session, type CoreToUi } from '../src/core/session.js';
import { createFakeRovo, type FakeRovo } from './helpers/fakeRovo.js';

let fake: FakeRovo;
let rovo: RovoJiraConnector;
let audit: AuditLog;
let calls: LlmCall[];

beforeEach(async () => {
  fake = createFakeRovo();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await fake.server.connect(b);
  const client = new Client({ name: 'assistant', version: '0' });
  await client.connect(a);
  rovo = new RovoJiraConnector(client);
  audit = new AuditLog(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'assign-')), 'a.jsonl'));
  calls = [];
});

// The fake Jira knows "Arjun Kumar" (acc-1) and "Arjun Rao" (acc-2); the signed-in user is "Priya Nair".
const data: AssignmentData = {
  ...loadAssignment(path.resolve('config/assignment.sample.json'))!,
  team: [
    { name: 'Me', self: true, level: 2, region: 'India', network: true, away: false, openTickets: 7, solved: { acme: 1 } },
    { name: 'Arjun Kumar', level: 3, region: 'India', network: true, away: false, openTickets: 3, solved: { acme: 4 } },
    { name: 'Arjun Rao', level: 3, region: 'India', network: true, away: true, openTickets: 4, solved: {} },
    { name: 'Nobody Injira', level: 1, region: 'UK', network: false, away: false, openTickets: 0, solved: {} },
  ],
};

const ticket = (extra: Record<string, string> = {}) => ({
  intent: 'ticket',
  reply: 'Drafted.',
  suggestions: [],
  ticket: { issuetype: 'Task', summary: 'VPN drops for Acme users', project: 'KAN', ...extra },
});

function session(reply: unknown = ticket(), opts: { assignment?: AssignmentData | null; autoCreate?: boolean } = {}) {
  const gw: LlmGateway = { extractJson: async (o) => (calls.push(o), reply) };
  const conn: Connection = { id: 'rovo', name: 'Atlassian Rovo (live)', readOnly: false, connector: rovo };
  return new Session({
    connections: [conn],
    audit,
    llm: gw,
    autoCreate: () => Boolean(opts.autoCreate),
    assignment: opts.assignment === null ? undefined : (opts.assignment ?? data),
  });
}

const question = (m: CoreToUi[]) => (m.find((x) => x.type === 'question') as Extract<CoreToUi, { type: 'question' }> | undefined)?.question;
const card = (m: CoreToUi[]) => m.find((x) => x.type === 'card') as Extract<CoreToUi, { type: 'card' }> | undefined;
const reply = (m: CoreToUi[]) => m.find((x) => x.type === 'assistant') as Extract<CoreToUi, { type: 'assistant' }>;
const row = (m: CoreToUi[], title: string) => card(m)?.card.rows.find((r) => r.title === title)?.value;
const created = () => fake.calls.filter((c) => c.name === 'createJiraIssue');
const say = (s: Session, text: string) => s.handle({ type: 'submit', text });

async function drafted(s: Session) {
  const out = await say(s, 'log the VPN drops for Acme users in KAN');
  expect(card(out)).toBeDefined();
  return out;
}
/** A session with a draft and the ranking on screen. */
async function ranked(s = session()) {
  await drafted(s);
  await say(s, 'Who should take this?');
  return s;
}

describe('suggesting an assignee', () => {
  it('offers it on the card, then answers in the chat with the ranking and a recommendation', async () => {
    const s = session();
    expect(card(await drafted(s))!.canSuggest).toBe(true);
    const before = calls.length;
    const out = await say(s, 'Who should take this?');
    expect(calls.length).toBe(before);
    expect(question(out)).toBeUndefined();
    const { text, suggestions } = reply(out);
    expect(text).toContain('sample data, not your real team');
    expect(text).toContain('Acme (Gold, India, 4-hour response)');
    expect(text).toContain('1. Arjun Kumar (score 86): 3 open tickets, solved 4 for Acme, same region');
    expect(text).toContain('2. Me (score 54)');
    expect(text).toContain('Not suggested: Arjun Rao (on leave), Nobody Injira (no network skill)');
    expect(text).toContain('I recommend Arjun Kumar: most Acme tickets solved, fewest open tickets, same region as the client.');
    expect(suggestions).toEqual(['Go with Arjun Kumar', 'Assign to me', 'Leave unassigned']);
  });

  for (const words of ['go ahead', 'yes', 'proceed with the recommended one', 'Go with Arjun Kumar', 'assign it to arjun kumar please', '1']) {
    it(`assigns the recommended person on "${words}", and creates only after the card is confirmed`, async () => {
      const s = await ranked(session(ticket(), { autoCreate: true }));
      const out = await say(s, words);
      expect(row(out, 'Assignee')).toBe('Arjun Kumar');
      expect(card(out)!.card.warnings).toContain("The ranking used sample data, not your team's real records.");
      expect(created()).toHaveLength(0);
      await say(s, 'create it');
      expect(created()[0].args.assignee).toBe('acc-1');
      expect(audit.list()[0].suggestion).toEqual({ suggested: ['Arjun Kumar', 'Me'], chosen: 'Arjun Kumar' });
    });
  }

  for (const words of ['Assign to me', 'me', "I'll take it", '2']) {
    it(`assigns the signed-in user on "${words}"`, async () => {
      const s = await ranked();
      expect(row(await say(s, words), 'Assignee')).toBe('Priya Nair');
    });
  }

  it('lets the user name someone who was not suggested, with a warning', async () => {
    const out = await say(await ranked(), 'give it to Arjun Rao');
    expect(row(out, 'Assignee')).toBe('Arjun Rao');
    expect(card(out)!.card.warnings).toContain('Check the assignee: Arjun Rao is on leave (sample data).');
  });

  it('writes one open ticket in the singular', async () => {
    const s = session(ticket(), { assignment: { ...data, team: [{ ...data.team[1], openTickets: 1 }] } });
    await drafted(s);
    expect(reply(await say(s, 'who should take this')).text).toContain('1 open ticket,');
  });

  it('keeps the draft on "no", and asks who instead', async () => {
    const s = await ranked();
    expect(reply(await say(s, 'no')).text).toBe('Who should take it instead? Name them, or say "leave unassigned".');
    expect(row(await say(s, 'me'), 'Assignee')).toBe('Priya Nair');
  });

  it('can leave the ticket unassigned, or take someone outside the list', async () => {
    const s = session(ticket({ assignee: 'arjun kumar' }));
    await ranked(s);
    expect(row(await say(s, 'leave unassigned'), 'Assignee')).toBeUndefined();
    await say(s, 'suggest an assignee');
    expect(question(await say(s, 'someone else'))!.field).toBe('assignee');
  });

  it('ranks again when the user corrects the complexity, the kind of task or the client', async () => {
    const s = await ranked();
    expect(reply(await say(s, 'make it high complexity')).text).toContain('High complexity');
    expect(reply(await say(s, 'this is not a network task')).text).toContain('not a network task');
    expect(reply(await say(s, 'client is Globex')).text).toContain('Globex (Bronze, 48-hour response)');
  });

  it('asks in the chat which client when the task does not name one', async () => {
    const s = session(ticket({ summary: 'VPN keeps dropping' }));
    await say(s, 'log the VPN drops in KAN');
    const asked = reply(await say(s, 'who should take this'));
    expect(asked.suggestions).toEqual(['Acme', 'Northwind', 'Globex', 'No client']);
    expect(reply(await say(s, 'No client')).text).toContain('Unknown: past tickets, region');
  });

  it('never sends the team, the client records or the replies to the model', async () => {
    const s = await ranked();
    await say(s, 'go ahead');
    await say(s, 'make it more detailed');
    const sent = JSON.stringify(calls);
    for (const secret of ['Arjun', 'Gold', 'on leave', 'I recommend', 'go ahead']) expect(sent).not.toContain(secret);
  });

  it('treats any other sentence as a change to the draft', async () => {
    const s = await ranked();
    const before = calls.length;
    expect(card(await say(s, 'add that Arjun Kumar reported it today'))).toBeDefined();
    expect(calls.length).toBe(before + 1);
    expect(created()).toHaveLength(0);
  });

  it('says so when the picked person is not in Jira', async () => {
    const s = await ranked(session(ticket(), { assignment: { ...data, team: [{ name: 'Zed Unknown', level: 3, region: 'India', network: true, away: false }] } }));
    expect(question(await say(s, 'go ahead'))!.field).toBe('assignee');
    expect(created()).toHaveLength(0);
  });

  it('recommends nobody when nobody passes the checks', async () => {
    const s = session(ticket(), { assignment: { ...data, team: [data.team[2]] } });
    await drafted(s);
    const { text, suggestions } = reply(await say(s, 'who should take this'));
    expect(text).toContain('I cannot recommend anyone');
    expect(suggestions).toEqual(['Assign to me', 'Leave unassigned']);
    expect(reply(await say(s, 'go ahead')).text).toContain('Who should take it');
  });

  it('keeps the person the user named and only warns', async () => {
    const out = await drafted(session(ticket({ assignee: 'arjun rao' })));
    expect(row(out, 'Assignee')).toBe('Arjun Rao');
    expect(card(out)!.card.warnings).toContain('Check the assignee: Arjun Rao is on leave (sample data).');
  });

  it('does not record the suggestion against a different action', async () => {
    const replies = [ticket(), { intent: 'action', reply: 'Commenting.', suggestions: [], action: { kind: 'comment', fields: { issue: 'KAN-3', comment: 'Seen.' } } }];
    let i = 0;
    const gw: LlmGateway = { extractJson: async () => replies[Math.min(i++, 1)] };
    const s = new Session({ connections: [{ id: 'rovo', name: 'Atlassian Rovo (live)', readOnly: false, connector: rovo }], audit, llm: gw, assignment: data });
    await ranked(s);
    await say(s, 'go ahead');
    await say(s, 'comment on KAN-3 that it was seen');
    await say(s, 'create it');
    expect(audit.list()[0].step.params.action).toBe('comment');
    expect(audit.list()[0].suggestion).toBeUndefined();
  });

  it('needs the project and issue type first', async () => {
    const s = session({ intent: 'ticket', reply: 'Drafted.', suggestions: [], ticket: { summary: 'VPN drops for Acme users' } });
    await say(s, 'log the VPN drops');
    const out = await say(s, 'who should take this');
    expect(out[0]).toEqual({ type: 'info', text: 'Choose the project and issue type first, then ask who should take it.' });
    expect(question(out)!.field).toBe('project');
  });

  it('is off without an assignment file', async () => {
    const s = session(ticket(), { assignment: null });
    expect(card(await drafted(s))!.canSuggest).toBeFalsy();
    const before = calls.length;
    await say(s, 'who should take this');
    expect(calls.length).toBe(before + 1); // an ordinary message, as before
  });
});

describe('"assign it to me" with a real account id', () => {
  it('takes the signed-in user, whose id and name do not contain the word "me"', async () => {
    const connector = {
      getSchema: async () => ({ properties: { assignee: { type: 'string', title: 'Assignee', 'x-lookup': 'user' } }, required: [] }),
      lookup: async () => [{ id: '712020:abc', label: 'Priya Nair', detail: 'you' }],
    } as any;
    const qn = new Questionnaire({ id: 'x', name: 'x', readOnly: false, connector }, { operation: 'create', fields: { assignee: { value: 'me', confidence: 0.95 } } });
    expect(await qn.next()).toBe('done');
    expect(qn.fields.assignee).toEqual({ id: '712020:abc', label: 'Priya Nair' });
  });
});
