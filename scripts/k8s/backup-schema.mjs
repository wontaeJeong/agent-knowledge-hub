// Fixed expression evaluated under the backup mutation gate and again on the source before promotion.
export const schemaFingerprintSQL = "(SELECT encode(sha256(convert_to(string_agg(version::text || ':' || hash, ',' ORDER BY version),'UTF8')),'hex') FROM schema_migrations)";
