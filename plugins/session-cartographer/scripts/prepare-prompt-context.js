#!/usr/bin/env node
// Pure local preparation for the opt-in UserPromptSubmit hook. No retrieval,
// telemetry, network calls or instruction-file writes occur here.
import { fileURLToPath } from 'node:url';
import { userPromptText } from './classify-prompt-intent.js';
import { contextAdvice } from './context-cost.js';
import { projectGuidance } from './project-guidance.js';

export function preparePromptContext(input = {}) {
  const { prompt = '', cwd = '' } = input;
  const text = userPromptText(prompt);
  let guidance = { context: '', sources: [], reason: 'guidance_error' };
  try { guidance = projectGuidance({ cwd, prompt: text }); } catch { /* fail open */ }
  return { prompt: text, guidance, advice: contextAdvice({ ...input, prompt: text }) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  try {
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    process.stdout.write(JSON.stringify(preparePromptContext({
      session_id: input.session_id, transcript_path: input.transcript_path,
      prompt: input.prompt ?? input.user_prompt ?? '', cwd: input.cwd ?? '',
    })));
  } catch { process.exitCode = 1; }
}
