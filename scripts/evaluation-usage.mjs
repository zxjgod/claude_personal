// Each progress report is cumulative for one invocation. A resume keeps the
// agent id but starts new counters, and a heartbeat may omit them entirely.
export function evaluationUsage(progress, result) {
  const active = new Map();
  const invocations = [];
  const fallbackId = result?.metadata?.agentId ?? "main";
  const record = (id, value, started) => {
    let current = active.get(id);
    if (!current || (started && current.done)) {
      current = {};
      active.set(id, current);
      invocations.push(current);
    }
    if (value && (!current.usage || value.calls >= current.usage.calls)) current.usage = value;
    return current;
  };
  for (const event of progress) {
    const id = event.agentId ?? event.jobId ?? fallbackId;
    const current = record(id, event.usage, event.phase === "started");
    if (event.phase === "done") current.done = true;
  }
  const final = result?.metadata?.usage ?? result?.usage;
  if (final) record(fallbackId, final, false);
  const totals = {
    calls: 0,
    unreported: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  let cost = 0;
  let missing = 0;
  for (const { usage } of invocations) {
    if (
      !usage ||
      !["calls", "unreported", "input", "output", "cacheRead", "cacheWrite"].every(
        (key) => Number.isSafeInteger(usage[key]) && usage[key] >= 0,
      )
    ) {
      missing++;
      continue;
    }
    totals.calls += usage.calls;
    totals.unreported += usage.unreported;
    totals.input_tokens += usage.input; // Already includes cache reads and writes.
    totals.output_tokens += usage.output;
    totals.cache_read_input_tokens += usage.cacheRead;
    totals.cache_creation_input_tokens += usage.cacheWrite;
    if (Number.isFinite(usage.costUsd) && usage.costUsd >= 0) cost += usage.costUsd;
    else cost = NaN;
  }
  return {
    usage: totals.calls ? { ...totals, missing_invocations: missing } : null,
    cost_usd: totals.calls && !missing && !totals.unreported && Number.isFinite(cost) ? cost : null,
  };
}
