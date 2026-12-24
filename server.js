const http = require("http");
const env = process.env;

const PASSWORD = env.SERVER_PASSWORD;
if (!PASSWORD) throw new Error("Add SERVER_PASSWORD in Render");

// name, web address, model, key. Slots without a key are skipped.
const slots = [
  ["Mistral", "https://api.mistral.ai/v1/chat/completions", "mistral-large-latest", env.MISTRAL_KEY],
  ["Gemini", "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", "gemini-3.5-flash-lite", env.GEMINI_KEY],
  ["Groq GPT", "https://api.groq.com/openai/v1/chat/completions", "openai/gpt-oss-120b", env.GROQ_KEY],
  ["Groq Qwen", "https://api.groq.com/openai/v1/chat/completions", "qwen/qwen3.8-27b", env.GROQ_KEY],
  ["Groq 2 GPT", "https://api.groq.com/openai/v1/chat/completions", "openai/gpt-oss-120b", env.GROQ_KEY_2],
  ["Groq 2 Qwen", "https://api.groq.com/openai/v1/chat/completions", "qwen/qwen3.8-27b", env.GROQ_KEY_2],
  ["OpenRouter", "https://openrouter.ai/api/v1/chat/completions", "openrouter/free", env.OPENROUTER_KEY],
  ["Z.AI", "https://api.z.ai/api/paas/v4/chat/completions", "glm-4.7-flash", env.ZAI_KEY],
  ["Cloudflare", env.CF_ACCOUNT_ID && `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/ai/v1/chat/completions`, "@cf/openai/gpt-oss-120b", env.CF_API_TOKEN],
];

// More Groq keys: GROQ_KEY_3 to GROQ_KEY_10
for (let i = 3; i <= 10; i++) {
  const url = "https://api.groq.com/openai/v1/chat/completions", key = env["GROQ_KEY_" + i];
  slots.push(["Groq " + i + " GPT", url, "openai/gpt-oss-120b", key], ["Groq " + i + " Qwen", url, "qwen/qwen3.8-27b", key]);
}

// New providers: EXTRA_1 = web address|model|key  (then EXTRA_2, ...)
for (let i = 1; env["EXTRA_" + i]; i++) {
  const [url, model, key] = env["EXTRA_" + i].split("|").map(s => s.trim());
  slots.push(["Extra " + i, url, model, key]);
}

const active = slots.filter(s => s[1] && s[3]).map(([name, url, model, key]) => ({ name, url, model, key, restUntil: 0 }));
let next = 0, fastNext = 0;

// Fast mode (games): Groq GPT first with light thinking, the others only as backup.
const quick = s => s.url.includes("api.groq.com") && s.model.includes("gpt-oss");

async function ask(messages, fast) {
  const failed = [], tries = [], began = Date.now();
  let order = active.map((_, i) => active[(next + i) % active.length]);
  if (fast) {
    const first = active.filter(quick);
    if (first.length) {
      const k = fastNext++ % first.length;
      order = [...first.slice(k), ...first.slice(0, k), ...order.filter(s => !quick(s))];
    }
  }
  for (const s of order) {
    if (fast && Date.now() - began > 18000) break; // answer before the game gives up
    if (Date.now() < s.restUntil) { failed.push(s.name + ": resting"); tries.push({ name: s.name, ms: 0, result: "resting" }); continue; }
    const t = Date.now(), note = result => tries.push({ name: s.name, ms: Date.now() - t, result });
    try {
      const res = await fetch(s.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + s.key },
        body: JSON.stringify({ model: s.model, messages, ...(fast && quick(s) && { reasoning_effort: "low" }) }),
        signal: AbortSignal.timeout(!fast ? 30000 : quick(s) ? 5000 : 10000),
      });
      if (!res.ok) {
        if (res.status === 429) s.restUntil = Date.now() + 60000;
        if ([401, 403, 404].includes(res.status)) s.restUntil = Date.now() + 600000;
        failed.push(`${s.name} (${s.model}): error ${res.status}`); note("error " + res.status);
        continue;
      }
      const data = await res.json();
      const reply = data.choices?.[0]?.message?.content;
      if (!reply) { failed.push(s.name + ": empty reply"); note("empty reply"); continue; }
      if (!fast) next = (active.indexOf(s) + 1) % active.length;
      note("ok");
      return { reply, provider: s.name, ms: Date.now() - began, failed, tries };
    } catch (e) {
      if (e.name === "TimeoutError") s.restUntil = Date.now() + 30000;
      failed.push(s.name + ": " + e.name); note(e.name);
    }
  }
  return { error: "All are busy or failing. Wait a moment.", failed, tries, ms: Date.now() - began };
}

async function check(s) {
  let status;
  try {
    const res = await fetch(s.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + s.key },
      body: JSON.stringify({ model: s.model, messages: [{ role: "user", content: "Say ok" }] }),
      signal: AbortSignal.timeout(30000),
    });
    const c = res.status;
    status = res.ok ? "ALIVE"
      : c === 429 ? "LIMIT REACHED (wait, then check again)"
      : c === 401 || c === 403 ? "DEAD: key rejected, expired or no access (" + c + ")"
      : c === 404 ? "WRONG MODEL OR ADDRESS (404)"
      : c === 400 ? "BAD KEY OR MODEL (400)"
      : "PROVIDER PROBLEM (" + c + ")";
  } catch (e) {
    status = "NO RESPONSE";
  }
  return { name: s.name, model: s.model, status };
}

const page = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<h3>Key server test</h3>
<input id="p" type="password" placeholder="Password"><br><br>
<input id="m" placeholder="Message"> <button id="b">Send</button>
<br><br><button id="c">Check keys</button>
<pre id="o" style="white-space:pre-wrap"></pre>
<script>
b.onclick = async () => {
  o.textContent = "Waiting...";
  try {
    const r = await fetch("/chat", { method: "POST", headers: { "x-password": p.value }, body: JSON.stringify({ message: m.value }) });
    const d = await r.json();
    o.textContent = (d.provider ? d.provider + ": " + d.reply : d.error) + "\\n\\n" + (d.failed || []).join("\\n");
  } catch (e) { o.textContent = "Could not reach server"; }
};
c.onclick = async () => {
  o.textContent = "Checking...";
  try {
    const r = await fetch("/status", { method: "POST", headers: { "x-password": p.value } });
    const d = await r.json();
    if (d.error) { o.textContent = d.error; return; }
    const alive = d.keys.filter(k => k.status === "ALIVE").length;
    o.textContent = "Alive: " + alive + " / " + d.keys.length + "\\n\\n" + d.keys.map(k => (k.status === "ALIVE" ? "🟢 " : "🔴 ") + k.name + " (" + k.model + ")\\n" + k.status).join("\\n\\n");
  } catch (e) { o.textContent = "Could not reach server"; }
};
</script>`;

function send(res, code, body) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-password");
  if (req.method === "OPTIONS") return res.end();
  if (req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(page);
  }
  if (req.method !== "POST" || !["/chat", "/status"].includes(req.url)) return send(res, 404, { error: "Not found" });
  if (req.headers["x-password"] !== PASSWORD) return send(res, 401, { error: "Wrong password" });

  if (req.url === "/status") return Promise.all(active.map(check)).then(keys => send(res, 200, { keys }));

  let body = "";
  req.on("data", c => { body += c; if (body.length > 200000) req.destroy(); });
  req.on("end", async () => {
    let data;
    try { data = JSON.parse(body); } catch { return send(res, 400, { error: "Bad request" }); }
    const messages = data?.messages || (data?.message && [{ role: "user", content: data.message }]);
    if (!messages) return send(res, 400, { error: "No message" });
    const result = await ask(messages, data.fast === true);
    send(res, result.error ? 503 : 200, result);
  });
}).listen(env.PORT || 3000, () => console.log("Running with: " + active.map(s => s.name).join(", ")));
