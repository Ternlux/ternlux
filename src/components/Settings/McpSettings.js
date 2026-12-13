import React, { useState, useEffect } from 'react';
import { Card, Switch, Button, Typography, Space, Alert, Radio, Input, Tabs, message } from 'antd';
import { ApiOutlined, CopyOutlined, ReloadOutlined, CheckOutlined, StopOutlined } from '@ant-design/icons';

/**
 * Settings → MCP server.
 *
 * Lets AI tools on this computer (Claude Desktop, Claude Code, Cursor…) use
 * Ternlux's connections and local files over MCP. Off by default. The user picks
 * how far a client can reach; the server re-reads the choice on every request,
 * so a change applies immediately. Backed by public/mcp/.
 */

const { Title, Text, Paragraph } = Typography;

const LEVELS = [
  {
    value: 'schema',
    label: 'Schemas only',
    can: [
      'List your connections (names and types, never passwords)',
      'List the tables and columns in each connection',
      'Find files in your folder connections by name, date or column name',
      'Read your workflows, their run history and the Ternlux docs',
    ],
    cannot: ['See any rows', 'Run its own SQL'],
  },
  {
    value: 'data',
    label: 'Read data',
    can: [
      'Everything in "Schemas only"',
      'Run its own read-only SQL on any connection and see the rows',
      'Search inside your local files for a value',
      'Read full run logs',
    ],
    cannot: ['Change, add or delete data — those queries are refused'],
  },
  {
    value: 'code',
    label: 'Read data, execute code and run workflows',
    can: [
      'Everything in "Read data"',
      'Write JavaScript that Ternlux runs — combining connections or calling your saved APIs',
      'Ask to run one of your saved workflows, as saved',
      'You see the code or the workflow, and it runs only when you click Run, every time',
    ],
    cannot: ['Change data through its queries — those are still read-only', 'Create or edit workflows'],
    note: 'The code runs inside Ternlux and can use the API keys saved on your connections, and a workflow\'s Output steps write wherever you set them up. Read the card before you click Run.',
  },
];

const copy = async (text, what) => {
  try { await navigator.clipboard.writeText(text); message.success(`${what} copied`); } catch (_) { message.error('Could not copy'); }
};

// A field showing a masked or summary text copies the real value, whether by
// the Copy button or by selecting the text and pressing Cmd+C.
const copyRealValue = (value) => (e) => {
  e.preventDefault();
  e.clipboardData.setData('text/plain', value);
};

const Field = ({ label, value, display }) => (
  <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 10 }}>
    <Text type="secondary" style={{ width: 110, flexShrink: 0 }}>{label}</Text>
    <Input readOnly value={display || value} onCopy={display ? copyRealValue(value) : undefined}
      style={{ fontFamily: 'monospace', fontSize: 12 }} />
    <Button icon={<CopyOutlined />} onClick={() => copy(value, label)}>Copy</Button>
  </div>
);

/**
 * How to connect each AI app, step by step. Every snippet carries the live
 * address and token, so what the user copies works as pasted. Shown masked;
 * Copy puts the real token on the clipboard.
 */
const maskedToken = (token) => `${token.slice(0, 6)}••••••`;
const mask = (text, token) => (token ? text.split(token).join(maskedToken(token)) : text);

// Selecting snippet text and copying it gives the real token, not the dots: the
// masked token is swapped back, and a selection that cuts into the dots copies
// the whole snippet (half a token is useless).
const copyUnmasked = (code, token) => (e) => {
  if (!token) return;
  const selected = String(window.getSelection() || '');
  if (!selected) return;
  let text = selected.split(maskedToken(token)).join(token);
  if (text.includes('•')) text = code;
  e.preventDefault();
  e.clipboardData.setData('text/plain', text);
};

const Snippet = ({ code, token, label = 'Copy' }) => (
  <div style={{ position: 'relative', margin: '6px 0 12px' }}>
    <pre style={{
      background: '#0f172a', color: '#e2e8f0', borderRadius: 6, padding: '10px 12px', paddingRight: 84,
      fontSize: 12, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: 0,
    }} onCopy={copyUnmasked(code, token)}>{mask(code, token)}</pre>
    <Button size="small" icon={<CopyOutlined />} onClick={() => copy(code, label === 'Copy' ? 'Snippet' : label)}
      style={{ position: 'absolute', top: 6, right: 6 }}>Copy</Button>
  </div>
);

const Step = ({ n, children }) => (
  <div style={{ display: 'flex', gap: 10, marginBottom: 6 }}>
    <Text strong style={{ width: 18, flexShrink: 0 }}>{n}.</Text>
    <div style={{ flex: 1, minWidth: 0 }}>{children}</div>
  </div>
);

function clientGuides(url, token) {
  const claudeCode = `claude mcp add --transport http --scope user ternlux ${url} --header "Authorization: Bearer ${token}"`;
  const codexToml = `[mcp_servers.ternlux]\nurl = "${url}"\nbearer_token_env_var = "TERNLUX_MCP_TOKEN"`;
  const codexEnv = `export TERNLUX_MCP_TOKEN="${token}"`;
  const cursorJson = JSON.stringify({
    mcpServers: { ternlux: { url, headers: { Authorization: `Bearer ${token}` } } },
  }, null, 2);
  const desktopJson = JSON.stringify({
    mcpServers: {
      ternlux: {
        command: 'npx',
        // A literal ${…}: mcp-remote expands it from `env`, so the token stays out of args.
        // eslint-disable-next-line no-template-curly-in-string
        args: ['-y', 'mcp-remote', url, '--header', 'Authorization:${TERNLUX_AUTH}'],
        env: { TERNLUX_AUTH: `Bearer ${token}` },
      },
    },
  }, null, 2);
  // How it sits in a file Claude Desktop already wrote: mcpServers beside preferences.
  const desktopTopLevel = `{\n  "preferences": { ...your existing settings... },\n${desktopJson.slice(2, -2)}\n}`;

  return [
    {
      key: 'claude-code',
      label: 'Claude Code',
      children: (
        <>
          <Step n={1}>Run this in a terminal (it adds Ternlux for every project):<Snippet code={claudeCode} token={token} /></Step>
          <Step n={2}>Check it: run <Text code>claude mcp list</Text> — ternlux should say <Text code>✔ Connected</Text>.</Step>
          <Step n={3}>In a Claude Code session, type <Text code>/mcp</Text> to see its tools, or just ask about your data.</Step>
        </>
      ),
    },
    {
      key: 'codex',
      label: 'Codex (ChatGPT)',
      children: (
        <>
          <Step n={1}>Put the token in your shell profile (<Text code>~/.zshrc</Text> on a Mac), then open a new terminal:<Snippet code={codexEnv} token={token} /></Step>
          <Step n={2}>Add this to <Text code>~/.codex/config.toml</Text>:<Snippet code={codexToml} token={token} /></Step>
          <Step n={3}>Start a new Codex session — Ternlux's tools are available to it.</Step>
        </>
      ),
    },
    {
      key: 'cursor',
      label: 'Cursor',
      children: (
        <>
          <Step n={1}>Open <Text code>~/.cursor/mcp.json</Text> (or Cursor Settings → MCP → Add new MCP server) and add:<Snippet code={cursorJson} token={token} /></Step>
          <Step n={2}>Back in Cursor Settings → MCP, ternlux should show a green dot and its tools.</Step>
        </>
      ),
    },
    {
      key: 'claude-desktop',
      label: 'Claude Desktop',
      children: (
        <>
          <Alert type="info" showIcon style={{ marginBottom: 12 }}
            message="Claude Desktop can't send a token to a local server by itself, so it connects through mcp-remote, a small bridge that needs Node.js installed." />
          <Step n={1}>In Claude Desktop: Settings → Developer → Edit Config. That shows <Text code>claude_desktop_config.json</Text> (on a Mac it's in <Text code>~/Library/Application Support/Claude/</Text>); open it in a text editor.</Step>
          <Step n={2}>
            Put the <Text code>"mcpServers"</Text> part at the <Text strong>top level</Text> of the file — beside <Text code>"preferences"</Text>, never inside it:
            <Snippet code={desktopTopLevel} token={token} />
            So: after the closing <Text code>{'}'}</Text> of <Text code>"preferences"</Text>, add a comma, then the <Text code>"mcpServers"</Text> block, before the file's last <Text code>{'}'}</Text>.
            If the file already has <Text code>"mcpServers"</Text>, add only the <Text code>"ternlux"</Text> entry inside it, with a comma after the entry before it.
            If the file is empty, paste this whole thing:
            <Snippet code={desktopJson} token={token} />
          </Step>
          <Step n={3}>Quit and reopen Claude Desktop. Ternlux appears under the tools (search and tools) menu in a chat.</Step>
        </>
      ),
    },
    {
      key: 'chatgpt',
      label: 'ChatGPT app',
      children: (
        <Alert type="warning" showIcon
          message="ChatGPT (web and desktop) can't connect to this server."
          description={(
            <>
              ChatGPT connects to MCP servers from OpenAI's cloud, over the public internet, so it can't reach
              a server on your computer — and exposing Ternlux to the internet would expose your data. Use Codex,
              OpenAI's coding agent, instead: it runs on your computer and connects with the steps in the Codex tab.
            </>
          )} />
      ),
    },
  ];
}

const McpSettings = () => {
  const api = window.electronAPI && window.electronAPI.mcp;
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => { if (api) api.status().then(setStatus); }, [api]);

  if (!api) {
    return <Alert type="info" showIcon message="The MCP server is available in the desktop app." />;
  }
  if (!status) return null;

  const run = async (fn) => { setBusy(true); try { setStatus(await fn()); } finally { setBusy(false); } };
  const config = JSON.stringify({
    mcpServers: { ternlux: { type: 'http', url: status.url, headers: { Authorization: `Bearer ${status.token}` } } },
  }, null, 2);

  return (
    <div style={{ maxWidth: 800, margin: '0 auto' }}>
      <Space direction="vertical" size="large" style={{ width: '100%' }}>
        <div>
          <Title level={3}>
            <ApiOutlined style={{ marginRight: 12, color: '#1890ff' }} />
            MCP server
          </Title>
          <Paragraph type="secondary">
            Let AI tools on this computer use your connections and local files. They only ever
            read — nothing they send can change your data, and credentials never leave Ternlux.
          </Paragraph>
        </div>

        <Card>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 }}>
            <div>
              <Text strong style={{ fontSize: 15 }}>Allow MCP connections</Text>
              <div><Text type="secondary" style={{ fontSize: 13 }}>Only this computer can connect, and only with the token below.</Text></div>
            </div>
            <Switch checked={status.enabled} loading={busy} onChange={(on) => run(() => api.setEnabled(on))} checkedChildren="On" unCheckedChildren="Off" />
          </div>
          {status.error && <Alert style={{ marginTop: 16 }} type="error" showIcon message={status.error} />}
        </Card>

        <Card title="What connected AI tools can do">
          <Radio.Group value={status.access} onChange={(e) => run(() => api.setAccess(e.target.value))} style={{ width: '100%' }}>
            <Space direction="vertical" size={14} style={{ width: '100%' }}>
              {LEVELS.map((level) => (
                <Radio key={level.value} value={level.value} style={{ alignItems: 'flex-start' }}>
                  <Text strong>{level.label}</Text>
                  <ul style={{ margin: '6px 0 0', padding: 0, listStyle: 'none', fontSize: 13, lineHeight: 1.7 }}>
                    {level.can.map((item) => (
                      <li key={item}><CheckOutlined style={{ color: '#52c41a', marginRight: 6, fontSize: 11 }} />{item}</li>
                    ))}
                    {level.cannot.map((item) => (
                      <li key={item} style={{ color: '#8c8c8c' }}><StopOutlined style={{ marginRight: 6, fontSize: 11 }} />{item}</li>
                    ))}
                  </ul>
                  {level.note && (
                    <Text type="warning" style={{ display: 'block', fontSize: 12, marginTop: 4 }}>{level.note}</Text>
                  )}
                </Radio>
              ))}
            </Space>
          </Radio.Group>
        </Card>

        {status.enabled && (
          <Card title="Connect an AI app">
            <Paragraph type="secondary" style={{ marginTop: -4 }}>
              Pick your app and follow its steps. Ternlux has to be open with this switch on while the app uses it.
              The snippets already contain your address and token.
            </Paragraph>
            <Tabs items={clientGuides(status.url, status.token)} />
            <div style={{ borderTop: '1px solid #f0f0f0', marginTop: 8, paddingTop: 14 }}>
              <Field label="Address" value={status.url} />
              <Field label="Token" value={status.token} display={`${status.token.slice(0, 6)}${'•'.repeat(24)}`} />
              <Field label="Generic config" value={config} display="mcpServers JSON (type: http, URL, header)" />
              <Button icon={<ReloadOutlined />} onClick={() => run(() => api.rotateToken())} style={{ marginTop: 4 }}>
                New token
              </Button>
              <Text type="secondary" style={{ marginLeft: 12, fontSize: 12 }}>Apps using the old token stop working until you update them.</Text>
            </div>
          </Card>
        )}
      </Space>
    </div>
  );
};

export default McpSettings;
