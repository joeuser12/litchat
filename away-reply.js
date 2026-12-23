// Pure parts of the away reply: conversation history and what goes to the
// model (llama-server / OpenRouter), pacing and limits, and cleaning what the
// model said before it is sent. The network calls stay in main.js.

const HISTORY_KEPT  = 40;          // messages remembered per sender
const HISTORY_SENT  = 20;          // of those, how many go to the model
const MIN_GAP_MS    = 20_000;      // per sender, between two replies
const MAX_REPLIES   = 25;          // per sender, per away session

// Limits across senders (see reserveReply). A person is a nick: in this chat a
// private message comes from room@conference/Nick, so the same person writing
// through another room, or with another resource, is still the same person.
const PERSON_MAX_REPLIES = 25;         // per person, per away session
const GLOBAL_WINDOW_MS   = 60 * 60_000;
const GLOBAL_MAX_REPLIES = 60;         // to everyone together, per window
const GLOBAL_MIN_GAP_MS  = 3_000;      // between any two replies
const MAX_PEOPLE         = 200;        // people remembered per away session

// What is sent to and taken from a model.
const MAX_INPUT_CHARS  = 2_000;        // per received message
const MAX_REPLY_CHARS  = 500;          // what is actually sent back
const MAX_REPLY_TOKENS = 300;          // asked of OpenRouter
const MAX_LOCAL_TOKENS = 512;          // asked of llama-server (thinking models need some room)

// Starting history from the logs. logger.js writes a received message before
// notifyDMs handles it, so the logged history already ends with the message
// being answered; drop it there, because the caller appends it itself.
function initialHistory(logged, userText) {
  const h = logged.slice();
  const last = h[h.length - 1];
  if (last && last.role === 'user' && last.content === userText) h.pop();
  return h;
}

function addToHistory(history, entry) {
  history.push(entry);
  if (history.length > HISTORY_KEPT) history.splice(0, history.length - HISTORY_KEPT);
}

// Several DMs in a row from one side become one turn: chat templates expect
// user and assistant turns to alternate.
function mergeTurns(messages) {
  const out = [];
  for (const m of messages) {
    const prev = out[out.length - 1];
    if (prev && prev.role === m.role) prev.content += '\n' + m.content;
    else out.push({ role: m.role, content: m.content });
  }
  return out;
}

// Chat-template control sequences (ChatML, Gemma, Llama 2, think blocks).
// llama-server may still read these as special tokens inside a message's
// content, so in the other person's text they are swapped for look-alikes.
const TEMPLATE_TOKENS = /<\|[^|<>\n]{0,40}\|>|<\/?(?:start_of_turn|end_of_turn|bos|eos|pad|unk|s|think)>|\[\/?INST\]|<<\/?SYS>>/gi;
function defuse(text) {
  return String(text).replace(TEMPLATE_TOKENS, t =>
    t.replace(/</g, '\u2039').replace(/>/g, '\u203A').replace(/\[/g, '\u27E6').replace(/\]/g, '\u27E7'));
}

const cutInput = s => (s.length > MAX_INPUT_CHARS ? s.slice(0, MAX_INPUT_CHARS) + '\u2026' : s);

// What goes to the model: optional system prompt plus the recent turns, each
// its own role-tagged message. The other person's text only ever goes into
// user turns, never into the system prompt.
function modelMessages(systemPrompt, history) {
  const recent = history.slice(-HISTORY_SENT).map(m =>
    (m.role === 'user' ? { role: 'user', content: defuse(cutInput(String(m.content ?? ''))) } : m));
  return [
    ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
    ...mergeTurns(recent),
  ];
}

// The messages for llama-server's /v1/chat/completions, which applies the
// model's own chat template. Gemma has no system role: the system prompt opens
// the first user turn (or is a user turn of its own if the history starts with
// our reply). Qwen3's "/no_think" switch skips its chain-of-thought.
function llamaChatMessages(arch, messages) {
  const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const turns = mergeTurns(messages.filter(m => m.role !== 'system'));
  if (arch === 'gemma') {
    if (!system) return turns;
    if (turns[0]?.role === 'user') return [{ role: 'user', content: `${system}\n\n${turns[0].content}` }, ...turns.slice(1)];
    return [{ role: 'user', content: system }, ...turns];
  }
  const sys = arch === 'qwen3' ? (system ? `${system}\n/no_think` : '/no_think') : system;
  return [...(sys ? [{ role: 'system', content: sys }] : []), ...turns];
}

// A model's answer as one chat line: no think block (an unclosed one means the
// answer was all thinking), no line breaks, no control or bidi-override
// characters, at most MAX_REPLY_CHARS.
function cleanReply(text) {
  let s = String(text ?? '').slice(0, 64_000);
  let out = '';
  for (let i = 0; ;) {
    const open = s.indexOf('<think>', i);
    if (open === -1) { out += s.slice(i); break; }
    out += s.slice(i, open) + ' ';
    const close = s.indexOf('</think>', open);
    if (close === -1) break;
    i = close + '</think>'.length;
  }
  s = out.replace(/<\/think>/g, ' ')
    .replace(/[\r\n\t\v\f\u0085\u2028\u2029]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  if (s.length <= MAX_REPLY_CHARS) return s;
  let cut = s.lastIndexOf(' ', MAX_REPLY_CHARS - 1);
  if (cut < MAX_REPLY_CHARS / 2) cut = MAX_REPLY_CHARS - 1;
  if (/[\uDC00-\uDFFF]/.test(s[cut])) cut--;   // don't split a surrogate pair
  return s.slice(0, cut).trimEnd() + '\u2026';
}

// Raw completion prompt for llama-server's /completion endpoint.
function buildLlamaPrompt(arch, messages) {
  const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const turns = mergeTurns(messages.filter(m => m.role !== 'system'));

  if (arch === 'gemma') {
    // Gemma has no system role: the system prompt opens the first user turn.
    let prompt = '';
    let pendingSystem = system;
    if (pendingSystem && (turns[0]?.role !== 'user')) {
      prompt += `<start_of_turn>user\n${pendingSystem}<end_of_turn>\n`;
      pendingSystem = '';
    }
    for (const t of turns) {
      const role = t.role === 'assistant' ? 'model' : 'user';
      let content = t.content;
      if (role === 'user' && pendingSystem) { content = `${pendingSystem}\n\n${content}`; pendingSystem = ''; }
      prompt += `<start_of_turn>${role}\n${content}<end_of_turn>\n`;
    }
    return prompt + '<start_of_turn>model\n';
  }

  // ChatML — covers Qwen3, Llama-3, Mistral, Phi, etc.
  let prompt = system ? `<|im_start|>system\n${system}<|im_end|>\n` : '';
  for (const t of turns) prompt += `<|im_start|>${t.role}\n${t.content}<|im_end|>\n`;
  // Qwen3: an empty think block skips chain-of-thought.
  return prompt + (arch === 'qwen3' ? '<|im_start|>assistant\n<think>\n\n</think>\n\n' : '<|im_start|>assistant\n');
}

// How long to wait before the next reply to this sender may be generated, or
// null if none may (one already running or queued, or the session cap is hit).
// Pacing and the cap keep two away-mode LitChat users, or a spammer, from
// running an endless and costly reply loop.
function replyDelay(state, now) {
  if (state.inFlight || state.timer || state.replies >= MAX_REPLIES) return null;
  return Math.max(0, (state.lastReplyAt || 0) + MIN_GAP_MS - now);
}

// Limits across all away replies in one away session: per person, in total
// per window, and a minimum gap between any two. Bookkeeping is bounded: at
// most MAX_PEOPLE people and GLOBAL_MAX_REPLIES timestamps.
function createReplyLimits() {
  return { people: new Map(), slots: [], nextAt: 0 };
}

// Whether `person` is, or can still become, one of the people remembered.
function canTrack(limits, person) {
  return limits.people.has(person) || limits.people.size < MAX_PEOPLE;
}

// Books a reply to `person`, no earlier than `earliest`. Returns how long from
// `now` to wait before sending it, or null if the limits allow no reply.
function reserveReply(limits, person, now, earliest = now) {
  limits.slots = limits.slots.filter(t => t > now - GLOBAL_WINDOW_MS);
  if (limits.slots.length >= GLOBAL_MAX_REPLIES || !canTrack(limits, person)) return null;
  const count = limits.people.get(person) || 0;
  if (count >= PERSON_MAX_REPLIES) return null;
  const at = Math.max(earliest, now, limits.nextAt);
  limits.nextAt = at + GLOBAL_MIN_GAP_MS;
  limits.slots.push(at);
  limits.people.set(person, count + 1);
  return at - now;
}

module.exports = {
  HISTORY_KEPT, HISTORY_SENT, MIN_GAP_MS, MAX_REPLIES,
  PERSON_MAX_REPLIES, GLOBAL_WINDOW_MS, GLOBAL_MAX_REPLIES, GLOBAL_MIN_GAP_MS, MAX_PEOPLE,
  MAX_INPUT_CHARS, MAX_REPLY_CHARS, MAX_REPLY_TOKENS, MAX_LOCAL_TOKENS,
  initialHistory, addToHistory, mergeTurns, modelMessages, llamaChatMessages, buildLlamaPrompt, replyDelay,
  cleanReply, createReplyLimits, canTrack, reserveReply,
};
