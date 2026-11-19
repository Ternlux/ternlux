# EC2 test kit: the signed Ternlux on Windows and Linux

Two throwaway EC2 machines, a clean install of the **released, signed** build on
each, and a checklist with known answers. You can run the checklist by hand
over Remote Desktop, or let Claude Code on your Mac drive the app remotely.

| File | What it is |
|---|---|
| `README.md` | This page: set up the machines, connect, hand it to Claude |
| `CHECKLIST.md` | The tests, with IDs and expected results |
| `AGENT-RUN.md` | The brief Claude Code follows when it runs the checklist remotely |
| `make_kit_data.py` | Builds the test data folder + zip, and `EXPECTED.md` |
| `windows-setup.ps1` | One-time Windows prep: SSH, Python, downloads the installer |
| `linux-desktop-setup.sh` | One-time Ubuntu prep: XFCE desktop + RDP, keyring, Python, the AppImage |
| `start-ternlux-debug.ps1` / `.sh` | Start the installed app with the debug port, for Claude |
| `tunnel.sh` | On your Mac: SSH tunnel to a machine's app (and its RDP on Linux) |

---

## 0. Build the test data (on your Mac, once)

```bash
python3 -m venv /tmp/kitvenv && /tmp/kitvenv/bin/pip install -q duckdb openpyxl fastavro
```

```bash
/tmp/kitvenv/bin/python testing/manual/ec2-test-kit/make_kit_data.py ~/Desktop
```

This writes `~/Desktop/Ternlux Test Kit/` and `~/Desktop/ternlux-test-kit.zip`
(about 9 MB): the four sample tables as CSV, Excel (two sheets), JSON, Parquet
and Avro; `retail.sqlite` and `retail.duckdb`; a 1M-row `sales_1m.csv`; messy
edge files; folders for the file-trigger test; and `EXPECTED.md` with every
answer. The folder name has a space in it on purpose.

---

## 1. AWS basics (once)

1. **Region.** In the EC2 console, top right, pick the region closest to you
   (RDP lag matters more than price here).
2. **Key pair.** EC2 → *Key pairs* → *Create key pair* → name `ternlux-test`,
   type **RSA** (Windows can't decrypt its password with ED25519), format
   `.pem`. It downloads once; move it and lock it down:
   ```bash
   mv ~/Downloads/ternlux-test.pem ~/.ssh/ && chmod 400 ~/.ssh/ternlux-test.pem
   ```
3. **Budget.** Both machines are billed per second while *running*. **Stop**
   them when you're done for the day (disks are kept), **terminate** when the
   round is over. An 8-vCPU / 32 GB machine is roughly $0.40/h on Linux and
   about twice that on Windows (licence included); check the console's price.

---

## 2. Windows machine

### 2.1 Launch

EC2 → *Instances* → **Launch instances**:

| Field | Value |
|---|---|
| Name | `ternlux-win` |
| AMI | **Microsoft Windows Server 2025 Base** (Quick Start tab) |
| Instance type | **m7i.2xlarge** (8 vCPU, 32 GB; enough to run a 4B–8B local model on CPU). `m7i.xlarge` (16 GB) if you skip 8B models |
| Key pair | `ternlux-test` |
| Network settings → Edit | Auto-assign public IP **Enable**. Security group *Create*: allow **RDP (3389)** and **SSH (22)**, both with source **My IP** |
| Storage | **100 GiB gp3** (models are 2–6 GB each, plus the kit) |

Launch, then wait until *Status check* shows **2/2 checks passed** and at least
4 minutes have gone by: the password isn't ready before that.

> Windows Server 2025 is built on the same code as Windows 11 24H2, so the
> installer, SmartScreen, Credential Manager and paths behave the same. If
> you need real Windows 11 it requires your own licence (BYOL) on dedicated
> hosts. Not worth it for this round.

### 2.2 Get the password and connect (the UI part)

1. Select the instance → **Connect** → **RDP client** tab.
2. **Get password** → **Upload private key file** → pick
   `~/.ssh/ternlux-test.pem` → **Decrypt password**. Copy the password; the
   user name is **Administrator**.
3. **Download remote desktop file** (`ternlux-win.rdp`).
4. On the Mac, install **Windows App** from the Mac App Store (Microsoft's RDP
   client, formerly "Microsoft Remote Desktop").
5. Double-click the `.rdp` file → it opens in Windows App → user
   `Administrator`, the password from step 2 → accept the certificate warning
   (it's the instance's self-signed one).
6. **Share the kit with the machine** (optional but easiest): in Windows App,
   right-click the PC → **Edit** → **Folders** → *Redirect folders* → add
   `~/Desktop/Ternlux Test Kit` and `frontend/testing/manual/ec2-test-kit`. In
   Windows they show under **This PC** as *"… on <your Mac>"*. Copy them onto
   the Windows Desktop rather than working from the redirected drive: the app
   should be tested on a local disk.

   *No-client alternative:* EC2 → the instance → Connect → **Fleet Manager
   Remote Desktop** opens RDP in the browser. It needs the instance to have an
   IAM role with `AmazonSSMManagedInstanceCore`, so it's more setup; use it
   only if you can't install Windows App.

### 2.3 Prepare it

In the RDP session: Start → type *PowerShell* → right-click → **Run as
administrator**, then:

```powershell
cd "$env:USERPROFILE\Desktop\ec2-test-kit"
Set-ExecutionPolicy -Scope Process Bypass -Force; .\windows-setup.ps1
```

It installs the OpenSSH server (keyed to your EC2 key pair), Python 3.12 with
pandas/numpy, and downloads `Ternlux-Setup-1.1.0.exe` from the public release,
printing its signature status. **It doesn't install the app**: you do that by
hand, and that's checklist section 1.

Check SSH from the Mac:

```bash
ssh -i ~/.ssh/ternlux-test.pem Administrator@WINDOWS_PUBLIC_IP "hostname; whoami"
```

---

## 3. Linux machine

### 3.1 Launch

| Field | Value |
|---|---|
| Name | `ternlux-linux` |
| AMI | **Ubuntu Server 24.04 LTS** (x86_64) |
| Instance type | **m7i.2xlarge** (or `m7i.xlarge`) |
| Key pair | `ternlux-test` |
| Security group | **SSH (22)** from **My IP** only. RDP goes through the SSH tunnel, so 3389 stays closed |
| Storage | **60 GiB gp3** |

### 3.2 Install a desktop and the app

```bash
scp -i ~/.ssh/ternlux-test.pem testing/manual/ec2-test-kit/{linux-desktop-setup.sh,start-ternlux-debug.sh} ~/Desktop/ternlux-test-kit.zip ubuntu@LINUX_PUBLIC_IP:
```

```bash
ssh -i ~/.ssh/ternlux-test.pem ubuntu@LINUX_PUBLIC_IP 'sudo bash linux-desktop-setup.sh && unzip -q ternlux-test-kit.zip -d ~/Desktop'
```

```bash
ssh -t -i ~/.ssh/ternlux-test.pem ubuntu@LINUX_PUBLIC_IP 'sudo passwd ubuntu'
```

The last command sets the password you'll type at the RDP login (EC2 users
don't have one). The script installs XFCE, xrdp (listening on localhost
only), the GNOME keyring, Python with pandas, Firefox, and downloads
`Ternlux-1.1.0.AppImage` into `~/Downloads`. It deliberately skips `libfuse2`,
`libvulkan1` and any sandbox workaround, because whether the AppImage runs
on a stock desktop is part of the test.

### 3.3 Connect to the desktop

```bash
bash testing/manual/ec2-test-kit/tunnel.sh linux LINUX_PUBLIC_IP ~/.ssh/ternlux-test.pem
```

Leave that running. In Windows App: **+** → **Add PC** → PC name
`127.0.0.1:33890` → user `ubuntu` → connect, choose session **Xorg**, then
type the password you set. You get an XFCE desktop.

---

## 4. Running the tests

`CHECKLIST.md` is the test kit. Work through it on each machine and fill in
the result column, or hand it to Claude (below). Sections marked 👤 need you
in the RDP window: the installer, SmartScreen, native file and save dialogs,
browser sign-in/OAuth, desktop notifications, and "how did that feel".

You will need, per machine:

- One **cloud AI key** (Anthropic, OpenAI or Gemini) for the workflow
  builder. The local-model section also runs the builder on a local model,
  which is the interesting comparison.
- Internet access for model downloads from Hugging Face and the public test
  API (jsonplaceholder). The default security group allows all outbound.

---

## 5. Do you need Claude Code on each machine?

**No. Run it from your Mac. That's the recommended setup.** The project
already has what's needed: `frontend/.mcp.json` registers a Playwright MCP
server that attaches to Ternlux through the Chrome DevTools port
`127.0.0.1:9333`. That's the same mechanism `/qa-run` uses locally. The
tunnel makes the remote app appear on that same port on your Mac:

```
Claude Code (Mac, in frontend/) ──Playwright MCP──▶ 127.0.0.1:9333 ══SSH tunnel══▶ VM: Ternlux --remote-debugging-port=9333
                                └──ssh──────────────────────────────────────────▶ VM shell: files, logs, signature checks
```

Steps:

1. On the VM, **from inside the RDP desktop** (a GUI app started from a bare
   SSH session has no screen to draw on), start the installed app with the
   port open:
   - Windows: `powershell -ExecutionPolicy Bypass -File "$env:USERPROFILE\Desktop\ec2-test-kit\start-ternlux-debug.ps1"`
   - Linux: `bash ~/start-ternlux-debug.sh` (it can also be started over
     SSH: it finds the RDP session's display by itself).
2. On the Mac, quit any local Ternlux running in debug mode (it would hold
   9333), then: `bash testing/manual/ec2-test-kit/tunnel.sh windows WINDOWS_PUBLIC_IP ~/.ssh/ternlux-test.pem`
   (for Linux the tunnel from 3.3 already carries 9333).
3. Check: `curl -s 127.0.0.1:9333/json/version` prints a Chrome/Electron
   version.
4. Open a **new Claude Code session in the `frontend` folder of this repo**
   (the Playwright server is project-scoped, so it loads only there; approve
   it the first time) and say:
   > Run `testing/manual/ec2-test-kit/AGENT-RUN.md` against the Windows machine
   > at WINDOWS_PUBLIC_IP, key `~/.ssh/ternlux-test.pem`.
5. Claude drives the UI, checks results against `EXPECTED.md`, uses `ssh` for
   file-level checks (outputs written, logs, credential files never in
   plain text), stops and asks you whenever a step is 👤, and writes the
   report to `testing/e2e/runs/ec2-<os>-<date>/report.md`.

One machine at a time on 9333. To run both in parallel, start the second
tunnel with `-L 9334:127.0.0.1:9333` and add a second Playwright entry to
`.mcp.json` pointing at 9334.

Why not the alternatives:

- **Claude Code installed on each VM.** It works (`irm https://claude.ai/install.ps1 | iex`
  on Windows, `curl -fsSL https://claude.ai/install.sh | bash` on Linux),
  but it means signing your Claude account in on throwaway machines and
  cloning the repo there, and `testing/e2e/app.sh` and the `qa-run` skill
  assume macOS paths. You'd gain nothing the tunnel doesn't give you.
- **Claude watching the RDP window through computer use** in the desktop
  app. Possible, but it works from screenshots of a remote screen inside a
  window: slow and imprecise. Fine for an occasional "does this look right"
  check, not for the checklist.

The debug port listens on 127.0.0.1 only and is reached through SSH. Never
open 9333 in a security group: anyone reaching it controls the app.

---

## 6. Cleaning up

- Between rounds: **Stop** both instances. The public IP changes on start
  (attach an Elastic IP if that's annoying).
- End of testing: **Terminate** both, delete the `ternlux-test` security
  groups. Revoke or rotate the AI key you used on them.
- Your Ternlux account: the test machines signed in to it. Sign out on each
  before terminating (checklist 1.6).
