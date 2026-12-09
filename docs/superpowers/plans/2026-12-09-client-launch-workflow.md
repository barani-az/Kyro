# Client Launch Workflow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/automate` → Client launch: start a launch from a welcome email, then send tracking docs, request test data, log the client's reply and close, each on request and each confirmed on a card.

**Architecture:** Pure helpers in `src/core/launch.ts` (parse the welcome email, read and write the ticket's "## Client" section, next step from labels, templates). A `LaunchConnector` (`src/core/connectors/launch.ts`) wraps the Jira and Microsoft 365 connectors and runs steps 2–5 through the existing questionnaire → card → `executePlan` path, so every write is confirmed and audited. Step 1 uses the existing ticket flow with a prepared draft. Progress lives in Jira labels.

**Tech Stack:** TypeScript, Vitest, MCP fakes in `tests/helpers`.

**Spec:** `docs/superpowers/specs/2026-12-09-client-launch-workflow-design.md`

## Global Constraints

- Labels: `kyro-launch`, `launch-docs-sent`, `launch-data-requested`, `launch-reply-logged`.
- Open launches: JQL `labels = kyro-launch AND statusCategory != Done`.
- Welcome search default: `Ready to get your program live`.
- Templates: `config/launch-templates.json`, overridden by `data/launch-templates.json`; placeholders `{client}`, `{ticket}`, `{codes}`, `{sender}`.
- Email size: files over 3 MB in total are not attached; they are listed and the ticket link is added.
- The launch connection has `confirmAlways: true`; auto-create never applies.
- The recipient is read only from the ticket's "## Client" section.
- No AI call is used to read the welcome email or to choose a step.

## Review Focus

- A welcome email whose To holds only our own addresses (sent internally): no client address, Kyro must ask, never guess.
- A ticket whose "## Client" email was edited by hand to something that is not an address: the card must not be confirmable.
- A launch ticket with no comments yet: step 2 says there is nothing to send instead of sending an empty email.
- A ticket with no assignee: step 4 still comments, without a mention, and says so on the card.
- Files larger than the limit: listed as not attached, email still sends with the link.

---

### Task 1: Launch helpers and templates

**Files:**
- Create: `src/core/launch.ts`, `config/launch-templates.json`
- Test: `tests/launch.test.ts`

**Interfaces:**
- Produces:
  - `interface LaunchDetails { contact?: string; clientEmails: string[]; mid?: string; board?: string; specialist?: string; manager?: string }`
  - `parseWelcome(text: string, recipients: string[], ownDomains: string[]): LaunchDetails` (recipients minus own domains, deduplicated, lower-case)
  - `clientSection(d: LaunchDetails): string` → markdown starting `## Client` with lines `Contact:`, `Email:`, `MID:`, `Project board:`, `Technical specialist:`, `Launch manager:` (blank when unknown; `Email:` only when exactly one)
  - `readClient(description: string): { email?: string; contact?: string; mid?: string; board?: string }`
  - `type LaunchStep = 'docs' | 'data' | 'reply' | 'close'`; `nextStep(labels: string[]): LaunchStep`
  - `STEP_LABEL: Record<'docs' | 'data' | 'reply', string>`
  - `interface LaunchTemplates { docs: { subject: string; body: string }; data: { subject: string; body: string } }`; `loadTemplates(files: string[]): LaunchTemplates` (first existing file wins); `fill(t: string, vars: Record<string, string>): string` (unknown placeholders left as they are)

- [ ] **Step 1: Write the failing tests** — `parseWelcome` on the template text from the spec with To `['jane@acme.example', 'me@artizent.example']`, own domain `artizent.example` → `{ contact: 'Jane', clientEmails: ['jane@acme.example'], mid: '12345', board: 'https://board.example/acme', specialist: 'Ravi K', manager: 'Priya N' }`; only own addresses → `clientEmails: []`; `readClient(clientSection(d))` round-trips; `readClient` of `Email: not-an-address` → no email; `nextStep([])` = `'docs'`, `['launch-docs-sent']` = `'data'`, `+'launch-data-requested'` = `'reply'`, `+'launch-reply-logged'` = `'close'`; `fill('Hi {client} {x}', { client: 'Jane' })` = `'Hi Jane {x}'`; `loadTemplates` reads the committed file and prefers an override.
- [ ] **Step 2: Run** `npx vitest run tests/launch.test.ts` → FAIL (module missing).
- [ ] **Step 3: Implement** with line regexes on the template phrases in the spec's table; write `config/launch-templates.json` (docs email lists `{codes}` and says files are attached; data email lists shipping address, coupon code, cancellation rules, testing guidelines, test-order time window).
- [ ] **Step 4: Run** → PASS.

### Task 2: Microsoft 365 — recipients and sending files

**Files:**
- Modify: `src/core/connectors/ms365.ts`, `src/core/connectors/contract.ts` (`SourceContent.to?: string[]`), `tests/helpers/fakeMs365.ts` (a welcome mail with `toRecipients`; `send-mail` records its arguments)
- Test: `tests/ms365.test.ts`

**Interfaces:**
- Produces: `read('email', id)` also returns `to` (To and Cc addresses); `sendMail(m: { to: string; subject: string; body: string; files: { name: string; contentType: string; bytes: Buffer }[] }): Promise<void>` with `confirm: true` and Graph `fileAttachment` entries (`@odata.type`, `name`, `contentType`, `contentBytes` base64).
- Exports `MAX_ATTACH_BYTES = 3 * 1024 * 1024`.

- [ ] **Step 1: Failing tests** — reading the welcome mail gives `to: ['jane@acme.example', 'me@artizent.example']`; `sendMail` with one file sends one `fileAttachment` with the right base64.
- [ ] **Step 2: Run** → FAIL. **Step 3:** implement (add `toRecipients`, `ccRecipients` to `select`). **Step 4:** PASS.

### Task 3: Jira — launch issues, comments, files, labels, closing

**Files:**
- Modify: `src/core/connectors/rovo.ts`, `tests/helpers/fakeRovo.ts` (issues gain `labels`, `assignee`, `description`, `comments`, `attachments`; tools `listJiraIssueComments`, `downloadJiraIssueAttachment`, label edits through `editJiraIssue`)
- Test: `tests/rovo.test.ts`

**Interfaces:**
- Produces on `RovoJiraConnector`:
  - `launches(): Promise<{ key: string; summary: string; labels: string[] }[]>`
  - `issueDetail(key: string): Promise<{ key: string; summary: string; description: string; labels: string[]; assignee?: { id: string; name: string }; url: string }>`
  - `comments(key: string): Promise<{ text: string; attachments: { id: string; name: string; contentType: string; size: number }[] }[]>` oldest first; attachments are those the comment references, else none
  - `ticketFiles(key: string)` → the same attachment shape for every file on the issue
  - `downloadFile(key: string, id: string): Promise<Buffer>` — reads the address out of the returned command like `attach` does; only `https://api.media.atlassian.com/` is accepted
  - `addLabel(key: string, label: string): Promise<void>`
  - `comment(key: string, text: string, mentionAccountId?: string): Promise<void>` (public wrapper of `postComment`)
  - `close(key: string): Promise<string>` → transitions to the first transition whose target status category is Done; returns its name; throws when there is none

- [ ] **Step 1: Failing tests** for each method against the fake, including: `launches()` excludes a Done issue and one without `kyro-launch`; `downloadFile` refuses a command pointing elsewhere; `close` throws when no Done transition exists.
- [ ] **Step 2–4:** run, implement, pass.

### Task 4: The launch connection (steps 2–5)

**Files:**
- Create: `src/core/connectors/launch.ts`
- Test: `tests/launchFlow.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces: `class LaunchConnector implements Connector` with `manifest = { type: 'launch', keywords: [], idPatterns: [], confirmAlways: true }`, constructor `(jira: RovoJiraConnector, mail: Ms365Connector, templates: LaunchTemplates)`, and `prepare(step: LaunchStep, key: string): Promise<Understanding>` which reads the ticket and returns the hints for the card.
- Schemas by `ctx.action`:
  - `docs`: `ticket`, `to` (pattern email), `subject`, `body`, `files` (read-only text: names, or "none"); title "Send the tracking docs?", button "Send to client".
  - `data`: `ticket`, `to`, `subject`, `body`; title "Ask the client for test data?".
  - `reply`: `ticket`, `email` (x-lookup `email`, from the client since the request), `comment`, `notify` (assignee name, read-only); title "Log the client's reply?".
  - `close`: `ticket`; title "Close this launch?", button "Close ticket".
- `execute`: docs → download files (skip over `MAX_ATTACH_BYTES`, add the ticket link to the body), `sendMail`, comment "Tracking docs sent to {to} on {date}", `addLabel('launch-docs-sent')`; data → send, comment, label; reply → read the email, comment its text with the assignee mentioned, attach its files to the ticket, label; close → `close(key)`.
- Warnings on the card: missing client email; no comment found (step 2 not confirmable: `errors`); unassigned ticket (no mention); files not attached and why.

- [ ] **Step 1: Failing tests** — one per step through a `Session` with the fakes (confirm sends exactly one email to the ticket's client address, adds the label and the comment); docs with no comments → card has an error and nothing is sent; edited invalid address → not confirmable; unassigned → comment without mention and a warning; oversized file → not attached, link in body.
- [ ] **Step 2–4:** run, implement, pass.

### Task 5: `/automate` in the conversation and the window

**Files:**
- Modify: `src/core/session.ts`, `src/server/app.ts` (build the launch connection when both Jira and Microsoft 365 are connected; settings `welcomeSearch`, `ownDomains`, `launchProject` from `.env` as `LAUNCH_WELCOME_SEARCH`, `OWN_DOMAINS`, `LAUNCH_PROJECT`), `src/renderer/index.html` (`/automate` in `COMMANDS`), `README.md`
- Test: `tests/launchFlow.test.ts`

**Interfaces:**
- Consumes: `LaunchConnector`, `parseWelcome`, `clientSection`, `nextStep`.
- `SessionDeps.launch?: { connector: LaunchConnector; welcomeSearch: string; ownDomains: string[]; project?: string }`.
- `/automate` → question "Which workflow?" → `Client launch` → question listing `Start a new launch` and each open launch labelled `KEY summary`, detail `next: <step>` → picking a launch asks the step (next first) → `startFlow(…, launchConnection, await prepare(step, key))`.
- Start: list emails matching `welcomeSearch` (as the email picker does), read the picked one, `parseWelcome(text, to, ownDomains)`, then `toTicketTool` with summary `Launch: <contact or subject>`, description `clientSection(...)` plus the email's text, labels `kyro-launch`, project `project` when set. Always confirmed (conversational).
- Typed by rule: `send (the )?tracking docs for KEY`, `request test data for KEY`, `log the (client'?s )?reply for KEY` start that step for KEY.
- Without both connections, `/automate` says which one to connect.

- [ ] **Step 1: Failing tests** — the full walk with fakes: start from the welcome mail → card with the "## Client" section and label → confirm → `/automate` lists it with `next: send tracking docs` → each step in turn → closed launch no longer listed; typed "send the tracking docs for KAN-50" opens that card; `/automate` without Microsoft 365 names it.
- [ ] **Step 2–4:** run, implement, pass; then `npm test`, `npx tsc --noEmit` (only the known `demo.js` error), `node scripts/build.mjs`.
- [ ] **Step 5:** README section "Client launch (/automate)"; `docs/decisions.md` entry: no AI reads the welcome email; recipients only from the ticket.
