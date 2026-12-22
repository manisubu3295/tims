-- 0006 automatic reading: how each source is read, what the reader last did, and the work asked of it.
ALTER TABLE source DROP CONSTRAINT source_kind_check;
ALTER TABLE source ADD CONSTRAINT source_kind_check CHECK (kind IN ('manual', 'access', 'folder', 'mssql'));
ALTER TABLE source
  ADD COLUMN enabled          boolean NOT NULL DEFAULT false,
  ADD COLUMN config           jsonb NOT NULL DEFAULT '{}',      -- never a password
  ADD COLUMN secret           text,                             -- Windows data protection (this PC only), base64
  ADD COLUMN interval_minutes integer NOT NULL DEFAULT 5 CHECK (interval_minutes BETWEEN 1 AND 1440),
  ADD COLUMN lookback_days    integer NOT NULL DEFAULT 45 CHECK (lookback_days BETWEEN 1 AND 400),
  ADD CONSTRAINT source_manual_off CHECK (kind <> 'manual' OR NOT enabled);

-- What the reader knows about each source. Written by the reader only (and cleared when the source is changed).
CREATE TABLE source_state (
  source_id     uuid PRIMARY KEY REFERENCES source(id) ON DELETE CASCADE,
  next_run_at   timestamptz NOT NULL DEFAULT now(),
  last_attempt  timestamptz,
  last_success  timestamptz,
  last_added    integer,
  failures      integer NOT NULL DEFAULT 0,
  error         text,                                           -- stable code, shown in plain words
  error_details jsonb,
  warning       text,
  cursor        jsonb NOT NULL DEFAULT '{}'                      -- per table: highest record number and row count; last file seen
);

-- Each file of a watched folder is imported once, and again only if it changes.
CREATE TABLE source_file (
  source_id   uuid NOT NULL REFERENCES source(id) ON DELETE CASCADE,
  name        text NOT NULL,
  size        bigint NOT NULL,
  modified_ms bigint NOT NULL,
  status      text NOT NULL CHECK (status IN ('done', 'failed')),
  attempts    integer NOT NULL DEFAULT 1,
  error       text,
  import_id   uuid REFERENCES import_batch(id),
  seen_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, name)
);

-- Work asked for on a screen: test the connection, look at a date range, or read it now. The reader does it, so a test
-- proves what the service can reach, not what the user's own window can.
CREATE TABLE reader_job (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id     uuid NOT NULL REFERENCES source(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('test', 'preview', 'read')),
  range_from    date,
  range_to      date,
  status        text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  result        jsonb,
  error         text,
  error_details jsonb,
  requested_by  uuid REFERENCES app_user(id),
  requested_at  timestamptz NOT NULL DEFAULT now(),
  started_at    timestamptz,
  finished_at   timestamptz
);
CREATE INDEX reader_job_open_idx ON reader_job (requested_at) WHERE status IN ('queued', 'running');

CREATE TABLE reader_status (
  only_one     boolean PRIMARY KEY DEFAULT true CHECK (only_one),
  heartbeat_at timestamptz NOT NULL,
  started_at   timestamptz NOT NULL,
  version      text NOT NULL
);

ALTER TABLE import_batch DROP CONSTRAINT import_batch_kind_check;
ALTER TABLE import_batch ADD CONSTRAINT import_batch_kind_check CHECK (kind IN ('upload', 'auto'));

-- A machine the reader found by itself: listed for the Admin to name, give a site, include or ignore.
ALTER TABLE machine ADD COLUMN reviewed boolean NOT NULL DEFAULT true;
