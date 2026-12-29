/** Longest a tool call may wait inside its own retries: MCP clients often time out at 60 s. */
export const TOOL_BUDGET_MS = 45_000;

/** Whether waiting `waitMs` more still ends before `deadline`. */
export function fitsBudget(deadline: number, waitMs: number): boolean {
  return Date.now() + waitMs <= deadline;
}
