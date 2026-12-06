/** Create only a fresh generated restore DB; no other role can connect in the
 * interval between creation and revoking the default PUBLIC database grants.
 * The caller owns cleanup after onCreated has been invoked. */
export async function createPrivateRestoreDatabase(db, name, onCreated) {
  if (!/^akh_ops_restore_[a-f0-9]{32}$/.test(name))
    throw Error("ISOLATED_RESTORE_DATABASE_REQUIRED");
  await db.query(`CREATE DATABASE "${name}" WITH ALLOW_CONNECTIONS false`);
  onCreated();
  await db.query(`REVOKE ALL ON DATABASE "${name}" FROM PUBLIC`);
  await db.query(`ALTER DATABASE "${name}" WITH ALLOW_CONNECTIONS true`);
}
