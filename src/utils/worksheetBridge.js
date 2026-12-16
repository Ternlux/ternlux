/**
 * The chat's way into the open Data Explorer worksheet.
 *
 * The main agent's insert_into_worksheet tool (public/chat/chatAssistant.js)
 * only returns the code; the chat panel (Chat/ChatAssistant.js) hands it here,
 * and whichever explorer is open puts it into its worksheet as a block of its
 * own for the user to Add or Delete (DatabaseExplorer/QueryEditor.js).
 *
 * One explorer is open at a time, so this holds one registration. If none is
 * registered when the code arrives, or it is for another connection, the
 * insert fails with a reason the chat shows and the model reads.
 */

let current = null; // { connectionId, connectionName, insert(code) => { ok, error?, lines? } }

/** Called by the open explorer; returns the function that unregisters it. */
export function registerWorksheet(entry) {
  current = entry;
  return () => { if (current === entry) current = null; };
}

/**
 * Put `code` into the open worksheet of `connectionId`.
 * @returns {{ ok: boolean, error?: string, worksheet?: string, lines?: [number, number] }}
 */
export function insertIntoWorksheet({ connectionId, connectionName, code }) {
  const name = connectionName || 'the connection';
  if (!current) {
    return { ok: false, error: `The Data Explorer is no longer open on ${name}, so the code was not added. Open it and ask again.` };
  }
  if (connectionId && current.connectionId && String(current.connectionId) !== String(connectionId)) {
    return {
      ok: false,
      error: `The Data Explorer is no longer open on ${name} (it now shows ${current.connectionName || 'another connection'}), so the code was not added.`,
    };
  }
  try {
    return current.insert(String(code || ''));
  } catch (err) {
    return { ok: false, error: `Could not add the code to the worksheet: ${err.message || err}` };
  }
}
