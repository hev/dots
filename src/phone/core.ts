import { liveSetup } from "../gemini-live/index.ts";
import type { SessionSetup, ToolDecl } from "../server/types.ts";
import { decode64, encode64, inputAudio, outputAudio } from "./audio.ts";

import type { PhoneSocket } from "./transport.ts";

/**
 * Hold-for-me: the call works a phone menu, waits on hold and bridges a person in
 * when a live human answers. Answering-machine detection is off (menus are machines).
 */
export type HoldOptions = {
  /** The one number the call may bridge in. Never taken from the model. */
  bridgeTo: string;
  /** Seconds to ring the bridged person before giving up (default 30). */
  ringSeconds?: number;
};
export type PhoneEvent =
  | { type: "transcript"; speaker: "Recipient" | "Assistant" | "Representative" | "Adam"; text: string; at: number }
  | { type: "digits"; digits: string; at: number }
  | { type: "hold"; at: number }
  | { type: "bridging"; reason: string; at: number }
  | { type: "bridged"; at: number }
  | { type: "bridge-failed"; reason: string; at: number };

export type PhoneOptions = {
  live?: boolean;
  accountSid: string;
  authToken: string;
  from: string;
  allowlist: readonly string[];
  /** Public HTTPS origin. The host must preserve this exact URL for signatures. */
  publicUrl: string;
  maxSeconds: number;
  gemini: { apiKey: string; model: string; voice?: string };
  /** Server-owned persona. Phone sessions expose no tools by default. */
  persona: string;
  /** Text sent once, after the first Gemini setup (never after a resumption). */
  kickoff?: string;
  /** Answering-machine detection; on unless `hold` is set. Non-human answers hang up. */
  answerDetection?: boolean;
  hold?: HoldOptions;
  /** Resolves once open; never connect Gemini from a browser. */
  connectGemini(url: string): Promise<PhoneSocket>;
  fetch?: typeof fetch;
  schedule?: (callback: () => void, ms: number) => () => void;
  now?: () => number;
  onError?: (error: unknown) => void;
  onEvent?: (event: PhoneEvent) => void;
};
const xml = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
const terminal = new Set(["completed", "busy", "failed", "no-answer", "canceled"]);
const E164 = /^\+[1-9]\d{7,14}$/;
const DIGIT_WORDS: Record<string, RegExp> = {
  "0": /\b(zero|oh)\b/, "1": /\bone\b/, "2": /\btwo\b/, "3": /\bthree\b/, "4": /\bfour\b/, "5": /\bfive\b/,
  "6": /\bsix\b/, "7": /\bseven\b/, "8": /\beight\b/, "9": /\bnine\b/, "*": /\bstar\b/, "#": /\b(pound|hash)\b/,
};
/** A pressed key must have been offered by the menu in the last minute (0 always reaches a person). */
const MENU_WINDOW_MS = 60_000;
const MAX_PRESSES = 24;

export const holdTools: ToolDecl[] = [
  { name: "press_digits", description: "Press one menu choice on the keypad (one or two keys of 0-9, * or #) that the menu just offered. Never enter account, card, PIN, SSN, date of birth or address digits; you don't have any. If the menu demands them, press 0 or ask for a representative; if it still won't proceed, use connect_adam with reason credentials.", parameters: { type: "object", properties: { digits: { type: "string" } }, required: ["digits"] } },
  { name: "waiting_on_hold", description: "Call once when you are placed on hold (music or repeated recordings). Then stay silent until a live person speaks." },
  { name: "connect_adam", description: "After you have said you are Adam's AI assistant connecting the cardholder, bridge Adam in. Use when a live person answers, or when the menu will not continue without credentials.", parameters: { type: "object", properties: { reason: { type: "string", enum: ["human", "credentials"] } }, required: ["reason"] } },
  { name: "end_call", description: "Hang up after you have said goodbye." },
];

/** Twilio HMAC-SHA1 over the public URL and sorted form parameters. */
export async function twilioSignature(token: string, url: string, params = new URLSearchParams()): Promise<string> {
  let message = url;
  for (const key of [...new Set(params.keys())].sort()) {
    for (const value of [...new Set(params.getAll(key))].sort()) message += key + value;
  }
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  return encode64(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message))));
}
const same = (a: string, b: string) => {
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= b.charCodeAt(i) ^ (a.charCodeAt(i) || 0);
  return diff === 0;
};
async function signed(o: PhoneOptions, request: Request, params = new URLSearchParams(), urls = [request.url]) {
  const actual = request.headers.get("x-twilio-signature") ?? "";
  let ok = false;
  for (const url of urls) if (same(actual, await twilioSignature(o.authToken, url, params))) ok = true;
  return ok;
}
type Bridge = { state: "ringing" | "joined" | "no-answer" | "failed"; sid?: string; cancel?: () => void; ended?: boolean };
type Call = {
  id: string; sid?: string; token: string; consumed: boolean; answered: boolean; cancel?: () => void;
  socket?: PhoneSocket; streamSid?: string; stop?: () => void; down: (b: Uint8Array) => Uint8Array;
  gemini?: PhoneSocket; ready: boolean; queued: string[]; queuedBytes: number; generation: number; handle?: string; resumes: number; kicked: boolean; cancelSetup?: () => void;
  heard: { text: string; at: number }[]; said: string; presses: number; swapping?: () => void; bridge?: Bridge; closed: boolean;
  ending?: Promise<void>;
};

/** One coordinator per Twilio caller. Dial is a server API, never an unauthenticated HTTP route. */
export function phone(o: PhoneOptions) {
  if (!Number.isInteger(o.maxSeconds) || o.maxSeconds < 1 || o.maxSeconds > 14400) throw new Error("Invalid phone length cap");
  if (!E164.test(o.from)) throw new Error("Invalid caller number");
  if (o.hold && !E164.test(o.hold.bridgeTo)) throw new Error("Invalid bridge number");
  const origin = new URL(o.publicUrl);
  if (origin.protocol !== "https:" || origin.pathname !== "/" || origin.search || origin.hash || origin.port || origin.username || origin.password) throw new Error("publicUrl must be an HTTPS origin");
  const base = origin.origin;
  const streamUrl = base.replace(/^https:/, "wss:") + "/phone/stream";
  const detect = !o.hold && o.answerDetection !== false;
  const ring = o.hold?.ringSeconds ?? 30;
  const fetcher = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const schedule = o.schedule ?? ((fn, ms) => { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); });
  let active: Call | undefined;
  const report = (e: unknown) => o.onError?.(e);
  const emit = (e: PhoneEvent) => { try { o.onEvent?.(e); } catch (error) { report(error); } };
  async function rest(path: string, body: URLSearchParams) {
    const res = await fetcher(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(o.accountSid)}/Calls${path}.json`, {
      method: "POST", headers: { authorization: `Basic ${btoa(`${o.accountSid}:${o.authToken}`)}`, "content-type": "application/x-www-form-urlencoded" }, body,
    });
    if (!res.ok) throw new Error(`Twilio call request failed (${res.status})`);
    return res.json() as Promise<{ sid: string }>;
  }
  const connectTwiml = (call: Call) => `<Connect><Stream url="${xml(streamUrl)}"><Parameter name="token" value="${xml(call.token)}"/></Stream></Connect><Hangup/>`;
  const twiml = (body: string) => new Response(`<Response>${body}</Response>`, { headers: { "content-type": "text/xml" } });
  function closeGemini(call: Call) { call.generation++; call.cancelSetup?.(); call.gemini?.close(); call.gemini = undefined; call.ready = false; }
  function release(call: Call) {
    if (active === call) active = undefined;
    call.closed = true; call.cancel?.(); call.bridge?.cancel?.(); call.swapping?.();
    const bridge = call.bridge; // The line ended while Adam's phone rang: stop ringing him.
    if (bridge?.state === "ringing" && bridge.sid && !bridge.ended) { bridge.ended = true; void rest(`/${encodeURIComponent(bridge.sid)}`, new URLSearchParams({ Status: "completed" })).catch(report); }
    const socket = call.socket; call.socket = undefined; socket?.close(); closeGemini(call);
  }
  async function hangup(call = active): Promise<void> {
    if (!call || active !== call) return;
    if (call.ending) return call.ending;
    call.ending = (async () => {
      if (!call.sid) throw new Error("Call SID is not available; call remains reserved");
      await rest(`/${encodeURIComponent(call.sid)}`, new URLSearchParams({ Status: "completed" }));
      release(call);
    })();
    try { await call.ending; } catch (error) { call.ending = undefined; throw error; }
  }
  /** End the whole call: the current stream (which hangs up) or the call itself. */
  function fail(call: Call) {
    if (call.stop) call.stop();
    else { closeGemini(call); void hangup(call).catch(report); }
  }
  async function dial(to: string) {
    if (!E164.test(to) || !o.allowlist.includes(to)) throw new Error("Phone number is not allowed");
    if (active) throw new Error("A phone call is already active");
    if (!o.live) return { dryRun: true as const, to, from: o.from, maxSeconds: o.maxSeconds };
    const call: Call = { id: crypto.randomUUID(), token: crypto.randomUUID(), consumed: false, answered: false, down: outputAudio(), ready: false, queued: [], queuedBytes: 0, generation: 0, resumes: 0, kicked: false, heard: [], said: "", presses: 0, closed: false };
    active = call; // Reserve before any await, including concurrent dial requests.
    try {
      const result = await rest("", new URLSearchParams({
        To: to, From: o.from, Url: `${base}/phone/answer?id=${call.id}`, Method: "POST",
        ...(detect ? { MachineDetection: "Enable" } : {}), Timeout: "30", TimeLimit: String(o.maxSeconds),
        StatusCallback: `${base}/phone/status?id=${call.id}`, StatusCallbackMethod: "POST", StatusCallbackEvent: "completed",
      }));
      if (!result.sid || (call.sid && call.sid !== result.sid)) throw new Error("Unexpected Twilio call SID");
      call.sid = result.sid;
      if (active === call) call.cancel = schedule(() => { void hangup(call).catch(report); }, (o.maxSeconds + 30) * 1000);
      return { dryRun: false as const, callSid: result.sid };
    } catch (error) {
      // A failed response can follow a successful dial. Keep the reservation until
      // a signed terminal callback (or explicit hangup) reconciles the effect.
      report(error); throw error;
    }
  }
  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.origin !== base || !["/phone/answer", "/phone/status", "/phone/adam", "/phone/transcript"].includes(url.pathname)) return new Response("Not found", { status: 404 });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const params = new URLSearchParams(await request.text());
    if (!await signed(o, request, params)) return new Response("Forbidden", { status: 403 });
    const call = active;
    if (!call || url.searchParams.get("id") !== call.id || !params.get("CallSid")) return new Response("Unknown call", { status: 403 });
    const leg = url.searchParams.get("leg");
    if (url.pathname === "/phone/adam" || leg === "adam") return adamLeg(call, url, params);
    if (call.sid && params.get("CallSid") !== call.sid) return new Response("Unknown call", { status: 403 });
    call.sid = params.get("CallSid")!;
    if (url.pathname === "/phone/status") {
      if (terminal.has(params.get("CallStatus") ?? "")) release(call);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/phone/transcript") {
      const data = (() => { try { return JSON.parse(params.get("TranscriptionData") ?? "{}") as { transcript?: unknown }; } catch { return {}; } })();
      if (params.get("TranscriptionEvent") === "transcription-content" && params.get("Final") !== "false" && typeof data.transcript === "string" && data.transcript.trim())
        emit({ type: "transcript", speaker: params.get("Track") === "outbound_track" ? "Adam" : "Representative", text: data.transcript.slice(0, 2000), at: now() });
      return new Response(null, { status: 204 });
    }
    if (detect && params.get("AnsweredBy") !== "human") {
      await hangup(call);
      return twiml("<Hangup/>");
    }
    if (!call.answered) {
      call.answered = true;
      call.cancel?.();
      call.cancel = schedule(() => { void hangup(call).catch(report); }, o.maxSeconds * 1000);
    }
    return twiml(connectTwiml(call));
  }
  /** Adam's leg: screen for a person (press 1) so a voicemail is never bridged. */
  async function adamLeg(call: Call, url: URL, params: URLSearchParams): Promise<Response> {
    const bridge = call.bridge;
    if (!bridge || (bridge.sid && params.get("CallSid") !== bridge.sid) || params.get("CallSid") === call.sid) return new Response("Unknown call", { status: 403 });
    bridge.sid ??= params.get("CallSid")!;
    if (url.pathname === "/phone/status") {
      if (terminal.has(params.get("CallStatus") ?? "")) { bridge.ended = true; if (bridge.state === "ringing") noAnswer(call, `Adam's phone: ${params.get("CallStatus")}`); }
      return new Response(null, { status: 204 });
    }
    if (bridge.state !== "ringing") return twiml("<Hangup/>");
    if (url.searchParams.get("step") !== "join") {
      const action = `${base}/phone/adam?id=${call.id}&step=join`;
      return twiml(`<Gather numDigits="1" timeout="10" action="${xml(action)}" method="POST"><Say>Your assistant has a representative on the line. Press 1 to join.</Say></Gather><Hangup/>`);
    }
    if (params.get("Digits") !== "1") return twiml("<Hangup/>");
    bridge.state = "joined"; bridge.cancel?.();
    const room = `<Dial><Conference beep="false" startConferenceOnEnter="true" endConferenceOnExit="true">${xml(call.id)}</Conference></Dial><Hangup/>`;
    try {
      // The agent's stream ends here; its leg keeps a transcript via Twilio real-time transcription.
      await rest(`/${encodeURIComponent(call.sid!)}`, new URLSearchParams({ Twiml: `<Response><Start><Transcription statusCallbackUrl="${xml(`${base}/phone/transcript?id=${call.id}`)}" track="both_tracks"/></Start>${room}</Response>` }));
    } catch (error) {
      report(error); bridge.state = "ringing"; noAnswer(call, "The transfer failed");
      return twiml("<Say>Sorry, the transfer failed.</Say><Hangup/>");
    }
    closeGemini(call); // No model cost while the humans talk.
    emit({ type: "bridged", at: now() });
    return twiml(room);
  }
  function noAnswer(call: Call, reason: string) {
    const bridge = call.bridge;
    if (!bridge || bridge.state !== "ringing" || active !== call) return;
    bridge.state = "no-answer"; bridge.cancel?.();
    if (bridge.sid && !bridge.ended) void rest(`/${encodeURIComponent(bridge.sid)}`, new URLSearchParams({ Status: "completed" })).catch(report);
    emit({ type: "bridge-failed", reason, at: now() });
    say(call, "Adam did not answer. Tell the representative politely that the cardholder could not be reached and will call back, say goodbye, then use end_call.");
    bridge.cancel = schedule(() => { void hangup(call).catch(report); }, 45_000);
  }
  function say(call: Call, text: string) {
    if (call.gemini && call.ready) call.gemini.send(JSON.stringify({ clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: true } }));
  }
  function menuOffered(call: Call, key: string) {
    if (key === "0") return true;
    const recent = call.heard.filter(h => now() - h.at <= MENU_WINDOW_MS).map(h => h.text.toLowerCase()).join(" ");
    return new RegExp(`(^|[^0-9])${key.replace(/[*#]/, "\\$&")}($|[^0-9])`).test(recent) || DIGIT_WORDS[key]!.test(recent);
  }
  async function tool(call: Call, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!o.hold) return { error: "No tools on this call" };
    if (name === "waiting_on_hold") { emit({ type: "hold", at: now() }); call.said = ""; return { ok: true, instruction: "Stay silent through music and recordings. Speak only when a live person talks to you." }; }
    if (name === "end_call") { call.bridge?.cancel?.(); call.cancel?.(); call.cancel = schedule(() => { void hangup(call).catch(report); }, 3000); return { ok: true }; }
    if (name === "press_digits") {
      const digits = String(args.digits ?? "");
      if (call.bridge) return { error: "Adam is being connected; no more keys." };
      if (!/^[0-9*#]{1,2}$/.test(digits)) return { error: "Press one menu choice: one or two keys. Never enter account or personal numbers." };
      if (call.presses + digits.length > MAX_PRESSES) return { error: "Too many keypresses; press 0 for a representative or use connect_adam." };
      if (![...digits].every(k => menuOffered(call, k))) return { error: "That key was not offered by the menu. Press only offered choices or 0; never enter personal numbers." };
      if (!call.sid || !call.socket) return { error: "The call is not connected" };
      call.presses += digits.length;
      // Twilio plays the keys in-band (<Play digits>), then reconnects a new stream; Gemini stays.
      call.token = crypto.randomUUID(); call.consumed = false;
      call.swapping = schedule(() => { call.swapping = undefined; fail(call); }, 15_000);
      try { await rest(`/${encodeURIComponent(call.sid)}`, new URLSearchParams({ Twiml: `<Response><Play digits="w${xml(digits)}"/>${connectTwiml(call)}</Response>` })); }
      catch (error) { call.swapping?.(); call.swapping = undefined; report(error); fail(call); return { error: "Keypress failed" }; }
      call.said = "";
      emit({ type: "digits", digits, at: now() });
      return { ok: true, pressed: digits };
    }
    if (name === "connect_adam") {
      if (call.bridge) return { error: "Adam is already being connected; stay quiet." };
      if (!/\bAI assistant\b/i.test(call.said)) return { error: "First say: \"I'm Adam's AI assistant. I'm connecting the cardholder now, please hold a moment.\" Then use connect_adam." };
      const reason = args.reason === "credentials" ? "credentials" : "human";
      const bridge: Bridge = { state: "ringing" }; call.bridge = bridge; // Exactly one bridge, reserved before any await.
      emit({ type: "bridging", reason, at: now() });
      bridge.cancel = schedule(() => noAnswer(call, "Adam did not answer in time"), (ring + 20) * 1000);
      try {
        const result = await rest("", new URLSearchParams({
          To: o.hold.bridgeTo, From: o.from, Url: `${base}/phone/adam?id=${call.id}`, Method: "POST", Timeout: String(ring), TimeLimit: String(o.maxSeconds),
          StatusCallback: `${base}/phone/status?id=${call.id}&leg=adam`, StatusCallbackMethod: "POST", StatusCallbackEvent: "completed",
        }));
        bridge.sid ??= result.sid;
      } catch (error) { report(error); noAnswer(call, "Could not ring Adam"); return { error: "Could not reach Adam" }; }
      return { ok: true, instruction: "Adam's phone is ringing. Ask them to hold a moment, then stay quiet." };
    }
    return { error: `Unknown tool ${name}` };
  }
  async function connect(call: Call, handle?: string) {
    const generation = ++call.generation;
    call.ready = false;
    call.cancelSetup = schedule(() => fail(call), 10000);
    const gemini = await o.connectGemini(`wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(o.gemini.apiKey)}`);
    if (call.closed || active !== call || call.generation !== generation) { gemini.close(); return; }
    const previous = call.gemini; call.gemini = gemini; previous?.close();
    const current = () => call.generation === generation && call.gemini === gemini;
    const lost = () => { if (current()) resume(call); };
    gemini.onClose(lost); gemini.onError(lost);
    gemini.onMessage(raw => {
      if (!current() || call.closed) return;
      try { message(call, gemini, raw); } catch (error) { report(error); fail(call); }
    });
    const setup: SessionSetup = { persona: o.persona, tools: o.hold ? holdTools : [] };
    const config = liveSetup(o.gemini, setup);
    gemini.send(JSON.stringify({ setup: {
      ...config, ...(handle ? { sessionResumption: { handle } } : {}),
      // On hold, music should rarely open a turn; context compression keeps each turn's cost flat.
      ...(o.hold ? { realtimeInputConfig: { automaticActivityDetection: { disabled: false, startOfSpeechSensitivity: "START_SENSITIVITY_LOW", silenceDurationMs: 800 } } } : {}),
    } }));
  }
  /** Long holds outlive one Gemini connection; resume with the latest handle. */
  function resume(call: Call) {
    if (o.hold && call.handle && call.resumes < 30 && !call.closed) { call.resumes++; void connect(call, call.handle).catch(error => { report(error); fail(call); }); }
    else fail(call);
  }
  function message(call: Call, gemini: PhoneSocket, raw: string) {
    if (raw.length > 1_000_000) throw new Error("Oversize Gemini frame");
    const response = JSON.parse(raw);
    if (response.setupComplete) {
      call.ready = true; call.cancelSetup?.();
      for (const frame of call.queued) gemini.send(frame);
      call.queued = []; call.queuedBytes = 0;
      if (!call.kicked && o.kickoff) say(call, o.kickoff);
      call.kicked = true;
    }
    const update = response.sessionResumptionUpdate;
    if (update?.resumable && typeof update.newHandle === "string") call.handle = update.newHandle;
    if (response.error) { fail(call); return; }
    if (response.goAway) { resume(call); return; }
    const content = response.serverContent;
    if (content?.interrupted) { call.down = outputAudio(); if (call.socket) call.socket.send(JSON.stringify({ event: "clear", streamSid: call.streamSid })); }
    for (const part of content?.modelTurn?.parts ?? []) {
      if (!part.inlineData) continue;
      if (!/^audio\/pcm(?:;rate=24000)?$/.test(part.inlineData.mimeType)) throw new Error("Unexpected Gemini audio format");
      const audio = call.down(decode64(part.inlineData.data));
      if (audio.length && call.socket) call.socket.send(JSON.stringify({ event: "media", streamSid: call.streamSid, media: { payload: encode64(audio) } }));
    }
    const heard = content?.inputTranscription?.text, spoke = content?.outputTranscription?.text;
    if (typeof heard === "string" && heard) {
      call.heard.push({ text: heard, at: now() });
      while (call.heard.length && now() - call.heard[0]!.at > MENU_WINDOW_MS) call.heard.shift();
      emit({ type: "transcript", speaker: "Recipient", text: heard, at: now() });
    }
    if (typeof spoke === "string" && spoke) { call.said = (call.said + spoke).slice(-4000); emit({ type: "transcript", speaker: "Assistant", text: spoke, at: now() }); }
    for (const fc of response.toolCall?.functionCalls ?? []) {
      void tool(call, String(fc.name), fc.args ?? {}).then(result => {
        if (current() && call.gemini === gemini) gemini.send(JSON.stringify({ toolResponse: { functionResponses: [{ id: fc.id, name: fc.name, response: result }] } }));
      }, error => { report(error); fail(call); });
    }
    function current() { return call.gemini === gemini; }
  }
  /** Accept Twilio's signature over the wss:// <Stream url> it was given (plus the
   * trailing-slash and https forms) BEFORE the host accepts the WebSocket upgrade. */
  async function authorizeStream(request: Request): Promise<boolean> {
    const path = new URL(request.url);
    if (!o.live || !active?.answered || request.method !== "GET" || path.host !== origin.host || path.pathname !== "/phone/stream" || path.search) return false;
    const https = `${base}/phone/stream`;
    return signed(o, request, new URLSearchParams(), [streamUrl, `${streamUrl}/`, https, `${https}/`]);
  }
  /** Recheck the upgrade signature when attaching the host socket. */
  async function stream(request: Request, socket: PhoneSocket) {
    if (!await authorizeStream(request)) { socket.close(); throw new Error("Unauthorized phone stream"); }
    let call: Call | undefined, stopped = false;
    const up = inputAudio();
    const cancelStart = schedule(() => { socket.close(); }, 5000);
    const end = () => {
      if (stopped) return; stopped = true; cancelStart();
      socket.close();
      if (!call || call.socket !== socket) return; // A superseded stream never ends the call.
      call.socket = undefined; call.stop = undefined;
      if (call.swapping || call.bridge?.state === "joined") return; // Keypress redirect or bridge: the call goes on.
      closeGemini(call); void hangup(call).catch(report);
    };
    socket.onClose(end); socket.onError(end);
    socket.onMessage(data => { void receive(data).catch(error => { report(error); end(); }); });
    async function receive(data: string) {
      if (stopped) return;
      if (data.length > 256_000) throw new Error("Oversize phone frame");
      const message = JSON.parse(data);
      if (message.event === "connected") return;
      if (message.event === "start") {
        const current = active, start = message.start;
        if (call || !current?.answered || current.consumed || start?.customParameters?.token !== current.token || start.callSid !== current.sid || !start.streamSid || start.mediaFormat?.encoding !== "audio/x-mulaw" || start.mediaFormat?.sampleRate !== 8000 || start.mediaFormat?.channels !== 1) throw new Error("Invalid phone stream");
        call = current; current.consumed = true; cancelStart();
        current.socket = socket; current.streamSid = start.streamSid; current.stop = end; current.down = outputAudio();
        if (current.swapping) { current.swapping(); current.swapping = undefined; }
        if (!current.gemini) await connect(current);
      } else if (message.event === "media") {
        if (!call || call.socket !== socket || message.streamSid !== call.streamSid) throw new Error("Media before authenticated start");
        if (message.media?.track === "inbound") {
          const pcm = up(decode64(message.media.payload));
          const frame = JSON.stringify({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: encode64(pcm) } } });
          if (call.ready && call.gemini) call.gemini.send(frame);
          else {
            call.queuedBytes += pcm.length;
            if (call.queuedBytes > 64000) { if (call.kicked) { call.queued = []; call.queuedBytes = 0; return; } throw new Error("Gemini input queue exceeded two seconds"); }
            call.queued.push(frame);
          }
        }
      } else if (message.event === "stop") end();
    }
    return { close: end };
  }
  return { dial, handle, authorizeStream, stream, hangup, busy: () => !!active };
}
