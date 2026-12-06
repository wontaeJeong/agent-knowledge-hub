# Directory event recovery and retention

Requirements: ACL-007, ACL-013, SEC-009 and LIF-006. Source ACLs, legal holds and deletion history remain independently enforced. This change is not evidence of knowledge quality or operational acceptance.

## Recovery boundary

The current signed v3 recovery ledger records directory-managed subject hashes, including subjects absent from the older database backup. Recovery applies the fences before release and revokes historical sessions, credentials and directory stream authority. An owner who is fenced, or whose restored event connection is recovery-blocked, cannot count as an admissible owner. At least one independently admissible human Owner must exist for every released space. A synthetic end-to-end test exercises that Owner's fresh OIDC login and verified group sync; this is not a guarantee that an actual provider will admit an operator.

The previous implementation accepted a signed positive reauthorization despite having no secure method to re-establish a directory event stream. That behavior was unsafe: later signed disable events could not take effect. The current implementation rejects any directory reauthorization request with `DIRECTORY_RECOVERY_REAUTHORIZATION_UNSUPPORTED` and continues to block existing `reauthorized=true` flags. A positive attestation does not clear the fence. If all Owners are fenced, keep quarantine and use an independent eligible Owner; the product has no implemented safe stream recovery or directory-managed reauthorization procedure. Design and validate such a procedure separately before relaxing this restriction.

Migration 163 records subject hashes and recovery fences. A v1/v2 ledger and an older v3 ledger without the signing-key identifier do not prove the current directory state and signing key; obtain a new v3 signed snapshot from the current source. An old database backup itself remains usable with a current snapshot. A signed empty subject list represents a verified current snapshot with no directory-managed subjects; absence from an old backup does not establish that fact.

## Signing and operations

The v3 ledger binds a domain-separated HMAC identifier of its signing key to the verified restore. Policy preview and release compare that identifier with the identifier derived from `CURRENT_POLICY_SIGNING_KEY` and reject the same actual signing key, even when the two encryption keys differ. Tampering with the ledger identifier is rejected when its signature is verified. Generate strong random keys: the identifier is not a substitute for key entropy. Distinct key values do not demonstrate independent operators, custody, access controls or approval; verify those independently.

Use `scripts/k8s/operations-recovery-ledger.mts` for the current signed ledger, followed by the independently signed current policy through `scripts/k8s/operations-current-policy.mts` sign, preview and release. The policy's current human identities and ownership require independent verification. An operator's assertion is not an actual IdP verification, and the offline restore cannot establish completeness of provider events or detect changes after the snapshot. Control changes from source snapshot through promotion; if current provider status, ownership or evidence is uncertain, keep quarantine. Actual IdP, real production data and promotion were not tested.

The runtime app and backup roles receive SELECT only on `identity_recovery_fences`; a restricted SECURITY DEFINER trigger can invalidate a previously recorded flag when a principal is disabled. Synthetic UUID roles verified read access, direct-write rejection and backup ledger capture. Deployed roles were not tested. A synthetic PG17 test stripped migrations 158–161 and 163 before a dump and verified the new migration on isolated restore; it is not a released production dump.

Verified group synchronization also checks recovery admission before storing proofs or changing projected membership, including for a subject whose event row did not exist in the old backup.
