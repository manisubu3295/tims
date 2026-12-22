-- 0004 salary: components, structures, what each employee is paid, salary runs, payslips, advances and payment records.
-- Money is numeric. An approved run keeps a copy of every rule and input it used (payslip.input).

-- Pay frequencies beyond weekly and monthly, and the pay day.
ALTER TABLE pay_group DROP CONSTRAINT pay_group_frequency_check;
ALTER TABLE pay_group ADD CONSTRAINT pay_group_frequency_check CHECK (frequency IN ('weekly', 'biweekly', 'semi_monthly', 'monthly', 'custom'));
ALTER TABLE pay_group ADD COLUMN anchor date;                       -- every two weeks: the first day of any one period
ALTER TABLE pay_group ADD COLUMN pay_day_offset integer NOT NULL DEFAULT 0 CHECK (pay_day_offset BETWEEN 0 AND 31);
ALTER TABLE pay_group ADD CONSTRAINT pay_group_anchor_check CHECK (frequency <> 'biweekly' OR anchor IS NOT NULL);

CREATE TABLE pay_period_custom (
  pay_group_id  uuid NOT NULL REFERENCES pay_group(id) ON DELETE CASCADE,
  from_day      date NOT NULL,
  to_day        date NOT NULL,
  PRIMARY KEY (pay_group_id, from_day),
  CHECK (to_day >= from_day AND to_day - from_day <= 61)
);

CREATE TABLE salary_component (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenant(id),
  code             text NOT NULL CHECK (code ~ '^[a-z][a-z0-9_]{0,39}$'),
  name             text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  type             text NOT NULL CHECK (type IN ('earning', 'deduction', 'info')),
  preset           text NOT NULL CHECK (preset IN ('fixed', 'percent', 'per_day', 'per_hour', 'overtime', 'piece', 'formula')),
  preset_of        text,                              -- percent: the component (or "salary") it is a percentage of
  formula          text NOT NULL CHECK (length(formula) BETWEEN 1 AND 1000),
  value            numeric(14,4),                     -- the number the formula calls "value"
  rounding         text NOT NULL DEFAULT 'paise' CHECK (rounding IN ('paise', 'rupee', 'rupee_up', 'rupee_down')),
  timing           text NOT NULL DEFAULT 'every_run' CHECK (timing IN ('every_run', 'split', 'first_run', 'last_run')),
  show_on_payslip  boolean NOT NULL DEFAULT true,
  active           boolean NOT NULL DEFAULT true,
  sample           boolean NOT NULL DEFAULT false,    -- a template to confirm with a payroll adviser
  UNIQUE (tenant_id, code)
);

-- The client's own numbers per employee, usable in formulas by their code.
CREATE TABLE salary_field (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES tenant(id),
  code       text NOT NULL CHECK (code ~ '^[a-z][a-z0-9_]{0,39}$'),
  name       text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  UNIQUE (tenant_id, code)
);

CREATE TABLE salary_structure (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenant(id),
  name             text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  day_basis        text NOT NULL DEFAULT 'period' CHECK (day_basis IN ('period', 'fixed', 'working')),
  fixed_days       numeric(5,2) NOT NULL DEFAULT 26 CHECK (fixed_days > 0),
  hours_per_day    numeric(5,2) NOT NULL DEFAULT 8 CHECK (hours_per_day > 0 AND hours_per_day <= 24),
  paid_weekly_off  boolean NOT NULL DEFAULT false,
  paid_holiday     boolean NOT NULL DEFAULT false,
  ot_rate_normal   numeric(6,3) NOT NULL DEFAULT 2 CHECK (ot_rate_normal >= 0),
  ot_rate_off      numeric(6,3) NOT NULL DEFAULT 2 CHECK (ot_rate_off >= 0),
  ot_rate_holiday  numeric(6,3) NOT NULL DEFAULT 2 CHECK (ot_rate_holiday >= 0),
  active           boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX salary_structure_name_unique ON salary_structure (tenant_id, lower(btrim(name)));

CREATE TABLE salary_structure_component (
  structure_id  uuid NOT NULL REFERENCES salary_structure(id) ON DELETE CASCADE,
  component_id  uuid NOT NULL REFERENCES salary_component(id),
  sort          integer NOT NULL,
  PRIMARY KEY (structure_id, component_id),
  UNIQUE (structure_id, sort)
);

-- What an employee is paid, from a date on.
CREATE TABLE employee_salary (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id     uuid NOT NULL REFERENCES employee(id),
  effective_from  date NOT NULL,
  type            text NOT NULL CHECK (type IN ('monthly', 'daily', 'hourly', 'piece')),
  amount          numeric(14,4) NOT NULL DEFAULT 0 CHECK (amount >= 0),
  structure_id    uuid NOT NULL REFERENCES salary_structure(id),
  component_values jsonb NOT NULL DEFAULT '{}',       -- component code -> this employee's value, as decimal text
  fields          jsonb NOT NULL DEFAULT '{}',        -- salary_field code -> decimal text
  created_by      uuid REFERENCES app_user(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (employee_id, effective_from)
);

CREATE TABLE salary_run (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pay_group_id        uuid NOT NULL REFERENCES pay_group(id),
  lock_id             uuid NOT NULL UNIQUE REFERENCES period_lock(id),  -- only an approved timesheet can be paid
  from_day            date NOT NULL,
  to_day              date NOT NULL,
  pay_day             date NOT NULL,
  run_index           integer NOT NULL,
  run_count           integer NOT NULL,
  status              text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved')),
  weekly_ot_approved  boolean NOT NULL DEFAULT false,
  created_by          uuid NOT NULL REFERENCES app_user(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  approved_by         uuid REFERENCES app_user(id),
  approved_at         timestamptz,
  CHECK ((status = 'approved') = (approved_at IS NOT NULL))
);
CREATE INDEX salary_run_group_idx ON salary_run (pay_group_id, from_day);

CREATE TABLE payslip (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id        uuid NOT NULL REFERENCES salary_run(id) ON DELETE CASCADE,
  employee_id   uuid NOT NULL REFERENCES employee(id),
  input         jsonb NOT NULL,                       -- SalaryInput: every rule and figure used
  result        jsonb NOT NULL,                       -- PayslipResult
  gross         numeric(14,2) NOT NULL,
  deductions    numeric(14,2) NOT NULL,
  net           numeric(14,2) NOT NULL,
  blocking      integer NOT NULL DEFAULT 0,
  warnings      integer NOT NULL DEFAULT 0,
  paid_on       date,
  paid_method   text CHECK (paid_method IN ('cash', 'bank', 'upi')),
  paid_by       uuid REFERENCES app_user(id),
  UNIQUE (run_id, employee_id),
  CHECK ((paid_on IS NULL) = (paid_method IS NULL))
);
CREATE INDEX payslip_employee_idx ON payslip (employee_id);

-- One-off additions and deductions in a draft run. Each needs a reason.
CREATE TABLE salary_one_off (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id        uuid NOT NULL REFERENCES salary_run(id) ON DELETE CASCADE,
  employee_id   uuid NOT NULL REFERENCES employee(id),
  type          text NOT NULL CHECK (type IN ('earning', 'deduction')),
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  amount        numeric(14,2) NOT NULL CHECK (amount > 0),
  reason        text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 300),
  created_by    uuid NOT NULL REFERENCES app_user(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE salary_piece (
  run_id        uuid NOT NULL REFERENCES salary_run(id) ON DELETE CASCADE,
  employee_id   uuid NOT NULL REFERENCES employee(id),
  amount        numeric(14,2) NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (run_id, employee_id)
);

CREATE TABLE advance (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id   uuid NOT NULL REFERENCES employee(id),
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  amount        numeric(14,2) NOT NULL CHECK (amount > 0),
  given_on      date NOT NULL,
  per_run       numeric(14,2) NOT NULL CHECK (per_run > 0),
  created_by    uuid NOT NULL REFERENCES app_user(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX advance_employee_idx ON advance (employee_id);

CREATE TABLE advance_skip (
  run_id        uuid NOT NULL REFERENCES salary_run(id) ON DELETE CASCADE,
  advance_id    uuid NOT NULL REFERENCES advance(id),
  reason        text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 300),
  created_by    uuid NOT NULL REFERENCES app_user(id),
  PRIMARY KEY (run_id, advance_id)
);

-- Written when a run is approved, removed when it is reopened. Balance = amount - recovered.
CREATE TABLE advance_recovery (
  run_id        uuid NOT NULL REFERENCES salary_run(id) ON DELETE CASCADE,
  advance_id    uuid NOT NULL REFERENCES advance(id),
  amount        numeric(14,2) NOT NULL CHECK (amount > 0),
  PRIMARY KEY (run_id, advance_id)
);

-- A reopened run: what it said before, who reopened it and why. Never changed.
CREATE TABLE salary_run_history (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id        uuid NOT NULL,
  reopened_by   uuid NOT NULL REFERENCES app_user(id),
  reopened_at   timestamptz NOT NULL DEFAULT now(),
  reason        text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 300),
  run           jsonb NOT NULL,
  payslips      jsonb NOT NULL
);

-- Starting points, all editable. PF and ESI are samples, switched off: their rates must come from a payroll adviser.
INSERT INTO salary_component (tenant_id, code, name, type, preset, preset_of, formula, value, rounding, active, sample) VALUES
  ('00000000-0000-0000-0000-000000000001', 'basic',    'Basic',         'earning',   'per_day',  NULL,    'daily_rate * paid_days', NULL, 'rupee', true, false),
  ('00000000-0000-0000-0000-000000000001', 'hours',    'Hours worked',  'earning',   'per_hour', NULL,    'hourly_rate * regular_hours', NULL, 'rupee', true, false),
  ('00000000-0000-0000-0000-000000000001', 'pieces',   'Piece work',    'earning',   'piece',    NULL,    'piece_amount', NULL, 'paise', true, false),
  ('00000000-0000-0000-0000-000000000001', 'overtime', 'Overtime',      'earning',   'overtime', NULL,    'hourly_rate * (ot_normal_hours * ot_rate_normal + ot_off_hours * ot_rate_off + ot_holiday_hours * ot_rate_holiday)', NULL, 'rupee', false, true),
  ('00000000-0000-0000-0000-000000000001', 'pf',       'PF',            'deduction', 'percent',  'basic', 'basic * value / 100', 0, 'rupee', false, true),
  ('00000000-0000-0000-0000-000000000001', 'esi',      'ESI',           'deduction', 'percent',  'basic', 'basic * value / 100', 0, 'rupee_up', false, true);
INSERT INTO salary_structure (tenant_id, name) VALUES ('00000000-0000-0000-0000-000000000001', 'Daily wage');
INSERT INTO salary_structure_component (structure_id, component_id, sort)
  SELECT s.id, c.id, 1 FROM salary_structure s, salary_component c WHERE c.code = 'basic';
