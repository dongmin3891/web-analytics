-- OPTIONAL: run as administrator connected to ddongmy; not an app role.
-- Confirm the role does not exist first. Password is entered interactively.
\set ON_ERROR_STOP on
CREATE ROLE web_analytics_legacy_reader LOGIN;
\password web_analytics_legacy_reader
GRANT CONNECT ON DATABASE ddongmy TO web_analytics_legacy_reader;
GRANT USAGE ON SCHEMA public TO web_analytics_legacy_reader;
GRANT SELECT ON public.site_rum_visit_stats TO web_analytics_legacy_reader;
-- Revoke or drop this temporary role after the final sync; no old rows are deleted.
