import fs from 'node:fs';
import path from 'node:path';
import { Ajv } from 'ajv';
import type { Connection } from './connectors/contract.js';
import { log } from './log.js';
import { privateDir, privateFile } from './private.js';
import { maskDeep } from './secrets.js';
import type { ConfirmationCard, ExecResult, Fields, JsonSchema, PlanStep } from './types.js';

const ajv = new Ajv({ allErrors: true, strict: false });

export interface Plan {
  step: PlanStep;
  card: ConfirmationCard;
  /** Empty when the draft passes the tool's schema. */
  errors: string[];
}

/** Check the draft against the tool's schema and build the confirmation card. */
export function buildPlan(conn: Connection, fields: Fields, schema: JsonSchema): Plan {
  const params = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.id]));
  const validate = ajv.compile(schema);
  validate(params);
  const errors = (validate.errors ?? []).map((e) =>
    e.keyword === 'required' ? `${e.params.missingProperty} is required` : `${e.instancePath.slice(1)} ${e.message}`,
  );

  const props: Record<string, JsonSchema> = schema.properties ?? {};
  const rows = Object.keys(props)
    .filter((k) => fields[k])
    .map((k) => ({
      field: k,
      title: String(props[k].title ?? k),
      value: fields[k].label,
      id: fields[k].id,
      assumed: Boolean(fields[k].assumed),
    }));

  const warnings: string[] = [];
  if (conn.connector.manifest.basic) warnings.push('Basic connection: values could not be looked up, only checked against the schema.');
  // A change to an existing issue says so itself (`x-live`); otherwise this is a new issue.
  if (conn.connector.manifest.live) warnings.push(schema['x-live'] ?? `This creates a real issue on ${conn.connector.manifest.live}.`);
  if (conn.readOnly) warnings.push('This connection is read-only, so nothing can be created.');
  warnings.push(...((schema['x-warnings'] ?? []) as string[]));

  return {
    step: { connectionId: conn.id, op: 'create', params },
    card: {
      title: schema.title ?? `Create this ticket on ${conn.name}?`,
      connectionName: conn.name,
      rows,
      warnings,
      button: schema['x-button'] ?? (conn.connector.manifest.live ? 'Create real ticket' : 'Create ticket'),
      ...(conn.connector.manifest.confirmAlways ? { final: true } : {}),
      guard: Boolean(schema['x-guard'] || conn.connector.manifest.live),
      ...(schema['x-many'] ? { many: String(schema['x-many']) } : {}),
    },
    errors,
  };
}

export interface AuditEntry {
  at: string;
  connection: string;
  request: string;
  step: PlanStep;
  result: ExecResult;
  /** When an assignee was suggested: who was ranked, and who the user went with. */
  suggestion?: { suggested: string[]; chosen: string };
}

const DAY = 86_400_000;

/**
 * Local log of every write: connection, request, approved plan and result. Only this user can read it, secrets are
 * hidden in it, and entries older than `keepDays` (90 by default) are dropped each time the app starts, because
 * requests and email text should not be kept for ever.
 */
export class AuditLog {
  constructor(private file: string, opts: { keepDays?: number } = {}) {
    privateDir(path.dirname(file));
    this.prune(opts.keepDays ?? 90);
    privateFile(file);
  }
  /** Rewrites the file without entries older than `days` (and without damaged lines, which can't be dated). */
  private prune(days: number) {
    if (!fs.existsSync(this.file)) return;
    const cutoff = Date.now() - days * DAY;
    const lines = fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean);
    const kept = lines.filter((l) => {
      try {
        return Date.parse((JSON.parse(l) as AuditEntry).at) >= cutoff;
      } catch {
        return false;
      }
    });
    if (kept.length === lines.length) return;
    const next = `${this.file}.tmp`;
    fs.writeFileSync(next, kept.map((l) => `${l}\n`).join(''), { mode: 0o600 });
    fs.renameSync(next, this.file); // a crash midway leaves the old file whole
    log('audit', `dropped ${lines.length - kept.length} entries older than ${days} days`);
  }
  write(entry: AuditEntry) {
    fs.appendFileSync(this.file, JSON.stringify(maskDeep(entry)) + '\n', { mode: 0o600 });
  }
  list(limit = 50): AuditEntry[] {
    if (!fs.existsSync(this.file)) return [];
    return fs
      .readFileSync(this.file, 'utf8')
      .split('\n')
      .filter(Boolean)
      // A half-written or damaged line is skipped, so one bad line can't take down history and every request.
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as AuditEntry];
        } catch {
          return [];
        }
      })
      .slice(-limit)
      .reverse();
  }
}

/** Runs an approved plan. Refuses on read-only connections and records every attempt. */
export async function executePlan(
  conn: Connection,
  plan: Plan,
  request: string,
  audit: AuditLog,
  suggestion?: AuditEntry['suggestion'],
): Promise<ExecResult> {
  let result: ExecResult;
  if (conn.readOnly) {
    result = { ok: false, error: 'This connection is read-only.', retryable: false };
  } else if (plan.errors.length) {
    result = { ok: false, error: `Not sent: ${plan.errors.join('; ')}`, retryable: false };
  } else {
    try {
      result = await conn.connector.execute(plan.step);
    } catch (e) {
      result = { ok: false, error: (e as Error).message, retryable: true };
    }
  }
  audit.write({ at: new Date().toISOString(), connection: conn.name, request, step: plan.step, result, ...(suggestion ? { suggestion } : {}) });
  log('write', `${conn.name}: ${result.ok ? `done ${result.stamp ? `${result.stamp} ` : ''}${result.id}${result.url ? ` ${result.url}` : ''}` : `NOT done: ${result.error}`}`);
  return result;
}
