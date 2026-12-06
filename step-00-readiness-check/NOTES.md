# Step 00 Readiness Check Results

## Tool Versions

Recorded from my terminal (PowerShell):

- Node.js: v24.18.0 (meets the "version 24 or later" requirement)
- npm: 11.16.0
- Git: 2.53.0.windows.1
- Wrangler: 4.171.0

## Readiness Results

| Check | Passed? | What I read |
|---|---|---|
| Git and GitHub | Yes | No additional reading was required |
| The terminal | Yes | No additional reading was required |
| Reading TypeScript | Yes | No additional reading was required |
| HTTP, JSON and APIs | Yes | No additional reading was required |
| SQL basics | Yes | No additional reading was required |
| Keeping secrets safe | Yes | No additional reading was required |
| Working with Claude in a Claude project | Yes | No additional reading was required |

All seven checks passed on the first attempt, so no book sections needed a second attempt.

## What I Demonstrated

These are the concepts I explained correctly during the checks, in my own words. NO additional readings just revised my concepts.

### 1. Git and GitHub
- GitHub Desktop is installed and signed in, and I can see the **Changes**, **History** and **Push origin** controls.
- I understand the four ideas: a **commit** is a save point with a message, a **tag** is a fixed name for one commit, a **branch** is a movable pointer (here `main`), and **push** sends my local commits and tags to my fork on GitHub.
- I know how to read a diff in the **Changes** tab before committing, and I commit, tag (`step-00-done`) and push myself. Claude never commits or pushes.

### 2. The terminal
- `node --version` -> v24.18.0, `npm --version` -> 11.16.0, `git --version` -> 2.53.0.windows.1, `npx wrangler --version` -> 4.171.0.
- I set an environment variable with `$env:STOCKROOM_ENV = "dev"`, read it back with `echo $env:STOCKROOM_ENV` (prints `dev`), and it is gone in a new terminal window.
- **Why:** an environment variable belongs to the running terminal session (process). A new terminal is a separate process with its own environment, so it does not inherit the variable.

### 3. Reading TypeScript
- `checkStock({ sku: "A-1", quantity: 2.5 }, url)` returns `{ ok: false, message: "sku and a positive whole quantity are required" }`, because the schema uses `.int().positive()`, so `2.5` fails validation before any request is sent.
- The `await` before `fetch` waits for the promise (the response) before the next line uses it.
- If the stock service answers 404, it returns `{ ok: false, message: "Stock service answered 404" }`, because `res.ok` is false for statuses outside 200 to 299.
- I understand the function validates input first, uses `unknown` so it must validate, returns an explicit `{ ok: boolean; message: string }`, and returns errors as data instead of throwing.

### 4. HTTP, JSON and APIs
- `curl.exe -i https://api.github.com/repos/panaversity/learn-mcp` returned **200 OK**, `Content-Type: application/json; charset=utf-8`, and `"default_branch": "main"`.
- A repo that doesn't exist would return **404 Not Found**.
- Request parts: **GET** retrieves and **POST** creates/sends data; `curl` used GET by default (no method given). In the URL, `api.github.com` is the host and `repos/panaversity/learn-mcp` is the path to the resource.
- `Content-Type` tells the type of the data in the request or response body. GET usually has no body; POST does. JSON (JavaScript Object Notation) is a text format of key/value pairs that many languages can exchange.
- The `Authorization: Bearer <token>` header carries an access token to prove I may use a protected resource. It is safer than putting credentials in a URL, because URLs are stored in history, logs and caches.

### 5. SQL basics  (used my own example for sql)

### Test. Given these tables:

customers                 orders
id | name                 id | customer_id | total
---+---------------       ---+-------------+------
 1 | Karachi Foods        10 |           1 |   300
 2 | Lahore Traders       11 |           1 |   200
                          12 |           2 |    50

SELECT c.name, SUM(o.total) AS sales
FROM customers c
JOIN orders o ON o.customer_id = c.id
WHERE o.total > 100
GROUP BY c.name;

- Query result: **one row — `Karachi Foods | 500`**.
- `WHERE o.total > 100` removes order 12 (total 50), so Lahore Traders has no rows left and does not appear.
- `JOIN orders o ON o.customer_id = c.id` matches each order to its customer (all three orders matched), and `GROUP BY c.name` groups by customer with `SUM(o.total)` adding Karachi Foods' 300 + 200 = 500.
- Keys: `customers.id` is the primary key of `customers`; `orders.id` is the primary key of `orders`; `orders.customer_id` is a foreign key pointing at `customers.id`.

### 6. Keeping secrets safe
- `.gitignore` excludes `.dev.vars` (line 11) and `.dev.vars.*` (line 12), and un-ignores `.dev.vars.example` (line 13).
- Locally a Worker reads `NEON_URL` from `.dev.vars`. In production it is set with `wrangler secret put NEON_URL`.
- If I push a real key by mistake, I **rotate first**: make a new key, revoke the old one, and update the app. Deleting the commit is not enough, because a public fork's key may already have been copied.

### 7. Working with Claude in a Claude project
- My Claude project has my local `learn-mcp` folder and my GitHub fork, and its instructions say never to commit or push. The repo's `AGENTS.md` says the same.
- Claude proposes a plan before acting, and I approve or refuse each command it asks to run.
- The `build-mcp-server` skill is available and can be started.
- Deployment model for a server that Claude and ChatGPT reach over the internet: a **remote MCP server over HTTP (Streamable HTTP at `/mcp`)**. Local stdio servers and MCPB run on the user's machine and are not reachable over the internet.
- At the end, GitHub Desktop shows no commit that I did not make myself.

## Summary

- Checks passed: The terminal, Reading TypeScript, HTTP/JSON and APIs, SQL basics, Keeping secrets safe.
- Partially verified: Working with Claude in a Claude project (skill exists, no Claude commit verified; project setup, plan behavior, permission review, permissions/folders/accounts questions still need confirmation from the Claude app).
- Pending: Git and GitHub (fork and clone verified; diff review, commit `step-00: readiness check`, tag `step-00-done`, and push still to do).
- **Git and GitHub** is pending: fork and clone are verified, but the diff review of `NOTES.md`, the commit (`step-00: readiness check`), the tag (`step-00-done`), and the push are still to be done by me in GitHub Desktop.
- No book reading was required for any check (all passed on the first attempt).
- `README.md` was not modified.


