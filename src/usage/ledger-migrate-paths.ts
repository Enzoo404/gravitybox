import { existsSync } from 'node:fs';

export function getV3MigrationPaths(dbPath: string): {
  stagePath: string;
  backupPath: string;
  journalPath: string;
} {
  return {
    stagePath: `${dbPath}.v3-stage.tmp`,
    backupPath: `${dbPath}.v2-pre-v3.bak`,
    journalPath: `${dbPath}.v3-swap.journal`,
  };
}

export function hasPendingV3MigrationArtifacts(dbPath: string): boolean {
  const { backupPath, journalPath } = getV3MigrationPaths(dbPath);
  if (existsSync(journalPath)) return true;
  if (!existsSync(dbPath) && existsSync(backupPath)) return true;
  return false;
}
