-- 0001 foundation: tenants, company, users, sessions, recovery codes, settings, audit.
-- Every business table carries tenant_id; one default tenant for now.

CREATE TABLE tenant (
  id          uuid PRIMARY KEY,
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO tenant (id, name) VALUES ('00000000-0000-0000-0000-000000000001', 'Default');

CREATE TABLE company (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  name        text NOT NULL CHECK (length(trim(name)) > 0),
  address     text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX company_tenant_idx ON company (tenant_id);

CREATE TABLE app_user (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES tenant(id),
  username              text NOT NULL CHECK (username ~ '^[a-z0-9._-]{3,32}$'),
  display_name          text NOT NULL,
  role                  text NOT NULL CHECK (role IN ('admin','hr','viewer')),
  salary_access         boolean NOT NULL DEFAULT false,
  password_hash         text NOT NULL,
  must_change_password  boolean NOT NULL DEFAULT false,
  language              text NOT NULL DEFAULT 'en' CHECK (language IN ('en','ta')),
  failed_logins         integer NOT NULL DEFAULT 0,
  locked_until          timestamptz,
  disabled_at           timestamptz,
  last_login_at         timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT viewer_no_salary CHECK (NOT (role = 'viewer' AND salary_access)),
  UNIQUE (tenant_id, username)
);

CREATE TABLE user_session (
  token_hash    text PRIMARY KEY,           -- sha256 of the cookie token; the token itself is never stored
  user_id       uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  user_agent    text
);
CREATE INDEX user_session_user_idx ON user_session (user_id);

CREATE TABLE recovery_code (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
  code_hash   text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  used_at     timestamptz
);
CREATE UNIQUE INDEX recovery_code_one_active ON recovery_code (user_id) WHERE used_at IS NULL;

-- Settings with effective dates come in phase 3; this holds app-level values (setup state, retention).
CREATE TABLE app_setting (
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  key         text NOT NULL,
  value       jsonb NOT NULL,
  confirmed   boolean NOT NULL DEFAULT false,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid REFERENCES app_user(id),
  PRIMARY KEY (tenant_id, key)
);
INSERT INTO app_setting (tenant_id, key, value, confirmed) VALUES
  ('00000000-0000-0000-0000-000000000001', 'retention.years', '5', false),
  ('00000000-0000-0000-0000-000000000001', 'network.lanAccess', 'false', true);

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenant(id),
  at          timestamptz NOT NULL DEFAULT now(),
  user_id     uuid REFERENCES app_user(id),
  username    text,                         -- kept even if the user is later removed
  action      text NOT NULL,
  entity      text,
  entity_id   text,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_log_tenant_at_idx ON audit_log (tenant_id, at DESC);

-- audit log is append-only
CREATE FUNCTION audit_log_no_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_no_change();
