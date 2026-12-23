-- 0007 shift roster by day, leave credited monthly, unused leave carried forward, and corrections to a leave balance.

-- One person's plan for one day. It wins over the shift assignments; no row means "as usual".
CREATE TABLE roster_day (
  employee_id   uuid NOT NULL REFERENCES employee(id),
  day           date NOT NULL,
  shift_id      uuid REFERENCES shift(id),        -- NULL: a day off
  created_by    uuid REFERENCES app_user(id),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (employee_id, day)
);
CREATE INDEX roster_day_day_idx ON roster_day (day);

ALTER TABLE leave_type
  ADD COLUMN accrual       text NOT NULL DEFAULT 'yearly' CHECK (accrual IN ('yearly', 'monthly')),  -- all in January, or a twelfth each month
  ADD COLUMN carry_max     numeric(5,1) CHECK (carry_max BETWEEN 0 AND 366),                          -- NULL: unused days end with the year
  ADD COLUMN balance_from  integer CHECK (balance_from BETWEEN 2000 AND 2100),                        -- first year whose unused days may be carried
  ADD CONSTRAINT leave_type_carry_from CHECK (carry_max IS NULL OR balance_from IS NOT NULL);

-- Opening balances and other changes HR makes to a balance. Never edited: a wrong one is put right by another.
CREATE TABLE leave_adjustment (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id   uuid NOT NULL REFERENCES employee(id),
  type_id       uuid NOT NULL REFERENCES leave_type(id),
  year          integer NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  days          numeric(5,1) NOT NULL CHECK (days <> 0),
  reason        text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 300),
  created_by    uuid NOT NULL REFERENCES app_user(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX leave_adjustment_employee_idx ON leave_adjustment (employee_id, type_id, year);
