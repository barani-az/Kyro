# Design: the client launch workflow (/automate)

9 December 2026. Draft for approval; nothing is built.

## Why

Launching a client is the same five steps every time, spread over days: a welcome email arrives, a ticket is raised, tracking docs go to the client, test data is requested, and the client's reply is logged for the assignee. Today each step is done by hand. Kyro should do each step when asked, with one confirmation, and remember where every launch is.

## Goals

- `/automate` → **Client launch** → a launch → its next step, done with one confirmation.
- Kyro knows which step each launch has reached, across restarts and across people.
- Email wording lives in templates the team can edit.

## Not goals

- Nothing runs on its own: no inbox or Jira watching in the background. Every step starts from the user.
- No general workflow builder. Other workflows can be added later in the same shape.

## Must never happen

- An email to a client sent without the user confirming its card.
- Docs from one client's ticket sent to another client.
- A launch ticket closed without the user saying so.

## Approaches considered

| Approach | Good | Bad | Choice |
|---|---|---|---|
| A. A fixed "Client launch" workflow in code, progress kept as Jira labels | Quick, predictable, testable; state visible to the team | Another workflow needs code | **Chosen by the user** |
| B. A general workflow builder: describe a routine, Kyro saves and replays it | No code for new workflows | Large; the AI would choose actions, which is hard to make safe for client email | Not now |
| Watching the inbox and Jira in the background | Fewest clicks | Works only while the app runs; acts without being asked | Rejected by the user |

## How it works

### Entry

`/automate` lists workflows (one for now: **Client launch**). Choosing it lists:

```
Client launch
  Start a new launch from a welcome email
  KAN-14  Acme launch        next: send tracking docs
  KAN-17  Globex launch      next: log the client's reply
```

Open launches are found with JQL: `labels = kyro-launch AND statusCategory != Done`. Picking one offers its next step first, plus "Pick another step" (any step can be repeated, for example to resend docs).

Typing works too: "send the tracking docs for KAN-14", "close KAN-14". Typed requests are matched by rule, like assignee suggestions, not by the AI.

### The five steps

Each step ends with a card. Only confirming the card writes anything. After a write, Kyro adds a short comment to the ticket ("Tracking docs sent to client@acme.example on 9 Dec") and the step's label.

| Step | What Kyro does | Label after |
|---|---|---|
| 1. Start | Lists recent emails matching the welcome search (setting `welcomeSearch`, default "Ready to get your program live", the template's opening line). The user picks one. Kyro drafts a ticket from it (the usual ticket flow, project asked unless set), adds the label `kyro-launch`, and writes the launch details into the description (see below). | `kyro-launch` |
| 2. Send tracking docs | Reads the ticket's comments and finds the latest one with attachments or tracking codes. Card: To (client), Subject and Message (from the template, with the comment's text), and the files to attach (that comment's attachments, else all of the ticket's). | `launch-docs-sent` |
| 3. Request test data | Card with the template email asking for shipping address, coupon code, cancellation rules, testing guidelines and a test-order time window. | `launch-data-requested` |
| 4. Log the client's reply | Lists the client's emails since the request. The user picks one. Card: a comment with the reply's text (and its files attached to the ticket) that @mentions the ticket's assignee. | `launch-reply-logged` |
| 5. Close | Card: move the ticket to Done. | (Done) |

### The welcome email and the client's details

The welcome email follows the team's template ("Hi [Client Contact], Ready to get your program live? …"). Kyro reads these from it, by rule, without the AI:

| Detail | Where it is in the template |
|---|---|
| Client contact | "Hi …" |
| Client email address | The email's To recipients that are not from our own domains (setting `ownDomains`). The body has no address |
| MID | "Your Merchant Identification Number (MID) is listed here: …" |
| Project board link | "Your dedicated project board is linked here: …" |
| Technical Implementation Specialist | "Your dedicated Technical Implementation Specialist is: …" |
| Launch Manager | "I am …" |

The ticket's description gets a "## Client" section with these. Anything not found is left blank and shown on the card; if no client address is found, or several, Kyro asks. Later steps read the client address only from the ticket, so it can be corrected there. Every card shows it.

The tracking docs and codes are added to the ticket as Jira comments, as files, text or both; step 2 handles all three.

### Templates

`config/launch-templates.json`, committed and editable: subject and body for the tracking-docs email and the test-data request, with placeholders `{client}`, `{ticket}`, `{codes}`, `{sender}`. A team can override it with `data/launch-templates.json`.

### Building blocks to add

- Jira (Rovo): list an issue's comments with their attachments (`listJiraIssueComments`); download an attachment (`downloadJiraIssueAttachment`, which returns a short-lived address that is read the same careful way as uploads); add and remove labels; read the assignee.
- Microsoft 365: send an email with attachments (Graph `fileAttachment`). Graph refuses messages over about 3 MB this way; larger files are listed on the card as not attachable, with the ticket link instead.
- Session: the `/automate` menu and a `launch` state, like the existing `/connect` and assignee flows.
- Window: `/automate` in the command list.

## Safety

- Emails always show the card (Microsoft 365 already requires it); "create without asking" never applies to this workflow.
- The recipient comes only from the ticket's "## Client" section, never from comment or email text.
- Welcome-email and reply text is quoted as data to the AI, as today, and only when the ticket is drafted.
- Nothing is attached from outside the chosen ticket.

## Tests

Fake Jira and Outlook servers extended with comments, attachment downloads and sending with attachments. One test per step, plus: the card is required for every email; the recipient comes from the ticket; a closed launch drops out of the list; a missing client address is asked for; an oversized file is listed, not sent.

## Answered by the user

- Welcome email: the team's "Welcome mail template" (sample read on 9 December).
- Tracking docs: in the ticket's Jira comments.

## Builder's calls

- Project and issue type: asked when a launch starts, unless the setting `launchProject` is set.
- The client address comes from the welcome email's recipients, because the template's body has none.
- Microsoft 365's email reading adds the To and Cc recipients.

## Left to the builder

- Exact wording of cards and comments.
- How the "## Client" section is parsed.
