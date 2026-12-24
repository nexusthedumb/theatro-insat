// Upstash Redis over its REST API (no npm package needed).
// Vercel → Storage → "Upstash for Redis" adds KV_REST_API_URL + KV_REST_API_TOKEN.
const REDIS_URL = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "").replace(/\/+$/, "");
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

const configured = () => !!(REDIS_URL && REDIS_TOKEN);

async function redis(command) {
  const r = await fetch(REDIS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(command)
  });
  const data = await r.json();
  if (data.error) throw new Error(data.error);
  return data.result;
}

// Several commands in one HTTP round trip (not atomic). Returns the results in order.
async function pipeline(commands) {
  if (!commands.length) return [];
  const r = await fetch(`${REDIS_URL}/pipeline`, {
    method: "POST",
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands)
  });
  const data = await r.json();
  if (!Array.isArray(data)) throw new Error((data && data.error) || "pipeline_failed");
  return data.map(d => {
    if (d.error) throw new Error(d.error);
    return d.result;
  });
}

function toObject(flatOrObj) {
  if (!flatOrObj) return {};
  if (!Array.isArray(flatOrObj)) return flatOrObj;
  const out = {};
  for (let i = 0; i < flatOrObj.length; i += 2) out[flatOrObj[i]] = flatOrObj[i + 1];
  return out;
}

module.exports = { redis, pipeline, toObject, configured };
