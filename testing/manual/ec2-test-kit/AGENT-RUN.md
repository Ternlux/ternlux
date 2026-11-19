# Brief for Claude Code: run the EC2 checklist remotely

You are testing the **released, signed** Ternlux installed on a remote EC2
machine (Windows or Linux). You drive its UI through the project's Playwright
MCP server (`.mcp.json`, CDP at `127.0.0.1:9333`), which reaches the remote
app through an SSH tunnel the user has opened. You check files, logs and
processes over `ssh`. The user gives you the OS, the public IP and the key path.

## Before you start

1. `curl -s 127.0.0.1:9333/json/version` must answer, and `/json/list` must
   show a Ternlux page. If not: ask the user to start the app with
   `start-ternlux-debug.ps1` / `.sh` **from the RDP desktop** and to run
   `tunnel.sh`. Do not try to start the GUI app over SSH on Windows (it'd
   run with no desktop).
2. SSH works: Windows `ssh -i KEY Administrator@IP "whoami"` (the shell is
   PowerShell); Linux `ssh -i KEY ubuntu@IP whoami`.
3. Read `CHECKLIST.md` and the machine's `Ternlux Test Kit/EXPECTED.md`
   (`ssh … cat`/`Get-Content`). KIT is `C:\Users\Administrator\Desktop\Ternlux Test Kit`
   on Windows, `~/Desktop/Ternlux Test Kit` on Linux.
4. Record the app version (Settings) and OS build (`[Environment]::OSVersion`
   / `lsb_release -a`).

## Rules

- **Fresh machine, throwaway data.** Create anything you need, named `T-…`.
  Never touch files outside `KIT/outputs` except where a test says so (7.6
  works on a copy).
- **👤 steps:** stop and ask the user to do them in the RDP window
  (installer, SmartScreen, OS file/save dialogs, browser sign-in/OAuth,
  notifications, judgement items). Prefer typing paths into text fields over
  opening a picker. If the user is away, mark them ⏭ and carry on.
- **Never print or copy secrets.** The user types API keys themselves (2.1).
  For 2.2/2.3 check for the key by length/prefix match without echoing it.
- **Ground truth comes from EXPECTED.md**, never from the app. A wrong
  number is ❌ even if the app looks happy.
- **Check outside the app** when a test writes something: list the output
  file over ssh, count its rows (Python is installed on both machines), check
  processes (`Get-Process llama-server`, `pgrep -a llama-server`).
- **Logs:** before each section note the main-process log length
  (`~/ternlux-main.log`, Windows `$env:USERPROFILE\ternlux-main.log`); after
  it, read new lines and record errors against the test ID.
- Screenshots via Playwright for every ❌ and ⚠️, saved under the run folder.
- AI calls cost real tokens. Do the chat sections once per model, not in loops.
- If the app crashes or the CDP connection drops: ask the user to restart it
  with the debug script, reconnect, note it as a finding.

## Order

1 → 2 → 4 → 5 → 6 → 3 (local models, after a cloud baseline exists) → 7 → 8 →
9 → 10 → 11 → 12 → 13. Sections 1 and 2.3–2.4 are mostly 👤.

## Report

Write `testing/e2e/runs/ec2-<windows|linux>-<YYYY-MM-DD>/report.md`:

```
# Ternlux <version> on <OS build>, <instance type>, <date>
Model(s) used: …

## Summary
X ✅  Y ❌  Z ⚠️  W ⏭ ; blocking issues in one line each

## Findings (most severe first)
### <ID> <short title>
What I did · what happened · expected (EXPECTED.md row) · evidence (screenshot, log lines) · OS-specific? (does macOS behave the same)

## Results
<the checklist table with the Result column filled>

## Setup a user needs that the app doesn't explain
```

When both machines are done, add a short `testing/e2e/runs/ec2-compare-<date>.md`:
what differs between Windows, Linux and macOS.
