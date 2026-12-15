# AGENTS.md

The connection engine of Your Canvas: it turns websites a person is signed in to into typed operations. Reading is
free; every action waits for the person's approval of exactly that input, enforced in this engine only.

| Rule | Enforced by (rules a check holds whole are not listed) |
|---|---|
| Develop and test against the test webmail (`fixtures/webmail`). Live pages may be read, read-only, in the owner's own signed-in browser: no actions, nothing personal in fixtures | Tests: `test/support/isolate.ts` refuses a socket to another machine (`test/isolate.test.ts`). Outside tests: this line |
| On a real site, load pages only. Submitting a sign-in form is the owner's act alone, also with made-up credentials. Diagnose a sign-in problem from the log of the owner's own attempt | This line |
| Leave every signed-in session, engine machine, Docker container and volume you did not create exactly as it is: no stop, no restart, no write, no copy | Tests: `test/support/isolate.ts` refuses `docker`, `launchctl`, `systemctl` and `security`. Outside tests: this line |
| `docs/decisions.md` holds the owner's decisions; reopening one is the owner's call. Surface a conflict instead of working around it; a new one goes in as "Proposed" | This line |
| Heavy commands (browser suite, image builds, virtual machines) one at a time. Never push to `origin` | This line |
| A change that gives the assistant something new to use (a status, a reason, a kind of source) updates the MCP tools' words in `src/mcp.ts` in the same change, built from the code's own lists where it can be | `test/mcp-words.test.ts` for statuses and reasons; this line for the rest |
