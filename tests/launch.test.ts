import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { clientSection, fill, loadTemplates, nextStep, parseWelcome, readClient } from '../src/core/launch.js';

// The team's template, filled in as a real welcome email would be (made-up client).
export const WELCOME = `Hi Jane,
Ready to get your program live? I am Priya N, it's great to meet you! I'll be your Launch Manager and oversee the setup for your affiliate program.
Below is a brief outline of the launch process.
Step 1: Launch Requirements
Please complete our marketing intake form linked below. This must be completed before we can schedule a kickoff call: https://forms.example/intake
Your Merchant Identification Number (MID) is listed here: 12345
Your dedicated project board is linked here: https://board.example/acme
The project board will show a full list of the Technical and Marketing requirements.
Your dedicated Technical Implementation Specialist is: Ravi K
We look forward to working with you!
Best regards,
Priya N Launch Manager Artizent`;

describe('reading the welcome email', () => {
  it('takes each detail from its line, and the client from the recipients', () => {
    expect(parseWelcome(WELCOME, ['Jane@Acme.example', 'me@artizent.example'], ['artizent.example'])).toEqual({
      contact: 'Jane',
      clientEmails: ['jane@acme.example'],
      mid: '12345',
      board: 'https://board.example/acme',
      specialist: 'Ravi K',
      manager: 'Priya N',
    });
  });

  it('finds no client when every recipient is one of ours', () => {
    expect(parseWelcome(WELCOME, ['me@artizent.example', 'ops@ARTIZENT.example'], ['artizent.example']).clientEmails).toEqual([]);
  });

  it('keeps the template placeholders out', () => {
    const blank = 'Hi @[Client Contact]\nYour Merchant Identification Number (MID) is listed here: [MID]';
    expect(parseWelcome(blank, [], [])).toEqual({ clientEmails: [] });
  });
});

describe('the ticket\'s Client section', () => {
  const details = parseWelcome(WELCOME, ['jane@acme.example'], []);
  it('reads back what was written', () => {
    expect(readClient(`Some text\n\n${clientSection(details)}\n\nmore`)).toMatchObject({ email: 'jane@acme.example', contact: 'Jane', mid: '12345', board: 'https://board.example/acme' });
  });
  it('writes no address when there is not exactly one', () => {
    expect(clientSection({ ...details, clientEmails: ['a@x.example', 'b@x.example'] })).toContain('Email: (not found)');
  });
  it('ignores an address that is not one', () => {
    expect(readClient('## Client\nEmail: jane at acme').email).toBeUndefined();
  });
});

describe('the next step', () => {
  it('follows the labels', () => {
    expect(nextStep([])).toBe('docs');
    expect(nextStep(['kyro-launch', 'launch-docs-sent'])).toBe('data');
    expect(nextStep(['launch-docs-sent', 'launch-data-requested'])).toBe('reply');
    expect(nextStep(['launch-docs-sent', 'launch-data-requested', 'launch-reply-logged'])).toBe('close');
  });
});

describe('templates', () => {
  it('fills what it knows and leaves the rest', () => {
    expect(fill('Hi {client}, {x}', { client: 'Jane' })).toBe('Hi Jane, {x}');
  });
  it('loads the committed file, and a team copy first when there is one', () => {
    const own = path.resolve('config/launch-templates.json');
    expect(loadTemplates([own]).data.body).toMatch(/shipping address/i);
    const team = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tpl-')), 't.json');
    fs.writeFileSync(team, JSON.stringify({ docs: { subject: 'D', body: 'd' }, data: { subject: 'T', body: 't' } }));
    expect(loadTemplates([path.join(os.tmpdir(), 'nope.json'), team, own]).docs.subject).toBe('D');
  });
});
