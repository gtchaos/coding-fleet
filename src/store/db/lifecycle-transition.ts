// Adapted from stablyai/orca fe38095e, MIT (see ORCA-LICENSE).
import type { DatabaseSync } from 'node:sqlite'
type LifecycleWriteTransaction = {
  savepoint: string | null
}

function beginLifecycleWriteTransaction(
  db: DatabaseSync,
  savepoint: string,
  mode: 'read' | 'write' = 'write',
): LifecycleWriteTransaction {
  if (!/^[a-z][a-z0-9_]*$/.test(savepoint)) {
    throw new Error(`Invalid lifecycle savepoint: ${savepoint}`)
  }
  const nested = db.isTransaction
  db.exec(nested ? `SAVEPOINT ${savepoint}` : mode === 'read' ? 'BEGIN' : 'BEGIN IMMEDIATE')
  return { savepoint: nested ? savepoint : null }
}

function commitLifecycleWriteTransaction(db: DatabaseSync, transaction: LifecycleWriteTransaction): void {
  db.exec(transaction.savepoint ? `RELEASE ${transaction.savepoint}` : 'COMMIT')
}

function rollbackLifecycleWriteTransaction(db: DatabaseSync, transaction: LifecycleWriteTransaction): void {
  // SQLite ends the whole transaction itself on I/O and disk-full errors; rolling back again would replace that error.
  if (!db.isTransaction) {
    return
  }
  if (transaction.savepoint) {
    db.exec(`ROLLBACK TO ${transaction.savepoint}`)
    db.exec(`RELEASE ${transaction.savepoint}`)
    return
  }
  db.exec('ROLLBACK')
}

export function runLifecycleWriteTransaction<T>(
  db: DatabaseSync,
  savepoint: string,
  operation: () => T,
  mode: 'read' | 'write' = 'write',
): T {
  const transaction = beginLifecycleWriteTransaction(db, savepoint, mode)
  try {
    const result = operation()
    commitLifecycleWriteTransaction(db, transaction)
    return result
  } catch (error) {
    rollbackLifecycleWriteTransaction(db, transaction)
    throw error
  }
}
