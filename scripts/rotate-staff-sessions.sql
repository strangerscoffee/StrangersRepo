-- Explicit cutover operation only. Drain sign-in first, including during rollback.
-- This signs every employee out and drops remembered PIN device trust.
-- Repeat after restoring an earlier database before accepting staff traffic.
UPDATE users SET session_ver = session_ver + 1;
