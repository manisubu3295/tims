-- 0003 timesheet: shifts, breaks, assignments, rules with effective dates, holidays, leave,
-- corrections, pay groups and periods, locks, and adjustments for punches that arrive after a lock.
-- Timesheets for open periods are calculated on demand from raw punches; only locked periods store results.

ALTER TABLE employee ADD COLUMN site text;
ALTER TABLE machine ADD COLUMN pairing text NOT NULL DEFAULT 'first_last' CHECK (pairing IN ('first_last', 'alternate', 'direction'));
-- Latest wall-clock time up to which this machine's punches are known complete. After it, days show "Waiting for data".
ALTER TABLE machine ADD COLUMN complete_until timestamp;

CREATE TABLE shift (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenant(id),
  name                text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  start_time          time NOT NULL,
  end_time            time NOT NULL,
  crosses_midnight    boolean NOT NULL DEFAULT false,
  grace_late_min      integer NOT NULL DEFAULT 10 CHECK (grace_late_min BETWEEN 0 AND 240),
  grace_early_min     integer NOT NULL DEFAULT 10 CHECK (grace_early_min BETWEEN 0 AND 240),
  full_day_min        integer NOT NULL DEFAULT 480 CHECK (full_day_min BETWEEN 1 AND 1440),
  half_day_min        integer NOT NULL DEFAULT 240 CHECK (half_day_min BETWEEN 0 AND 1440),
  early_window_min    integer NOT NULL DEFAULT 180 CHECK (early_window_min BETWEEN 0 AND 720),
  late_window_min     integer NOT NULL DEFAULT 240 CHECK (late_window_min BETWEEN 0 AND 720),
  active              boolean NOT NULL DEFAULT true,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (half_day_min <= full_day_min)
);
CREATE UNIQUE INDEX shift_name_unique ON shift (tenant_id, lower(btrim(name)));

CREATE TABLE shift_break (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shift_id        uuid NOT NULL REFERENCES shift(id) ON DELETE CASCADE,
  sort            integer NOT NULL DEFAULT 0,
  name            text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  kind            text NOT NULL CHECK (kind IN ('fixed', 'allowance')),
  start_time      time,
  end_time        time,
  minutes         integer CHECK (minutes BETWEEN 1 AND 480),
  paid            boolean NOT NULL DEFAULT false,
  mode            text NOT NULL CHECK (mode IN ('measured', 'auto')),
  after_min       integer CHECK (after_min BETWEEN 0 AND 1440),
  grace_min       integer NOT NULL DEFAULT 0 CHECK (grace_min BETWEEN 0 AND 120),
  extra           text NOT NULL DEFAULT 'deduct' CHECK (extra IN ('ignore', 'deduct', 'exception')),
  CHECK ((kind = 'fixed' AND start_time IS NOT NULL AND end_time IS NOT NULL) OR (kind = 'allowance' AND minutes IS NOT NULL))
);

-- Who works which shift. The most specific scope wins: employee, then department, then site, then company.
CREATE TABLE shift_assignment (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  scope           text NOT NULL CHECK (scope IN ('company', 'site', 'department', 'employee')),
  scope_value     text NOT NULL DEFAULT '',      -- site name, department name or employee id; '' for company
  kind            text NOT NULL CHECK (kind IN ('fixed', 'double', 'rotation', 'auto')),
  shift_ids       uuid[] NOT NULL,               -- fixed: 1; double: 2; rotation: one per week in turn; auto: the candidates
  rotation_start  date,                          -- rotation: the Monday (week start) that uses shift_ids[1]
  effective_from  date NOT NULL,
  effective_to    date,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (effective_to IS NULL OR effective_to >= effective_from),
  CHECK (cardinality(shift_ids) >= 1),
  CHECK (kind <> 'double' OR cardinality(shift_ids) = 2),
  CHECK (kind <> 'rotation' OR rotation_start IS NOT NULL)
);
CREATE INDEX shift_assignment_scope_idx ON shift_assignment (tenant_id, scope, scope_value, effective_from);

-- Attendance rules (repeat gap, day change, missing punch, overtime ...) as a partial JSON object.
-- Company rows hold the full rules; site, department and employee rows override some keys. Latest effective_from wins.
CREATE TABLE rule_setting (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  scope           text NOT NULL CHECK (scope IN ('company', 'site', 'department', 'employee')),
  scope_value     text NOT NULL DEFAULT '',
  effective_from  date NOT NULL,
  rules           jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid REFERENCES app_user(id),
  UNIQUE (tenant_id, scope, scope_value, effective_from)
);

CREATE TABLE holiday (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  day         date NOT NULL,
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  site        text                                -- NULL: every site
);
CREATE UNIQUE INDEX holiday_unique ON holiday (tenant_id, day, coalesce(site, ''));

CREATE TABLE leave_type (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  paid          boolean NOT NULL,
  half_allowed  boolean NOT NULL DEFAULT true,
  yearly_days   numeric(5,1),                      -- NULL: no balance kept
  active        boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX leave_type_name_unique ON leave_type (tenant_id, lower(btrim(name)));

CREATE TABLE leave_entry (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id   uuid NOT NULL REFERENCES employee(id),
  day           date NOT NULL,
  type_id       uuid NOT NULL REFERENCES leave_type(id),
  half          boolean NOT NULL DEFAULT false,
  reason        text,
  created_by    uuid REFERENCES app_user(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (employee_id, day)
);

-- HR's corrections. Never edited: a mistaken correction is revoked and a new one made. Every one has a reason.
CREATE TABLE correction (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id   uuid NOT NULL REFERENCES employee(id),
  day           date NOT NULL,                     -- the work day it applies to
  kind          text NOT NULL CHECK (kind IN ('add_punch', 'ignore_punch', 'set_status', 'set_shift', 'approve_ot', 'accept')),
  punch_at      timestamp,                         -- add_punch
  direction     text CHECK (direction IN ('in', 'out')),
  raw_punch_id  bigint REFERENCES raw_punch(id),   -- ignore_punch
  status        text CHECK (status IN ('present', 'half_day', 'absent')),
  shift_id      uuid REFERENCES shift(id),
  ot_minutes    integer CHECK (ot_minutes BETWEEN 0 AND 1440),
  reason        text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 300),
  created_by    uuid NOT NULL REFERENCES app_user(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  revoked_at    timestamptz,
  revoked_by    uuid REFERENCES app_user(id),
  CHECK (kind <> 'add_punch' OR punch_at IS NOT NULL),
  CHECK (kind <> 'ignore_punch' OR raw_punch_id IS NOT NULL),
  CHECK (kind <> 'set_status' OR status IS NOT NULL),
  CHECK (kind <> 'set_shift' OR shift_id IS NOT NULL),
  CHECK (kind <> 'approve_ot' OR ot_minutes IS NOT NULL)
);
CREATE INDEX correction_employee_day_idx ON correction (employee_id, day) WHERE revoked_at IS NULL;

-- Pay groups: each has its own period, approval and lock. Salary settings arrive in phase 4.
CREATE TABLE pay_group (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  frequency     text NOT NULL DEFAULT 'weekly' CHECK (frequency IN ('weekly', 'monthly')),
  week_start    integer NOT NULL DEFAULT 1 CHECK (week_start BETWEEN 1 AND 7),   -- weekly: 1 = Monday
  month_start   integer NOT NULL DEFAULT 1 CHECK (month_start BETWEEN 1 AND 28), -- monthly: 26 = 26th to 25th
  is_default    boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX pay_group_name_unique ON pay_group (tenant_id, lower(btrim(name)));
CREATE UNIQUE INDEX pay_group_default ON pay_group (tenant_id) WHERE is_default;
INSERT INTO pay_group (tenant_id, name, frequency, week_start, is_default) VALUES ('00000000-0000-0000-0000-000000000001', 'All staff', 'weekly', 1, true);
ALTER TABLE employee ADD COLUMN pay_group_id uuid REFERENCES pay_group(id);

-- A locked period: the engine's inputs (rules, shifts, plans, leave, holidays, HR's decisions) and its results,
-- frozen so the period always recalculates by its own rules.
CREATE TABLE period_lock (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pay_group_id     uuid NOT NULL REFERENCES pay_group(id),
  from_day         date NOT NULL,
  to_day           date NOT NULL,
  locked_at        timestamptz NOT NULL DEFAULT now(),
  locked_by        uuid NOT NULL REFERENCES app_user(id),
  override_reason  text,                           -- Admin approved although data was incomplete
  UNIQUE (pay_group_id, from_day),
  CHECK (to_day >= from_day)
);

CREATE TABLE period_lock_employee (
  lock_id       uuid NOT NULL REFERENCES period_lock(id),
  employee_id   uuid NOT NULL REFERENCES employee(id),
  input         jsonb NOT NULL,                    -- EmployeeInput without punches
  result        jsonb NOT NULL,                    -- EmployeeResult at lock time
  PRIMARY KEY (lock_id, employee_id)
);

-- A punch that arrives after its period was locked: the locked period is recalculated by its own saved rules,
-- and only the difference is carried into the next open period, showing the original date.
CREATE TABLE timesheet_adjustment (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id   uuid NOT NULL REFERENCES employee(id),
  lock_id       uuid NOT NULL REFERENCES period_lock(id),
  original_day  date NOT NULL,
  delta         jsonb NOT NULL,                    -- { dayValue, payableMinutes, otMinutes, lateMinutes, ... }
  before        jsonb NOT NULL,                    -- the day as locked (or as last adjusted)
  after         jsonb NOT NULL,                    -- the day recalculated
  created_at    timestamptz NOT NULL DEFAULT now(),
  carried_by    uuid REFERENCES period_lock(id)    -- the later lock that included this line; NULL while still to carry
);
CREATE INDEX timesheet_adjustment_employee_idx ON timesheet_adjustment (employee_id, created_at);

-- Sample defaults, each "Not confirmed" until the Admin confirms (the salary checklist reads these).
INSERT INTO app_setting (tenant_id, key, value, confirmed) VALUES
  ('00000000-0000-0000-0000-000000000001', 'checklist.shifts', 'false', false),
  ('00000000-0000-0000-0000-000000000001', 'checklist.breaks', 'false', false),
  ('00000000-0000-0000-0000-000000000001', 'checklist.night_work', 'false', false),
  ('00000000-0000-0000-0000-000000000001', 'checklist.week_start', 'false', false),
  ('00000000-0000-0000-0000-000000000001', 'checklist.pay_day', 'false', false),
  ('00000000-0000-0000-0000-000000000001', 'checklist.overtime', 'false', false),
  ('00000000-0000-0000-0000-000000000001', 'checklist.machines', 'false', false);
