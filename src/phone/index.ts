// Public facade: the core has no dependency on a host transport implementation.
export { phone, twilioSignature, holdTools, type PhoneOptions, type PhoneEvent, type HoldOptions } from "./core.ts";
export type { PhoneSocket } from "./transport.ts";
