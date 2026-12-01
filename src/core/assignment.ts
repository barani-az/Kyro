import fs from 'node:fs';
import { z } from 'zod';

/**
 * Ranks who could take a ticket, by fixed rules (docs/superpowers/specs/2026-12-01-assignment-suggestion-design.md).
 * No model is involved: staff and client data never leave the machine.
 */

const Complexity = z.enum(['Low', 'Medium', 'High']);
export type Complexity = z.infer<typeof Complexity>;

const Weights = z.object({ workload: z.number(), history: z.number(), region: z.number(), fit: z.number() });

const Data = z.object({
  /** True for made-up data, which the app says on screen. */
  sample: z.boolean().default(false),
  rules: z.object({
    urgent: z.object({ tiers: z.array(z.string()), maxResponseHours: z.number() }),
    requiredLevel: z.object({ Low: z.number(), Medium: z.number(), High: z.number() }),
    maxOpenTickets: z.number().positive(),
    solvedCap: z.number().positive(),
    weights: z.object({ normal: Weights, urgent: Weights }),
  }),
  clients: z.array(z.object({ key: z.string(), name: z.string(), tier: z.string().nullish(), region: z.string().nullish(), responseHours: z.number().nullish() })),
  team: z.array(
    z.object({
      name: z.string(),
      /** The signed-in user. */
      self: z.boolean().optional(),
      jiraAccountId: z.string().optional(),
      level: z.number().nullish(),
      region: z.string().nullish(),
      network: z.boolean().default(false),
      away: z.boolean().default(false),
      openTickets: z.number().nullish(),
      solved: z.record(z.string(), z.number()).nullish(),
    }),
  ),
});
export type AssignmentData = z.infer<typeof Data>;
export type Person = AssignmentData['team'][number];
export type Client = AssignmentData['clients'][number];

export interface Task {
  client?: string;
  network: boolean;
  complexity: Complexity;
}

export interface Ranked {
  person: Person;
  score: number;
  /** Set only when nobody passed the checks. */
  warnings: string[];
}

export interface Ranking {
  urgent: boolean;
  unknown: string[];
  ranked: Ranked[];
  removed: { person: Person; reasons: string[] }[];
  /** The best two are too close to call one of them the better choice. */
  similar: boolean;
  nobodyFits: boolean;
}

const SIMILAR_WITHIN = 5;

/** Undefined when there is no file, so the feature is simply off. A file with a wrong shape is an error. */
export function loadAssignment(file: string): AssignmentData | undefined {
  if (!fs.existsSync(file)) return undefined;
  try {
    return Data.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (e) {
    throw new Error(`The assignment file ${file} can't be used: ${(e as Error).message}`);
  }
}

const words = (s: string) => ` ${s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;

/** The client the text names. Two clients named means we can't tell, so the user is asked. */
export function findClient(data: AssignmentData, text: string): Client | undefined {
  const said = words(text);
  const found = data.clients.filter((c) => said.includes(words(c.name)));
  return found.length === 1 ? found[0] : undefined;
}

/** A first guess, which the user can change on screen. */
export function looksNetwork(text: string): boolean {
  return /\b(vpn|network|wi-?fi|firewall|router|switch|dns|dhcp|lan|wan|proxy|bandwidth|connectivity)\b/i.test(text);
}

export function warningsFor(data: AssignmentData, person: Person, task: Task): string[] {
  const out: string[] = [];
  if (person.away) out.push('on leave');
  if (task.network && !person.network) out.push('no network skill');
  if (task.complexity === 'High' && person.level != null && person.level < 2) out.push('level too low');
  if (person.openTickets != null && person.openTickets >= data.rules.maxOpenTickets) out.push('too many open tickets');
  return out;
}

const FACTORS = ['workload', 'history', 'region', 'fit'] as const;
const LABEL = { workload: 'workload', history: 'past tickets', region: 'region', fit: 'level' } as const;

export function rank(data: AssignmentData, task: Task): Ranking {
  const { rules } = data;
  const client = data.clients.find((c) => c.key === task.client);
  const urgent = Boolean(
    client && ((client.tier && rules.urgent.tiers.includes(client.tier)) || (client.responseHours != null && client.responseHours <= rules.urgent.maxResponseHours)),
  );
  const weights = rules.weights[urgent ? 'urgent' : 'normal'];
  const missing = new Set<(typeof FACTORS)[number]>();

  const score = (p: Person) => {
    // Each value is from 0 to 1; one with no data is left out and the other weights are scaled up.
    const values = {
      workload: p.openTickets == null ? undefined : Math.max(0, 1 - p.openTickets / rules.maxOpenTickets),
      history: !client || !p.solved ? undefined : Math.min((p.solved[client.key] ?? 0) / rules.solvedCap, 1),
      region: !client?.region || !p.region ? undefined : p.region === client.region ? 1 : 0,
      fit: p.level == null ? undefined : Math.min(p.level / rules.requiredLevel[task.complexity], 1),
    };
    let sum = 0;
    let total = 0;
    for (const f of FACTORS) {
      const v = values[f];
      if (v === undefined) missing.add(f);
      else {
        sum += v * weights[f];
        total += weights[f];
      }
    }
    return total ? Math.round((sum * 100) / total) : 0;
  };

  const checked = data.team.map((person) => ({ person, reasons: warningsFor(data, person, task) }));
  const passing = checked.filter((c) => !c.reasons.length);
  const nobodyFits = !passing.length;
  const ranked = (nobodyFits ? checked : passing)
    .map((c) => ({ person: c.person, score: score(c.person), warnings: c.reasons }))
    .sort((a, b) => b.score - a.score || (a.person.openTickets ?? 0) - (b.person.openTickets ?? 0) || a.person.name.localeCompare(b.person.name));

  return {
    urgent,
    unknown: FACTORS.filter((f) => missing.has(f)).map((f) => LABEL[f]),
    ranked,
    removed: nobodyFits ? [] : checked.filter((c) => c.reasons.length),
    similar: ranked.length > 1 && ranked[0].score - ranked[1].score <= SIMILAR_WITHIN,
    nobodyFits,
  };
}
