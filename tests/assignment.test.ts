import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findClient, loadAssignment, looksNetwork, rank, warningsFor } from '../src/core/assignment.js';

const FILE = path.resolve('config/assignment.sample.json');
const data = loadAssignment(FILE)!;
const sample = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const person = (name: string) => data.team.find((p) => p.name === name)!;

describe('ranking the sample tasks', () => {
  for (const t of sample.tasks.filter((t: any) => !t.assignedByUser)) {
    it(`${t.id}: ${t.summary}`, () => {
      const r = rank(data, { client: t.client ?? undefined, network: t.network, complexity: t.complexity });
      expect(r.urgent).toBe(t.expected.urgent);
      expect(r.unknown).toEqual(t.expected.unknown);
      expect(r.ranked.map((x) => ({ name: x.person.name, score: x.score }))).toEqual(t.expected.ranked);
      expect(r.removed.map((x) => ({ name: x.person.name, reasons: x.reasons }))).toEqual(t.expected.removed);
    });
  }
  it('says the match is similar only when the best two are close', () => {
    expect(rank(data, { client: 'northwind', network: true, complexity: 'Medium' }).similar).toBe(true);
    expect(rank(data, { client: 'acme', network: true, complexity: 'High' }).similar).toBe(false);
  });
});

describe('ranking with gaps', () => {
  it('leaves out what it does not know and scales the rest up', () => {
    const r = rank({ ...data, team: [{ name: 'Nia', level: 2, network: true, away: false }] }, { client: 'acme', network: false, complexity: 'Medium' });
    expect(r.ranked[0].score).toBe(100); // only level fit is known, and it fits fully
    expect(r.unknown).toEqual(['workload', 'past tickets', 'region']);
  });
  it('shows everyone with their warnings when nobody passes', () => {
    const r = rank({ ...data, team: [person('Meena')] }, { client: 'acme', network: true, complexity: 'High' });
    expect(r.nobodyFits).toBe(true);
    expect(r.ranked.map((x) => [x.person.name, x.warnings])).toEqual([['Meena', ['on leave']]]);
    expect(r.removed).toEqual([]);
  });
});

describe('reading the task', () => {
  it('finds a client named as a whole word', () => {
    expect(findClient(data, 'VPN drops for ACME users')?.key).toBe('acme');
    expect(findClient(data, 'the acmeville office')).toBeUndefined();
    expect(findClient(data, 'Acme and Globex both affected')).toBeUndefined(); // ambiguous: ask
  });
  it('guesses a network task from its words', () => {
    expect(looksNetwork('Office Wi-Fi is slow')).toBe(true);
    expect(looksNetwork('Update the report template')).toBe(false);
  });
  it('warns about a person the user chose', () => {
    expect(warningsFor(data, person('Meena'), { client: 'northwind', network: true, complexity: 'Medium' })).toEqual(['on leave']);
    expect(warningsFor(data, person('Me'), { client: 'acme', network: true, complexity: 'Medium' })).toEqual([]);
  });
});

describe('loading the file', () => {
  const write = (text: string) => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'assign-')), 'a.json');
    fs.writeFileSync(f, text);
    return f;
  };
  it('is off when there is no file', () => expect(loadAssignment(path.join(os.tmpdir(), 'no-such.json'))).toBeUndefined());
  it('refuses a file with a wrong shape', () => expect(() => loadAssignment(write('{"team": 3}'))).toThrow(/assignment/i));
});
