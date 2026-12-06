export function createPrivateRestoreDatabase(
  db: { query(sql: string): Promise<unknown> },
  name: string,
  onCreated: () => void,
): Promise<void>;
