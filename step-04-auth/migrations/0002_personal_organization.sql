-- Provision the personal organization in the same transaction as the user.
-- This runs only on insertion, so signing in cannot restore a removed member.
CREATE TRIGGER provision_personal_organization
AFTER INSERT ON "user"
BEGIN
  INSERT INTO "organization" ("id", "name", "slug", "createdAt")
  VALUES ('personal_' || NEW.id, 'Personal company', 'personal-' || lower(NEW.id), NEW.createdAt);
  INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
  VALUES ('personal_member_' || NEW.id, 'personal_' || NEW.id, NEW.id, 'admin', NEW.createdAt);
END;
