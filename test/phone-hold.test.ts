import { test } from "node:test";
import assert from "node:assert/strict";
import { phone, twilioSignature } from "../src/phone/index.ts";
import type { PhoneEvent, PhoneOptions, PhoneSocket } from "../src/phone/index.ts";
import { encode64 } from "../src/phone/audio.ts";

class Socket implements PhoneSocket {
  sent: any[] = []; closed = false;
  message: (data: string) => void = () => {};
  closing: () => void = () => {};
  error: () => void = () => {};
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { if (!this.closed) { this.closed = true; this.closing(); } }
  onMessage(handler: (data: string) => void) { this.message = handler; }
  onClose(handler: () => void) { this.closing = handler; }
  onError(handler: () => void) { this.error = handler; }
  emit(message: unknown) { this.message(JSON.stringify(message)); }
}
const tick = async () => { for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
const ADAM = "+17203521415", LINE = "+18005550123", ORIGIN = "https://phone.example";

function harness(extra: Partial<PhoneOptions> = {}) {
  const requests: { url: string; body: URLSearchParams }[] = [];
  const timers: { fn: () => void; ms: number; canceled: boolean }[] = [];
  const geminis: Socket[] = []; const events: PhoneEvent[] = []; const errors: unknown[] = [];
  let clock = 0; let sids = 0;
  const options: PhoneOptions = {
    live: true, accountSid: "ACtest", authToken: "secret", from: "+19834447584", allowlist: [LINE],
    publicUrl: ORIGIN, maxSeconds: 3600, hold: { bridgeTo: ADAM },
    gemini: { apiKey: "server-secret", model: "models/test-live" }, persona: "Hold for Adam.",
    fetch: async (url, init) => {
      const body = new URLSearchParams(String(init?.body)); requests.push({ url: String(url), body });
      return Response.json({ sid: body.get("To") === ADAM ? "CAadam" : sids++ ? "CAupdated" : "CAline" });
    },
    connectGemini: async () => { const s = new Socket(); geminis.push(s); return s; },
    schedule: (fn, ms) => { const timer = { fn, ms, canceled: false }; timers.push(timer); return () => { timer.canceled = true; }; },
    now: () => clock, onError: error => errors.push(error), onEvent: e => events.push(e), ...extra,
  };
  const adapter = phone(options);
  const post = async (url: string, values: Record<string, string>) => {
    const body = new URLSearchParams(values);
    return adapter.handle(new Request(url, { method: "POST", body, headers: { "x-twilio-signature": await twilioSignature("secret", url, body) } }));
  };
  // Twilio signs the wss:// URL from <Stream url>; Workers present the upgrade as https://.
  const upgrade = async () => new Request(`${ORIGIN}/phone/stream`, { headers: { upgrade: "websocket", "x-twilio-signature": await twilioSignature("secret", "wss://phone.example/phone/stream") } });
  const token = (twiml: string) => twiml.match(/name="token" value="([^"]+)"/)![1]!;
  async function open(tok: string, streamSid = "MS1") {
    const socket = new Socket(); await adapter.stream(await upgrade(), socket);
    socket.emit({ event: "start", start: { callSid: "CAline", streamSid, customParameters: { token: tok }, mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } } });
    await tick(); return socket;
  }
  async function connected(AnsweredBy = "machine_start") {
    await adapter.dial(LINE);
    const answer = await post(requests[0]!.body.get("Url")!, { CallSid: "CAline", AnsweredBy });
    const socket = await open(token(await answer.text()));
    geminis.at(-1)!.emit({ setupComplete: {} });
    return socket;
  }
  const gemini = () => geminis.at(-1)!;
  const heard = (text: string) => gemini().emit({ serverContent: { inputTranscription: { text } } });
  const spoke = (text: string) => gemini().emit({ serverContent: { outputTranscription: { text } } });
  async function call(name: string, args: Record<string, unknown> = {}) {
    const g = gemini(); const id = `fc${g.sent.length}`;
    g.emit({ toolCall: { functionCalls: [{ id, name, args }] } }); await tick();
    return g.sent.find(m => m.toolResponse?.functionResponses[0].id === id)?.toolResponse.functionResponses[0].response;
  }
  return { adapter, requests, timers, geminis, events, errors, post, upgrade, open, connected, gemini, heard, spoke, call, token, advance: (ms: number) => { clock += ms; } };
}
const music = (socket: Socket) => socket.emit({ event: "media", streamSid: "MS1", media: { track: "inbound", payload: encode64(new Uint8Array(160).fill(0x55)) } });

test("31920: an upgrade signed over the wss:// stream URL is accepted, other signatures are not", async () => {
  const h = harness({ hold: undefined, allowlist: [LINE] });
  await h.adapter.dial(LINE);
  await h.post(h.requests[0]!.body.get("Url")!, { CallSid: "CAline", AnsweredBy: "human" });
  assert.equal(await h.adapter.authorizeStream(await h.upgrade()), true);
  const slash = new Request(`${ORIGIN}/phone/stream`, { headers: { "x-twilio-signature": await twilioSignature("secret", "wss://phone.example/phone/stream/") } });
  assert.equal(await h.adapter.authorizeStream(slash), true);
  for (const signedUrl of ["wss://phone.example/phone/other", "wss://evil.example/phone/stream"]) {
    const forged = new Request(`${ORIGIN}/phone/stream`, { headers: { "x-twilio-signature": await twilioSignature("secret", signedUrl) } });
    assert.equal(await h.adapter.authorizeStream(forged), false);
  }
  assert.equal(await h.adapter.authorizeStream(new Request(`${ORIGIN}/phone/stream?x=1`, { headers: (await h.upgrade()).headers })), false);
});

test("hold calls dial without answering-machine detection and a machine answer is not hung up", async () => {
  const h = harness(); await h.adapter.dial(LINE);
  const body = h.requests[0]!.body;
  assert.equal(body.has("MachineDetection"), false); assert.equal(body.get("TimeLimit"), "3600");
  const twiml = await (await h.post(body.get("Url")!, { CallSid: "CAline", AnsweredBy: "machine_start" })).text();
  assert.match(twiml, /<Connect><Stream url="wss:\/\/phone\.example\/phone\/stream">/);
  assert.equal(h.requests.length, 1); assert.equal(h.adapter.busy(), true);
  assert.equal(h.timers.at(-1)!.ms, 3600_000);
  const unanswered = harness(); await unanswered.adapter.dial(LINE);
  assert.match(await (await unanswered.post(unanswered.requests[0]!.body.get("Url")!, { CallSid: "CAline" })).text(), /Connect/);
});

test("press_digits plays only offered menu keys, then reconnects the stream with the same model session", async () => {
  const h = harness(); const socket = await h.connected();
  assert.deepEqual(h.gemini().sent[0].setup.tools[0].functionDeclarations.map((d: { name: string }) => d.name), ["press_digits", "waiting_on_hold", "connect_adam", "end_call"]);
  h.heard("For card services press 2. For anything else, press nine.");
  for (const bad of ["4111111111111111", "1234", "3", "5", "12", "a", ""]) assert.match((await h.call("press_digits", { digits: bad })).error, /./, bad);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(await h.call("press_digits", { digits: "2" }), { ok: true, pressed: "2" });
  const redirect = h.requests[1]!;
  assert.match(redirect.url, /Calls\/CAline\.json$/);
  const twiml = redirect.body.get("Twiml")!;
  assert.match(twiml, /^<Response><Play digits="w2"\/><Connect><Stream/);
  socket.emit({ event: "stop" }); await tick();
  assert.equal(h.adapter.busy(), true); assert.equal(h.gemini().closed, false); assert.equal(h.requests.length, 2);
  const next = await h.open(h.token(twiml), "MS2");
  assert.equal(h.geminis.length, 1, "keypress keeps the model session");
  assert.equal((await h.call("press_digits", { digits: "9" })).ok, true);
  assert.equal((await h.call("press_digits", { digits: "0" })).ok, true, "0 always asks for a person");
  assert.equal(next.closed, false);
  h.advance(61_000);
  assert.match((await h.call("press_digits", { digits: "2" })).error, /not offered/);
  assert.deepEqual(h.events.filter(e => e.type === "digits").map(e => (e as { digits: string }).digits), ["2", "9", "0"]);
});

test("a 20-minute hold with music, then a human: disclosure first, then exactly one bridge to Adam", async () => {
  const h = harness(); const socket = await h.connected();
  assert.equal((await h.call("waiting_on_hold")).ok, true);
  let frames = 0;
  for (let minute = 1; minute <= 20; minute++) {
    for (let i = 0; i < 5; i++) { music(socket); frames++; }
    h.heard("Your call is important to us. Please continue to hold.");
    h.advance(60_000);
    if (minute === 9) h.gemini().emit({ sessionResumptionUpdate: { resumable: true, newHandle: "handle-9" } });
    if (minute === 10) { h.gemini().emit({ goAway: { timeLeft: "5s" } }); await tick(); h.gemini().emit({ setupComplete: {} }); }
  }
  assert.equal(h.geminis.length, 2, "goAway resumes the same model session");
  assert.equal(h.geminis[1]!.sent[0].setup.sessionResumption.handle, "handle-9");
  assert.equal(h.geminis[1]!.sent.some(m => m.clientContent), false, "no second kickoff after resumption");
  assert.equal(h.requests.length, 1, "no hangup during hold"); assert.equal(h.adapter.busy(), true);
  assert.ok(frames >= 100);
  h.heard("Thank you for holding, this is Dana with card services.");
  assert.match((await h.call("connect_adam", { reason: "human" })).error, /AI assistant/);
  assert.equal(h.requests.length, 1);
  h.spoke("Hi Dana, I'm Adam's AI assistant. I'm connecting the cardholder now, please hold a moment.");
  assert.equal((await h.call("connect_adam", { reason: "human" })).ok, true);
  assert.match((await h.call("connect_adam", { reason: "human" })).error, /already/);
  assert.match((await h.call("press_digits", { digits: "0" })).error, /connected/);
  const dials = h.requests.filter(r => r.body.get("To"));
  assert.deepEqual(dials.map(r => r.body.get("To")), [LINE, ADAM]);
  const adam = dials[1]!.body;
  assert.equal(adam.get("Timeout"), "30"); assert.equal(adam.has("MachineDetection"), false);
  const kinds = h.events.map(e => e.type === "transcript" ? `${e.speaker}` : e.type);
  assert.ok(kinds.indexOf("Assistant") < kinds.indexOf("bridging"));
  // Adam answers: screened (press 1) so a voicemail is never bridged.
  const screen = await (await h.post(adam.get("Url")!, { CallSid: "CAadam" })).text();
  assert.match(screen, /<Gather numDigits="1"/);
  const join = screen.match(/action="([^"]+)"/)![1]!.replace(/&amp;/g, "&");
  const room = await (await h.post(join, { CallSid: "CAadam", Digits: "1" })).text();
  assert.match(room, /<Conference beep="false" startConferenceOnEnter="true" endConferenceOnExit="true">/);
  const moved = h.requests.at(-1)!;
  assert.match(moved.url, /Calls\/CAline\.json$/);
  assert.match(moved.body.get("Twiml")!, /<Start><Transcription statusCallbackUrl="https:\/\/phone\.example\/phone\/transcript\?id=[^"]+" track="both_tracks"\/><\/Start><Dial><Conference[^>]*endConferenceOnExit="true"/);
  assert.equal(h.gemini().closed, true, "the agent stays silent and the model is released while bridged");
  socket.emit({ event: "stop" }); await tick();
  assert.equal(h.adapter.busy(), true);
  assert.equal(h.requests.filter(r => r.body.get("Status")).length, 0, "nobody hung up");
  const transcript = `${ORIGIN}/phone/transcript?id=${new URL(adam.get("Url")!).searchParams.get("id")}`;
  assert.equal((await h.post(transcript, { CallSid: "CAline", TranscriptionEvent: "transcription-content", Track: "outbound_track", Final: "true", TranscriptionData: JSON.stringify({ transcript: "Hi, this is Adam." }) })).status, 204);
  assert.deepEqual(h.events.filter(e => e.type === "transcript").at(-1), { type: "transcript", speaker: "Adam", text: "Hi, this is Adam.", at: 20 * 60_000 });
  assert.equal(h.events.filter(e => e.type === "bridged").length, 1);
  // Either human hangs up: the conference ends, the line call completes and the slot is released.
  const status = h.requests[0]!.body.get("StatusCallback")!;
  assert.equal((await h.post(`${status}&leg=adam`, { CallSid: "CAadam", CallStatus: "completed" })).status, 204);
  assert.equal(h.adapter.busy(), true);
  assert.equal((await h.post(status, { CallSid: "CAline", CallStatus: "completed" })).status, 204);
  assert.equal(h.adapter.busy(), false);
  assert.equal(h.requests.filter(r => r.body.get("To") === ADAM).length, 1);
});

test("Adam not answering: the representative is told, the call ends politely and the outcome records it", async () => {
  for (const how of ["status", "timer", "declined"] as const) {
    const h = harness(); await h.connected("human");
    h.spoke("I'm Adam's AI assistant, connecting the cardholder.");
    assert.equal((await h.call("connect_adam", { reason: "human" })).ok, true);
    const adam = h.requests.find(r => r.body.get("To") === ADAM)!.body;
    const ringTimer = h.timers.find(t => t.ms === 50_000)!;
    if (how === "status") await h.post(`${adam.get("StatusCallback")}`, { CallSid: "CAadam", CallStatus: "no-answer" });
    else if (how === "timer") ringTimer.fn();
    else {
      const screen = await (await h.post(adam.get("Url")!, { CallSid: "CAadam" })).text();
      assert.match(await (await h.post(screen.match(/action="([^"]+)"/)![1]!.replace(/&amp;/g, "&"), { CallSid: "CAadam", Digits: "" })).text(), /Hangup/);
      await h.post(`${adam.get("StatusCallback")}`, { CallSid: "CAadam", CallStatus: "completed" });
    }
    await tick();
    assert.equal(h.events.filter(e => e.type === "bridge-failed").length, 1, how);
    assert.equal(h.events.some(e => e.type === "bridged"), false);
    assert.match(h.gemini().sent.at(-1).clientContent.turns[0].parts[0].text, /Adam did not answer/);
    if (how === "timer") assert.ok(h.requests.some(r => r.url.endsWith("/CAadam.json") && r.body.get("Status") === "completed"), "stops ringing Adam");
    assert.equal((await h.call("end_call")).ok, true);
    h.timers.at(-1)!.fn(); await tick();
    assert.ok(h.requests.some(r => r.url.endsWith("/CAline.json") && r.body.get("Status") === "completed"));
    assert.equal(h.adapter.busy(), false);
    assert.equal(h.requests.filter(r => r.body.get("To") === ADAM).length, 1);
  }
});

test("the line hanging up while Adam's phone rings stops ringing him", async () => {
  const h = harness(); await h.connected("human");
  h.spoke("I'm Adam's AI assistant, connecting the cardholder.");
  await h.call("connect_adam", { reason: "human" });
  await h.post(h.requests[0]!.body.get("StatusCallback")!, { CallSid: "CAline", CallStatus: "completed" }); await tick();
  assert.ok(h.requests.some(r => r.url.endsWith("/CAadam.json") && r.body.get("Status") === "completed"));
  assert.equal(h.adapter.busy(), false);
});

test("booking calls keep answering-machine detection and expose no tools", async () => {
  const h = harness({ hold: undefined, maxSeconds: 180 });
  await h.adapter.dial(LINE);
  assert.equal(h.requests[0]!.body.get("MachineDetection"), "Enable"); assert.equal(h.requests[0]!.body.get("TimeLimit"), "180");
  assert.match(await (await h.post(h.requests[0]!.body.get("Url")!, { CallSid: "CAline", AnsweredBy: "machine_start" })).text(), /Hangup/);
  assert.equal(h.adapter.busy(), false);
  assert.throws(() => phone({ ...({} as PhoneOptions), maxSeconds: 60, from: "+19834447584", publicUrl: ORIGIN, hold: { bridgeTo: "adam" } } as PhoneOptions), /bridge/);
});
