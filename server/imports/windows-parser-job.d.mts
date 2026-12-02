import type { ChildProcess } from "node:child_process";

export function boundWindowsParser<T extends ChildProcess>(
  launch: () => T,
  limit: number,
): T;
