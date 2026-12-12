<img src="assets/icons/kyro.png" width="96" alt="Kyro logo">

# Kyro

**A desktop assistant that turns plain requests into real work in Jira and Microsoft 365.**

Press a hotkey, type what you need in your own words ("the login page throws a 500, nobody can
sign in"), and Kyro drafts the ticket, fills in the right fields, asks only about what it can't work
out, and shows you a card to confirm. It does the same for Jira updates, To Do tasks, emails and
meetings. Nothing is created or sent until you confirm.

Kyro runs as a tray app on **Windows and macOS**. It uses Google Gemini to understand requests,
Atlassian's Rovo MCP server for Jira, and Microsoft Graph (through an MCP server) for Outlook,
Calendar, To Do and Teams.

---

## What Kyro can do

### Create Jira tickets from anything
- **From a chat message.** Describe the problem in plain words. Kyro writes a proper ticket with a
  clear title and description (context, what happens, expected behaviour, impact and things to
  check), and picks the type and priority. It never invents facts you didn't give.
- **From a screenshot.** Say "I'm getting an error on this page, can you log it?". Kyro asks for
  permission, takes a screenshot, reads the error from it and drafts the ticket. The screenshot is
  attached to the ticket. A screenshot sent on its own, with no request, gets an explanation and an
  offer to make a ticket, not a ticket straight away.
- **From an email or a Teams chat.** "Make a ticket from Roshan's mail" lists the matching emails and
  marks the ones with attachments. Pick one, and the ticket gets the email's files and links.

### Put every detail where it belongs
- Anything you mention goes into the matching Jira field, not into the description. That includes
  assignee ("assign it to me" works), due date ("deadline is Friday"), priority, labels, story points,
  start date and parent epic.
- "Notify Roshan in the comments" posts a comment with an **@mention**, so Jira notifies him.
- Values are checked against your real Jira data: projects, issue types, people, allowed priorities
  and valid parent issues. If something doesn't match, Kyro offers the real choices.

### Keep Jira up to date
- Change the status of an issue ("move SCRUM-23 to Done"). Only the moves Jira allows are offered.
- Add comments, with an @mention if you want someone notified.
- Change any field on an existing issue ("push SCRUM-23's due date to the 5th and make it highest").

### Microsoft 365
- **Email:** check mail from someone, open one, reply to it, or send a new email.
- **Calendar:** schedule a meeting from one sentence ("meeting with Roshan on the 30th at 3pm about
  the fix"). With a work account it can add a Teams link.
- **To Do:** create tasks, including one for each of your open Jira tickets, and mark tasks done.
- **Teams** (work or school accounts): post in a channel, message a chat, and make tickets from chats.

### Several things at once
"Mark SCRUM-26 done, comment that it's fixed, and tick off its To Do task" becomes **one card,
confirmed once**, even across Jira and Microsoft 365. Each part reports its own result.

### And also
- A conversation, not a form: change a draft by just saying so ("make it highest", "add that it
  started after yesterday's release").
- **History:** every ticket you created, grouped by day, one click to open it in Jira.
- **Follow-ups:** after a ticket, buttons offer to reply to the reporter, email someone or set a
  reminder.

---

## How it works

```
 you type ─► understand ─► look up ─► ask ─► confirm ─► do it and report
            (Gemini)       (Jira and   (only what's   (a card with     (a link to the result,
                           Microsoft   missing, with  every value)     written to the audit log)
                           365 data)   real choices)
```

1. **Understand.** Gemini works out what you want: a ticket, a change, an email, a question, or
   several things at once. It proposes values; it never writes anything itself.
2. **Look up.** Every proposed value is checked against the tool's real data: your projects, issue
   types, people, statuses, To Do lists and emails.
3. **Ask.** Kyro asks one question at a time, and only for what's missing or doubtful, with real
   choices plus free text.
4. **Confirm.** A card shows exactly what will happen. For a live Jira site it says so, and anything
   that can't be undone (emails, replies, invites) needs a second press.
5. **Do and report.** Kyro acts as you, links the result, and writes it to a local audit log.

### Safety and privacy
- **The AI can't trigger a write.** "Create it" and "cancel" are matched by fixed rules, and every
  write goes through the card (or the *Create without asking* setting, which only applies to complete
  ticket drafts).
- **Emails, replies, invites and Teams messages always show a card** with the exact recipient and
  full text, and the Microsoft 365 server refuses any write the card didn't approve.
- **Screenshots are taken only when you press the button**, and go to the AI only when you send them.
- **Text written by other people is passed to the AI as quoted data**, which it is told never to take
  orders from: emails, chats, Jira issue titles and project names, and text in screenshots.
- **Passwords, keys and tokens are hidden** before anything is sent to the AI, and in the audit log.
- **A link the AI added on its own is pointed out on the card.** A link that isn't in what you typed,
  in the email or in your Jira issues gets a warning, and such a draft is never created without the card.
- **A yes counts only for the card you saw.** If the card changed before your yes arrived, nothing is
  sent and the new card is shown.
- **Sign-in happens on the service's own page**, so Kyro never sees your password.
- **Keys and tokens are never logged.** The audit log (`data/audit.jsonl`) stays on your machine, in a
  folder only your user account can open, and forgets entries after 90 days (`AUDIT_KEEP_DAYS`).
- **Signing out of Jira cancels the sign-in with Atlassian**, so a copy of it stops working too.
  Microsoft offers no way to cancel one app's sign-in, so signing out of Microsoft 365 only removes it
  from this machine; an administrator can end all of a user's sign-ins from Microsoft Entra.
- **The Jira sign-in asks only for Jira permissions** (read, search and change issues). It asks for
  nothing that deletes, and nothing in Confluence, Bitbucket or other Atlassian products.

---

## Setup

### What you need
- **Node.js** (developed on Node 26) and npm.
- **A Gemini API key** from [Google AI Studio](https://aistudio.google.com/). Without one, Kyro falls
  back to simple built-in rules. Free-tier prompts may be used by Google to improve its products, so
  use test data on the free tier.
- **A Jira Cloud site.** A free one is enough.
- **A Microsoft account** (optional): personal (Outlook.com) or work or school. Teams features need a
  work or school account.

### Install and run
```bash
git clone <this repository>
cd Ticket-Triage
npm install
cp .env.example .env      # then put your key in GEMINI_API_KEY
npm run desktop           # builds and starts the tray app
```

Press the hotkey to open Kyro:

| | Default | Fallbacks if another app owns it |
|---|---|---|
| macOS | **⌥Space** | ⌘⇧Space, ⌃⌥Space |
| Windows | **Ctrl+Shift+Space** | Ctrl+Alt+Space, Ctrl+Alt+J |

The terminal prints which hotkey it got. Only one copy runs at a time: quit the old one from the tray
menu before starting a new build.

### Connect Jira
Type `/connect` in Kyro (or choose *Connect…* in the tray menu) and pick **Jira Cloud**. Your browser
opens Atlassian's sign-in page; approve access and you're done. Kyro remembers the connection.

> **Jira space tips:**
> - Use a **Kanban** space. In a Scrum space, new tickets go to the backlog and don't appear on the
>   board until they're added to a sprint.
> - Make sure the workflow starts in **To Do**.
> - Add a **Bug** work type (Space settings → Work types), so bug reports don't have to be filed as
>   tasks.

### Connect Microsoft 365
Type `/connect`, pick **Microsoft 365**, then choose a personal or a work or school account. Kyro shows
a code: *Copy code and open the page*, paste it on Microsoft's page and approve. Kyro asks only for the
permissions it uses:

- Personal: `User.Read Mail.Read Mail.Send Calendars.ReadWrite Tasks.ReadWrite`
- Work or school adds: `People.Read Team.ReadBasic.All Channel.ReadBasic.All Chat.Read ChatMessage.Send ChannelMessage.Send`

Some organisations need an admin to approve the app first. The IT request is written up in
`docs/decisions.md`. Signing in with a different account switches Kyro to that account.

### macOS
- Kyro lives in the menu bar (no Dock icon) and opens over full-screen apps.
- Screenshots need the **Screen Recording** permission (System Settings → Privacy & Security →
  Screen & System Audio Recording). The first try tells you where, then restart the app. While
  developing, macOS lists the app as *Electron*.

### Settings (`.env`)
| Setting | What it does |
|---|---|
| `GEMINI_API_KEY` | Your Gemini key. Required for the AI. |
| `GEMINI_MODEL` | Model to try first. The default is `gemini-3.5-flash-lite`, falling back to `gemini-3.5-flash` and `gemini-2.5-flash`. |
| `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` | Use any OpenAI-compatible provider (Ollama, Groq, OpenRouter) instead of Gemini. |
| `ROVO_READONLY=1` | Jira connection refuses every write. |
| `M365_READONLY=1` | Microsoft 365 connection refuses every write. |
| `M365_TIME_ZONE` | Time zone for meetings, for example `Asia/Kolkata`. The default is this machine's. |
| `M365_CLIENT_ID` | Your own Microsoft Entra app registration. With it, sign-in goes through the browser instead of a code. |
| `LOG` | `info` (default), `debug` (also prompts and tool calls) or `0` (off). |
| `AUDIT_KEEP_DAYS` | How many days the audit log keeps (default 90). Older entries are dropped when the app starts. |

`HOTKEY` (for example `HOTKEY=Control+Shift+K`) and `NO_GLASS=1` (turns off the frosted window) are
currently read from the shell, not from `.env`, so set them on the command line:
`HOTKEY=Control+Shift+K npm run desktop`.

**Create without asking** (tray menu, on by default) creates a complete, valid ticket draft
immediately. Turn it off to always see the card. Emails, replies, invites and messages always show the
card, whatever this setting says.

---

## Using Kyro

| Type or press | What happens |
|---|---|
| any request | Kyro drafts it and asks what it needs |
| `create it` / `cancel` | confirm or drop the current draft |
| `/connect` | connect, reconnect or sign out of Jira or Microsoft 365 |
| `history`, or ⌘H / Ctrl+H | tickets you've created |
| `new`, or ⌘N / Ctrl+N | start a new conversation |
| ⌘V / Ctrl+V, or drag an image in | attach a screenshot |
| Esc | hide Kyro, keeping your place |

Things to try:
- `login page throws a 500 after entering password, nobody can sign in`
- `assign it to me, deadline is friday, and notify roshan in the comments`
- `getting an error on this page, can u log it`
- `make a ticket from roshan's mail and assign it to me`
- `add all my jira tickets to my todo`
- `mark SCRUM-26 done, comment "fixed in the last release" and tick off its todo too`
- `set up a meeting with roshan mon 30th 3pm about the fix`
- `reply to roshan that it's fixed and send the ticket link`

---

### Suggest an assignee

On a ticket draft, press **Suggest assignee** or ask "who should take this?". Kyro ranks the team by fixed rules and replies in the chat with who fits, why, and who it recommends. Say "go ahead" to take the recommendation, name someone else, say "assign to me", or "leave unassigned". You still confirm the ticket card.

It starts with made-up records from `config/assignment.sample.json`, and says so on screen. To use your own, copy that file to `data/assignment.json`, edit it, remove `"sample": true` and restart. Ticket counts come from the file, not from Jira.

### Security notes

- "Create tickets without asking" is off unless you turn it on. Anything drafted from an email or chat always shows a card.
- The desktop app encrypts the Jira sign-in (`data/rovo-oauth.json`) with the operating system's own protection (the Keychain on a Mac, DPAPI on Windows), and encrypts a plain one left by an older version the first time it starts. Developer scripts and `npm run web` can't read an encrypted file; delete it to sign in from them.
- A Jira sign-in made before 12 Dec 2026 still holds every Atlassian permission. Sign out and back in (`/connect`) to get the narrower one.
- When Jira or Microsoft 365 say "too many requests", Kyro waits and tries again (after 1, 2 and 4 seconds). Other failures are never repeated, so a write is not sent twice.
- `npm run web` accepts requests only from its own page. `LLM_BASE_URL` must be https unless the model runs on this machine.

## Development

```bash
npm run web           # the same chat in a browser at http://127.0.0.1:4000
npm test              # unit tests against fake Jira and Microsoft 365 servers, no accounts needed
npm run typecheck
npm run smoke:desktop # launches the app once, checks the window and connections, creates nothing
npm run verify:rovo   # read-only check against your Jira site
npm run mcp:discover  # saves the Rovo server's tool list to data/rovo-tools.json
```

**Logs.** The terminal running Kyro shows a timestamped line for every step: messages and replies
(`[session]`), AI calls (`[llm]`, `[ai]`), every call to Jira and Microsoft 365 with its timing
(`[rovo]`, `[m365]`), every write (`[write]`) and sign-in steps (`[connect]`). Set `LOG=debug` for
prompts and tool arguments. Tokens are redacted.

**Local data** (git-ignored, in `data/` while developing):

| File | Holds |
|---|---|
| `audit.jsonl` | every write Kyro made |
| `connections.json` | which tools you connected (no secrets) |
| `settings.json` | tray settings |
| `rovo-oauth.json` | the Jira sign-in (never share it) |

The Microsoft 365 sign-in is kept in the Microsoft 365 server's own encrypted cache, with its key in
the macOS Keychain.

**Layout**
```
src/core/        the engine: session, advisor (AI), questionnaire, executor, connectors (Rovo, Microsoft 365, MCP)
src/mcp/         sign-in and the Rovo and Microsoft 365 server connections
src/server/      app wiring, /connect, the browser version
src/shell/       the desktop app: window, tray, hotkey
src/renderer/    the chat window
assets/icons/    the logo (kyro.svg), the app icons (.icns, .ico) and the tray icons
tests/           tests; tests/helpers has the fake Jira and Microsoft 365 servers
docs/            decisions, specification and plans
```

---

## Roadmap

**Next: trust and security**
- Rules for what may be sent to the AI, per connection (for example a client's Jira under NDA).
- Show plain-language errors (for example when Microsoft blocks an account from sending), and save an
  unsent reply as an Outlook draft so nothing you wrote is lost.

**Smarter tickets**
- Check for duplicates before creating a ticket, and remember earlier tickets.
- Link issues, add watchers, and add tickets to sprints.
- More than one recipient or attendee per email or meeting.
- Make tickets from Teams channel threads. This needs admin consent.
- Remove passwords and keys from screenshots and logs before they reach the AI or a ticket.

**Ship it**
- Installers for Windows and macOS, with code signing and automatic updates.
- Settings and connections pages, and drafts that survive a restart.
- Run the engine in its own process, restarted if it crashes.

**More tools**
- ServiceNow, GitHub Issues, Azure DevOps and Linear.
- Custom MCP servers added by the user.
- OneDrive.
- Answers from a company knowledge base before a ticket is filed.
- Other ways in: a Teams bot, a browser extension, a web form.

---

## Known limitations
- Microsoft 365 features are tested live with a personal account. Teams features are tested only
  against a fake server so far.
- Personal Outlook.com accounts have strict sending limits. Many emails sent quickly can get the
  account temporarily blocked by Microsoft, which then has to be unlocked at account.live.com.
- Emails and meetings take one recipient or attendee each.
- The Jira sign-in token is stored in a plain file (`data/rovo-oauth.json`) until keychain storage lands.
- `HOTKEY` and `NO_GLASS` work only as shell variables, not from `.env`.

More detail on the design and the open decisions is in `docs/decisions.md` and `docs/spec/`.
