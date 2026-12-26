CREATE TABLE authRateLimit (
  bucket TEXT PRIMARY KEY NOT NULL,
  hits INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL
);
CREATE INDEX authRateLimit_expiry ON authRateLimit (expiresAt);
