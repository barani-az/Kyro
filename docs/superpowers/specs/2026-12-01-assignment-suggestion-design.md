# Design: assignee suggestions

1 December 2026. **First version built, on sample data.** All names, clients and numbers are made up.

Not built yet: reading open and solved ticket counts from Jira, and client labels. The first version takes every count from the data file.

## Why

A task can go to the person raising it or to a teammate. Kyro should help choose well, show its reasons, and leave the decision to the user.

Today Kyro sets an assignee only when the user names one or says "me" (`rovo.ts`, `lookup('user')`).

## Goals

- Rank the user and teammates using: service level, network, priority client, client region, staff availability, team workload, past tickets for the client, task complexity.
- Show why each person is ranked where they are.

## Not goals

- No automatic assignment.
- No AI choosing or ranking people.
- No performance scoring or reporting on staff.

## Approaches considered

| Approach | Good | Bad | Choice |
|---|---|---|---|
| Fixed rules and weights in code | Explainable, testable, private | Weights need tuning | **Chosen** |
| Ask the AI to choose | Quick to try | Sends staff and client data out, hard to explain, breaks the current rule | No |
| Learn from past assignments | May improve over time | Needs lots of clean history, repeats old habits | Later, if ever |

## What the user sees

The user presses **Suggest assignee** on a draft, or asks "who should take this?". Kyro answers in the chat:

```
I looked at the team for this ticket (sample data, not your real team).
Task: Acme (Gold, India, 4-hour response), network task, Medium complexity.

1. Priya (score 86): 3 open tickets, solved 4 for Acme, same region
2. Me (score 54): 7 open tickets, solved 1 for Acme, same region
3. Ravi (score 51): 1 open ticket, solved 0 for Acme, same region

Not suggested: Arun (no network skill), Meena (on leave), Sara (too many open tickets)

I recommend Priya: most Acme tickets solved, same region as the client.
Say "go ahead" to assign Priya, name someone else, or say "leave unassigned".
```

- Replies are read by rule: "go ahead", a name or number, "assign to me", "leave unassigned", "someone else".
- Client, network and complexity can be corrected in words, for example "make it high complexity".
- Any other sentence is treated as a change to the draft.
- The chosen person appears on the confirmation card. Nothing is created until the user confirms.
- If the user already named someone, Kyro keeps that person and only warns.
- Creating without asking never assigns a suggested person.

## How ranking works

### Step 1: what the task needs

| Input | Effect |
|---|---|
| Service level and priority client | The task is **urgent** if the client is Gold or the response time is 8 hours or less. This changes the weights. |
| Client region | Compared with each person's region |
| Network | If yes, only people with the network skill |
| Complexity | Required level: Low 1, Medium 2, High 3 |

Service level and client priority describe the task, not a person, so they change the weights instead of scoring anyone.

### Step 2: remove people who should not be suggested

- Away today
- Network task and no network skill
- High complexity and level 1
- 10 or more open tickets

Each removed person is listed with the reason. If nobody is left, show everyone with their warnings.

### Step 3: score the rest, out of 100

| Factor | Value from 0 to 1 | Normal weight | Urgent weight |
|---|---|---|---|
| Workload | 1 − open tickets ÷ 10 | 35 | 20 |
| Past tickets for client | solved ÷ 5, at most 1 | 30 | 40 |
| Region | 1 if same, otherwise 0 | 15 | 25 |
| Level fit | level ÷ required level, at most 1 | 20 | 15 |

- A factor with no data is left out, the other weights are scaled up to 100, and the screen says "unknown".
- Equal scores: fewer open tickets first, then name.
- Weights and limits are settings. These values are starting guesses.

## Sample data

```json
{
  "clients": [
    { "key": "acme", "name": "Acme", "tier": "Gold", "region": "India", "responseHours": 4 }
  ],
  "team": [
    { "name": "Me",    "level": 2, "region": "India", "network": true,  "away": false },
    { "name": "Priya", "level": 3, "region": "India", "network": true,  "away": false },
    { "name": "Arun",  "level": 2, "region": "UK",    "network": false, "away": false },
    { "name": "Meena", "level": 3, "region": "India", "network": true,  "away": true }
  ],
  "tickets": {
    "Me":    { "open": 7, "solvedForClient": { "acme": 1 } },
    "Priya": { "open": 3, "solvedForClient": { "acme": 4 } },
    "Arun":  { "open": 2, "solvedForClient": {} },
    "Meena": { "open": 4, "solvedForClient": { "acme": 2 } }
  }
}
```

The full set is in [config/assignment.sample.json](../../../config/assignment.sample.json): 3 clients, 6 people and 6 test tasks with expected results. It adds Ravi (level 1) and Sara (11 open tickets), who are both removed from the example below.

### Worked example

Task: "VPN keeps dropping for Acme users". Urgent, network, High.

| Person | Workload | Past | Region | Level | Total |
|---|---|---|---|---|---|
| Priya | 0.7 × 20 = 14 | 0.8 × 40 = 32 | 25 | 15 | **86** |
| Me | 0.3 × 20 = 6 | 0.2 × 40 = 8 | 25 | 0.67 × 15 = 10 | **49** |

## Parts to build

| Part | Job |
|---|---|
| `src/core/assignment.ts` | A pure function: task needs + people → ranked and removed lists with reasons |
| Settings file | Clients, team, weights. Starts from the sample data; each person maps to a Jira account ID |
| Jira connector | Count a person's open tickets and solved tickets for a client, using JQL |
| `session.ts` | The "Suggest assignee" step and warnings |
| Window | The list and buttons |
| Audit log | Who was suggested and who was chosen |

**Where the data comes from**

| Data | First version | Later |
|---|---|---|
| Client tier, region, response time | Settings file | Jira Service Management or CRM |
| Which client a ticket is for | A Jira label such as `client-acme` | A Jira field |
| Level, region, network skill | Settings file | HR or team directory |
| Availability | `away` in the settings file | Leave or shift calendar |
| Open and solved tickets | Jira | Jira |

## Privacy

- Staff and client data stay in code and are **not sent to the AI**.
- Add an entry to `docs/decisions.md`: Kyro reads other people's ticket counts and holds availability and level.
- Get agreement from managers and HR before using real staff data. "Level" is sensitive, and users should not see it as a rating.
- The real settings file is not committed to git.

## If something fails

- Jira search fails: rank with what is known and say what is missing.
- Client not recognised: ask the user to pick one or continue without it.
- Person not found in Jira: do not offer them, and name the setup problem.

## Tests

- The worked example gives Priya 86 and Me 49.
- Each removal rule, and the case where everyone is removed.
- Missing data rescales the weights.
- A named assignee is never replaced.
- No staff or client data appears in anything sent to the AI.

## Assumptions to confirm

1. "Network" means the person needs networking skills.
2. Tickets can carry a client label.
3. Kyro does not know the client until the user picks one or types its name.
4. Region is a simple same or different match, without time zones.
5. The weights and limits are reasonable starting points.
