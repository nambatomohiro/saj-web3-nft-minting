CREATE TABLE IF NOT EXISTS seminars (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('practice', 'official')),
  admission TEXT NOT NULL CHECK (admission IN ('shared_qr', 'individual')),
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL CHECK (ends_at > starts_at),
  capacity INTEGER,
  CHECK (admission = 'individual' OR (mode = 'practice' AND capacity IS NOT NULL AND capacity > 0))
) STRICT;

CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  active INTEGER NOT NULL CHECK (active IN (0, 1))
) STRICT;

CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY,
  seminar_id TEXT NOT NULL REFERENCES seminars(id),
  token_hash TEXT NOT NULL UNIQUE,
  member_id TEXT REFERENCES members(id),
  wallet TEXT,
  disabled_at INTEGER
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS invitation_enabled_member
  ON invitations(member_id) WHERE member_id IS NOT NULL AND disabled_at IS NULL;

CREATE TABLE IF NOT EXISTS authorizations (
  id TEXT PRIMARY KEY,
  invitation_id TEXT NOT NULL REFERENCES invitations(id),
  seminar_id TEXT NOT NULL REFERENCES seminars(id),
  member_id TEXT REFERENCES members(id),
  wallet TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  contract_address TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  finalized_claim_at INTEGER,
  released_at INTEGER
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS authorization_seminar_wallet
  ON authorizations(seminar_id, wallet) WHERE released_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS authorization_member
  ON authorizations(member_id) WHERE member_id IS NOT NULL AND released_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS authorization_official_wallet
  ON authorizations(wallet) WHERE member_id IS NOT NULL AND released_at IS NULL;
CREATE INDEX IF NOT EXISTS invitation_seminar ON invitations(seminar_id);
CREATE INDEX IF NOT EXISTS invitation_member ON invitations(member_id);
CREATE INDEX IF NOT EXISTS authorization_invitation ON authorizations(invitation_id);
CREATE INDEX IF NOT EXISTS authorization_check_expiry ON authorizations(seminar_id, expires_at)
  WHERE released_at IS NULL AND finalized_claim_at IS NULL;

CREATE TABLE IF NOT EXISTS mint_links (
  id TEXT PRIMARY KEY,
  invitation_id TEXT NOT NULL REFERENCES invitations(id),
  code_hash TEXT NOT NULL UNIQUE,
  code_expires_at INTEGER NOT NULL,
  browser_hash TEXT UNIQUE,
  poll_hash TEXT UNIQUE,
  linked_expires_at INTEGER,
  wallet TEXT,
  authorization_id TEXT REFERENCES authorizations(id)
) STRICT;

CREATE TABLE IF NOT EXISTS challenges (
  id TEXT PRIMARY KEY,
  nonce TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL,
  context_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('practice', 'official')),
  chain_id INTEGER NOT NULL,
  address TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS staff_sessions (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('admin', 'reception')),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS receptions (
  id TEXT PRIMARY KEY,
  staff_id TEXT NOT NULL REFERENCES staff_sessions(id),
  mode TEXT NOT NULL CHECK (mode IN ('practice', 'official')),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  status TEXT CHECK (status IN ('active', 'inactive', 'unavailable')),
  address TEXT,
  checked_block INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS member_sessions (
  token_hash TEXT PRIMARY KEY,
  address TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS challenge_expiry ON challenges(expires_at);
CREATE INDEX IF NOT EXISTS mint_link_expiry ON mint_links(COALESCE(linked_expires_at, code_expires_at));
CREATE INDEX IF NOT EXISTS staff_session_expiry ON staff_sessions(expires_at);
CREATE INDEX IF NOT EXISTS reception_staff ON receptions(staff_id);
CREATE INDEX IF NOT EXISTS member_session_expiry ON member_sessions(expires_at);
