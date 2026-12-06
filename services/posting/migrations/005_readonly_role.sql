-- Read-only role for the recovery investigator's MCP server: it may read every table, and may only write the QBO
-- token row (an access-token refresh rotates the refresh token, which must be persisted or the connection is lost).
do $$
begin
  create role ipa_readonly nologin;
exception when duplicate_object or unique_violation then null;
end $$;
grant usage on schema public to ipa_readonly;
grant select on all tables in schema public to ipa_readonly;
grant insert, update on qbo_tokens to ipa_readonly;

-- W3C traceparent of the approval that created a posting job, so the worker's post_bill span links back to it.
alter table outbox add column if not exists traceparent text;
