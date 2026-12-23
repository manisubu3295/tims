-- 0008 Supervisor: reports, correcting days and uploading a file. Never sees salary, like Viewer.
ALTER TABLE app_user DROP CONSTRAINT app_user_role_check;
ALTER TABLE app_user ADD CONSTRAINT app_user_role_check CHECK (role IN ('admin', 'hr', 'supervisor', 'viewer'));
ALTER TABLE app_user ADD CONSTRAINT supervisor_no_salary CHECK (NOT (role = 'supervisor' AND salary_access));
