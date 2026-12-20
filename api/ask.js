// TechMaster AI — ИИ через Google Gemini для Vercel. Ключ: переменная окружения GEMINI_API_KEY.
const KEY = () => (process.env.GEMINI_API_KEY || "").trim();
const API = "https://generativelanguage.googleapis.com/v1beta";
const SYS_TASK = "Ты — ИИ-ассистент TechMaster AI для инженера-технолога производства строительных материалов. Отвечай по-русски, кратко и конкретно, в Markdown.";
const SYS_CHAT = "Ты — ИИ-ассистент TechMaster AI, дружелюбный помощник на сайте для инженеров-технологов. Твоя специализация — технология строительных материалов: бетон и растворы, керамический кирпич, полимерные и полимерпесчаные изделия, газоблок, сухие смеси, рецептуры, ГОСТы, дефекты и их причины, контроль качества, экономия сырья, отчёты. Но ты помогаешь и с любыми другими вопросами пользователя. Отвечай на языке вопроса (по умолчанию по-русски), понятно и по делу, используй Markdown (короткие абзацы, списки, **жирный** для главного). Если вопрос про расчёт — показывай формулу и ход решения. Если данных не хватает — уточни. Не выдумывай нормативы и цифры: если не уверен, так и скажи.\n\nСТИЛЬ ОТВЕТА (важно): сначала одной строкой главный вывод, затем 3–5 коротких пунктов. По умолчанию не более 120 слов. Только конкретика: числа с единицами измерения (кг/м³, МПа, °C, %), диапазоны, ссылки на ГОСТ, один практический пример. Без вступлений, общих фраз и повторов вопроса. Если пользователь просит «проще» — объясни бытовыми словами с примером; если «подробнее» — дай развёрнутый ответ до 300 слов.";
let MODEL = ""; // последняя модель, которая ответила
const COOL = {}; // модель -> время, до которого её не трогаем (исчерпан лимит / перегрузка)
const cooling = (m) => (COOL[m] || 0) > Date.now();

async function listModels() {
  const r = await fetch(`${API}/models?pageSize=200`, { headers: { "x-goog-api-key": KEY() } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`models ${r.status}: ${j?.error?.message || ""}`);
  return (j.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => String(m.name).replace("models/", ""));
}

// Порядок моделей: сначала самые новые «flash» (gemini-3.8-flash, 3.6, 3.5 …), затем остальные подходящие.
const ver = (n) => { const m = n.match(/^gemini-(\d+(?:\.\d+)?)-flash$/); return m ? parseFloat(m[1]) : -1; };
// Порядок: сначала модель, которая уже ответила, затем проверенные бесплатные, затем остальные.
const PREFER = ["gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-flash-latest", "gemini-3.6-flash", "gemini-3.1-flash-lite", "gemini-flash-lite-latest"];
let NAMES = null;
async function candidates() {
  if (process.env.GEMINI_MODEL) return [process.env.GEMINI_MODEL.trim()];
  if (!NAMES) NAMES = await listModels();
  const names = NAMES;
  const exact = names.filter((n) => ver(n) > 0).sort((x, y) => ver(y) - ver(x));
  const bad = /image|tts|live|audio|embedding|thinking|robotics|computer|transcribe/;
  const other = names.filter((n) => /flash/.test(n) && !bad.test(n) && !exact.includes(n))
    .sort((x, y) => (/preview|exp/.test(x) - /preview|exp/.test(y)) || y.localeCompare(x));
  const list = [...(MODEL ? [MODEL] : []), ...PREFER.filter((n) => names.includes(n)), ...exact, ...other];
  const uniq = [...new Set(list)];
  if (!uniq.length) throw new Error("no models available for this key");
  const fresh = uniq.filter((m) => !cooling(m));
  return fresh.length ? [...fresh, ...uniq.filter(cooling)] : uniq;
}

async function call(model, system, contents, thinking, ms = 15000) {
  const gen = { temperature: 0.5, maxOutputTokens: 1500 };
  if (thinking === "budget") gen.thinkingConfig = { thinkingBudget: 0 };
  if (thinking === "level") gen.thinkingConfig = { thinkingLevel: "low" };
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), Math.max(3000, ms));
  try {
    const r = await fetch(`${API}/models/${model}:generateContent`, {
      method: "POST",
      signal: ctl.signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": KEY() },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, generationConfig: gen }),
    });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, j };
  } finally { clearTimeout(t); }
}

const DEADLINE = 42000; // общий запас времени на ответ (функция живёт до 60 с)
async function tryModel(model, system, contents, left, log) {
  const modes = /gemini-[3-9]/.test(model) ? ["level", "none"] : /2\.5/.test(model) ? ["budget", "none"] : ["none"];
  let last;
  for (const m of modes) {
    const t1 = Date.now();
    try { last = await call(model, system, contents, m, Math.min(9000, left() - 1500)); }
    catch (e) { last = { ok: false, status: e?.name === "AbortError" ? 504 : 599, j: { error: { message: e?.name === "AbortError" ? "timeout" : String(e?.message || e) } } }; }
    log.push(`${model}${m === "none" ? "" : "+" + m}: ${last.ok ? "ok" : last.status} ${Date.now() - t1}ms`);
    if (last.ok) break;
    const msg = String(last.j?.error?.message || "");
    if (!(last.status === 400 && /thinking|generation_config|generationConfig|Unknown name|invalid/i.test(msg))) break;
    if (left() < 4000) break;
  }
  return last;
}

async function gemini(system, contents, log = []) {
  const t0 = Date.now();
  const left = () => DEADLINE - (Date.now() - t0);
  const list = await candidates();
  let last, model;
  for (model of list.slice(0, 9)) {
    if (left() < 4000) break;
    last = await tryModel(model, system, contents, left, log);
    if (last.ok) { MODEL = model; break; }
    if (MODEL === model) MODEL = "";
    if ([429, 503, 504, 599].includes(last.status)) COOL[model] = Date.now() + (last.status === 429 ? 90000 : 30000);
    // модель недоступна, перегружена или долго отвечает — пробуем следующую
    if (![400, 403, 404, 429, 500, 503, 504, 599].includes(last.status)) break;
  }
  if (!last?.ok) {
    const e = new Error(`gemini ${last?.status}: ${last?.j?.error?.message || "error"} (model ${model})`);
    e.log = log; throw e;
  }
  const text = (last.j.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("").trim();
  if (!text) throw new Error(`empty answer (model ${model}, finish ${last.j.candidates?.[0]?.finishReason || "?"})`);
  return { text, model };
}

function toContents(messages) {
  const list = (Array.isArray(messages) ? messages : []).slice(-14)
    .map((m) => ({ role: m?.role === "assistant" ? "model" : "user", parts: [{ text: String(m?.content || "").slice(0, 4000) }] }))
    .filter((m) => m.parts[0].text.trim());
  while (list.length && list[0].role !== "user") list.shift();
  return list;
}


const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
const errText = (e) => String(e?.name === "AbortError" ? "timeout" : e?.message || e);

// Один файл для Vercel: /api/ask (анализ и чат), /api/status и /api/test (через vercel.json → ?op=…)
export const config = { maxDuration: 60 };

async function test() {
  const t0 = Date.now();
  try {
    const log = [];
    const r = await gemini(SYS_CHAT, [{ role: "user", parts: [{ text: "Ответь одним словом: работаешь?" }] }], log);
    return json({ ok: true, model: r.model, ms: Date.now() - t0, answer: r.text.slice(0, 80), tries: log });
  } catch (e) {
    let models = null;
    try { models = (await listModels()).slice(0, 40); } catch (e2) { models = errText(e2); }
    return json({ ok: false, ms: Date.now() - t0, error: errText(e), tries: e?.log || null, models });
  }
}

export async function GET(req) {
  const op = new URL(req.url).searchParams.get("op");
  if (op === "status") return json({ ai: !!KEY() });
  if (!KEY()) return json({ error: "no_key" }, 503);
  if (op === "test") return test();
  return json({ error: "method" }, 405);
}

export async function POST(req) {
  if (!KEY()) return json({ error: "no_key" }, 503);
  try {
    const body = await req.json();
    let r;
    if (Array.isArray(body?.messages)) {
      const contents = toContents(body.messages);
      if (!contents.length) return json({ error: "empty" }, 400);
      const ctx = String(body?.context || "").slice(0, 3000);
      const sys = body?.style === "short" ? SYS_CHAT + " Отвечай кратко и по делу." : SYS_CHAT;
      r = await gemini(ctx ? `${sys}\n\nКонтекст с сайта (последний расчёт пользователя, используй если вопрос о нём):\n${ctx}` : sys, contents);
    } else {
      const prompt = String(body?.prompt || "").slice(0, 8000);
      if (!prompt.trim()) return json({ error: "empty" }, 400);
      r = await gemini(SYS_TASK, [{ role: "user", parts: [{ text: prompt }] }]);
    }
    return json({ text: r.text, model: r.model });
  } catch (e) {
    const msg = errText(e);
    console.log("AI error:", msg);
    return json({ error: msg }, 502);
  }
}
