# Decisions

These are the answers that Task 0 of the MVP plan asks for (`docs/superpowers/plans/2026-10-27-desktop-ai-task-assistant-mvp.md`).
**Decided** means the decision is settled and built.
**Proposed** means the build already works this way, but the project owners need to sign off before a real rollout.

| # | Decision | Status |
|---|---|---|
| 1 | Team language: Electron and TypeScript (Option A) | Decided |
| 2 | LLM provider: Gemini on a paid tier, behind the gateway | Proposed |
| 3 | What data may leave the machine | Proposed |
| 4 | Deletes and bulk edits are blocked | Decided |
| 5 | Jira Cloud sign-in: Rovo's OAuth (no secret), not classic 3LO | Decided |
| 6 | Production model: gemini-3.5-flash-lite, with two fallbacks | Decided |
| 7 | Microsoft 365 through Softeria's ms-365-mcp-server | Proposed |

## 1. Team language: Electron and TypeScript (Option A)

**Decided.**
The spec recommends Option A unless the team mainly writes C#/.NET (Option C) or install size matters most (Option B).
The MVP is built on Option A: the core, the connectors, the desktop shell and 77 tests are TypeScript on Electron 45.

Three parts were deliberately kept smaller than the plan:
- The window is plain HTML, without React.
- The build uses esbuild (`scripts/build.mjs`) instead of electron-vite.
- The audit log is a JSONL file instead of SQLite.

Changing language now means rewriting all the code; only the design would carry over.
Reopen this decision only if the team that will own the app writes C# every day.

## 2. LLM provider: Gemini on a paid tier

**Proposed.**
The plan assumed the Anthropic API.
The build instead uses Google Gemini through Gemini's OpenAI-compatible endpoint (`src/core/llm.ts`), and fails over to another model when one is slow or overloaded.
To switch to any other OpenAI-compatible provider (Ollama, Groq, OpenRouter or a company gateway), change three settings in `.env`: `LLM_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY`.
No code changes are needed.

Conditions:
- **Free tier for synthetic data only.** Gemini's free tier may use prompts to improve Google's products. A rollout with real tickets needs either a paid tier whose terms exclude training on prompts, or a gateway the company has approved.
- **The model is chosen separately,** in decision 6.
- **A provider outage does not stop ticket creation.** Without a key, the app falls back to its built-in rules, so the answers get worse but tickets can still be created.

**Needs sign-off:** which provider and which contract the company approves.

## 3. What data may leave the machine

**Proposed.**
The table lists everything the code sends today.
The rule to approve is: the app sends only this, and anything more needs a new decision here.

| Goes to | What | Where in the code |
|---|---|---|
| The LLM | The request text | `understand.ts`, `advisor.ts` |
| The LLM | The last 10 turns of the current session (what the user and the assistant said) | `session.ts`, `consult` |
| The LLM | The names of the connected tools, up to 12 project keys and names per connection, and today's date | `session.ts`, `context` |
| The LLM | Keys and summaries of the last 5 tickets created, taken from the audit log | `session.ts`, `context` |
| The LLM | An email or Teams chat the user picks to make a ticket from: its sender, subject or chat name, and up to 6,000 characters of text, quoted as data the model must not take orders from | `session.ts`, `fromSource` |
| The LLM | **New, needs sign-off:** while a draft is being discussed, its project, issue type, summary, description and priority (never the assignee or component), and the question the app is asking | `session.ts`, `submit` |
| The LLM | **New, needs sign-off:** a screenshot, only when the user presses **Take a screenshot** (or pastes or drops an image) and then sends it. The image is not redacted, so anything visible in it is sent | `main.ts`, `captureScreen`; `session.ts` |
| Jira or Rovo | Only the values on the confirmation card. With auto-create on, the complete, validated draft is sent instead. | `executor.ts` |
| Microsoft 365 | Only the values on the card (recipient, subject, full message text, time), after the user confirms. Auto-create never applies. | `ms365.ts` |

**Never sent to the LLM:**
- tokens and keys
- people lists and account IDs
- components
- the descriptions of existing tickets
- the rest of the audit log, apart from those 5 summaries

The model does not pick a person, a priority or a component.
Code picks them by checking against the tool's own data (`matcher.ts`, `questionnaire.ts`).

**Stays on the machine:**
- the audit log (`data/audit.jsonl`)
- the Rovo sign-in (`data/rovo-oauth.json`), which roadmap phase 1 moves to Electron safeStorage

**Open, needs the company's rules:**
- A per-connection switch that never sends anything to the LLM, for tools under NDA. This is not built.
- Whether the text a user writes in a ticket may go to a provider outside the company's region.
- Removing secrets from a request before it is sent. This is part of the helpdesk concept and is not built.
- Whether email and chat text may go to the LLM at all. Making a ticket from an email or chat depends on it; without an LLM the app still works, using the subject as the title and the text as the description.

## 4. Deletes and bulk edits: blocked

**Decided.**
The app has no code path that deletes, bulk-edits or transitions an issue.
Connectors can only create: Jira REST uses `POST /rest/api/2/issue`, and Rovo uses `createJiraIssue`.
Any connection can also be made read-only (for example `ROVO_READONLY=1`), which refuses every write.

Two follow-ups keep this true:
- **Rovo scopes:** the Rovo sign-in currently grants every Atlassian scope, including delete. It should request only read, write and search (roadmap phase 1).
- **Generic MCP connector:** it writes with the first tool that is not marked read-only. On a third-party server, that tool could be a delete. Before custom MCP connections ship, pin each one to a named create tool (`toolName`).

## 5. Jira Cloud sign-in: Rovo's OAuth, not classic 3LO

**Decided.**
The spike asked whether Jira Cloud OAuth can work in a desktop app without shipping a client secret.

**The answer:**
- **Classic 3LO: no.** It cannot work without a secret.
- **Atlassian's Rovo MCP server: yes.** It already works in this repo.

**Classic OAuth 2.0 (3LO) apps**, registered in the developer console:
- The token exchange takes a `client_secret`.
- According to developer-community reports and Atlassian's open feature request ECO-283, Atlassian does not accept public clients. PKCE is accepted only alongside the secret, not as a replacement for it.
- There is no device flow either.

So a desktop app would have to do one of two things:
- Ship the secret, which anyone could pull out of the installer.
- Run a hosted broker that holds the secret and exchanges the codes.

**The Rovo MCP server** (`mcp.atlassian.com`) uses OAuth 2.1 with dynamic client registration and PKCE.
Each install registers its own client at its first sign-in, so nothing secret ships with the app.
This is proven in this repo: `src/mcp/remote.ts` registers with `token_endpoint_auth_method: 'none'`, signs in through the system browser and a loopback redirect, and created and read back KAN-4 on a live site.

**What follows from this:**
- **Jira Cloud** connects through Rovo by default. The direct REST connector stays for Data Center (Personal Access Token) and as a fallback for Cloud, with an API token.
- **Site admin:** the site admin may need to allow Rovo MCP access.
- **Scopes:** today the client metadata sends no `scope`, so the sign-in granted every scope. Still to test: whether Atlassian honours a narrower `scope` at registration. This is in roadmap phase 1.
- **Classic 3LO** would come back only if a hosted broker becomes acceptable. That is not planned.
- **Data Center** has its own OAuth 2.0 provider with PKCE. The MVP does not need it, because a Personal Access Token works.

## 6. Production model: gemini-3.5-flash-lite, with two fallbacks

**Decided** for the current provider. If decision 2 changes, this decision is revisited.

**The test:**
- `scripts/evalModels.ts` sends 30 fixed requests through the real reasoning step, once per model.
- The 30 requests are made up but realistic: 14 tickets, 9 questions and 7 vague requests that should get a clarifying question.
- For each model it scores intent, issue type and priority against the advisor's own rubric, and measures latency.
- Run on 2026-11-25:

| Model | Intent | Issue type | Priority | No answer | Median | p90 |
|---|---|---|---|---|---|---|
| gemini-3.5-flash-lite | 30/30 | 13/13 | 11/11 | 0 | 2.0s | 5.5s |
| gemini-3.5-flash | 14/30 | 9/13 | 7/11 | 16 | 4.0s | 38.6s |
| gemini-2.5-flash | 23/30 | 12/13 | 10/11 | 7 | 1.7s | 3.5s |

**What "No answer" means:** a second run of the two flash models got HTTP 429 (quota exceeded) on every call. So the gaps come from the key's per-model quota running out, not from wrong answers. On the requests they did answer:
- gemini-3.5-flash was right every time.
- gemini-2.5-flash missed once: it rated "invoices are being emailed to the wrong customers" as High instead of Highest.

**The choice:**
- Keep gemini-3.5-flash-lite first. It is fully correct, fast, and on this key it was the only model that never ran out of quota. It is already the default in `src/core/llm.ts`.
- Keep gemini-3.5-flash and gemini-2.5-flash as fallbacks. Their answers were correct, but 3.5-flash is slow at p90.

**Limits:**
- These are 30 made-up requests, not real ones.
- The free-tier quota alone rules out real use (decision 2).
- Re-run `npx tsx scripts/evalModels.ts` on about 30 real, anonymised requests once a paid tier is approved, and again whenever the model or the prompt changes.

## 7. Microsoft 365 through Softeria's ms-365-mcp-server

**Proposed.**
The app reaches Outlook, the calendar, To Do and Teams through [ms-365-mcp-server](https://github.com/softeria/ms-365-mcp-server) (MIT), pinned to 0.191.0 and started as a child process over stdio (`src/mcp/ms365Server.ts`).

**Why this server:**
- It works with the MCP client the app already has, so there was no new sign-in code to write.
- It can be limited to the exact tools the app uses (`--enabled-tools`), and sign-in then asks Microsoft only for those permissions. A personal account gets 4, a work account 10. None of them reads files, deletes anything or reads Teams channels.
- It ships a ready-made Microsoft app, so development needs no Entra registration. Our own registration is one setting (`M365_CLIENT_ID`).
- Its write gate (`MS365_MCP_REQUIRE_CONFIRM`) refuses any write without `confirm: true`, which the app sends only after the card is confirmed.

**What follows from this:**
- **It is a community project, not Microsoft's, and it holds the Microsoft tokens.** It needs a security review before a company rollout, and upgrades must stay pinned to exact versions.
- **The Artizent tenant may block the ready-made app.** If so, use our own registration (the Entra request below).
- **The ready-made app only signs in with a code.** Its registration does not accept a browser redirect to this machine ("redirect_uri is not valid", seen on 2026-11-26 with a personal account). Browser sign-in arrives with our own registration.
- **Token key on disk.** npm skipped keytar's native build, so the server keeps its token key in a file next to its cache instead of in the OS keychain. A release build needs keytar built for Electron.

**Needs sign-off:** using a third-party server for Microsoft 365, and the security review.

## 8. Assignee suggestions use fixed rules, on this machine

**Proposed, needs sign-off.** Kyro ranks people for a ticket with fixed rules (`src/core/assignment.ts`). No model takes part: team and client records are never sent to the LLM, and "who should take this?" is matched by rule.

- The records are `data/assignment.json` (not committed) or, without it, the made-up `config/assignment.sample.json`.
- They hold staff availability, level and ticket counts. Managers and HR should agree before real data is used.
- The audit log records who was suggested and who was chosen.
- Nothing is assigned or created without the user confirming.

## 9. Client launch emails: rules, not the AI

The welcome email is read by fixed rules (`src/core/launch.ts`), and steps are chosen by the user or by fixed phrases. The client's address is read only from the ticket's "## Client" section, and is checked again just before sending. Every email shows a card. The welcome email's text goes into the ticket's description; nothing in this workflow is sent to the AI.

## Long-lead items

These items take weeks and need someone with a budget or admin rights.
The requests below are ready to send.
Fill in the owner and the date when each one goes out.

### Code-signing certificate

**Status:** the request is written but has not been placed.
**Owner:** _(to be named)_
**Requested on:** _(not yet)_

**Why it is needed:**
- Windows SmartScreen warns users about unsigned installers.
- Intune deploys a signed MSI.
- Roadmap phase 3 (installer and auto-update) depends on it. electron-builder signs the app during the build.

**Why start now:** Microsoft or the certificate authority (CA) checks the company's legal identity first, and that can take days to weeks.

| Option | Cost (check before buying) | Use it when |
|---|---|---|
| Azure Artifact Signing (formerly Trusted Signing) | About $9.99 a month for up to 5,000 signatures, on a paid Azure subscription | The company is in a supported country. At the last check: the US, Canada, the EU and the UK. |
| OV code-signing certificate from a CA (DigiCert, Sectigo, SSL.com) | A yearly fee | Artifact Signing is not available to the company |

**Recommendation:** use Artifact Signing if the company qualifies, otherwise an OV certificate.

Things to know before buying:
- **Hardware for the key.** Since June 2023, the key for a CA-issued certificate must live on hardware: either a USB token or the CA's cloud signing service. Plan which one the build machine will use.
- **SmartScreen.** Microsoft's guidance treats OV certificates and Artifact Signing the same way, so there is no need to pay extra for EV. With either one, SmartScreen builds reputation as the app gets downloaded.
- **What the buyer needs:** the company's legal name and registered address, and a contact who can answer the verification call or email.

### Microsoft Entra ID app registration

**Status:** the request is written but has not been filed with IT.
**Owner:** _(to be named)_
**Filed on:** _(not yet)_

**Why it is needed:** roadmap phase 2 (Teams, Outlook, To Do and OneDrive) signs users in through Microsoft Entra ID. Development can use the Softeria server's ready-made app (decision 7), but a company rollout should use the company's own registration, set with `M365_CLIENT_ID`.

**What to ask IT for:**
- **Name:** Ticket Triage (desktop)
- **Supported account types:** this organisation only (single tenant)
- **Platform:** Mobile and desktop applications, with the redirect URI `http://localhost`. Browser sign-in returns there (any port is allowed for localhost). The server's ready-made app lacks it, which is why `/connect` falls back to a code without our own registration.
- **Allow public client flows:** Yes. Code sign-in needs it, and the app ships no client secret.
- **Permissions:** delegated permissions only, so the app always acts as the signed-in user. No application permissions.
- **Admin consent:** granted for the whole organisation, so users are not prompted one by one.

| Delegated Microsoft Graph permission | Used for |
|---|---|
| `openid`, `profile`, `offline_access`, `User.Read` | Signing in and staying signed in |
| `People.Read` | Finding the people you work with by name, for recipients and attendees |
| `Mail.Read` | Listing and reading the email you pick to make a ticket from |
| `Mail.Send` | Sending an email or a reply |
| `Calendars.ReadWrite` | Creating a meeting invite |
| `Tasks.ReadWrite` | Creating a To Do task |
| `Team.ReadBasic.All`, `Channel.ReadBasic.All`, `ChannelMessage.Send` | Posting to a Teams channel |
| `Chat.Read`, `ChatMessage.Send` | Reading the chat you pick to make a ticket from, and sending a chat message |

These match what the app requests today (`npx @softeria/ms-365-mcp-server --list-permissions` with the app's tool list).
Later features would add `Files.ReadWrite` (sharing a OneDrive file) and `ChannelMessage.Read.All` (making a ticket from a channel thread, which needs admin consent).

**What to tell IT about the app:**
- It acts only as the signed-in user.
- Every message, email and invite is shown with its exact recipients and full text, and the user confirms it before it is sent.
- Tokens stay on the machine, in the server's encrypted token cache in the user's profile folder.
