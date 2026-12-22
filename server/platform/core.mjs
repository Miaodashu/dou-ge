import { randomUUID, randomBytes, createHash } from "node:crypto";
import { readFile, mkdir, writeFile, link, unlink } from "node:fs/promises";
import { join } from "node:path";
import { inspectImageBytes } from "../security.mjs";
import { createProviderRegistry } from "../providers.mjs";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const image = Buffer.from(
  await readFile(new URL("./mock-image.base64", import.meta.url), "utf8"),
  "base64",
);
export const policy = Object.freeze({
  slot: "image.generate",
  model: "mock-v1",
  price: 10,
  grant: 50,
});
export const problem = (code, status) =>
  Object.assign(Error(code), { code, status });
export const publicJob = (j) => ({
  id: j.id,
  prompt: j.prompt,
  price: j.price,
  status: { dispatch: "running", received: "running" }[j.phase] ?? j.phase,
  ...(j.phase === "succeeded"
    ? { assetUrl: "/api/platform/assets/" + j.id }
    : {}),
});
export async function install(pool) {
  await tx(pool, async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(782341)");
    await c.query(
      await readFile(new URL("./schema.sql", import.meta.url), "utf8"),
    );
  });
}
async function tx(pool, f) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const result = await f(c);
    await c.query("COMMIT");
    return result;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}
const one = async (c, q, p) => (await c.query(q, p)).rows[0];
async function quota(c, owner, unitPrice = policy.price) {
  const row = await one(
    c,
    `SELECT
    coalesce(sum(case kind when 'grant' then points when 'hold' then -points when 'release' then points end),0)::int available,
    coalesce(sum(case kind when 'hold' then points when 'release' then -points when 'capture' then -points end),0)::int held,
    coalesce(sum(case when kind='capture' then points end),0)::int spent
    FROM douge_platform_ledger WHERE owner=$1`,
    [owner],
  );
  return { ...row, price: unitPrice };
}
async function ledger(c, owner, job, kind, points) {
  await c.query(
    "INSERT INTO douge_platform_ledger(owner,job,kind,points) VALUES ($1,$2,$3,$4)",
    [owner, job, kind, points],
  );
}
export function platform(
  pool,
  {
    directory,
    leaseMs = 30_000,
    mockTtlMs = 120_000,
    maxActiveJobs = 10,
    providerConfig = null,
    request = fetch,
    fail = async () => {},
  } = {},
) {
  const registry = providerConfig ? createProviderRegistry() : null;
  const liveAdapter = providerConfig
    ? registry.get(providerConfig.service)
    : null;
  if (providerConfig && (!liveAdapter || !providerConfig.apiKey)) {
    throw Error(
      `Invalid platform provider configuration: ${providerConfig?.service}`,
    );
  }
  const activeModel = liveAdapter
    ? `${providerConfig.service}:${providerConfig.model || liveAdapter.defaultModel}`
    : policy.model;
  const activePrice = providerConfig?.price ?? policy.price;
  // Real vendors can take well over the mock 30s lease to return an image.
  // Keep the worker lease comfortably above the upstream timeout so a slow
  // generation still lands as 'succeeded' instead of losing the capture.
  const effectiveLeaseMs = providerConfig
    ? Math.max(leaseMs, 120_000)
    : leaseMs;
  const job = (owner, id) =>
    one(pool, "SELECT * FROM douge_platform_jobs WHERE owner=$1 AND id=$2", [
      owner,
      id,
    ]);
  return {
    async session() {
      const owner = randomUUID(),
        token = randomBytes(32).toString("hex");
      await tx(pool, async (c) => {
        await c.query(
          "INSERT INTO douge_platform_accounts VALUES ($1,$2,clock_timestamp()+interval '1 day')",
          [owner, sha(token)],
        );
        await ledger(c, owner, null, "grant", policy.grant);
      });
      return token;
    },
    async owner(token) {
      if (!/^[a-f0-9]{64}$/.test(token ?? "")) return null;
      return (
        (
          await one(
            pool,
            "SELECT id FROM douge_platform_accounts WHERE session_hash=$1 AND expires_at>clock_timestamp()",
            [sha(token)],
          )
        )?.id ?? null
      );
    },
    quota: (owner) => quota(pool, owner, activePrice),
    async create(owner, key, prompt) {
      if (
        !/^[A-Za-z0-9_-]{16,100}$/.test(key ?? "") ||
        typeof prompt !== "string" ||
        !prompt.trim() ||
        prompt.length > 600
      )
        throw problem("invalid_request", 400);
      prompt = prompt.trim();
      return tx(pool, async (c) => {
        await c.query(
          "SELECT id FROM douge_platform_accounts WHERE id=$1 FOR UPDATE",
          [owner],
        );
        const old = await one(
          c,
          "SELECT * FROM douge_platform_jobs WHERE owner=$1 AND request_key=$2",
          [owner, key],
        );
        if (old) {
          if (old.prompt !== prompt) throw problem("idempotency_conflict", 409);
          return publicJob(old);
        }
        const activeCount = (
          await one(
            c,
            "SELECT count(*)::int AS n FROM douge_platform_jobs WHERE owner=$1 AND phase IN ('queued','dispatch','received')",
            [owner],
          )
        ).n;
        if (activeCount >= maxActiveJobs)
          throw problem("too_many_active_jobs", 429);
        if ((await quota(c, owner, activePrice)).available < activePrice)
          throw problem("quota_insufficient", 409);
        const id = randomUUID();
        const created = await one(
          c,
          "INSERT INTO douge_platform_jobs(id,owner,request_key,prompt,price,model) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
          [id, owner, key, prompt, activePrice, activeModel],
        );
        await ledger(c, owner, id, "hold", activePrice);
        return publicJob(created);
      });
    },
    async get(owner, id) {
      const row = await job(owner, id);
      return row && publicJob(row);
    },
    async list(owner) {
      return (
        await pool.query(
          "SELECT * FROM douge_platform_jobs WHERE owner=$1 ORDER BY created_at DESC,id DESC LIMIT 100",
          [owner],
        )
      ).rows.map(publicJob);
    },
    async asset(owner, id) {
      const j = await job(owner, id);
      if (j?.phase !== "succeeded") return null;
      const data = await readFile(join(directory, j.id + ".png"));
      if (sha(data) !== j.digest) throw Error("asset integrity");
      return data;
    },
    async step() {
      const j = await one(
        pool,
        `WITH claim AS (
        SELECT id,phase AS prior FROM douge_platform_jobs WHERE phase IN ('queued','dispatch','received')
        AND (lease_until IS NULL OR lease_until<=clock_timestamp())
        ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
        UPDATE douge_platform_jobs j SET phase=CASE WHEN claim.prior='queued' THEN 'dispatch' ELSE j.phase END,
        fence=j.fence+1, lease_until=clock_timestamp()+($1::int*interval '1 ms')
        FROM claim WHERE j.id=claim.id RETURNING j.*,claim.prior`,
        [effectiveLeaseMs],
      );
      if (!j) return false;
      async function terminal(phase, attrs = {}) {
        await tx(pool, async (c) => {
          await c.query(
            "SELECT id FROM douge_platform_accounts WHERE id=$1 FOR UPDATE",
            [j.owner],
          );
          const saved = await one(
            c,
            `UPDATE douge_platform_jobs SET phase=$3,digest=$4,lease_until=NULL WHERE id=$1 AND fence=$2 AND phase IN ('dispatch','received') AND lease_until>clock_timestamp() RETURNING id`,
            [j.id, j.fence, phase, attrs.digest ?? null],
          );
          if (saved)
            await ledger(
              c,
              j.owner,
              j.id,
              phase === "succeeded" ? "capture" : "release",
              j.price,
            );
        });
      }
      if (j.prior === "dispatch") {
        await terminal("unknown");
        return true;
      }
      if (liveAdapter) {
        if (j.model !== activeModel) {
          await terminal("failed");
          return true;
        }
        try {
          await mkdir(directory, { recursive: true, mode: 0o700 });
          const path = join(directory, j.id + ".png");
          let data = await readFile(path).catch((e) => {
            if (e.code === "ENOENT") return null;
            throw e;
          });
          if (!data) {
            const generated = await liveAdapter.generate({
              apiKey: providerConfig.apiKey,
              model: providerConfig.model || liveAdapter.defaultModel,
              prompt: j.prompt,
              request,
              signal: AbortSignal.timeout(
                Math.max(1_000, effectiveLeaseMs - 5_000),
              ),
            });
            const rawBytes = Buffer.from(generated.base64, "base64");
            if (!inspectImageBytes(rawBytes).ok) {
              await terminal("failed");
              return true;
            }
            const tmp = path + "." + randomUUID() + ".tmp";
            try {
              await writeFile(tmp, rawBytes, {
                mode: 0o600,
                flag: "wx",
                flush: true,
              });
              await link(tmp, path).catch((e) => {
                if (e.code !== "EEXIST") throw e;
              });
            } finally {
              await unlink(tmp).catch(() => {});
            }
            data = await readFile(path);
          }
          if (!inspectImageBytes(data).ok) {
            await terminal("failed");
            return true;
          }
          await terminal("succeeded", { digest: sha(data) });
        } catch {
          await terminal("failed");
        }
        return true;
      }
      if (j.prior === "queued") {
        if (j.model !== policy.model) {
          await terminal("failed");
          return true;
        }
        // Dispatch intent was committed with the claim BEFORE crossing the mock boundary.
        // This insert models a vendor-side acceptance independent of save-receipt.
        const accepted = await one(
          pool,
          `INSERT INTO douge_platform_mock_dispatch(job)
          SELECT id FROM douge_platform_jobs WHERE id=$1 AND fence=$2 AND phase='dispatch' AND lease_until>clock_timestamp()
          RETURNING job`,
          [j.id, j.fence],
        );
        if (!accepted) return true;
        await fail("accepted", j);
        const receipt = await one(
          pool,
          `UPDATE douge_platform_jobs SET phase='received',mock_ref=$3,mock_expires=clock_timestamp()+($4::int*interval '1 ms')
          WHERE id=$1 AND fence=$2 AND phase='dispatch' AND lease_until>clock_timestamp() RETURNING *`,
          [j.id, j.fence, "mock:" + j.id, mockTtlMs],
        );
        if (!receipt) return true;
        Object.assign(j, receipt);
      }
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const path = join(directory, j.id + ".png");
        let data = await readFile(path).catch((e) => {
          if (e.code === "ENOENT") return null;
          throw e;
        });
        if (!data) {
          // An expired mock receipt is unusable, but a completed private copy remains usable.
          const receipt = await one(
            pool,
            "SELECT 1 FROM douge_platform_jobs WHERE id=$1 AND fence=$2 AND mock_ref=$3 AND mock_expires>clock_timestamp() AND lease_until>clock_timestamp()",
            [j.id, j.fence, "mock:" + j.id],
          );
          if (!receipt) {
            if (+new Date(j.mock_expires) <= Date.now())
              await terminal("failed");
            return true;
          }
          await fail("before-store", j);
          const tmp = path + "." + randomUUID() + ".tmp";
          try {
            await writeFile(tmp, image, {
              mode: 0o600,
              flag: "wx",
              flush: true,
            });
            await link(tmp, path).catch((e) => {
              if (e.code !== "EEXIST") throw e;
            });
          } finally {
            await unlink(tmp).catch(() => {});
          }
          data = await readFile(path);
        }
        if (sha(data) !== sha(image) || !inspectImageBytes(data).ok) {
          await terminal("failed");
          return true;
        }
        await fail("after-store", j);
        await terminal("succeeded", { digest: sha(data) });
      } catch (e) {
        // Failure here retries storage/finalize only; never reset to queued.
        const updated = await one(
          pool,
          `UPDATE douge_platform_jobs SET attempts=attempts+1
          WHERE id=$1 AND fence=$2 AND phase='received' AND lease_until>clock_timestamp() RETURNING attempts`,
          [j.id, j.fence],
        );
        if (updated?.attempts >= 4) await terminal("failed");
        else if (updated)
          await pool.query(
            `UPDATE douge_platform_jobs SET lease_until=clock_timestamp()+interval '250 milliseconds'
          WHERE id=$1 AND fence=$2 AND phase='received'`,
            [j.id, j.fence],
          );
      }
      return true;
    },
  };
}
