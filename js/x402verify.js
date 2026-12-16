/**
 * x402verify: ask x402 Verify before your agent pays.
 *
 * An x402 seller answers 402 with a payment requirement: pay this amount to this address.
 * If something between the seller and your agent rewrites that answer, the agent pays a stranger.
 * x402 Verify keeps what four independent observers on four clouds were asked to pay by the same
 * endpoint. This module sends the requirement your agent received and tells you whether it is the
 * one the observers see.
 *
 *   import { withVerify } from "./x402verify.js";
 *
 *   const checkedFetch = withVerify(fetch);          // throws DoNotPay on a swapped address
 *   const response = await checkedFetch(url, { method: "POST", body });
 *
 * Give checkedFetch to the code that pays 402 responses, in place of fetch. When that code then sends
 * the payment (a request with a PAYMENT-SIGNATURE or X-PAYMENT header), checkedFetch first makes sure
 * the payment pays the requirement it checked for the same URL, and throws DoNotPay if not. So a fresh
 * 402 fetched after the check cannot be paid unseen. Or check by hand:
 *
 *   const response = await fetch(url, { method: "POST", body });
 *   if (response.status === 402) {
 *     const answer = await checkBeforePaying(response, { method: "POST" });
 *     const payment = await buildPayment(...);  // your x402 client picks a requirement and signs it
 *     confirmPayment(answer, payment);          // throws DoNotPay unless it pays what was checked
 *     // send the payment
 *   }
 *
 * What happens for each answer of the service
 *
 *   match            same requirement as the observers' record                -> pay
 *   differs          only your agent was shown this requirement               -> DoNotPay
 *                    (also when the seller's DNS record does not list the payment address)
 *   changed          the seller changed it for everyone within the last hour
 *                      address changed                                        -> DoNotPay
 *                      only the price or other terms changed                  -> pay  (allowChangedPrice: false to stop)
 *   unverifiable, no_reference, unknown_target
 *                    the service has no record to compare with                -> pay, answer.verified is false
 *   (service unreachable, or it could not read the requirement)               -> pay, answer.verified is false
 *
 * Pass strict: true to throw DoNotPay whenever the requirement could not be verified.
 *
 * MPP (Machine Payments Protocol) works the same way. An MPP seller answers 402 with
 * "WWW-Authenticate: Payment ..." challenges; checkBeforePaying and withVerify read them from the
 * response, and checkMpp takes the header value yourself. For MPP the verdict is about where the money
 * goes: the payment address, currency and network, the escrow contract of a session, split recipients,
 * and any other address the challenge gives a say over the money (a channel operator, the Permit2
 * contract your wallet approves). Prices often depend on the request, so the price is reported apart in
 * answer.price ("same", "differs" or "not_compared") and does not stop a payment unless you pass
 * allowPriceDifference: false.
 * The service vouches for tempo, evm and stripe challenges. Other payment methods are still compared with
 * the record, so one the observers are never offered is "differs"; one that matches is not a confirmation.
 *
 * What is sent: the endpoint URL, its method and the payment requirement. Nothing about your agent,
 * your wallet or the request body. The service is in a test stage and makes no uptime promise, which
 * is why an unreachable service does not stop a payment unless you ask for strict: true.
 *
 * No dependencies. Node 18+, Deno and Bun. Works with fetch and axios responses.
 */

export const VERSION = "0.3.0";
export const DEFAULT_SERVICE = "https://verify.micropay.kr";
export const DEFAULT_TIMEOUT_MS = 20000; // A second look by the observers can take up to about 10 seconds.

const LOCAL_HOSTS = ["127.0.0.1", "localhost", "[::1]"];
const NO_RECORD = {
  unverifiable: "The observers did not agree on this endpoint in the last hour, so there is nothing to compare with.",
  no_reference: "The service watches this endpoint but has no record of it yet.",
  unknown_target: "The service does not watch this endpoint.",
};
const NAMES = {
  pay_to: "payment address",
  price: "price",
  combination: "address and price together",
  outcome: "whether payment is asked for at all",
  other: "other terms",
  unreadable: "a Payment challenge the service cannot read",
};

/** The payment requirement should not be paid. The full answer is in .answer. */
export class DoNotPay extends Error {
  constructor(answer) {
    super(answer.reason);
    this.name = "DoNotPay";
    this.answer = answer;
  }
}

class NotChecked extends Error {}

function serviceUrl(service, protocol = "x402") {
  let parts;
  try {
    parts = new URL(service);
  } catch {
    throw new TypeError("service must be a URL such as " + DEFAULT_SERVICE);
  }
  const local = LOCAL_HOSTS.includes(parts.hostname);
  if (parts.protocol !== "https:" && !(parts.protocol === "http:" && local)) {
    throw new TypeError("service must be an https URL");
  }
  return String(service).replace(/\/+$/, "") + "/v1/" + protocol + "/check";
}

async function ask(service, payload, timeoutMs, fetchImpl, protocol = "x402") {
  const address = serviceUrl(service, protocol);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let reply;
  let text;
  try {
    reply = await fetchImpl(address, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    text = await reply.text();
  } catch (error) {
    throw new NotChecked("the service could not be reached (" + ((error && error.name) || "Error") + ")");
  } finally {
    clearTimeout(timer);
  }
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (reply.status === 400) {
    const detail = body && typeof body.detail === "string" ? body.detail.slice(0, 200) : "bad request";
    throw new NotChecked("the service could not read this requirement (" + detail + ")");
  }
  if (reply.status === 429) throw new NotChecked("the service is limiting requests from this address");
  if (reply.status !== 200) throw new NotChecked("the service answered HTTP " + reply.status);
  if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.verdict !== "string") {
    throw new NotChecked("the service sent an answer this module does not understand");
  }
  return body;
}

function named(differences) {
  return differences.map((item) => NAMES[item] || item).join(", ") || "the requirement";
}

function answer(verdict, pay, verified, reason, extra = {}) {
  return {
    verdict,
    pay,
    verified,
    reason,
    differences: extra.differences || [],
    caution: Boolean(extra.caution),
    checkId: extra.checkId ?? null,
    raw: extra.raw || {},
    offers: extra.offers || [],
    protocol: extra.protocol || "x402",
    price: extra.price ?? null,
    scope: extra.scope ?? null,
  };
}

// ---------------------------------------------------------------- what exactly was checked, and what is paid

// x402 version 1 names networks; version 2 uses CAIP-2 ids. Both spellings compare equal.
const NETWORKS = {
  base: "eip155:8453", "base-sepolia": "eip155:84532", ethereum: "eip155:1", polygon: "eip155:137",
  "polygon-amoy": "eip155:80002", avalanche: "eip155:43114", "avalanche-fuji": "eip155:43113",
  arbitrum: "eip155:42161", optimism: "eip155:10",
};

function network(value) {
  const text = String(value).trim().toLowerCase();
  return NETWORKS[text] || text;
}

/** A base64 (or base64url) JSON header value as an object, or null. */
function decode(text) {
  if (typeof text !== "string") return null;
  let b64 = text.trim().replace(/-/g, "+").replace(/_/g, "/");
  b64 += "=".repeat((4 - (b64.length % 4)) % 4);
  try {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const data = JSON.parse(new TextDecoder().decode(bytes));
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

/** One payment option in a common shape, or null when it has no address or amount. */
function terms(entry) {
  if (!entry || typeof entry !== "object") return null;
  const payTo = entry.payTo ?? entry.pay_to;
  const amount = entry.amount ?? entry.maxAmountRequired;
  if (!payTo || amount == null) return null;
  return {
    pay_to: String(payTo).trim().toLowerCase(),
    amount: String(amount).trim(),
    asset: entry.asset ? String(entry.asset).trim().toLowerCase() : null,
    network: entry.network ? network(entry.network) : null,
    scheme: entry.scheme ? String(entry.scheme).trim().toLowerCase() : null,
  };
}

function offersOf(header, body, offer) {
  const data = header ? decode(header) : body && typeof body === "object" ? body : null;
  let entries = data && Array.isArray(data.accepts) ? data.accepts : null;
  if (!entries) entries = Array.isArray(offer) ? offer : offer != null ? [offer] : [];
  return entries.map(terms).filter(Boolean);
}

/** What a payment pays, from a signed x402 payment (object or header value) or the chosen requirement. */
function paymentTerms(payment) {
  if (typeof payment === "string") payment = decode(payment);
  if (!payment || typeof payment !== "object") return null;
  const inner = payment.payload && typeof payment.payload === "object" ? payment.payload : {};
  const auth = inner.authorization && typeof inner.authorization === "object" ? inner.authorization : null;
  let found;
  if (payment.accepted && typeof payment.accepted === "object") {
    found = terms(payment.accepted); // x402 version 2 payment
  } else if (auth) {
    found = terms({ payTo: auth.to, amount: auth.value, network: payment.network, scheme: payment.scheme }); // version 1
  } else {
    found = terms(payment); // the requirement you are about to sign
  }
  if (found && auth) {
    found.authTo = String(auth.to || "").trim().toLowerCase();
    found.authValue = String(auth.value ?? "").trim();
  }
  return found;
}

function pays(offer, paid) {
  if (offer.pay_to !== paid.pay_to || offer.amount !== paid.amount) return false;
  for (const field of ["asset", "network", "scheme"]) {
    if (offer[field] && paid[field] && offer[field] !== paid[field]) return false;
  }
  if (paid.authTo !== undefined) {
    if (paid.authTo !== offer.pay_to) return false; // the signed transfer itself must go to the same place
    let value;
    let limit;
    try {
      value = BigInt(paid.authValue);
      limit = BigInt(offer.amount);
    } catch {
      return false;
    }
    const exact = (offer.scheme || paid.scheme || "exact") === "exact";
    if (exact ? value !== limit : !(value > 0n && value <= limit)) return false;
  }
  return true;
}

// ---------------------------------------------------------------- MPP: reading challenges and credentials

const TOKEN = "[!#$%&'*+\\-.^_`|~0-9A-Za-z]+";
const MPP_START = new RegExp("^(" + TOKEN + ")(?:[ \\t]+([^=\\s][\\s\\S]*))?$");
const MPP_PARAM = new RegExp("^(" + TOKEN + ")[ \\t]*=[ \\t]*([\\s\\S]*)$");
const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function splitCommas(value) {
  const parts = [];
  let buffer = "";
  let quoted = false;
  let escaped = false;
  for (const ch of value) {
    if (quoted) {
      buffer += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') {
      quoted = true;
      buffer += ch;
    } else if (ch === ",") {
      parts.push(buffer);
      buffer = "";
    } else {
      buffer += ch;
    }
  }
  parts.push(buffer);
  return parts.map((part) => part.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, ""));
}

function paramValue(text) {
  text = text.replace(/^[ \t]+|[ \t]+$/g, "");
  if (!text.startsWith('"')) return text && !/[ \t"]/.test(text) ? text : null;
  let result = "";
  let escaped = false;
  for (let index = 1; index < text.length; index += 1) {
    const ch = text[index];
    if (escaped) {
      result += ch;
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === '"') {
      return /^[ \t]*$/.test(text.slice(index + 1)) ? result : null;
    } else {
      result += ch;
    }
  }
  return null;
}

/**
 * The Payment challenges in WWW-Authenticate value(s), as { parameter: value } objects.
 * Several header lines read the same as one line joined with commas. A challenge with a repeated or
 * broken parameter is left out: programs disagree on which copy to use, so it is not read either way.
 * (every: true keeps those too, marked malformed.)
 */
function paymentChallenges(values, every = false) {
  const list = Array.isArray(values) ? values : [values];
  const challenges = [];
  let current = null;
  for (const value of list) {
    if (typeof value !== "string") continue;
    for (const part of splitCommas(value)) {
      if (!part) continue;
      let param = MPP_PARAM.exec(part);
      const start = param ? null : MPP_START.exec(part);
      if (start) {
        current = start[1].toLowerCase() === "payment" ? {} : null;
        if (current) challenges.push(current);
        param = start[2] ? MPP_PARAM.exec(start[2]) : null;
      }
      if (!current || !param) continue;
      const name = param[1].toLowerCase();
      const text = paramValue(param[2]);
      if (text === null || Object.prototype.hasOwnProperty.call(current, name)) current.malformed = true;
      else current[name] = text;
    }
  }
  return every ? challenges : challenges.filter((item) => !item.malformed);
}

const MPP_METHOD = /^[a-z]{1,32}$/;
const MPP_INTENT = /^[A-Za-z0-9-]{1,32}$/;
const MPP_AMOUNT = /^[0-9]{1,78}(\.[0-9]{1,30})?$/;
const MPP_NETWORK_NAME = /^[A-Za-z0-9_-]{1,48}$/;
const MPP_CAIP2 = /^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,48}$/;
const MPP_BASE64 = /^[A-Za-z0-9_\-+/]*={0,2}$/;
const MPP_ROLE = /^[a-z0-9]{1,16}$/;
const MPP_ROLE_FIELDS = [["operator", "operator"], ["permit2Address", "permit2"]]; // request field -> role name
const ZERO_ADDRESS = "0x" + "0".repeat(40);

/** True when a JSON text names a key twice in one object. JSON.parse keeps the last one without a word. */
function repeatsKey(text) {
  const open = []; // one Set of keys per open object, null per open array
  let index = 0;
  while (index < text.length) {
    const ch = text[index];
    if (ch !== '"') {
      if (ch === "{") open.push(new Set());
      else if (ch === "[") open.push(null);
      else if (ch === "}" || ch === "]") open.pop();
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
    let next = end + 1;
    while (next < text.length && " \t\r\n".includes(text[next])) next += 1;
    const keys = open[open.length - 1];
    if (keys && text[next] === ":") {
      const key = JSON.parse(text.slice(index, end + 1));
      if (keys.has(key)) return true;
      keys.add(key);
    }
    index = end + 1;
  }
  return false;
}

/**
 * A base64url JSON value (an MPP request or credential) as an object, or null.
 * Not read: text that is not base64, JSON that names a key twice, and numbers JSON does not have (NaN).
 * Programs disagree on how to read those, and a payment address could hide in the disagreement.
 */
function decodeRequest(value, limit = 16384) {
  if (typeof value !== "string" || !value || value.length > limit) return null;
  let raw = value.trim();
  if (!MPP_BASE64.test(raw)) return null;
  raw = raw.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
  if (raw.length % 4 === 1) return null;
  raw += "=".repeat((4 - (raw.length % 4)) % 4);
  try {
    const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
    const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const data = JSON.parse(json);
    if (!data || typeof data !== "object" || Array.isArray(data) || repeatsKey(json)) return null;
    return data;
  } catch {
    return null;
  }
}

function textOf(value, limit = 128) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || [...trimmed].length > limit || /[\u0000-\u001f]/.test(trimmed)) return null;
  return trimmed;
}

function addressOf(value) {
  const found = textOf(value);
  return found !== null && HEX_ADDRESS.test(found) ? found.toLowerCase() : found;
}

function amountOf(value) {
  if (typeof value === "number") value = Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  const found = textOf(value, 110);
  if (found === null || !MPP_AMOUNT.test(found)) return null;
  const [whole, fraction = ""] = found.split(".");
  const rest = fraction.replace(/0+$/, "");
  return (whole.replace(/^0+/, "") || "0") + (rest ? "." + rest : "");
}

const chainOf = (value) => (Number.isInteger(value) && value > 0 && value < 1e12 ? value : null);
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
/** obj[first] when the object has that key (even as null), otherwise obj[second]. */
const either = (obj, first, second) => (has(obj, first) ? obj[first] : obj[second]);
const byPair = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);

/** Which network a request names. Nothing is filled in when it names none. */
function mppNetwork(method, request, details) {
  if (method === "stripe") {
    return "stripe" + (details.livemode === true ? ":live" : details.livemode === false ? ":test" : "");
  }
  if (method === "usdc") {
    const profile = details.type;
    const inner = typeof profile === "string" && isObject(details[profile]) ? details[profile] : {};
    if (profile === "gateway") {
      const destination = textOf(inner.destinationNetwork, 64);
      return destination && MPP_CAIP2.test(destination) ? destination : "usdc";
    }
    const chain = chainOf(inner.chainId);
    if (profile === "evm" && chain) return "eip155:" + chain;
    const name = textOf(inner.network, 48);
    if ((profile === "solana" || profile === "stacks") && name && MPP_NETWORK_NAME.test(name)) {
      return profile + ":" + name.toLowerCase();
    }
    return "usdc";
  }
  const chain = chainOf(details.chainId);
  if (method === "tempo" || method === "evm") return chain ? "eip155:" + chain : method;
  const name = textOf(has(details, "network") ? details.network : request.network, 64);
  if (name && MPP_CAIP2.test(name)) return name;
  if (name && MPP_NETWORK_NAME.test(name)) return method + ":" + name.toLowerCase();
  return chain ? method + ":" + chain : method;
}

/**
 * Where an MPP payment request sends the money, in the shape of answer.offers. Null when it cannot be read.
 * These are the reading rules of the service, so an option read here is one the service reads the same way.
 * A field that is present but unreadable makes the whole option unreadable; it is never treated as absent.
 */
function mppTerms(method, intent, request) {
  if (!isObject(request) || typeof method !== "string" || typeof intent !== "string") return null;
  if (!MPP_METHOD.test(method) || !MPP_INTENT.test(intent)) return null;
  intent = intent.toLowerCase();
  const details = request.methodDetails == null ? {} : request.methodDetails;
  if (!isObject(details)) return null;
  let asset = addressOf(request.currency);
  const amount = amountOf(request.amount);
  if (asset === null || amount === null) return null;
  if (method === "stripe" || method === "card") asset = asset.toLowerCase();
  const splits = [];
  if (details.splits != null) {
    if (!Array.isArray(details.splits) || !details.splits.length || details.splits.length > 10) return null;
    for (const entry of details.splits) {
      const to = isObject(entry) ? addressOf(entry.recipient) : null;
      const part = isObject(entry) ? amountOf(entry.amount) : null;
      if (to === null || part === null) return null;
      splits.push([to, part]);
    }
  }
  if (details.distributionSplits != null) { // by share, not by amount: only the addresses are kept
    if (!Array.isArray(details.distributionSplits) || details.distributionSplits.length > 32) return null;
    for (const entry of details.distributionSplits) {
      const to = isObject(entry) ? addressOf(entry.recipient) : null;
      if (to === null) return null;
      splits.push([to, ""]);
    }
  }
  const roles = [];
  for (const [field, role] of MPP_ROLE_FIELDS) {
    if (details[field] == null) continue;
    const address = addressOf(details[field]);
    if (address === null) return null;
    if (address !== ZERO_ADDRESS) roles.push([role, address]);
  }
  let escrow = null;
  if (intent === "session") {
    const named = either(details, "escrowContract", "channelProgram");
    if (named != null) {
      escrow = addressOf(named);
      if (escrow === null) return null;
    }
  }
  let payTo = null;
  if (method !== "lightning") { // a Lightning invoice names no fixed payee
    payTo = (method === "stripe" ? textOf(details.networkId) : null) || addressOf(request.recipient);
  }
  return {
    pay_to: payTo,
    amount,
    asset,
    network: mppNetwork(method, request, details),
    scheme: method + "/" + intent,
    escrow,
    splits: splits.sort(byPair),
    roles: roles.sort(byPair),
  };
}

/** One option given by hand ({ method, pay_to, asset, network, ... }) in the shape of answer.offers. */
function mppSimple(entry) {
  if (!isObject(entry)) return null;
  const method = textOf(entry.method, 32);
  const intent = textOf(has(entry, "intent") ? entry.intent : "charge", 32);
  const network = textOf(entry.network, 64);
  let asset = addressOf(either(entry, "asset", "currency"));
  if (!(method && intent && network && asset && MPP_METHOD.test(method) && MPP_INTENT.test(intent))) return null;
  if (method === "stripe" || method === "card") asset = asset.toLowerCase();
  const splits = [];
  for (const split of (Array.isArray(entry.splits) ? entry.splits : []).slice(0, 10)) {
    const to = isObject(split) ? addressOf(either(split, "pay_to", "recipient")) : null;
    if (to) splits.push([to, (split.amount == null ? null : amountOf(split.amount)) || ""]);
  }
  const roles = [];
  for (const role of (Array.isArray(entry.roles) ? entry.roles : []).slice(0, 4)) {
    const name = isObject(role) ? textOf(role.role, 16) : null;
    const address = isObject(role) ? addressOf(role.address) : null;
    if (name && address && MPP_ROLE.test(name) && !roles.some((r) => r[0] === name && r[1] === address)) {
      roles.push([name, address]);
    }
  }
  return {
    pay_to: addressOf(either(entry, "pay_to", "recipient")),
    amount: entry.amount == null ? null : amountOf(entry.amount),
    asset,
    network,
    scheme: method + "/" + intent.toLowerCase(),
    escrow: addressOf(entry.escrow),
    splits: splits.sort(byPair),
    roles: roles.sort(byPair),
  };
}

function mppOffersOf(wwwAuthenticate, offer) {
  const offers = [];
  const seen = new Set();
  const add = (found) => {
    const key = found && JSON.stringify(found);
    if (found && !seen.has(key)) {
      seen.add(key);
      offers.push(found);
    }
  };
  if (wwwAuthenticate && wwwAuthenticate.length) {
    for (const item of paymentChallenges(wwwAuthenticate)) {
      if (!item.id || !has(item, "realm")) continue; // the service does not read these either
      add(mppTerms(item.method, item.intent, decodeRequest(item.request)));
    }
    return offers;
  }
  for (const entry of (Array.isArray(offer) ? offer : [offer]).slice(0, 20)) add(mppSimple(entry));
  return offers;
}

function mppPlace(scheme, network, asset, payTo, escrow, splitRecipients, roles) {
  return JSON.stringify([scheme, network, asset, payTo || null, escrow || null,
    splitRecipients.map((item) => item || "").sort(),
    roles.map((item) => [String(item[0]), String(item[1])]).sort(byPair)]);
}

/**
 * Of the options read here, the ones the service read as well and can vouch for.
 * The service lists what it read in submitted.offers, and the payment methods it does not vouch for in
 * submitted.not_compared. With strict: true only the options left here can be confirmed by confirmPayment.
 */
function mppVouched(offers, raw) {
  const submitted = isObject(raw.submitted) ? raw.submitted : {};
  if (!Array.isArray(submitted.offers)) return offers;
  const skipped = Array.isArray(submitted.not_compared) ? submitted.not_compared : [];
  const read = new Set();
  for (const item of submitted.offers) {
    if (!isObject(item) || !item.pay_to) continue;
    const scheme = item.method + "/" + item.intent;
    if (skipped.includes(scheme)) continue;
    const splits = (Array.isArray(item.splits) ? item.splits : []).filter(isObject).map((split) => split.pay_to);
    const roles = (Array.isArray(item.roles) ? item.roles : []).filter(isObject).map((role) => [role.role, role.address]);
    read.add(mppPlace(scheme, item.network, item.asset, item.pay_to, item.escrow, splits, roles));
  }
  return offers.filter((item) => read.has(
    mppPlace(item.scheme, item.network, item.asset, item.pay_to, item.escrow, item.splits.map((split) => split[0]), item.roles)));
}

/**
 * What an MPP credential pays, read from the challenge it echoes.
 * payment: the credential as an object, its base64url text, or the Authorization header value ("Payment ...").
 */
function mppPaymentTerms(payment) {
  if (typeof payment === "string") {
    let text = payment.trim();
    if (/^payment[ \t]/i.test(text)) text = text.slice(8).trim();
    payment = decodeRequest(text, 262144);
  }
  if (!isObject(payment)) return null;
  const echoed = isObject(payment.challenge) ? payment.challenge : payment;
  const request = typeof echoed.request === "string" ? decodeRequest(echoed.request) : echoed.request;
  return mppTerms(echoed.method, echoed.intent, request);
}

/** True when a credential pays this checked option: same place, same asset, same amount. */
function mppPays(offer, paid) {
  for (const field of ["pay_to", "asset", "network", "scheme", "escrow"]) {
    if ((offer[field] ?? null) !== (paid[field] ?? null)) return false;
  }
  if (JSON.stringify(offer.roles || []) !== JSON.stringify(paid.roles || [])) return false;
  if (offer.amount == null) {
    // checked without an amount (simple form): the place is what was checked
    return JSON.stringify((offer.splits || []).map((item) => item[0])) ===
      JSON.stringify((paid.splits || []).map((item) => item[0]));
  }
  return offer.amount === paid.amount && JSON.stringify(offer.splits || []) === JSON.stringify(paid.splits || []);
}

/**
 * Call right before your agent sends a payment. Returns the checked option it pays, or throws DoNotPay.
 *
 * result:  what checkBeforePaying (or check, checkMpp) resolved to for this 402
 * payment: x402: the signed payment (object, or the PAYMENT-SIGNATURE / X-PAYMENT header value),
 *          or the payment requirement you are about to sign
 *          MPP: the credential (object, its base64url text, or the "Payment ..." Authorization header value).
 *          It is matched by the challenge it echoes; the signed transaction inside is not decoded.
 *
 * Refuses when the check advised not to pay, or when the payment does not pay exactly one of the options
 * that were checked: a different address, amount, asset or network, or a transfer signed to somewhere else.
 */
export function confirmPayment(result, payment) {
  if (!result || typeof result !== "object" || !Array.isArray(result.offers)) {
    throw new TypeError("pass what checkBeforePaying or check resolved to");
  }
  if (!result.pay) throw new DoNotPay(result);
  const isMpp = result.protocol === "mpp";
  const paid = isMpp ? mppPaymentTerms(payment) : paymentTerms(payment);
  if (paid) {
    const offer = result.offers.find((item) => (isMpp ? mppPays(item, paid) : pays(item, paid)));
    if (offer) return { ...offer };
  }
  const reason = paid
    ? "This payment is not one that was checked: it pays a different address, amount, asset or network " +
      "than the requirement x402 Verify looked at."
    : "This payment could not be read, so it cannot be matched to what was checked.";
  throw new DoNotPay(answer("not_matching", false, false, reason,
    { checkId: result.checkId, raw: result.raw, offers: result.offers, protocol: result.protocol }));
}

function decide(raw, allowChangedPrice, strict, mpp = false, allowPriceDifference = true) {
  const verdict = raw.verdict;
  const differences = Array.isArray(raw.differences) ? raw.differences.map(String) : [];
  const recheck = raw.recheck && typeof raw.recheck === "object" ? raw.recheck : {};
  const extra = { differences, caution: Boolean(recheck.caution), checkId: raw.check_id, raw };
  if (mpp) {
    extra.protocol = "mpp";
    extra.price = ["same", "differs", "not_compared"].includes(raw.price) ? raw.price : null;
    extra.scope = ["endpoint", "service"].includes(raw.scope) ? raw.scope : null;
    if (verdict === "match") {
      let reason = extra.scope === "service"
        ? "This endpoint is not watched, but the payment address is the one the observers are given on " +
          "other endpoints of the same service."
        : "The observers were given the same payment address, currency and network.";
      if (extra.price === "differs") reason += " The price differs from the one they were quoted.";
      return answer(verdict, extra.price !== "differs" || Boolean(allowPriceDifference), true, reason, extra);
    }
    const seller = raw.service && typeof raw.service === "object" ? raw.service : {};
    if (verdict === "unknown_target" && seller.status === "new_address") {
      return answer(verdict, !strict, false,
        "The service does not watch this endpoint, and this payment address has not been seen on the " +
        "endpoints it watches for the same service.", extra);
    }
    if (verdict === "unverifiable" && typeof raw.note === "string" && raw.note) {
      return answer(verdict, !strict, false, raw.note.slice(0, 300), extra);
    }
  }

  if (verdict === "match") {
    return answer(verdict, true, true, "The observers were given the same payment requirement.", extra);
  }
  if (verdict === "differs") {
    if (differences.includes("dns_payto")) {
      return answer(verdict, false, false,
        "This payment address is not in the seller's DNS payout record.", extra);
    }
    if (differences.includes("dns_payto_held")) {
      return answer(verdict, false, false,
        "This payment address is in the seller's DNS payout record, but the seller has not approved it yet.", extra);
    }
    const reason =
      recheck.status === "inconclusive" || recheck.status === "skipped"
        ? "This requirement differs from the observers' record (" + named(differences) +
          "), and they could not take a second look just now."
        : "The observers were given a different requirement (" + named(differences) +
          "). Only this client was shown this one.";
    return answer(verdict, false, false, reason, extra);
  }
  if (verdict === "changed") {
    if (extra.caution && differences.includes("unreadable") && !differences.includes("pay_to")) {
      return answer(verdict, false, false,
        "Within the last hour the seller began sending everyone a Payment challenge the service cannot read. " +
        "Confirm it with the seller before paying.", extra);
    }
    if (extra.caution) {
      return answer(verdict, false, false,
        "The payment address changed for everyone within the last hour. Confirm it with the seller before paying.",
        extra);
    }
    return answer(verdict, Boolean(allowChangedPrice), true,
      "The seller changed " + named(differences) +
      " for everyone within the last hour. The payment address is the one on record.", extra);
  }
  if (Object.prototype.hasOwnProperty.call(NO_RECORD, verdict)) {
    return answer(verdict, !strict, false, NO_RECORD[verdict], extra);
  }
  return answer(verdict, !strict, false, "The service gave an answer this module does not know: " + verdict + ".",
    extra);
}

/**
 * Ask the service about one payment requirement. Resolves to an answer; never throws DoNotPay.
 *
 * options: method, paymentRequiredHeader | paymentRequired | offer, service, timeoutMs,
 *          allowChangedPrice (default true), strict (default false), fetch
 */
export async function check(url, options = {}) {
  if (typeof url !== "string" || !url) throw new TypeError("url is required");
  const payload = { url, method: String(options.method || "GET").toUpperCase() };
  if (options.paymentRequiredHeader) {
    payload.payment_required_header = String(options.paymentRequiredHeader);
  } else if (options.paymentRequired && typeof options.paymentRequired === "object") {
    payload.payment_required = options.paymentRequired;
  } else if (options.offer != null) {
    payload.offer = options.offer;
  } else {
    throw new TypeError("pass paymentRequiredHeader, paymentRequired or offer");
  }
  const service = options.service || DEFAULT_SERVICE;
  serviceUrl(service);
  const fetchImpl = options.fetch || globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new TypeError("no fetch available: pass options.fetch");
  const strict = Boolean(options.strict);
  const offers = offersOf(options.paymentRequiredHeader, options.paymentRequired, options.offer);
  let raw;
  try {
    raw = await ask(service, payload, options.timeoutMs || DEFAULT_TIMEOUT_MS, fetchImpl);
  } catch (problem) {
    if (!(problem instanceof NotChecked)) throw problem;
    return answer("not_checked", !strict, false, "Not checked: " + problem.message + ".", { offers });
  }
  const result = decide(raw, options.allowChangedPrice !== false, strict);
  result.offers = offers;
  return result;
}

/**
 * Ask the service about an MPP payment challenge. Resolves to an answer; never throws DoNotPay.
 *
 * options: method, wwwAuthenticate (the WWW-Authenticate header value as received: a string, or an array
 *          when the response had several such header lines) | offer ({ method, pay_to, asset, network, amount }),
 *          service, timeoutMs, allowChangedPrice (default true), allowPriceDifference (default true),
 *          strict (default false), fetch
 */
export async function checkMpp(url, options = {}) {
  if (typeof url !== "string" || !url) throw new TypeError("url is required");
  const payload = { url, method: String(options.method || "GET").toUpperCase() };
  const given = options.wwwAuthenticate;
  const hasHeader = Array.isArray(given) ? given.length > 0 : Boolean(given);
  if (hasHeader) {
    payload.www_authenticate = Array.isArray(given) ? given.map(String) : String(given);
  } else if (options.offer != null) {
    payload.offer = options.offer;
  } else {
    throw new TypeError("pass wwwAuthenticate or offer");
  }
  const service = options.service || DEFAULT_SERVICE;
  serviceUrl(service);
  const fetchImpl = options.fetch || globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new TypeError("no fetch available: pass options.fetch");
  const strict = Boolean(options.strict);
  const offers = mppOffersOf(hasHeader ? (Array.isArray(given) ? given.map(String) : [String(given)]) : null, options.offer);
  let raw;
  try {
    raw = await ask(service, payload, options.timeoutMs || DEFAULT_TIMEOUT_MS, fetchImpl, "mpp");
  } catch (problem) {
    if (!(problem instanceof NotChecked)) throw problem;
    return answer("not_checked", !strict, false, "Not checked: " + problem.message + ".", { offers, protocol: "mpp" });
  }
  const result = decide(raw, options.allowChangedPrice !== false, strict, true, options.allowPriceDifference !== false);
  result.offers = strict ? mppVouched(offers, raw) : offers;
  return result;
}

/** The WWW-Authenticate values of a response that hold a Payment challenge (an array, possibly empty). */
function challengesOf(headers) {
  if (!headers) return [];
  let value;
  if (typeof headers.get === "function") value = headers.get("www-authenticate");
  else {
    const key = Object.keys(headers).find((item) => item.toLowerCase() === "www-authenticate");
    value = key ? headers[key] : null;
  }
  const values = (Array.isArray(value) ? value : value ? [value] : []).map(String);
  // a challenge that cannot be read counts too: the service is still asked about a response that has one
  return paymentChallenges(values, true).length ? values : [];
}

function headerOf(headers) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get("payment-required") || null;
  return headers["payment-required"] || headers["PAYMENT-REQUIRED"] || null;
}

async function readResponse(response) {
  const config = response.config || {}; // axios keeps the request here
  let url = typeof response.url === "string" ? response.url : "";
  if (!url && config.url) {
    try {
      url = new URL(config.url, config.baseURL).href;
    } catch {
      url = String(config.url);
    }
  }
  const header = headerOf(response.headers);
  let body = null;
  if (!header) {
    if (response.data && typeof response.data === "object") {
      body = response.data; // axios has already parsed it
    } else if (typeof response.clone === "function") {
      try {
        body = await response.clone().json(); // a copy, so the caller can still read the response
      } catch {
        body = null;
      }
    }
    if (!(body && typeof body === "object" && Array.isArray(body.accepts))) body = null;
  }
  return { status: response.status, url, method: config.method || null, header, body,
    challenges: challengesOf(response.headers) };
}

/**
 * Check a 402 response before paying it. Resolves to an answer, or throws DoNotPay.
 * Resolves to null when the response is not a 402: there is nothing to pay.
 *
 * response: a fetch Response or an axios response. Pass null to give url and the requirement yourself.
 * options:  url, method (a fetch Response does not carry its method: pass it for POST endpoints),
 *           paymentRequiredHeader | paymentRequired | offer (x402), or wwwAuthenticate (MPP),
 *           protocol ("x402" or "mpp". Left out, a response is read as x402 when it carries an x402
 *           requirement, and as MPP when it only carries "WWW-Authenticate: Payment" challenges. Say "mpp"
 *           when a seller sends both and your agent pays the MPP challenge),
 *           service, timeoutMs, allowChangedPrice (default true), allowPriceDifference (MPP, default true),
 *           strict (default false), fetch
 */
export async function checkBeforePaying(response, options = {}) {
  const given = { ...options };
  if (![undefined, null, "x402", "mpp"].includes(given.protocol)) {
    throw new TypeError('protocol must be "x402" or "mpp"');
  }
  const hasMpp = () => (Array.isArray(given.wwwAuthenticate) ? given.wwwAuthenticate.length > 0 : Boolean(given.wwwAuthenticate));
  if (response) {
    const seen = await readResponse(response);
    if (seen.status != null && seen.status !== 402) return null;
    given.url = given.url || seen.url;
    given.method = given.method || seen.method || "GET";
    const passed = given.paymentRequiredHeader || given.paymentRequired || given.offer != null || hasMpp();
    if (!passed && given.protocol !== "mpp") {
      given.paymentRequiredHeader = seen.header;
      given.paymentRequired = seen.body;
    }
    if (!passed && (given.protocol === "mpp" || !(seen.header || seen.body))) {
      given.wwwAuthenticate = seen.challenges;
    }
  }
  const asMpp = given.protocol === "mpp" ||
    (given.protocol == null && hasMpp() && !(given.paymentRequiredHeader || given.paymentRequired));
  let result;
  if (asMpp) {
    result = hasMpp() || given.offer != null
      ? await checkMpp(given.url, given)
      : answer("not_checked", !given.strict, false, "Not checked: no Payment challenge was found in the response.",
        { protocol: "mpp" });
  } else if (!(given.paymentRequiredHeader || given.paymentRequired || given.offer != null)) {
    result = answer("not_checked", !given.strict, false,
      "Not checked: no payment requirement was found in the response.");
  } else {
    result = await check(given.url, given);
  }
  if (!result.pay) throw new DoNotPay(result);
  return result;
}

const PAYMENT_HEADERS = ["payment-signature", "x-payment"]; // x402 version 2, version 1
const MPP_PAYMENT_HEADERS = ["payment-authorization", "authorization"]; // an MPP credential: "Payment <base64url>"
const REMEMBERED = 200;

function headerValue(headers, name) {
  if (typeof headers.get === "function") return headers.get(name);
  if (Array.isArray(headers)) return (headers.find(([key]) => String(key).toLowerCase() === name) || [])[1];
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name);
  return key ? headers[key] : null;
}

/** The payment a request carries, as { value, mpp }, or null when it carries none. */
function paymentHeaderOf(input, init) {
  const sources = [init && init.headers, input && typeof input === "object" && !(input instanceof URL) && input.headers];
  for (const headers of sources) {
    if (!headers) continue;
    for (const name of PAYMENT_HEADERS) {
      const value = headerValue(headers, name);
      if (value) return { value: String(value), mpp: false };
    }
    for (const name of MPP_PAYMENT_HEADERS) {
      const value = headerValue(headers, name);
      // other Authorization schemes (Bearer, Basic) are not payments
      if (value && /^payment[ \t]/i.test(String(value).trim())) return { value: String(value), mpp: true };
    }
  }
  return null;
}

/** The terms of a credential as the hand-written option the service accepts. */
function mppOfferOf(terms) {
  const [method, intent] = terms.scheme.split("/");
  const offer = { method, intent, pay_to: terms.pay_to, asset: terms.asset, network: terms.network, amount: terms.amount };
  if (terms.escrow) offer.escrow = terms.escrow;
  if (terms.splits.length) offer.splits = terms.splits.map(([to, amount]) => (amount ? { pay_to: to, amount } : { pay_to: to }));
  if (terms.roles.length) offer.roles = terms.roles.map(([role, address]) => ({ role, address }));
  return offer;
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * Wrap fetch so that every 402 response is checked before your code sees it, and every payment sent
 * through it is matched to what was checked.
 * The returned function behaves like fetch, and throws DoNotPay when a 402 should not be paid, or when
 * a payment does not pay the requirement checked for the same method and URL (or none was checked).
 * A payment is a request with a PAYMENT-SIGNATURE or X-PAYMENT header (x402), or with an MPP credential
 * in Authorization or Payment-Authorization ("Payment ...").
 *
 * An MPP client also sends credentials where no 402 came first: vouchers on an open session, requests that
 * top up or close a channel, a session restored after a restart. So an MPP credential is sent when it pays
 * what passed a check for the same method and URL, or for another URL of the same origin; and when neither
 * is on hand, the service is asked about the credential's own terms before it leaves.
 *
 * The answer is also left on the 402 response as response.x402verify.
 * Hand it to the code that pays 402 responses, in place of fetch.
 *
 * options: those of checkBeforePaying, plus confirmPayments (default true)
 */
export function withVerify(fetchImpl = globalThis.fetch, options = {}) {
  if (typeof fetchImpl !== "function") throw new TypeError("withVerify needs a fetch function");
  const confirm = options.confirmPayments !== false;
  const checked = new Map(); // "METHOD url" -> the answer for the last 402 seen there
  const remember = (key, result) => {
    checked.delete(key);
    checked.set(key, result);
    if (checked.size > REMEMBERED) checked.delete(checked.keys().next().value);
  };

  async function confirmMpp(key, url, method, payment) {
    const paid = mppPaymentTerms(payment);
    if (!paid) {
      throw new DoNotPay(answer("not_matching", false, false,
        "This payment could not be read, so it cannot be matched to what was checked.", { protocol: "mpp" }));
    }
    const origin = originOf(url);
    const priors = [checked.get(key)];
    for (const [where, prior] of [...checked].reverse()) {
      if (where !== key && origin && originOf(where.slice(where.indexOf(" ") + 1)) === origin) priors.push(prior);
    }
    for (const prior of priors) {
      if (prior && prior.protocol === "mpp" && prior.pay && prior.offers.some((item) => mppPays(item, paid))) return;
    }
    // Nothing on hand for it: ask about the credential itself, with the same options as any other check.
    const result = await checkMpp(url, { fetch: globalThis.fetch, ...options, method, wwwAuthenticate: null, offer: mppOfferOf(paid) });
    if (!result.pay || !result.offers.some((item) => mppPays(item, paid))) {
      throw new DoNotPay(result.pay ? answer("not_matching", false, false,
        "This payment pays something the service did not vouch for.", { checkId: result.checkId, raw: result.raw, protocol: "mpp" }) : result);
    }
    remember(key, result);
  }

  return async function checkedFetch(input, init) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = String(
      (init && init.method) || (typeof input === "object" && !(input instanceof URL) && input.method) || "GET",
    ).toUpperCase();
    const key = method + " " + url;
    if (confirm) {
      const payment = paymentHeaderOf(input, init);
      if (payment && payment.mpp) {
        await confirmMpp(key, url, method, payment.value);
      } else if (payment) {
        const prior = checked.get(key);
        if (!prior) {
          throw new DoNotPay(answer("not_matching", false, false,
            "This payment is for a 402 that was not checked through this fetch, so it is not sent."));
        }
        confirmPayment(prior, payment.value);
      }
    }
    const response = await fetchImpl(input, init);
    if (response.status !== 402) return response;
    // The question to the service goes through the fetch you passed in options, or the plain global one,
    // never through this wrapper.
    const result = await checkBeforePaying(response, { fetch: globalThis.fetch, ...options, url, method });
    remember(key, result);
    try {
      Object.defineProperty(response, "x402verify", { value: result, enumerable: false });
    } catch {
      // a frozen response: the answer is still used for the payment check above
    }
    return response;
  };
}
