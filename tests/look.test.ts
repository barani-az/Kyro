import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { RovoJiraConnector } from '../src/core/connectors/rovo.js';
import { AuditLog } from '../src/core/executor.js';
import { Session, type CoreToUi } from '../src/core/session.js';
import { createFakeRovo } from './helpers/fakeRovo.js';

// What the window needs to draw the ticket slip.
let rovo: RovoJiraConnector;
beforeEach(async () => {
  const fake = createFakeRovo();
  const [a, b] = InMemoryTransport.createLinkedPair();
  await fake.server.connect(b);
  const client = new Client({ name: 'assistant', version: '0' });
  await client.connect(a);
  rovo = new RovoJiraConnector(client);
});

const reply = { intent: 'ticket', reply: 'Drafted.', suggestions: [], ticket: { issuetype: 'Task', summary: 'Login fails', project: 'KAN' } };
const session = (confirmAlways = false) => {
  rovo.manifest.confirmAlways = confirmAlways;
  return new Session({
    connections: [{ id: 'rovo', name: 'Atlassian Rovo (live)', readOnly: false, connector: rovo }],
    audit: new AuditLog(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'look-')), 'a.jsonl')),
    llm: { extractJson: async () => reply },
  });
};
const card = (m: CoreToUi[]) => m.find((x) => x.type === 'card') as Extract<CoreToUi, { type: 'card' }>;

describe('what the window is told', () => {
  it('gets each row with the value that is sent, such as the project key', async () => {
    const out = await session().handle({ type: 'submit', text: 'log it in KAN' });
    expect(card(out).card.rows.find((r) => r.field === 'project')).toMatchObject({ value: 'My Software Team', id: 'KAN' });
  });

  it('marks a write that cannot be undone', async () => {
    expect(card(await session(true).handle({ type: 'submit', text: 'log it in KAN' })).card.final).toBe(true);
    expect(card(await session().handle({ type: 'submit', text: 'log it in KAN' })).card.final).toBeFalsy();
  });
});
