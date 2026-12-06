-- Least-privilege role for the API and worker processes. Deployments create a login role that is a member of it,
-- e.g. `create role ipa_api login password '...' in role ipa_app;`, and run migrations as the schema owner.
do $$
begin
  create role ipa_app nologin;
exception when duplicate_object or unique_violation then null;  -- unique_violation: a concurrent create on a fresh cluster
end $$;
grant usage on schema public to ipa_app;
grant select, insert, update, delete on all tables in schema public to ipa_app;
grant usage, select on all sequences in schema public to ipa_app;
-- The audit trail is append-only for the application; migrations are the owner's.
revoke update, delete, truncate on audit_log from ipa_app;
revoke insert, update, delete, truncate on schema_migrations from ipa_app;
