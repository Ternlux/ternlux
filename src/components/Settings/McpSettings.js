import React, { useState, useEffect } from 'react';
import { Card, Switch, Button, Typography, Space, Alert, Radio, Input, message } from 'antd';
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
    ],
    cannot: ['Change, add or delete data — those queries are refused'],
  },
];

const copy = async (text, what) => {
  try { await navigator.clipboard.writeText(text); message.success(`${what} copied`); } catch (_) { message.error('Could not copy'); }
};

const Field = ({ label, value, display }) => (
  <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 10 }}>
    <Text type="secondary" style={{ width: 110, flexShrink: 0 }}>{label}</Text>
    <Input readOnly value={display || value} style={{ fontFamily: 'monospace', fontSize: 12 }} />
    <Button icon={<CopyOutlined />} onClick={() => copy(value, label)}>Copy</Button>
  </div>
);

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
                </Radio>
              ))}
            </Space>
          </Radio.Group>
        </Card>

        {status.enabled && (
          <Card title="Connect a client">
            <Field label="Address" value={status.url} />
            <Field label="Token" value={status.token} display={`${status.token.slice(0, 6)}${'•'.repeat(24)}`} />
            <Field label="Client config" value={config} display="JSON with the address and token" />
            <Button icon={<ReloadOutlined />} onClick={() => run(() => api.rotateToken())} style={{ marginTop: 4 }}>
              New token
            </Button>
            <Text type="secondary" style={{ marginLeft: 12, fontSize: 12 }}>Clients using the old token stop working.</Text>
          </Card>
        )}
      </Space>
    </div>
  );
};

export default McpSettings;
