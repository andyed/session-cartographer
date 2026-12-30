import { useCallback, useEffect, useRef, useState } from 'react';
import { HUE, NEUTRAL } from '../lib/palette.js';
import {
  buildAnswerWaitingPrompt,
  buildCliReadCommand,
  buildCloseAheadPrompt,
  buildMovePhasePrompt,
  buildStartWorkPrompt,
} from './plans-route.js';

function useClipboardFeedback() {
  const [copiedKey, setCopiedKey] = useState('');
  const timerRef = useRef(null);

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  const copy = useCallback(async (key, text) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopiedKey(''), 2200);
    } catch {
      setCopiedKey(`${key}:err`);
    }
  }, []);

  return { copiedKey, copy };
}

/**
 * Compact peer copy button for portfolio triage lists (never nested inside a row link).
 * Single-word visible label keeps repeated-copy score near 0% across long queues,
 * while aria-label names the exact action and item.
 */
export function QuickCopyButton({ label, ariaLabel, getText, accent = NEUTRAL }) {
  const { copiedKey, copy } = useClipboardFeedback();
  const done = copiedKey === 'ok';
  const color = done ? HUE.green : accent;

  return (
    <button
      type="button"
      onClick={() => copy('ok', getText())}
      aria-label={done ? `Copied: ${ariaLabel}` : ariaLabel}
      title={ariaLabel}
      style={{ color, borderColor: color }}
      className="inline-flex min-h-11 min-w-11 flex-none items-center justify-center rounded border px-3 text-base font-medium hover:bg-gray-800/50"
    >
      {done ? 'Copied' : label}
    </button>
  );
}

/**
 * Contextual, zero-server-write triage bar inside the Item Inspector.
 * Synthesizes bounded `#Lstart-Lend` prompts for answering `waiting_on`,
 * closing `ahead` items, placing/parking/dropping items, or kicking off work.
 */
export default function TriagePills({ repo, plan, item }) {
  const { copiedKey, copy } = useClipboardFeedback();
  const [answer, setAnswer] = useState('');
  const [moveChoice, setMoveChoice] = useState('');
  const [moveNote, setMoveNote] = useState('');

  // Reset local draft inputs only when switching to a different item,
  // never on background SSE refreshes of the same item.
  const itemKey = `${repo}::${item.id}`;
  const prevKeyRef = useRef(itemKey);
  useEffect(() => {
    if (prevKeyRef.current !== itemKey) {
      prevKeyRef.current = itemKey;
      setAnswer('');
      setMoveChoice('');
      setMoveNote('');
    }
  }, [itemKey]);

  const planId = plan.id || repo;
  const locale = item.locale?.short || null;
  const phases = plan.phases || [];

  const pill = (key, text, color, onClick, ariaLabel) => {
    const done = copiedKey === key;
    const hue = done ? HUE.green : color;
    return (
      <button
        key={key}
        type="button"
        onClick={onClick}
        aria-label={ariaLabel || text}
        style={{ color: hue, borderColor: hue }}
        className="inline-flex min-h-11 items-center rounded border px-3 text-base font-medium hover:bg-gray-800/50"
      >
        {done ? 'Copied prompt' : text}
      </button>
    );
  };

  const handleMoveCopy = () => {
    if (!moveChoice) return;
    let action = 'place';
    let targetPhase = moveChoice;
    if (moveChoice === '__unplace__') { action = 'unplace'; targetPhase = ''; }
    else if (moveChoice === '__park__') { action = 'park'; targetPhase = ''; }
    else if (moveChoice === '__drop__') { action = 'drop'; targetPhase = ''; }
    const prompt = buildMovePhasePrompt({
      repo,
      planId,
      itemId: item.id,
      title: item.title,
      locale,
      action,
      targetPhase,
      reason: moveNote,
    });
    void copy('move', prompt);
  };

  return (
    <section aria-label="Triage prompts" className="space-y-3 rounded border border-gray-800 bg-gray-900/40 p-3">
      {item.waiting_on && !item.closed && (
        <div className="space-y-2">
          <label htmlFor="triage-waiting-answer" className="block text-base font-medium text-gray-100">
            Answer <span data-copy-content className="text-muted">({item.waiting_on.who || 'owner'})</span>
          </label>
          <div className="flex flex-wrap gap-2">
            <input
              id="triage-waiting-answer"
              type="text"
              value={answer}
              onChange={(e) => setAnswer(e.target.value)}
              placeholder="Decision to paste to agent…"
              className="min-h-11 min-w-0 flex-1 rounded border border-gray-700 bg-gray-900 px-3 text-base font-medium text-gray-100 placeholder:text-muted"
            />
            {pill(
              'answer',
              'Copy answer',
              HUE.yellow,
              () => copy('answer', buildAnswerWaitingPrompt({
                repo,
                planId,
                itemId: item.id,
                title: item.title,
                locale,
                question: item.waiting_on.question,
                answer,
              })),
              `Copy waiting_on answer prompt for ${planId}/${item.id}`,
            )}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {item.ahead && !item.closed && pill(
          'close',
          'Copy close',
          HUE.green,
          () => copy('close', buildCloseAheadPrompt({
            repo,
            planId,
            itemId: item.id,
            title: item.title,
            locale,
            unstated: item.ahead.unstated || [],
          })),
          `Copy close-item prompt for ${planId}/${item.id}`,
        )}

        {!item.closed && pill(
          'work',
          'Copy kickoff',
          HUE.cyan,
          () => copy('work', buildStartWorkPrompt({
            repo,
            planId,
            itemId: item.id,
            title: item.title,
            locale,
          })),
          `Copy agent work kickoff prompt for ${planId}/${item.id}`,
        )}

        <button
          type="button"
          onClick={() => copy('cli', buildCliReadCommand({ repo, planId, itemId: item.id, notes: true }))}
          aria-label={`Copy roadmaip CLI read command for ${planId}/${item.id}`}
          style={{ color: copiedKey === 'cli' ? HUE.green : NEUTRAL, borderColor: copiedKey === 'cli' ? HUE.green : NEUTRAL }}
          className="inline-flex min-h-11 items-center rounded border px-3 font-mono text-base font-medium hover:bg-gray-800/50"
        >
          {copiedKey === 'cli' ? 'Copied CLI' : 'CLI'}
        </button>
      </div>

      {!item.closed && (
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="triage-phase-select" className="sr-only">Placement or status change</label>
          <select
            id="triage-phase-select"
            value={moveChoice}
            onChange={(e) => setMoveChoice(e.target.value)}
            className="min-h-11 rounded border border-gray-700 bg-gray-900 px-3 text-base font-medium text-gray-100"
          >
            <option value="">Placement or hold…</option>
            {phases.map((ph) => (
              <option key={ph.id} value={ph.id}>
                Phase: {ph.title} ({ph.horizon || 'release'})
              </option>
            ))}
            <option value="__unplace__">Move to unplaced backlog</option>
            <option value="__park__">Park item</option>
            <option value="__drop__">Close as dropped</option>
          </select>

          {(moveChoice === '__park__' || moveChoice === '__drop__') && (
            <input
              type="text"
              value={moveNote}
              onChange={(e) => setMoveNote(e.target.value)}
              aria-label="Reason for parking or dropping"
              placeholder="Reason…"
              className="min-h-11 min-w-0 flex-1 rounded border border-gray-700 bg-gray-900 px-3 text-base font-medium text-gray-100 placeholder:text-muted"
            />
          )}

          {moveChoice && pill(
            'move',
            'Copy change',
            HUE.orange,
            handleMoveCopy,
            `Copy placement change prompt for ${planId}/${item.id}`,
          )}
        </div>
      )}
    </section>
  );
}
