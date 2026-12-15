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
 * What is sent: the endpoint URL, its method and the payment requirement. Nothing about your agent,
 * your wallet or the request body. The service is in a test stage and makes no uptime promise, which
 * is why an unreachable service does not stop a payment unless you ask for strict: true.
 *
 * No dependencies. Node 18+, Deno and Bun. Works with fetch and axios responses.
 */

export const VERSION = "0.2.1";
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

function serviceUrl(service) {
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
  return String(service).replace(/\/+$/, "") + "/v1/x402/check";
}

async function ask(service, payload, timeoutMs, fetchImpl) {
  const address = serviceUrl(service);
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

/**
 * Call right before your agent sends a payment. Returns the checked option it pays, or throws DoNotPay.
 *
 * result:  what checkBeforePaying (or check) resolved to for this 402
 * payment: the signed x402 payment (object, or the PAYMENT-SIGNATURE / X-PAYMENT header value),
 *          or the payment requirement you are about to sign
 *
 * Refuses when the check advised not to pay, or when the payment does not pay exactly one of the options
 * that were checked: a different address, amount, asset or network, or a transfer signed to somewhere else.
 */
export function confirmPayment(result, payment) {
  if (!result || typeof result !== "object" || !Array.isArray(result.offers)) {
    throw new TypeError("pass what checkBeforePaying or check resolved to");
  }
  if (!result.pay) throw new DoNotPay(result);
  const paid = paymentTerms(payment);
  if (paid) {
    const offer = result.offers.find((item) => pays(item, paid));
    if (offer) return { ...offer };
  }
  const reason = paid
    ? "This payment is not one that was checked: it pays a different address, amount, asset or network " +
      "than the requirement x402 Verify looked at."
    : "This payment could not be read, so it cannot be matched to what was checked.";
  throw new DoNotPay(answer("not_matching", false, false, reason,
    { checkId: result.checkId, raw: result.raw, offers: result.offers }));
}

function decide(raw, allowChangedPrice, strict) {
  const verdict = raw.verdict;
  const differences = Array.isArray(raw.differences) ? raw.differences.map(String) : [];
  const recheck = raw.recheck && typeof raw.recheck === "object" ? raw.recheck : {};
  const extra = { differences, caution: Boolean(recheck.caution), checkId: raw.check_id, raw };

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
        "This payment address was added to the seller's DNS payout record less than 72 hours ago.", extra);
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
  return { status: response.status, url, method: config.method || null, header, body };
}

/**
 * Check a 402 response before paying it. Resolves to an answer, or throws DoNotPay.
 * Resolves to null when the response is not a 402: there is nothing to pay.
 *
 * response: a fetch Response or an axios response. Pass null to give url and the requirement yourself.
 * options:  url, method (a fetch Response does not carry its method: pass it for POST endpoints),
 *           paymentRequiredHeader | paymentRequired | offer, service, timeoutMs,
 *           allowChangedPrice (default true), strict (default false), fetch
 */
export async function checkBeforePaying(response, options = {}) {
  const given = { ...options };
  if (response) {
    const seen = await readResponse(response);
    if (seen.status != null && seen.status !== 402) return null;
    given.url = given.url || seen.url;
    given.method = given.method || seen.method || "GET";
    if (!(given.paymentRequiredHeader || given.paymentRequired || given.offer != null)) {
      given.paymentRequiredHeader = seen.header;
      given.paymentRequired = seen.body;
    }
  }
  let result;
  if (!(given.paymentRequiredHeader || given.paymentRequired || given.offer != null)) {
    result = answer("not_checked", !given.strict, false,
      "Not checked: no payment requirement was found in the response.");
  } else {
    result = await check(given.url, given);
  }
  if (!result.pay) throw new DoNotPay(result);
  return result;
}

const PAYMENT_HEADERS = ["payment-signature", "x-payment"]; // x402 version 2, version 1
const REMEMBERED = 200;

function paymentHeaderOf(input, init) {
  const sources = [init && init.headers, input && typeof input === "object" && !(input instanceof URL) && input.headers];
  for (const headers of sources) {
    if (!headers) continue;
    for (const name of PAYMENT_HEADERS) {
      let value = null;
      if (typeof headers.get === "function") value = headers.get(name);
      else if (Array.isArray(headers)) value = (headers.find(([key]) => String(key).toLowerCase() === name) || [])[1];
      else {
        const key = Object.keys(headers).find((item) => item.toLowerCase() === name);
        value = key ? headers[key] : null;
      }
      if (value) return String(value);
    }
  }
  return null;
}

/**
 * Wrap fetch so that every 402 response is checked before your code sees it, and every payment sent
 * through it is matched to what was checked.
 * The returned function behaves like fetch, and throws DoNotPay when a 402 should not be paid, or when
 * a payment does not pay the requirement checked for the same method and URL (or none was checked).
 * The answer is also left on the 402 response as response.x402verify.
 * Hand it to the code that pays 402 responses, in place of fetch.
 *
 * options: those of checkBeforePaying, plus confirmPayments (default true)
 */
export function withVerify(fetchImpl = globalThis.fetch, options = {}) {
  if (typeof fetchImpl !== "function") throw new TypeError("withVerify needs a fetch function");
  const confirm = options.confirmPayments !== false;
  const checked = new Map(); // "METHOD url" -> the answer for the last 402 seen there
  return async function checkedFetch(input, init) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = String(
      (init && init.method) || (typeof input === "object" && !(input instanceof URL) && input.method) || "GET",
    ).toUpperCase();
    const key = method + " " + url;
    if (confirm) {
      const payment = paymentHeaderOf(input, init);
      if (payment) {
        const prior = checked.get(key);
        if (!prior) {
          throw new DoNotPay(answer("not_matching", false, false,
            "This payment is for a 402 that was not checked through this fetch, so it is not sent."));
        }
        confirmPayment(prior, payment);
      }
    }
    const response = await fetchImpl(input, init);
    if (response.status !== 402) return response;
    // The question to the service goes through the fetch you passed in options, or the plain global one,
    // never through this wrapper.
    const result = await checkBeforePaying(response, { fetch: globalThis.fetch, ...options, url, method });
    checked.delete(key);
    checked.set(key, result);
    if (checked.size > REMEMBERED) checked.delete(checked.keys().next().value);
    try {
      Object.defineProperty(response, "x402verify", { value: result, enumerable: false });
    } catch {
      // a frozen response: the answer is still used for the payment check above
    }
    return response;
  };
}
