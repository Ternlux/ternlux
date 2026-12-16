/**
 * Data Explorer — worksheet editor.
 *
 * Monaco does the editing; this wires in the parts that make it a database
 * editor rather than a text box:
 *
 *   · ⌘↵ / Ctrl+↵ runs the selection, or the statement the caret is in
 *   · the statement about to run is highlighted, so Run is never a surprise
 *   · validation issues appear as markers, advisory only — Run is never blocked
 *   · completions come from the live schema (see ./completions)
 */

import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import Editor from '@monaco-editor/react';
import { C } from './theme';
import { resolveRunTarget, splitStatements, statementAt } from './statements';
import { makeCompletionProvider } from './completions';

/** Monaco language id for an engine's editor mode. */
const monacoLanguage = (language) => (language === 'json' ? 'javascript' : 'sql');

const QueryEditor = forwardRef(({
  value,
  onChange,
  language = 'sql',
  issues = [],
  onRun,
  onSelectionChange,
  getCompletionContext,
  onNeedColumns,
}, ref) => {
  const editorRef = useRef(null);
  const monacoRef = useRef(null);
  const decorationsRef = useRef(null);
  const highlightFrame = useRef(null);
  const completionRef = useRef(null);
  // Code the assistant put in (insertBlock), waiting for Add or Delete. Each
  // is a decoration, so its range follows the user's edits around it.
  const suggestionsRef = useRef(null);
  const [suggestions, setSuggestions] = useState([]); // [{ id, decorationId }]
  // Read inside Monaco callbacks, which capture their first closure.
  const runRef = useRef(onRun);
  const ctxRef = useRef(getCompletionContext);
  const colsRef = useRef(onNeedColumns);

  useEffect(() => { runRef.current = onRun; }, [onRun]);
  useEffect(() => { ctxRef.current = getCompletionContext; }, [getCompletionContext]);
  useEffect(() => { colsRef.current = onNeedColumns; }, [onNeedColumns]);

  /** What Run should execute right now, from the live editor state. */
  const getRunTarget = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return null;
    const model = editor.getModel();
    if (!model) return null;

    const selection = editor.getSelection();
    const selected = selection && !selection.isEmpty() ? model.getValueInRange(selection) : '';

    return resolveRunTarget({
      text: model.getValue(),
      selection: selected,
      cursorOffset: model.getOffsetAt(editor.getPosition()),
    });
  }, []);

  useImperativeHandle(ref, () => ({
    getRunTarget,
    focus: () => editorRef.current && editorRef.current.focus(),
    /** The live buffer — ahead of committed state while typing. */
    getValue: () => (editorRef.current ? editorRef.current.getValue() : ''),
    /** Replace the whole worksheet and put the caret at the end. */
    setValue: (text) => {
      const editor = editorRef.current;
      if (!editor) return;
      editor.setValue(text);
      const model = editor.getModel();
      if (model) editor.setPosition(model.getPositionAt(text.length));
      editor.focus();
    },
    /**
     * The assistant's code, as a block of its own: after the statement the
     * caret is in (never inside it, never replacing anything), set apart by
     * blank lines and highlighted until the user clicks Add or Delete.
     * @returns {{ ok: boolean, error?: string, lines?: [number, number] }}
     */
    insertBlock: (code) => {
      const editor = editorRef.current;
      const monaco = monacoRef.current;
      const collection = suggestionsRef.current;
      if (!editor || !monaco || !collection) return { ok: false, error: 'The worksheet editor is not ready.' };
      const model = editor.getModel();
      const block = String(code || '').replace(/\s+$/, '');
      if (!model || !block.trim()) return { ok: false, error: 'There was no code to add.' };

      const text = model.getValue();
      let at;
      let insertText;
      if (!text.trim()) {
        at = { lineNumber: 1, column: 1 };
        insertText = `${block}\n`;
      } else {
        const position = editor.getPosition() || model.getPositionAt(text.length);
        const active = statementAt(splitStatements(text), model.getOffsetAt(position));
        // The end of the line the current statement ends on, so a trailing ";"
        // or comment on that line stays with it.
        const endLine = active ? model.getPositionAt(active.end).lineNumber : position.lineNumber;
        at = { lineNumber: endLine, column: model.getLineMaxColumn(endLine) };
        const rest = model.getValueInRange(new monaco.Range(at.lineNumber, at.column, model.getLineCount(), model.getLineMaxColumn(model.getLineCount())));
        // `rest` starts with the newline that ends this line, so one more
        // newline after the block leaves a blank line before what follows.
        // No extra newline when a blank line already follows.
        const needsGap = rest.trim() && !/^\n[ \t]*\n/.test(rest);
        insertText = `\n\n${block}${needsGap ? '\n' : ''}`;
      }
      editor.executeEdits('assistant-insert', [{
        range: new monaco.Range(at.lineNumber, at.column, at.lineNumber, at.column),
        text: insertText,
        forceMoveMarkers: false,
      }]);
      const lead = text.trim() ? 2 : 0;
      const first = at.lineNumber + lead;
      const last = first + block.split('\n').length - 1;
      const [decorationId] = collection.append([{
        range: new monaco.Range(first, 1, last, model.getLineMaxColumn(last)),
        options: {
          isWholeLine: true,
          className: 'explorer-ai-block',
          linesDecorationsClassName: 'explorer-ai-block-gutter',
          stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
        },
      }]);
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      // What Delete has to take back with the block: the separator above it,
      // and the newline after it.
      const trail = !text.trim() || /\n$/.test(insertText.slice(2 + block.length));
      setSuggestions((list) => [...list, { id, decorationId, lead, trail }]);
      editor.revealLinesInCenter(first, last);
      editor.setPosition({ lineNumber: last, column: model.getLineMaxColumn(last) });
      return { ok: true, lines: [first, last] };
    },
    /** Insert at the caret, replacing the selection if there is one. */
    insert: (text) => {
      const editor = editorRef.current;
      if (!editor) return;
      editor.executeEdits('explorer-insert', [{
        range: editor.getSelection(),
        text,
        forceMoveMarkers: true,
      }]);
      editor.focus();
    },
  }), [getRunTarget]);

  /**
   * Tint the statement that ⌘↵ would run.
   *
   * Scheduled on an animation frame rather than run inline: applying
   * decorations from inside a cursor/content change handler re-enters Monaco's
   * decoration path, which it rejects ("Invoking deltaDecorations recursively").
   * Coalescing to one frame also keeps the statement split off the keystroke
   * path while typing.
   */
  const highlightActiveStatement = useCallback(() => {
    if (highlightFrame.current) cancelAnimationFrame(highlightFrame.current);

    highlightFrame.current = requestAnimationFrame(() => {
      highlightFrame.current = null;

      const editor = editorRef.current;
      const monaco = monacoRef.current;
      const collection = decorationsRef.current;
      if (!editor || !monaco || !collection) return;
      const model = editor.getModel();
      const position = editor.getPosition();
      if (!model || !position) return;

      const selection = editor.getSelection();
      // While text is selected, that selection *is* the target — Monaco already
      // shows it, so a second highlight would only add noise.
      if (selection && !selection.isEmpty()) {
        collection.clear();
        return;
      }

      const statements = splitStatements(model.getValue());
      // With a single statement the whole sheet is the target; highlighting it
      // says nothing.
      if (statements.length < 2) {
        collection.clear();
        return;
      }

      const active = statementAt(statements, model.getOffsetAt(position));
      if (!active) {
        collection.clear();
        return;
      }

      const from = model.getPositionAt(active.start);
      const to = model.getPositionAt(active.end);
      collection.set([{
        range: new monaco.Range(from.lineNumber, 1, to.lineNumber, model.getLineMaxColumn(to.lineNumber)),
        options: { isWholeLine: true, className: 'explorer-active-statement' },
      }]);
    });
  }, []);

  useEffect(() => () => {
    if (highlightFrame.current) cancelAnimationFrame(highlightFrame.current);
  }, []);

  const handleMount = useCallback((editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;
    // A collection owns its decorations, so there is no previous-id bookkeeping
    // to get wrong and nothing to leak when the editor unmounts.
    decorationsRef.current = editor.createDecorationsCollection([]);
    suggestionsRef.current = editor.createDecorationsCollection([]);

    // Document-store worksheets are tokenised as JavaScript so shell syntax
    // reads well, but Monaco's own TS diagnostics would flag `db` as undefined.
    // Our validator is the only thing that should mark this buffer.
    if (monaco.languages.typescript) {
      monaco.languages.typescript.javascriptDefaults.setDiagnosticsOptions({
        noSemanticValidation: true,
        noSyntaxValidation: true,
      });
    }

    // ⌘↵ / Ctrl+↵ — run the selection or the statement at the caret.
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
      const target = getRunTarget();
      if (target && runRef.current) runRef.current(target);
    });

    editor.onDidChangeCursorSelection(() => {
      highlightActiveStatement();
      if (!onSelectionChange) return;
      const model = editor.getModel();
      const sel = editor.getSelection();
      onSelectionChange(sel && !sel.isEmpty() && model ? model.getValueInRange(sel) : '');
    });

    editor.onDidChangeModelContent(() => {
      highlightActiveStatement();
      // A suggested block the user removed by hand (or wiped with the rest of
      // the sheet) has nothing left to Add or Delete: drop its bar.
      setSuggestions((list) => {
        const model = editor.getModel();
        if (!model || !list.length) return list;
        const kept = list.filter((sg) => {
          const r = model.getDecorationRange(sg.decorationId);
          return r && model.getValueInRange(r).trim();
        });
        // A new array even when none was dropped: the bars print each block's
        // current line numbers, which an edit above it has just shifted.
        return kept;
      });
    });
    highlightActiveStatement();
  }, [getRunTarget, highlightActiveStatement, onSelectionChange]);

  // Register completions per language, and dispose on change/unmount so two
  // explorers open in sequence never stack providers.
  useEffect(() => {
    const monaco = monacoRef.current;
    if (!monaco) return undefined;

    const provider = makeCompletionProvider(
      monaco,
      () => (ctxRef.current ? ctxRef.current() : null),
      (pending) => colsRef.current && colsRef.current(pending),
    );
    completionRef.current = monaco.languages.registerCompletionItemProvider(
      monacoLanguage(language),
      provider,
    );

    return () => {
      if (completionRef.current) {
        completionRef.current.dispose();
        completionRef.current = null;
      }
    };
    // monacoRef is populated on mount; `value` in deps would re-register per
    // keystroke, so this intentionally keys on language alone.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [language, editorRef.current]);

  // Push validation issues in as markers.
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return;
    const model = editor.getModel();
    if (!model) return;

    monaco.editor.setModelMarkers(model, 'explorer', (issues || []).map((issue) => {
      const line = Math.min(Math.max(1, issue.line || 1), model.getLineCount());
      const column = Math.max(1, issue.column || 1);
      return {
        startLineNumber: line,
        startColumn: column,
        endLineNumber: line,
        // Underline to the end of the line — we have a point, not a span.
        endColumn: model.getLineMaxColumn(line),
        message: issue.message,
        severity: issue.severity === 'error'
          ? monaco.MarkerSeverity.Error
          : monaco.MarkerSeverity.Warning,
      };
    }));
  }, [issues]);

  /** Where a suggested block is now, or null once it is gone. */
  const rangeOf = (decorationId) => {
    const model = editorRef.current && editorRef.current.getModel();
    return model ? model.getDecorationRange(decorationId) : null;
  };

  const settleSuggestion = (s, keep) => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    const model = editor && editor.getModel();
    const range = rangeOf(s.decorationId);
    if (model && monaco && range && !keep) {
      // Exactly what insertBlock added: the blank separator line above (only
      // if it is still blank), the block, and the newline after it.
      const end = s.trail && range.endLineNumber < model.getLineCount()
        ? { line: range.endLineNumber + 1, col: 1 }
        : { line: range.endLineNumber, col: model.getLineMaxColumn(range.endLineNumber) };
      let startLine = range.startLineNumber;
      if (s.lead && startLine > 1 && !model.getLineContent(startLine - 1).trim()) startLine -= 1;
      const from = startLine > 1
        ? { line: startLine - 1, col: model.getLineMaxColumn(startLine - 1) }
        : { line: 1, col: 1 };
      editor.executeEdits('assistant-delete', [{
        range: new monaco.Range(from.line, from.col, end.line, end.col), text: '',
      }]);
    }
    if (model) model.deltaDecorations([s.decorationId], []);
    setSuggestions((list) => list.filter((x) => x.id !== s.id));
    if (editor) editor.focus();
  };

  const barButton = (primary) => ({
    padding: '2px 9px', borderRadius: 4, fontSize: 11, fontWeight: 600, cursor: 'pointer',
    border: primary ? 'none' : `1px solid ${C.border || '#d1d5db'}`,
    background: primary ? '#16a34a' : '#fff', color: primary ? '#fff' : '#374151',
  });

  return (
    <div style={{ flex: 1, minHeight: 0, minWidth: 0, position: 'relative', background: C.bg }}>
      <style>{`
        .explorer-active-statement { background: rgba(37,99,235,0.055); }
        .explorer-ai-block { background: rgba(22,163,74,0.10); }
        .explorer-ai-block-gutter { border-left: 3px solid #16a34a; margin-left: 3px; }
      `}</style>
      {suggestions.length > 0 && (
        <div style={{
          position: 'absolute', right: 14, top: 8, zIndex: 5, display: 'flex', flexDirection: 'column', gap: 4,
        }}>
          {suggestions.map((sg) => {
            const r = rangeOf(sg.decorationId);
            return (
              <div key={sg.id} role="group" aria-label="Code from the assistant"
                style={{
                  display: 'flex', alignItems: 'center', gap: 6, padding: '4px 6px 4px 9px',
                  background: '#f0fdf4', border: '1px solid #86efac', borderRadius: 6,
                  boxShadow: '0 2px 8px rgba(0,0,0,0.08)', fontSize: 11, color: '#166534',
                }}>
                <span>Assistant's code{r ? ` · lines ${r.startLineNumber}–${r.endLineNumber}` : ''}</span>
                <button type="button" style={barButton(true)} onClick={() => settleSuggestion(sg, true)}>Add</button>
                <button type="button" style={barButton(false)} onClick={() => settleSuggestion(sg, false)}>Delete</button>
              </div>
            );
          })}
        </div>
      )}
      <Editor
        height="100%"
        theme="vs"
        language={monacoLanguage(language)}
        // Uncontrolled: Monaco owns the buffer. A controlled `value` would make
        // every keystroke a React render of the whole explorer — including the
        // object tree — which is what made typing lag. The parent remounts this
        // component (keyed on worksheet id) when the sheet changes, and uses the
        // imperative setValue for Format and history loads.
        defaultValue={value}
        onChange={(next) => onChange(next || '')}
        onMount={handleMount}
        options={{
          fontSize: 13,
          fontFamily: "'JetBrains Mono', ui-monospace, Menlo, monospace",
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          renderLineHighlight: 'line',
          automaticLayout: true,
          wordWrap: 'on',
          padding: { top: 10, bottom: 10 },
          tabSize: 2,
          suggestSelection: 'first',
          // Our completions are the useful ones; Monaco's word-scraper would
          // bury them under every token already in the buffer.
          wordBasedSuggestions: false,
          quickSuggestions: { other: true, comments: false, strings: false },
          scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
        }}
      />
    </div>
  );
});

QueryEditor.displayName = 'QueryEditor';

export default QueryEditor;
