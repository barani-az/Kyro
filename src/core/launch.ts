import fs from 'node:fs';

/**
 * The client launch workflow's rules (docs/superpowers/specs/2026-12-09-client-launch-workflow-design.md).
 * The welcome email is read by fixed rules, never by the AI, and progress is kept as labels on the ticket.
 */

export interface LaunchDetails {
  contact?: string;
  /** The welcome email's recipients that are not ours. Exactly one is needed to email the client. */
  clientEmails: string[];
  mid?: string;
  board?: string;
  specialist?: string;
  manager?: string;
}

export type LaunchStep = 'docs' | 'data' | 'reply' | 'close';
export const LAUNCH_LABEL = 'kyro-launch';
export const STEP_LABEL: Record<'docs' | 'data' | 'reply', string> = {
  docs: 'launch-docs-sent',
  data: 'launch-data-requested',
  reply: 'launch-reply-logged',
};
export const STEP_NAME: Record<LaunchStep, string> = {
  docs: 'send tracking docs',
  data: 'request test data',
  reply: "log the client's reply",
  close: 'close the ticket',
};

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
/** A value still showing the template's placeholder, such as "[MID]", is no value. */
const real = (v?: string) => {
  const t = v?.trim().replace(/[.,;]+$/, '');
  return t && !/^@?\[.*\]$/.test(t) ? t : undefined;
};
const after = (text: string, re: RegExp) => real(text.match(re)?.[1]);

export function parseWelcome(text: string, recipients: string[], ownDomains: string[]): LaunchDetails {
  const ours = ownDomains.map((d) => d.toLowerCase());
  const clientEmails = [...new Set(recipients.map((r) => r.trim().toLowerCase()))].filter((r) => EMAIL.test(r) && !ours.includes(r.split('@')[1]));
  const d: LaunchDetails = {
    contact: after(text, /^\s*Hi\s+(.+?)\s*,?\s*$/im),
    clientEmails,
    mid: after(text, /Merchant Identification Number \(MID\) is listed here:\s*(\S+)/i),
    board: after(text, /project board is linked here:\s*(\S+)/i),
    specialist: after(text, /Technical Implementation Specialist is:\s*([^\n]+)/i),
    manager: after(text, /\bI am\s+([^,\n]+)/i),
  };
  return Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined)) as unknown as LaunchDetails;
}

const LINES: [keyof Omit<LaunchDetails, 'clientEmails'> | 'email', string][] = [
  ['contact', 'Contact'],
  ['email', 'Email'],
  ['mid', 'MID'],
  ['board', 'Project board'],
  ['specialist', 'Technical specialist'],
  ['manager', 'Launch manager'],
];

/** The ticket's "## Client" section. Later steps read the client's address only from here. */
export function clientSection(d: LaunchDetails): string {
  const { clientEmails, ...rest } = d;
  const values: Record<string, string | undefined> = { ...rest, email: clientEmails.length === 1 ? clientEmails[0] : undefined };
  return ['## Client', ...LINES.map(([k, label]) => `${label}: ${values[k] ?? '(not found)'}`)].join('\n');
}

export function readClient(description: string): { email?: string; contact?: string; mid?: string; board?: string } {
  const section = description.split(/^## Client\s*$/m)[1]?.split(/^## /m)[0] ?? '';
  const line = (label: string) => {
    const v = real(section.match(new RegExp(`^${label}:[ \\t]*(.*)$`, 'mi'))?.[1]);
    return v === '(not found)' ? undefined : v;
  };
  const email = line('Email')?.toLowerCase();
  return { email: email && EMAIL.test(email) ? email : undefined, contact: line('Contact'), mid: line('MID'), board: line('Project board') };
}

export function nextStep(labels: string[]): LaunchStep {
  for (const step of ['docs', 'data', 'reply'] as const) if (!labels.includes(STEP_LABEL[step])) return step;
  return 'close';
}

export interface LaunchTemplates {
  docs: { subject: string; body: string };
  data: { subject: string; body: string };
}

/** The first file that exists wins: a team's own copy in data/, then the committed one. */
export function loadTemplates(files: string[]): LaunchTemplates {
  const file = files.find((f) => fs.existsSync(f));
  if (!file) throw new Error('No launch email templates found (config/launch-templates.json).');
  const t = JSON.parse(fs.readFileSync(file, 'utf8')) as LaunchTemplates;
  if (!t?.docs?.subject || !t.docs.body || !t.data?.subject || !t.data.body) throw new Error(`${file} needs docs and data, each with a subject and body.`);
  return t;
}

export const fill = (template: string, vars: Record<string, string>) => template.replace(/\{(\w+)\}/g, (all, k: string) => vars[k] ?? all);
