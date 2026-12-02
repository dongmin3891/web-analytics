-- Run in web_analytics as web_analytics_owner (SET ROLE from migrator).
BEGIN;
CREATE TABLE IF NOT EXISTS public.sites (
  site_key text PRIMARY KEY CHECK (site_key ~ '^[a-z][a-z0-9-]{0,62}$'),
  account_id text NOT NULL CHECK (length(btrim(account_id)) > 0),
  site_tag text NOT NULL CHECK (length(btrim(site_tag)) > 0),
  hostname text NOT NULL CHECK (hostname = lower(btrim(hostname)) AND length(hostname) > 0),
  coverage_start date NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  UNIQUE (account_id, site_tag, hostname)
);
CREATE TABLE IF NOT EXISTS public.cloudflare_rum_daily_visits (
  account_id text NOT NULL,
  site_tag text NOT NULL,
  hostname text NOT NULL,
  visit_date date NOT NULL,
  visits bigint NOT NULL CHECK (visits BETWEEN 0 AND 9007199254740991),
  observed_at timestamptz NOT NULL,
  finalized_at timestamptz,
  PRIMARY KEY (account_id, site_tag, hostname, visit_date),
  FOREIGN KEY (account_id, site_tag, hostname) REFERENCES public.sites (account_id, site_tag, hostname),
  CHECK (visit_date <= (observed_at AT TIME ZONE 'Asia/Seoul')::date),
  CHECK (finalized_at IS NULL OR visit_date < (finalized_at AT TIME ZONE 'Asia/Seoul')::date)
);
COMMENT ON TABLE public.cloudflare_rum_daily_visits IS 'Absolute bot-excluded Cloudflare RUM visits, one row per source/site/KST date; not unique humans or edge requests.';
REVOKE ALL ON public.sites, public.cloudflare_rum_daily_visits FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO web_analytics_reader, web_analytics_writer;
GRANT SELECT ON public.sites, public.cloudflare_rum_daily_visits TO web_analytics_reader;
GRANT SELECT ON public.sites TO web_analytics_writer;
GRANT SELECT, INSERT, UPDATE ON public.cloudflare_rum_daily_visits TO web_analytics_writer;
COMMIT;
