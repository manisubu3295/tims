-- 0005 what the vendor's own software says about a day (eSSL AttendanceLogs).
-- Only for the comparison report. Never used for timesheets or salary: the vendor's table is often incomplete.
CREATE TABLE vendor_day (
  source_id   uuid NOT NULL REFERENCES source(id),
  enrolled    text NOT NULL,
  day         date NOT NULL,
  first_in    timestamp,                    -- wall-clock, as the vendor shows it; NULL: the vendor shows no time
  last_out    timestamp,
  status      text,                         -- the vendor's own word, such as Present
  import_id   uuid NOT NULL REFERENCES import_batch(id),
  PRIMARY KEY (source_id, enrolled, day)
);
CREATE INDEX vendor_day_day_idx ON vendor_day (day);
