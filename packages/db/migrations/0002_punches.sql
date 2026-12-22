-- Phase 2: sources, machines, employees, enrolled numbers, raw punches, imports.
-- Punch times are the machine's wall-clock time: timestamp WITHOUT time zone, never converted.

-- A source is one vendor system (one list of enrolled numbers). Enrolled numbers belong to a source.
CREATE TABLE source (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  no          integer NOT NULL,                       -- short number for generated codes (S1-5)
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  kind        text NOT NULL DEFAULT 'manual' CHECK (kind IN ('manual')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid REFERENCES app_user(id),
  UNIQUE (tenant_id, no)
);
CREATE UNIQUE INDEX source_name_unique ON source (tenant_id, lower(btrim(name)));

-- A physical machine. Identified by serial number where the source gives a real one.
CREATE TABLE machine (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  source_id   uuid NOT NULL REFERENCES source(id),   -- whose enrolled numbers this machine uses
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  serial      text,
  site        text,
  status      text NOT NULL DEFAULT 'included' CHECK (status IN ('included', 'ignored')),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX machine_serial_unique ON machine (tenant_id, upper(serial)) WHERE serial IS NOT NULL;

-- How a source names a machine (eSSL DeviceId 14, ZK MachineNumber 1, a CSV column value, "" for a whole file).
CREATE TABLE machine_link (
  source_id   uuid NOT NULL REFERENCES source(id),
  vendor_key  text NOT NULL,
  machine_id  uuid NOT NULL REFERENCES machine(id),
  PRIMARY KEY (source_id, vendor_key)
);

CREATE TABLE employee (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenant(id),
  code              text NOT NULL CHECK (length(btrim(code)) BETWEEN 1 AND 40),
  name              text NOT NULL DEFAULT '' CHECK (length(name) <= 120),
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'left')),
  department        text,
  joined_on         date,
  left_on           date,
  origin_source_id  uuid REFERENCES source(id),      -- created from this source's list
  edited_at         timestamptz,                     -- set when HR edits; the source then stops updating the record
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX employee_code_unique ON employee (tenant_id, lower(btrim(code)));

-- People as a source lists them: allow-listed fields only (never templates, ID numbers, passwords).
CREATE TABLE source_person (
  source_id    uuid NOT NULL REFERENCES source(id),
  key          text NOT NULL,                        -- vendor record id, or dc:<enrolled> for text files
  code         text,
  device_code  text NOT NULL,
  name         text,
  status       text CHECK (status IN ('active', 'left')),
  department   text,
  joined_on    date,
  left_on      date,
  seen_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, key)
);
CREATE INDEX source_person_device_code_idx ON source_person (source_id, device_code);

-- An enrolled number in a source, and the employee it belongs to.
--   linked     exactly one person record fits, employee found or created from it
--   suggested  one record fits but its code belongs to an employee from elsewhere: HR confirms
--   unmatched  no record fits
--   ambiguous  more than one record shares this number: HR chooses
CREATE TABLE enrolment (
  source_id               uuid NOT NULL REFERENCES source(id),
  enrolled                text NOT NULL,
  employee_id             uuid REFERENCES employee(id),
  state                   text NOT NULL CHECK (state IN ('linked', 'suggested', 'unmatched', 'ambiguous')),
  suggested_employee_id   uuid REFERENCES employee(id),
  linked_by               uuid REFERENCES app_user(id),   -- null = matched automatically
  first_seen              timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, enrolled),
  CHECK ((state = 'linked') = (employee_id IS NOT NULL))
);
CREATE INDEX enrolment_employee_idx ON enrolment (employee_id);

CREATE TABLE import_batch (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenant(id),
  source_id             uuid NOT NULL REFERENCES source(id),
  kind                  text NOT NULL CHECK (kind IN ('upload')),
  file_name             text,
  file_size             bigint,
  file_sha256           text,
  format                text,
  profile               text,
  mapping               jsonb,
  range_from            date,
  range_to              date,
  rows_read             integer NOT NULL DEFAULT 0,
  rows_rejected         integer NOT NULL DEFAULT 0,
  punches_in_range      integer NOT NULL DEFAULT 0,
  punches_new           integer NOT NULL DEFAULT 0,
  punches_existing      integer NOT NULL DEFAULT 0,
  punches_ignored       integer NOT NULL DEFAULT 0,
  employees_created     integer NOT NULL DEFAULT 0,
  rejected_sample       jsonb NOT NULL DEFAULT '[]',
  first_punch           timestamp,
  last_punch            timestamp,
  started_at            timestamptz NOT NULL DEFAULT now(),
  finished_at           timestamptz,
  created_by            uuid REFERENCES app_user(id)
);
CREATE INDEX import_batch_tenant_idx ON import_batch (tenant_id, started_at DESC);

-- Raw punches: only ever added. Unique key: machine, enrolled number, punch time (never direction).
CREATE TABLE raw_punch (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  machine_id   uuid NOT NULL REFERENCES machine(id),
  enrolled     text NOT NULL,
  punch_at     timestamp NOT NULL,
  direction    text,
  import_id    uuid NOT NULL REFERENCES import_batch(id),
  received_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (machine_id, enrolled, punch_at)
);
CREATE INDEX raw_punch_at_idx ON raw_punch (punch_at);
CREATE INDEX raw_punch_machine_at_idx ON raw_punch (machine_id, punch_at);

CREATE FUNCTION raw_punch_no_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Retention deletion (Admin-confirmed, logged) is the only exception, and must say so explicitly.
  IF TG_OP = 'DELETE' AND current_setting('tims.retention_delete', true) = 'on' THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'raw_punch is append-only';
END $$;
CREATE TRIGGER raw_punch_append_only BEFORE UPDATE OR DELETE ON raw_punch
  FOR EACH ROW EXECUTE FUNCTION raw_punch_no_change();

-- An uploaded file waiting to be imported. The file itself is deleted after import (or after a day).
CREATE TABLE upload (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  created_by  uuid REFERENCES app_user(id),
  file_name   text NOT NULL,
  file_size   bigint NOT NULL,
  file_sha256 text NOT NULL,
  stored_name text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  imported_at timestamptz,
  import_id   uuid REFERENCES import_batch(id)
);

-- Remembered column matching, per source and file layout.
CREATE TABLE upload_mapping (
  source_id   uuid NOT NULL REFERENCES source(id),
  signature   text NOT NULL,
  mapping     jsonb NOT NULL,
  container   text,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source_id, signature)
);
