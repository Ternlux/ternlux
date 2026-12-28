import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Button, Typography } from 'antd';

const { Paragraph } = Typography;

// A marketing popup, shown once on app start when the Ternlux API has one this
// device has not had (public/marketing.js asks; the server keeps track). A
// link button opens its page and leaves the popup open; a button without a
// link, or the X, closes it. Every click is reported.
//
// A popup either carries its own html + css, or plain title/body/buttons.

// React's dev mode mounts effects twice; ask once per launch.
let asked = false;
export const _resetForTests = () => { asked = false; };

// The server's html runs in a sandboxed frame with no scripts (sandbox without
// allow-scripts) and a content policy that loads nothing but inline styles and
// https images and fonts. allow-same-origin only lets this component listen
// for clicks inside it; with scripts off, the html itself can do nothing.
const CSP = "default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; font-src https: data:";
const BASE_CSS = `
  html, body { margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #0f172a; }
  [data-button] { cursor: pointer; }
  [data-button].tlx-clicked::after { content: ' \\2713'; }
`;

export function buildDocument(html, css) {
  return '<!doctype html><html><head><meta charset="utf-8">'
    + `<meta http-equiv="Content-Security-Policy" content="${CSP}">`
    + `<style>${BASE_CSS}</style><style>${css || ''}</style>`
    + `</head><body>${html || ''}</body></html>`;
}

function HtmlPopup({ popup, onButton }) {
  const frameRef = useRef(null);
  const onButtonRef = useRef(onButton);
  onButtonRef.current = onButton;
  const [height, setHeight] = useState(240);
  const srcDoc = useMemo(() => buildDocument(popup.html, popup.css), [popup.html, popup.css]);

  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return undefined;
    const wire = () => {
      const doc = frame.contentDocument;
      if (!doc) return;
      doc.addEventListener('click', (event) => {
        const target = event.target instanceof doc.defaultView.Element ? event.target : null;
        if (!target) return;
        // Links in the html never navigate by themselves; only buttons act.
        if (target.closest('a')) event.preventDefault();
        const button = target.closest('[data-button]');
        if (!button) return;
        event.preventDefault();
        button.classList.add('tlx-clicked');
        onButtonRef.current(button.getAttribute('data-button'));
      });
      setHeight(Math.min(Math.max(doc.documentElement.scrollHeight, 80), 640));
    };
    frame.addEventListener('load', wire);
    return () => frame.removeEventListener('load', wire);
  }, [srcDoc]);

  return (
    <iframe
      ref={frameRef}
      title={popup.title || 'Announcement'}
      sandbox="allow-same-origin"
      srcDoc={srcDoc}
      style={{ width: '100%', height, border: 0, display: 'block' }}
    />
  );
}

export default function MarketingPopup() {
  const [popup, setPopup] = useState(null);
  const [open, setOpen] = useState(false);
  const [clicked, setClicked] = useState(() => new Set());

  useEffect(() => {
    if (asked || !window.electronAPI?.marketing) return;
    asked = true;
    window.electronAPI.marketing.check()
      .then((p) => {
        if (p && p.id && (p.title || p.html)) {
          setPopup(p);
          setOpen(true);
        }
      })
      .catch(() => { /* no popup */ });
  }, []);

  if (!popup) return null;

  const buttons = Array.isArray(popup.buttons) ? popup.buttons : [];

  // A link button opens its page and leaves the popup open, so the user can
  // follow several; a button without a link, or the X, closes it.
  const answer = (action, buttonId) => {
    const button = buttons.find((b) => b.id === buttonId);
    if (action === 'clicked' && !button) return; // data-button with no matching button
    const keepOpen = action === 'clicked' && /^https?:\/\//i.test(button?.url || '');
    if (!keepOpen) setOpen(false);
    if (button) setClicked((prev) => new Set(prev).add(button.id));
    window.electronAPI.marketing.report({ popupId: popup.id, action, buttonId: button?.id }).catch(() => {});
  };

  if (popup.html) {
    return (
      <Modal
        open={open}
        title={null}
        onCancel={() => answer('closed')}
        maskClosable={false}
        width={560}
        footer={null}
        destroyOnClose
        styles={{ body: { padding: 0 } }}
      >
        <HtmlPopup popup={popup} onButton={(id) => answer('clicked', id)} />
      </Modal>
    );
  }

  const paragraphs = String(popup.body || '').split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);

  return (
    <Modal
      open={open}
      title={popup.title}
      onCancel={() => answer('closed')}
      maskClosable={false}
      width={520}
      destroyOnClose
      footer={buttons.length ? buttons.map((b, i) => (
        <Button
          key={b.id}
          type={i === buttons.length - 1 ? 'primary' : 'default'}
          onClick={() => answer('clicked', b.id)}
        >
          {clicked.has(b.id) ? `${b.label} ✓` : b.label}
        </Button>
      )) : null}
    >
      {popup.imageUrl && /^https:\/\//i.test(popup.imageUrl) && (
        <img
          src={popup.imageUrl}
          alt=""
          style={{ width: '100%', borderRadius: 8, marginBottom: 12, display: 'block' }}
        />
      )}
      {paragraphs.map((text, i) => (
        <Paragraph key={i} style={{ whiteSpace: 'pre-wrap' }}>{text}</Paragraph>
      ))}
    </Modal>
  );
}
