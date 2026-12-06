#!/bin/sh
# Runs once when the compose database is created: the login role the API and worker use. Its privileges come from
# the ipa_app role (migration 004), granted by the migrate service.
set -e
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "create role ipa_api login password '${IPA_API_DB_PASSWORD}'"
