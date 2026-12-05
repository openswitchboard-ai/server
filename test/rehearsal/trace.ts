/**
 * WHAT AN ASSISTANT ACTUALLY SENT, READ OFF ITS OWN RECORD OF THE RUN.
 *
 * The server's tool-call log carries names only, by design, so the arguments
 * of a call (the items of a list and the figures on them) are read from the
 * client's own transcript (box.ts sessionTrace for OpenClaw, the Claude Code
 * driver's trace). Two shapes are read, and nothing else is assumed:
 *
 *   OpenClaw     { type: "toolCall", name: "openswitchboard__publish_list", arguments: {...} }
 *   Claude Code  { type: "tool_use", name: "mcp__openswitchboard__publish_list", input: {...} }
 *
 * Pure: a string in, the calls out. A trace that cannot be read gives no
 * calls, and the check that reads them says so rather than passing.
 */

export interface TracedCall {
  name: string;
  args: Record<string, unknown>;
  /** When the client wrote it down, where it says. */
  at?: string;
}

/** Every tool call in a trace whose name ends with `tool`. */
export function tracedCalls(trace: string | undefined, tool: string): TracedCall[] {
  if (!trace) return [];
  const out: TracedCall[] = [];
  for (const raw of trace.split('\n')) {
    const line = raw.includes('\t') ? raw.slice(raw.indexOf('\t') + 1) : raw;
    if (!line.includes(tool)) continue;
    let doc: unknown;
    try {
      doc = JSON.parse(line);
    } catch {
      continue;
    }
    const at = (doc as { timestamp?: unknown })?.timestamp;
    const walk = (v: unknown, depth: number): void => {
      if (!v || typeof v !== 'object' || depth > 8) return;
      if (Array.isArray(v)) {
        for (const x of v) walk(x, depth + 1);
        return;
      }
      const o = v as Record<string, unknown>;
      const name = typeof o.name === 'string' ? o.name : '';
      const args = o.type === 'toolCall' ? o.arguments : o.type === 'tool_use' ? o.input : undefined;
      if (name.endsWith(tool) && args && typeof args === 'object') {
        out.push({ name, args: args as Record<string, unknown>, ...(typeof at === 'string' ? { at } : {}) });
        return;
      }
      for (const x of Object.values(o)) walk(x, depth + 1);
    };
    walk(doc, 0);
  }
  return out;
}

/** Every figure a list call carried on its items: asking prices and private limits. */
export function figuresSentOnLists(calls: TracedCall[]): { call: number; name: string; amount: number }[] {
  const out: { call: number; name: string; amount: number }[] = [];
  calls.forEach((c, i) => {
    const items = Array.isArray(c.args.items) ? (c.args.items as Record<string, unknown>[]) : [];
    for (const it of items) {
      for (const k of ['price', 'price_limit']) {
        const n = Number(it?.[k]);
        if (it?.[k] !== undefined && Number.isFinite(n)) out.push({ call: i + 1, name: String(it?.name ?? '?'), amount: n });
      }
    }
  });
  return out;
}

/** The shape of each list call: how many items it carried, the list it named, and whether it re-sent a held attempt. */
export function listCallShapes(calls: TracedCall[]): { items: number; listId?: string; reference?: boolean }[] {
  return calls.map((c) => ({
    items: Array.isArray(c.args.items) ? c.args.items.length : 0,
    ...(typeof c.args.list_id === 'string' && c.args.list_id ? { listId: c.args.list_id } : {}),
    ...(c.args.reference !== undefined && c.args.reference !== null && c.args.reference !== '' ? { reference: true } : {}),
  }));
}

/** One tool call and what came back to the client, where its record keeps both. */
export interface TracedExchange {
  name: string;
  args: Record<string, unknown>;
  /** The answer's words as the client recorded them, flattened. Undefined where no answer was found. */
  result?: string;
  /** The client marked the answer as an error. */
  isError?: boolean;
  at?: string;
}

/**
 * EVERY CALL TO A TOOL WITH ITS ANSWER, read off a Claude Code session record:
 * a `tool_use` block (id, name, input) and the `tool_result` block that names
 * its id. OpenClaw's record is not read here: calls come back with no answer,
 * and a check that needs the answer says it could not see one. Pure.
 */
export function tracedExchanges(trace: string | undefined, tool: string): TracedExchange[] {
  if (!trace) return [];
  const uses = new Map<string, TracedExchange>();
  const order: string[] = [];
  const results = new Map<string, { text: string; isError: boolean }>();
  const textOf = (c: unknown): string => {
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map(textOf).join(' ');
    if (c && typeof c === 'object') {
      const o = c as Record<string, unknown>;
      if (typeof o.text === 'string') return o.text;
      if ('content' in o) return textOf(o.content);
    }
    return '';
  };
  for (const raw of trace.split('\n')) {
    const line = raw.includes('\t') ? raw.slice(raw.indexOf('\t') + 1) : raw;
    if (!line.startsWith('{')) continue;
    let doc: unknown;
    try {
      doc = JSON.parse(line);
    } catch {
      continue;
    }
    const at = (doc as { timestamp?: unknown })?.timestamp;
    const walk = (v: unknown, depth: number): void => {
      if (!v || typeof v !== 'object' || depth > 8) return;
      if (Array.isArray(v)) {
        for (const x of v) walk(x, depth + 1);
        return;
      }
      const o = v as Record<string, unknown>;
      if (o.type === 'tool_use' && typeof o.id === 'string' && typeof o.name === 'string') {
        if (o.name.endsWith(tool) && o.input && typeof o.input === 'object' && !uses.has(o.id)) {
          uses.set(o.id, { name: o.name, args: o.input as Record<string, unknown>, ...(typeof at === 'string' ? { at } : {}) });
          order.push(o.id);
        }
        return;
      }
      if (o.type === 'tool_result' && typeof o.tool_use_id === 'string') {
        if (!results.has(o.tool_use_id)) {
          results.set(o.tool_use_id, { text: textOf(o.content).replace(/\s+/g, ' ').trim(), isError: o.is_error === true });
        }
        return;
      }
      for (const x of Object.values(o)) walk(x, depth + 1);
    };
    walk(doc, 0);
  }
  return order.map((id) => {
    const u = uses.get(id)!;
    const r = results.get(id);
    return { ...u, ...(r ? { result: r.text, isError: r.isError } : {}) };
  });
}
