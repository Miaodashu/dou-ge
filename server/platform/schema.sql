CREATE TABLE IF NOT EXISTS douge_platform_accounts (
 id uuid PRIMARY KEY, session_hash text UNIQUE NOT NULL, expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS douge_platform_jobs (
 id uuid PRIMARY KEY, owner uuid NOT NULL REFERENCES douge_platform_accounts(id),
 request_key text NOT NULL, prompt text NOT NULL, price integer NOT NULL CHECK (price>0),
 model text NOT NULL, phase text NOT NULL DEFAULT 'queued' CHECK (phase IN ('queued','dispatch','received','succeeded','failed','unknown')),
 fence integer NOT NULL DEFAULT 0, lease_until timestamptz, mock_ref text, mock_expires timestamptz, digest text,
 attempts integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE (owner, request_key), UNIQUE (owner,id)
);
CREATE INDEX IF NOT EXISTS douge_platform_jobs_claim ON douge_platform_jobs (phase,lease_until,created_at);
CREATE TABLE IF NOT EXISTS douge_platform_ledger (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, owner uuid NOT NULL REFERENCES douge_platform_accounts(id),
 job uuid, kind text NOT NULL CHECK (kind IN ('grant','hold','capture','release')), points integer NOT NULL CHECK (points>0),
 FOREIGN KEY (owner,job) REFERENCES douge_platform_jobs(owner,id),
 CHECK ((kind='grant') = (job IS NULL)),
 UNIQUE (job,kind)
);
CREATE UNIQUE INDEX IF NOT EXISTS douge_platform_terminal ON douge_platform_ledger (job) WHERE kind IN ('capture','release');
CREATE UNIQUE INDEX IF NOT EXISTS douge_platform_grant ON douge_platform_ledger (owner) WHERE kind='grant';
CREATE TABLE IF NOT EXISTS douge_platform_mock_dispatch (
 job uuid PRIMARY KEY REFERENCES douge_platform_jobs(id), accepted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
