// SPDX-License-Identifier: MIT

// Allow changing a website's EasyPay merchant PID only while the old PID has no
// EasyPay order history. The identity and revision checks stay intact.
export const V56_MUTABLE_EPAY_PID_SQL = `
DROP TRIGGER IF EXISTS epay_sites_update_guard;
CREATE TRIGGER epay_sites_update_guard BEFORE UPDATE ON epay_sites
WHEN NEW.site_id != OLD.site_id OR NEW.created_at != OLD.created_at
 OR NEW.revision != OLD.revision + 1 OR NEW.updated_at < OLD.updated_at
 OR (NEW.pid != OLD.pid AND (
   NEW.pid NOT BETWEEN 1 AND 9007199254740991
   OR EXISTS (SELECT 1 FROM epay_orders WHERE pid = OLD.pid)
 ))
BEGIN SELECT RAISE(ABORT, 'epay site identity or revision is invalid'); END;
`;
