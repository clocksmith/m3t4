// The numeric hard gates of ROSTER_ACCEPTANCE.md. test/roster-limits.test.ts
// fails when a number here and the one written there differ.

export const ROSTER_LIMITS = {
  maxWr: 0.75,
  p95Wr: 0.75,
  minCounters: 1,
  minCycles: 40,
  presetDistance: 0.25,
  weakCoverage: 0.2,
  wideCoverage: 0.4,
  wideKnobs: 6,
  attackBudget: 10000,
  meanValidatedWr: 0.65,
  maxValidatedWr: 0.75,
  transferMean: 0.55,
  transferableShare: 0.5,
};

export interface InternalResult {
  p95: number;
  max: { id: string; wr: number };
  counters: Array<{ id: string; count: number }>;
  cycles: number;
}

export interface InternalLimits {
  maxP95: number;
  maxWr: number;
  minCounters: number;
  minCycles: number;
}

export interface AttackRow {
  targetId: string;
  validatedWr: number;
  transferabilityMean: number;
  /** Evaluations used: the requested budget rounded down to whole generations. */
  searchBudget: number;
}

const pct = (value: number) => `${(value * 100).toFixed(1)}%`;

export function internalFailures(result: InternalResult, limits: InternalLimits): string[] {
  const failures: string[] = [];
  if (!(result.p95 < limits.maxP95)) failures.push(`p95 ${pct(result.p95)} is not below ${pct(limits.maxP95)}`);
  if (!(result.max.wr < limits.maxWr)) failures.push(`max ${result.max.id} ${pct(result.max.wr)} is not below ${pct(limits.maxWr)}`);
  for (const { id, count } of result.counters) {
    if (count < limits.minCounters) failures.push(`${id} has only ${count} counters`);
  }
  if (result.cycles < limits.minCycles) failures.push(`cycles ${result.cycles} < ${limits.minCycles}`);
  return failures;
}

/** `rows` holds the worst counter found for each target. */
export function externalFailures(rows: AttackRow[], targets: readonly string[]): string[] {
  const failures: string[] = [];
  const attacked = new Set(rows.map((row) => row.targetId));
  const missing = targets.filter((id) => !attacked.has(id));
  if (missing.length > 0) failures.push(`no attack result for ${missing.join(", ")}`);
  const unknown = [...attacked].filter((id) => !targets.includes(id));
  if (unknown.length > 0) failures.push(`attack result for ${unknown.join(", ")}, not in the roster`);
  if (rows.length === 0) return failures;
  for (const row of rows) {
    if (!(row.searchBudget >= ROSTER_LIMITS.attackBudget)) {
      failures.push(`${row.targetId} was attacked with budget ${row.searchBudget} < ${ROSTER_LIMITS.attackBudget}`);
    }
    if (!Number.isFinite(row.transferabilityMean)) failures.push(`${row.targetId} has no transferability result`);
  }
  const mean = rows.reduce((sum, row) => sum + row.validatedWr, 0) / rows.length;
  const max = Math.max(...rows.map((row) => row.validatedWr));
  const transferable = rows.filter((row) => row.transferabilityMean > ROSTER_LIMITS.transferMean).length;
  if (!(mean <= ROSTER_LIMITS.meanValidatedWr)) failures.push(`mean validatedWr ${pct(mean)} > ${pct(ROSTER_LIMITS.meanValidatedWr)}`);
  if (!(max <= ROSTER_LIMITS.maxValidatedWr)) failures.push(`max validatedWr ${pct(max)} > ${pct(ROSTER_LIMITS.maxValidatedWr)}`);
  if (!(transferable < rows.length * ROSTER_LIMITS.transferableShare)) {
    failures.push(`${transferable} of ${rows.length} targets have transferable counters, not fewer than ${pct(ROSTER_LIMITS.transferableShare)}`);
  }
  return failures;
}
