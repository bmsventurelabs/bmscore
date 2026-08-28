/**
 * One frame of the agent's SSE stream, parsed.
 *
 * ## Why this is not inside the chat panel
 *
 * It was, and it is the one part of that component with a *contract* rather than a
 * layout: five event types, a wire format that can split a frame across two network
 * chunks, and a deliberate rule about what must never be rendered. None of that can be
 * checked by looking at the screen — and locally it cannot be checked at all, because
 * the model call needs AWS credentials the dev environment does not have, so a tool call
 * never happens here.
 *
 * Pulling it out is what lets the harness cover the part that would otherwise only ever
 * be exercised in production.
 *
 * ## The contract
 *
 * `token` · `tool_call` · `tool_result` · `done` · `error`, and nothing else. There is no
 * event type for model reasoning, deliberately — `packages/agents/src/types.ts` records
 * that the safest way to honour "do not expose chain-of-thought" is to have no channel
 * for it. An unrecognised type is therefore *ignored* rather than displayed: a future
 * event appearing as noise in a transcript is worse than not appearing.
 *
 * Note what `tool_result` does **not** carry: a reason. It is `{ name, ok }`, so nothing
 * downstream can honestly say *why* a tool failed — see the note in `chat-panel.tsx`
 * about why the failure hint is worded as a possibility.
 */

export type AgentStreamEvent =
  | { type: 'token'; text: string }
  | { type: 'tool_call'; name: string; summary: string }
  | { type: 'tool_result'; name: string; ok: boolean }
  | { type: 'done'; totalTokens: number | null }
  | { type: 'error'; message: string };

/**
 * Reads one complete SSE frame.
 *
 * Returns `null` for anything it cannot use: a comment, a heartbeat, malformed JSON, or
 * an event type this build does not know. Never throws — a stream that has already
 * started printing a reply must not lose the reply because a later frame was odd.
 */
export function parseFrame(frame: string): AgentStreamEvent | null {
  const dataLine = frame.split('\n').find((line) => line.startsWith('data:'));
  if (!dataLine) return null;

  let event: Record<string, unknown>;
  try {
    event = JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown>;
  } catch {
    return null;
  }

  switch (event.type) {
    case 'token':
      return { type: 'token', text: String(event.text ?? '') };

    case 'tool_call':
      return {
        type: 'tool_call',
        name: String(event.name ?? ''),
        summary: String(event.summary ?? ''),
      };

    case 'tool_result':
      return { type: 'tool_result', name: String(event.name ?? ''), ok: Boolean(event.ok) };

    case 'done': {
      // The API has sent both spellings across versions; either is the same number.
      const usage = event.usage as { totalTokens?: number; total_tokens?: number } | undefined;
      const total = usage?.totalTokens ?? usage?.total_tokens;
      return { type: 'done', totalTokens: typeof total === 'number' ? total : null };
    }

    case 'error':
      return { type: 'error', message: String(event.message ?? 'The agent run failed.') };

    default:
      return null;
  }
}

/**
 * Splits a buffer into whole frames, returning the leftover.
 *
 * SSE frames are separated by a blank line and a network chunk can split one in half, so
 * only complete frames are consumed and the remainder stays in the buffer for the next
 * read. Getting this wrong truncates a reply mid-word and is invisible until it happens
 * on a slow connection.
 */
export function takeFrames(buffer: string): { frames: string[]; rest: string } {
  const frames: string[] = [];
  let rest = buffer;

  let boundary = rest.indexOf('\n\n');
  while (boundary !== -1) {
    frames.push(rest.slice(0, boundary));
    rest = rest.slice(boundary + 2);
    boundary = rest.indexOf('\n\n');
  }

  return { frames, rest };
}
