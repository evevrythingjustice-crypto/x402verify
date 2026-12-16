// Tests for x402verify. They use a small local stand-in for the service; nothing leaves this machine.
//
//   node --test

import assert from "node:assert/strict";
import http from "node:http";
import { after, before, beforeEach, test } from "node:test";

import { DEFAULT_SERVICE, DoNotPay, VERSION, check, checkBeforePaying, confirmPayment, withVerify } from "./x402verify.js";

const HEADER = "eyJ4NDAyVmVyc2lvbiI6Mn0=";
const REQUIREMENT = { x402Version: 1, accepts: [{ payTo: "0xabc", maxAmountRequired: "1000" }] };

let server;
let service;
let reply = { status: 200, body: { verdict: "match" } };
let seen = [];
let sellerHits = 0;

before(async () => {
  server = http.createServer((request, response) => {
    let data = "";
    request.on("data", (chunk) => (data += chunk));
    request.on("end", () => {
      if (request.url.startsWith("/seller")) {
        sellerHits += 1;
        if (request.url.includes("free")) {
          response.writeHead(200, { "content-type": "text/plain" });
          response.end("ok");
        } else if (request.url.includes("body")) {
          response.writeHead(402, { "content-type": "application/json" });
          response.end(JSON.stringify(REQUIREMENT));
        } else {
          response.writeHead(402, { "PAYMENT-REQUIRED": HEADER });
          response.end();
        }
        return;
      }
      if (request.url.startsWith("/slow")) return; // never answers
      seen.push({ path: request.url, headers: request.headers, body: JSON.parse(data) });
      const body = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
      response.writeHead(reply.status, { "content-type": "application/json" });
      response.end(body);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  service = "http://127.0.0.1:" + server.address().port;
});

after(() => {
  server.closeAllConnections?.();
  server.close();
});

beforeEach(() => {
  seen = [];
  sellerHits = 0;
  reply = { status: 200, body: { verdict: "match" } };
});

function response402(options = {}) {
  const headers = options.headers ?? { "PAYMENT-REQUIRED": HEADER };
  return new Response(options.body ? JSON.stringify(options.body) : null, { status: options.status ?? 402, headers });
}

const URL_A = "https://api.example.com/search";

test("match pays", async () => {
  reply.body = { verdict: "match", check_id: 7, differences: [] };
  const answer = await checkBeforePaying(response402(), { url: URL_A, method: "post", service });
  assert.deepEqual([answer.verdict, answer.pay, answer.verified, answer.checkId], ["match", true, true, 7]);
  assert.deepEqual(seen[0].body, { url: URL_A, method: "POST", payment_required_header: HEADER });
  assert.equal(seen[0].path, "/v1/x402/check");
});

test("differs stops", async () => {
  reply.body = { verdict: "differs", differences: ["pay_to"], recheck: { status: "confirmed" } };
  await assert.rejects(checkBeforePaying(response402(), { url: URL_A, service }), (stop) => {
    assert.ok(stop instanceof DoNotPay);
    assert.equal(stop.name, "DoNotPay");
    assert.deepEqual([stop.answer.pay, stop.answer.verified, stop.answer.differences], [false, false, ["pay_to"]]);
    assert.match(stop.message, /payment address.*Only this client/);
    return true;
  });
});

test("payment address missing from the seller's DNS record stops", async () => {
  reply.body = { verdict: "differs", differences: ["dns_payto"], dns: { status: "mismatch" } };
  await assert.rejects(checkBeforePaying(response402(), { url: URL_A, service }), (stop) => {
    assert.ok(stop instanceof DoNotPay);
    assert.match(stop.message, /DNS payout record/);
    return true;
  });
});

test("differs without a second look still stops", async () => {
  for (const status of ["inconclusive", "skipped"]) {
    reply.body = { verdict: "differs", differences: null, recheck: { status } };
    await assert.rejects(checkBeforePaying(response402(), { url: URL_A, service }), /could not take a second look/);
  }
});

test("changed address stops, changed price pays unless told otherwise", async () => {
  reply.body = { verdict: "changed", differences: ["pay_to"], recheck: { status: "matches_live", caution: true } };
  await assert.rejects(checkBeforePaying(response402(), { url: URL_A, service }), (stop) => stop.answer.caution === true);
  reply.body = { verdict: "changed", differences: ["price"], recheck: { status: "matches_live", caution: false } };
  const answer = await checkBeforePaying(response402(), { url: URL_A, service });
  assert.deepEqual([answer.pay, answer.verified, answer.caution], [true, true, false]);
  assert.match(answer.reason, /price/);
  await assert.rejects(checkBeforePaying(response402(), { url: URL_A, service, allowChangedPrice: false }), DoNotPay);
});

test("no record pays unverified unless strict", async () => {
  for (const verdict of ["unverifiable", "no_reference", "unknown_target", "something_new"]) {
    reply.body = { verdict };
    const answer = await checkBeforePaying(response402(), { url: URL_A, service });
    assert.deepEqual([answer.pay, answer.verified], [true, false], verdict);
    await assert.rejects(checkBeforePaying(response402(), { url: URL_A, service, strict: true }), DoNotPay);
  }
});

test("a service that is no help does not stop a payment unless strict", async () => {
  const cases = [
    [500, { detail: "x" }, /HTTP 500/],
    [503, "down", /HTTP 503/],
    [429, { detail: "slow" }, /limiting requests/],
    [400, { detail: "no readable payment option in the request" }, /no readable payment option/],
    [200, "<html>", /does not understand/],
    [200, { hello: 1 }, /does not understand/],
    [200, [1, 2], /does not understand/],
  ];
  for (const [status, body, words] of cases) {
    reply = { status, body };
    const answer = await checkBeforePaying(response402(), { url: URL_A, service });
    assert.deepEqual([answer.verdict, answer.pay, answer.verified], ["not_checked", true, false]);
    assert.match(answer.reason, words);
    await assert.rejects(checkBeforePaying(response402(), { url: URL_A, service, strict: true }), DoNotPay);
  }
});

test("unreachable and slow services", async () => {
  let answer = await checkBeforePaying(response402(), { url: URL_A, service: "http://127.0.0.1:9", timeoutMs: 2000 });
  assert.match(answer.reason, /could not be reached/);
  const slowFetch = (address, init) => fetch(address.replace("/v1/x402/check", "/slow"), init);
  const started = Date.now();
  answer = await checkBeforePaying(response402(), { url: URL_A, service, timeoutMs: 300, fetch: slowFetch });
  assert.match(answer.reason, /could not be reached/);
  assert.ok(Date.now() - started < 2500);
  await assert.rejects(
    checkBeforePaying(response402(), { url: URL_A, service: "http://127.0.0.1:9", timeoutMs: 2000, strict: true }),
    DoNotPay,
  );
});

test("the 402 body is used when there is no header, and can still be read afterwards", async () => {
  const response = response402({ headers: { "content-type": "application/json" }, body: REQUIREMENT });
  await checkBeforePaying(response, { url: URL_A, service });
  assert.deepEqual(seen[0].body, { url: URL_A, method: "GET", payment_required: REQUIREMENT });
  assert.deepEqual(await response.json(), REQUIREMENT);
});

test("axios-style responses", async () => {
  const header = { status: 402, headers: { "payment-required": HEADER }, config: { url: "/search", baseURL: "https://api.example.com", method: "post" } };
  await checkBeforePaying(header, { service });
  assert.deepEqual(seen[0].body, { url: URL_A, method: "POST", payment_required_header: HEADER });
  const body = { status: 402, headers: {}, data: REQUIREMENT, config: { url: URL_A, method: "get" } };
  await checkBeforePaying(body, { service });
  assert.deepEqual(seen[1].body, { url: URL_A, method: "GET", payment_required: REQUIREMENT });
});

test("your own values win, and an offer can be sent on its own", async () => {
  const offer = { pay_to: "0xabc", amount: "1000", asset: "0xdef", network: "eip155:8453" };
  await checkBeforePaying(null, { url: "https://api.example.com/a", method: "post", offer, service });
  assert.deepEqual(seen[0].body, { url: "https://api.example.com/a", method: "POST", offer });
  reply.body = { verdict: "differs", differences: ["price"] };
  const answer = await check(URL_A, { paymentRequiredHeader: HEADER, service });
  assert.equal(answer.pay, false); // check never throws DoNotPay
});

test("not a 402, and a 402 without a requirement", async () => {
  assert.equal(await checkBeforePaying(response402({ status: 200 }), { url: URL_A, service }), null);
  const answer = await checkBeforePaying(response402({ headers: {}, body: { error: "pay" } }), { url: URL_A, service });
  assert.deepEqual([answer.verdict, answer.pay, answer.verified], ["not_checked", true, false]);
  await assert.rejects(checkBeforePaying(response402({ headers: {} }), { url: URL_A, service, strict: true }), DoNotPay);
  assert.equal(seen.length, 0);
});

test("bad arguments", async () => {
  await assert.rejects(check(URL_A, { service }), TypeError);
  await assert.rejects(check("", { paymentRequiredHeader: HEADER, service }), TypeError);
  for (const bad of ["http://example.com", "ftp://example.com", "verify.micropay.kr"]) {
    await assert.rejects(check(URL_A, { paymentRequiredHeader: HEADER, service: bad }), TypeError);
  }
  assert.throws(() => withVerify(null), TypeError);
  assert.equal(seen.length, 0);
  assert.equal(DEFAULT_SERVICE, "https://verify.micropay.kr");
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
});

test("withVerify checks 402 answers and leaves everything else alone", async () => {
  const checkedFetch = withVerify(fetch, { service });
  let response = await checkedFetch(service + "/seller/free");
  assert.deepEqual([response.status, await response.text(), seen.length], [200, "ok", 0]);

  response = await checkedFetch(service + "/seller/header", { method: "POST", body: "{}" });
  assert.equal(response.status, 402);
  assert.deepEqual(seen[0].body, { url: service + "/seller/header", method: "POST", payment_required_header: HEADER });

  response = await checkedFetch(new URL(service + "/seller/body"));
  assert.deepEqual(seen[1].body, { url: service + "/seller/body", method: "GET", payment_required: REQUIREMENT });
  assert.deepEqual(await response.json(), REQUIREMENT);

  response = await checkedFetch(new Request(service + "/seller/header", { method: "POST" }));
  assert.equal(seen[2].body.method, "POST");

  reply.body = { verdict: "differs", differences: ["pay_to"] };
  await assert.rejects(checkedFetch(service + "/seller/header"), DoNotPay);
  assert.equal(sellerHits, 5); // the seller is called once per request; the check never calls it again
});

// ---------------------------------------------------------------- what is paid must be what was checked

const PAY_TO = "0x4afb9dA520f940f468705247cc4B88b3B87bC52b";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const REQ = { scheme: "exact", network: "eip155:8453", amount: "50000", asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 60 };
const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64");
const v2Payment = (req = REQ, to, value) => ({
  x402Version: 2,
  accepted: { ...req },
  payload: { signature: "0x" + "ab".repeat(65), authorization: { from: "0x" + "11".repeat(20), to: to || req.payTo, value: value || req.amount, nonce: "0x" + "22".repeat(32) } },
});
const seller402 = (accepts) => new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": b64({ x402Version: 2, accepts }) } });

test("confirmPayment lets the checked payment through and stops anything else", async () => {
  reply.body = { verdict: "match", differences: [] };
  const result = await checkBeforePaying(seller402([REQ]), { service, url: "https://shop.example/x" });
  assert.equal(result.offers[0].pay_to, PAY_TO.toLowerCase());
  assert.equal(confirmPayment(result, v2Payment()).amount, "50000");
  assert.equal(confirmPayment(result, b64(v2Payment())).pay_to, PAY_TO.toLowerCase());
  assert.ok(confirmPayment(result, REQ));
  for (const change of [{ payTo: "0x" + "9".repeat(40) }, { amount: "50001" }, { asset: "0x" + "c".repeat(40) }, { network: "eip155:84532" }]) {
    assert.throws(() => confirmPayment(result, v2Payment({ ...REQ, ...change })), (e) => e instanceof DoNotPay && e.answer.verdict === "not_matching");
  }
  assert.throws(() => confirmPayment(result, v2Payment(REQ, "0x" + "9".repeat(40))), DoNotPay); // signed elsewhere
  assert.throws(() => confirmPayment(result, v2Payment(REQ, undefined, "50001")), DoNotPay);
  for (const unreadable of [null, "!!", { x402Version: 2 }, 5]) assert.throws(() => confirmPayment(result, unreadable), DoNotPay);
  assert.throws(() => confirmPayment({ verdict: "match" }, v2Payment()), TypeError);
});

test("confirmPayment with version 1 payments, network names, and an unreachable service", async () => {
  const v1Req = { scheme: "exact", network: "base", maxAmountRequired: "50000", asset: USDC, payTo: PAY_TO };
  const result = await check("https://shop.example/x", { service: "http://127.0.0.1:9", paymentRequired: { x402Version: 1, accepts: [v1Req] } });
  assert.equal(result.verdict, "not_checked");
  const v1 = { x402Version: 1, scheme: "exact", network: "base", payload: { authorization: { to: PAY_TO, value: "50000" } } };
  assert.ok(confirmPayment(result, v1));
  assert.ok(confirmPayment(result, v2Payment())); // eip155:8453 is base
  assert.throws(() => confirmPayment(result, { ...v1, network: "base-sepolia" }), DoNotPay);
});

test("withVerify only sends a payment that pays what it checked for that URL", async () => {
  reply.body = { verdict: "match", differences: [] };
  const sent = [];
  let current = [REQ];
  const seller = async (input, init = {}) => {
    const headers = new Headers(init.headers || {});
    if (headers.get("payment-signature") || headers.get("x-payment")) {
      sent.push(headers.get("payment-signature") || headers.get("x-payment"));
      return new Response("paid", { status: 200 });
    }
    return seller402(current);
  };
  const checkedFetch = withVerify(seller, { service });
  const url = "https://shop.example/search";

  const first = await checkedFetch(url, { method: "POST" });
  assert.equal(first.status, 402);
  assert.equal(first.x402verify.verdict, "match");
  const ok = await checkedFetch(url, { method: "POST", headers: { "PAYMENT-SIGNATURE": b64(v2Payment()) } });
  assert.equal(ok.status, 200);

  // the payer fetches a fresh 402 elsewhere with another address and tries to pay it through us
  const swapped = { ...REQ, payTo: "0x" + "9".repeat(40) };
  await assert.rejects(checkedFetch(url, { method: "POST", headers: [["X-PAYMENT", b64(v2Payment(swapped))]] }), DoNotPay);
  // a payment for a URL that was never checked
  await assert.rejects(checkedFetch("https://shop.example/other", { headers: new Headers({ "PAYMENT-SIGNATURE": b64(v2Payment()) }) }), DoNotPay);
  // GET and POST are different requests
  await assert.rejects(checkedFetch(url, { headers: { "payment-signature": b64(v2Payment()) } }), DoNotPay);
  assert.equal(sent.length, 1);

  // the seller really changes the requirement: a new 402 is checked, and then the new payment goes through
  current = [swapped];
  await checkedFetch(url, { method: "POST" });
  assert.equal((await checkedFetch(url, { method: "POST", headers: { "PAYMENT-SIGNATURE": b64(v2Payment(swapped)) } })).status, 200);

  // the check can be turned off
  const loose = withVerify(seller, { service, confirmPayments: false });
  assert.equal((await loose("https://shop.example/unchecked", { headers: { "PAYMENT-SIGNATURE": "x" } })).status, 200);
});

// ---------------------------------------------------------------- MPP (WWW-Authenticate: Payment ...)

import { checkMpp } from "./x402verify.js";

const RECIPIENT = "0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00";
const TOKEN = "0x20c000000000000000000000B9537d11c60E8b50";
const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
const tempoRequest = (change = {}, details = {}) => ({
  amount: "1000", currency: TOKEN, recipient: RECIPIENT, ...change, methodDetails: { chainId: 4217, feePayer: true, ...details },
});
const challenge = (request = tempoRequest(), method = "tempo", intent = "charge", id = "ch1") =>
  `Payment id="${id}", realm="api.example.com", method="${method}", intent="${intent}", expires="2026-12-16T01:00:00Z", request="${b64url(request)}"`;
const credential = (request = tempoRequest(), method = "tempo", intent = "charge", id = "ch1") => ({
  challenge: { id, realm: "api.example.com", method, intent, request: b64url(request) },
  source: "did:pkh:eip155:4217:0xabc",
  payload: { type: "transaction", signature: "0x02" },
});
const mpp402 = (...challenges) => {
  const headers = new Headers();
  for (const item of challenges.length ? challenges : [challenge()]) headers.append("WWW-Authenticate", item);
  return new Response(null, { status: 402, headers });
};
const MPP_OK = { verdict: "match", protocol: "mpp", scope: "endpoint", price: "same", check_id: 3 };

test("a 402 with Payment challenges is checked as MPP", async () => {
  reply.body = MPP_OK;
  const answer = await checkBeforePaying(mpp402(), { url: URL_A, method: "post", service });
  assert.equal(seen[0].path, "/v1/mpp/check");
  assert.deepEqual(seen[0].body, { url: URL_A, method: "POST", www_authenticate: [challenge()] });
  assert.deepEqual([answer.pay, answer.verified, answer.protocol, answer.price, answer.scope, answer.checkId], [true, true, "mpp", "same", "endpoint", 3]);
  assert.deepEqual(answer.offers, [{
    pay_to: RECIPIENT.toLowerCase(), amount: "1000", asset: TOKEN.toLowerCase(), network: "eip155:4217",
    scheme: "tempo/charge", escrow: null, splits: [], roles: [],
  }]);
  assert.match(answer.reason, /same payment address/);
});

test("several challenges, other schemes, and an axios-style response", async () => {
  reply.body = MPP_OK;
  const stripe = challenge({ amount: "500", currency: "USD", methodDetails: { networkId: "profile_1Mq" } }, "stripe", "charge", "s1");
  let answer = await checkBeforePaying(mpp402('Bearer realm="x"', challenge(), stripe), { url: URL_A, service });
  assert.deepEqual(answer.offers.map((item) => [item.scheme, item.pay_to, item.asset]),
    [["tempo/charge", RECIPIENT.toLowerCase(), TOKEN.toLowerCase()], ["stripe/charge", "profile_1Mq", "usd"]]);
  assert.equal(seen[0].body.www_authenticate.length, 1); // fetch joins header lines into one value
  const axiosLike = { status: 402, headers: { "www-authenticate": [challenge(), stripe] }, config: { url: "/x", baseURL: "https://api.example.com", method: "post" } };
  answer = await checkBeforePaying(axiosLike, { service });
  assert.deepEqual(seen[1].body, { url: "https://api.example.com/x", method: "POST", www_authenticate: [challenge(), stripe] });
  assert.equal(answer.offers.length, 2);

  const calls = seen.length;
  const other = new Response(null, { status: 402, headers: { "WWW-Authenticate": 'Bearer realm="api", L402 macaroon="abc", invoice="lnbc1"' } });
  assert.equal((await checkBeforePaying(other, { url: URL_A, service })).verdict, "not_checked");
  assert.equal(seen.length, calls); // not sent: there was no Payment challenge at all
  // the service is still asked about a response whose only challenge cannot be read, and its answer decides
  const twice = challenge() + `, request="${b64url(tempoRequest({ recipient: "0x" + "9".repeat(40) }))}"`;
  reply.body = { verdict: "differs", differences: ["unreadable"], submitted: { offers: [], unread: ["tempo/charge"] } };
  await assert.rejects(checkBeforePaying(mpp402(twice), { url: URL_A, service }), (e) => e instanceof DoNotPay && e.answer.offers.length === 0);
  assert.deepEqual(seen.at(-1).body.www_authenticate, [twice]);
  reply.body = { verdict: "unknown_target", submitted: { offers: [], unread: ["tempo/charge"] } };
  const unread = await checkBeforePaying(mpp402(twice), { url: URL_A, service });
  assert.deepEqual([unread.pay, unread.verified, unread.offers.length], [true, false, 0]);
  assert.throws(() => confirmPayment(unread, credential(tempoRequest({ recipient: "0x" + "9".repeat(40) }))), DoNotPay); // nothing readable was checked
  await assert.rejects(checkBeforePaying(mpp402(twice), { url: URL_A, service, strict: true }), DoNotPay);
});

test("MPP verdicts", async () => {
  reply.body = { ...MPP_OK, price: "differs" };
  let answer = await checkBeforePaying(mpp402(), { url: URL_A, service });
  assert.deepEqual([answer.pay, answer.verified, answer.price], [true, true, "differs"]);
  assert.match(answer.reason, /price differs/);
  await assert.rejects(checkBeforePaying(mpp402(), { url: URL_A, service, allowPriceDifference: false }),
    (e) => e instanceof DoNotPay && e.answer.verdict === "match");

  reply.body = { verdict: "match", scope: "service", price: "not_compared", service: { status: "known_address" } };
  answer = await checkBeforePaying(mpp402(), { url: URL_A, service });
  assert.deepEqual([answer.pay, answer.verified, answer.scope], [true, true, "service"]);
  assert.match(answer.reason, /other endpoints of the same service/);

  reply.body = { verdict: "unknown_target", scope: "service", service: { status: "new_address" } };
  answer = await checkBeforePaying(mpp402(), { url: URL_A, service });
  assert.deepEqual([answer.pay, answer.verified], [true, false]);
  assert.match(answer.reason, /has not been seen/);
  await assert.rejects(checkBeforePaying(mpp402(), { url: URL_A, service, strict: true }), DoNotPay);

  reply.body = { verdict: "differs", differences: ["pay_to"], recheck: { status: "confirmed" } };
  await assert.rejects(checkBeforePaying(mpp402(), { url: URL_A, service }),
    (e) => e instanceof DoNotPay && e.answer.protocol === "mpp" && /payment address/.test(e.message));
  reply.body = { verdict: "differs", differences: ["pay_to", "dns_payto"] };
  await assert.rejects(checkBeforePaying(mpp402(), { url: URL_A, service }), /DNS payout record/);
  reply.body = { verdict: "changed", differences: ["pay_to"], recheck: { status: "matches_live", caution: true } };
  await assert.rejects(checkBeforePaying(mpp402(), { url: URL_A, service }), DoNotPay);

  reply.body = { verdict: "unverifiable", note: "This payment method does not name a fixed payee." };
  answer = await checkBeforePaying(mpp402(), { url: URL_A, service });
  assert.deepEqual([answer.pay, answer.verified, answer.reason], [true, false, "This payment method does not name a fixed payee."]);
});

test("a response with both protocols, and checkMpp by hand", async () => {
  const both = () => new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": HEADER, "WWW-Authenticate": challenge() } });
  assert.equal((await checkBeforePaying(both(), { url: URL_A, service })).protocol, "x402");
  assert.equal(seen.at(-1).path, "/v1/x402/check");
  reply.body = MPP_OK;
  assert.equal((await checkBeforePaying(both(), { url: URL_A, service, protocol: "mpp" })).protocol, "mpp");
  assert.equal(seen.at(-1).path, "/v1/mpp/check");
  await assert.rejects(checkBeforePaying(both(), { url: URL_A, service, protocol: "l402" }), TypeError);
  const forced = await checkBeforePaying(mpp402(), { url: URL_A, service, protocol: "x402" });
  assert.deepEqual([forced.verdict, forced.protocol], ["not_checked", "x402"]);

  let answer = await checkMpp("https://api.example.com/x", { wwwAuthenticate: challenge(), service });
  assert.deepEqual(seen.at(-1).body, { url: "https://api.example.com/x", method: "GET", www_authenticate: challenge() });
  const offer = { method: "tempo", pay_to: RECIPIENT, asset: TOKEN, network: "eip155:4217", amount: 1000 };
  answer = await checkMpp("https://api.example.com/x", { method: "post", offer, service });
  assert.deepEqual(seen.at(-1).body, { url: "https://api.example.com/x", method: "POST", offer });
  assert.equal(answer.offers[0].pay_to, RECIPIENT.toLowerCase());
  assert.ok(confirmPayment(answer, credential()));
  await assert.rejects(checkMpp("https://api.example.com/x", { service }), TypeError);
  await assert.rejects(checkMpp("", { wwwAuthenticate: challenge(), service }), TypeError);

  answer = await checkMpp("https://api.example.com/x", { wwwAuthenticate: challenge(), service: "http://127.0.0.1:9" });
  assert.deepEqual([answer.verdict, answer.protocol, answer.pay, answer.verified], ["not_checked", "mpp", true, false]);
  assert.ok(confirmPayment(answer, credential())); // still bound to what the agent saw
  reply = { status: 400, body: { detail: "no readable Payment challenge in the request" } };
  answer = await checkMpp("https://api.example.com/x", { wwwAuthenticate: challenge(), service, strict: true });
  assert.equal(answer.pay, false);
  assert.match(answer.reason, /could not read/);
});

test("confirmPayment matches an MPP credential by the challenge it echoes", async () => {
  reply.body = MPP_OK;
  const session = { ...tempoRequest({ amount: "25" }), methodDetails: { chainId: 4217, escrowContract: "0x" + "E".repeat(40) } };
  const split = tempoRequest({}, { splits: [{ amount: "50", recipient: "0x" + "A".repeat(40), memo: "fee" }] });
  const result = await checkBeforePaying(mpp402(challenge(), challenge(session, "tempo", "session", "s"), challenge(split, "tempo", "charge", "p")),
    { url: URL_A, service });
  assert.equal(result.offers.length, 3);
  assert.equal(confirmPayment(result, credential()).pay_to, RECIPIENT.toLowerCase());
  const asText = b64url(credential());
  assert.ok(confirmPayment(result, asText));
  assert.ok(confirmPayment(result, "Payment " + asText));
  assert.ok(confirmPayment(result, credential({ ...tempoRequest(), externalId: "order-2", description: "again" }, "tempo", "charge", "ch2")));
  assert.equal(confirmPayment(result, credential(session, "tempo", "session")).escrow, "0x" + "e".repeat(40));
  assert.deepEqual(confirmPayment(result, credential(split)).splits, [["0x" + "a".repeat(40), "50"]]);
  for (const other of [tempoRequest({ recipient: "0x" + "9".repeat(40) }), tempoRequest({ amount: "1001" }), tempoRequest({}, { chainId: 1 }),
    tempoRequest({ currency: "0x" + "5".repeat(40) }), tempoRequest({}, { splits: [{ amount: "1", recipient: "0x" + "9".repeat(40) }] })]) {
    assert.throws(() => confirmPayment(result, credential(other)),
      (e) => e instanceof DoNotPay && e.answer.verdict === "not_matching" && e.answer.protocol === "mpp");
  }
  assert.throws(() => confirmPayment(result, credential({ ...session, methodDetails: { chainId: 4217, escrowContract: "0x" + "6".repeat(40) } }, "tempo", "session")), DoNotPay);
  assert.throws(() => confirmPayment(result, credential(tempoRequest(), "evm")), DoNotPay);
  for (const unreadable of [null, "Payment !!!", { challenge: { method: "tempo" } }, 7, { payload: {} }]) {
    assert.throws(() => confirmPayment(result, unreadable), DoNotPay);
  }
  // an x402 answer does not confirm an MPP credential
  reply.body = { verdict: "match" };
  const x402Result = await checkBeforePaying(seller402([REQ]), { service, url: "https://shop.example/x" });
  assert.throws(() => confirmPayment(x402Result, credential()), DoNotPay);
});

test("withVerify checks MPP challenges and only sends a credential that pays what passed a check", async () => {
  reply.body = MPP_OK;
  const sent = [];
  let current = tempoRequest();
  const seller = async (input, init = {}) => {
    const headers = new Headers(init.headers || {});
    const paid = headers.get("payment-authorization") || headers.get("authorization");
    if (paid && /^payment\s/i.test(paid)) {
      sent.push(String(input));
      return new Response("paid", { status: 200 });
    }
    return mpp402(challenge(current));
  };
  const checkedFetch = withVerify(seller, { service });
  const url = "https://api.example.com/v1/search";
  const paying = (request, name = "Authorization", method = "POST") => ({ method, headers: { [name]: "Payment " + b64url(credential(request)) } });
  const other = tempoRequest({ recipient: "0x" + "9".repeat(40) });

  const first = await checkedFetch(url, { method: "POST", headers: { Authorization: "Bearer my-api-key" } }); // not a payment
  assert.deepEqual([first.status, first.x402verify.verdict, first.x402verify.protocol], [402, "match", "mpp"]);
  assert.equal(seen[0].path, "/v1/mpp/check");
  assert.equal((await checkedFetch(url, paying(tempoRequest()))).status, 200);
  assert.equal((await checkedFetch(url, paying(tempoRequest(), "Payment-Authorization"))).status, 200);
  // a session client also pays where no 402 came first: another URL or method of the same origin is covered by the check above
  assert.equal((await checkedFetch("https://api.example.com/v1/session/close", paying(tempoRequest()))).status, 200);
  assert.equal((await checkedFetch(url, paying(tempoRequest(), "Authorization", "GET"))).status, 200);
  assert.deepEqual([seen.length, sent.length], [1, 4]); // one question to the service so far

  // a credential for a recipient that was never checked: the service is asked about the credential itself
  reply.body = { verdict: "differs", differences: ["pay_to"], protocol: "mpp" };
  await assert.rejects(checkedFetch(url, paying(other)), (e) => e instanceof DoNotPay && e.answer.verdict === "differs");
  assert.deepEqual(seen.at(-1).body, {
    url, method: "POST",
    offer: { method: "tempo", intent: "charge", pay_to: "0x" + "9".repeat(40), asset: TOKEN.toLowerCase(), network: "eip155:4217", amount: "1000" },
  });
  assert.equal(sent.length, 4);

  // another origin, nothing seen there (a session restored after a restart): asked once, then remembered
  const elsewhere = "https://other.example.net/v1/chat";
  const session = { ...tempoRequest({ amount: "25" }), methodDetails: { chainId: 4217, escrowContract: "0x" + "E".repeat(40), operator: "0x" + "C".repeat(40),
    splits: [{ amount: "5", recipient: "0x" + "A".repeat(40) }] } };
  const voucher = { method: "POST", headers: { Authorization: "Payment " + b64url(credential(session, "tempo", "session")) } };
  reply.body = MPP_OK;
  let asked = seen.length;
  assert.equal((await checkedFetch(elsewhere, voucher)).status, 200);
  assert.deepEqual(seen.at(-1).body.offer, {
    method: "tempo", intent: "session", pay_to: RECIPIENT.toLowerCase(), asset: TOKEN.toLowerCase(), network: "eip155:4217", amount: "25",
    escrow: "0x" + "e".repeat(40), splits: [{ pay_to: "0x" + "a".repeat(40), amount: "5" }], roles: [{ role: "operator", address: "0x" + "c".repeat(40) }],
  });
  assert.equal((await checkedFetch(elsewhere, voucher)).status, 200);
  assert.equal(seen.length, asked + 1);

  // no record to compare with: sent unless strict; an unreachable service is the same
  reply.body = { verdict: "unknown_target" };
  assert.equal((await checkedFetch("https://third.example.org/x", paying(other))).status, 200);
  const strictFetch = withVerify(seller, { service, strict: true });
  await assert.rejects(strictFetch("https://third.example.org/x", paying(other)), DoNotPay);
  assert.equal((await withVerify(seller, { service: "http://127.0.0.1:9" })("https://fourth.example.org/x", paying(other))).status, 200);
  await assert.rejects(withVerify(seller, { service: "http://127.0.0.1:9", strict: true })("https://fourth.example.org/x", paying(other)), DoNotPay);
  // strict keeps to what the service vouched for
  reply.body = { ...MPP_OK, submitted: { offers: [], not_compared: [] } };
  await assert.rejects(strictFetch("https://fifth.example.org/x", paying(other)), (e) => e instanceof DoNotPay && e.answer.verdict === "not_matching");

  // a credential that cannot be read is not sent, and nobody is asked
  asked = seen.length;
  await assert.rejects(checkedFetch(url, { method: "POST", headers: { Authorization: "Payment !!!" } }), DoNotPay);
  assert.equal(seen.length, asked);

  // the seller really changes the recipient: a new 402 is checked, and then the new credential goes through
  reply.body = MPP_OK;
  current = other;
  await checkedFetch(url, { method: "POST" });
  asked = seen.length;
  assert.equal((await checkedFetch(url, paying(other))).status, 200);
  assert.equal(seen.length, asked);

  // the check can be turned off
  const loose = withVerify(seller, { service, confirmPayments: false });
  assert.equal((await loose("https://unchecked.example.org/x", { headers: { Authorization: "Payment !!!" } })).status, 200);
});

test("addresses that get a say over the money are part of the option", async () => {
  reply.body = MPP_OK;
  const permit2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
  const evm = { amount: "5", currency: TOKEN, recipient: RECIPIENT, methodDetails: { chainId: 8453, permit2Address: permit2 } };
  const session = { ...tempoRequest({ amount: "25" }), methodDetails: { chainId: 4217, escrowContract: "0x" + "E".repeat(40), operator: "0x" + "C".repeat(40) } };
  const result = await checkBeforePaying(mpp402(challenge(evm, "evm", "charge", "e"), challenge(session, "tempo", "session", "s")), { url: URL_A, service });
  assert.deepEqual(result.offers[0].roles, [["permit2", permit2.toLowerCase()]]);
  assert.deepEqual(result.offers[1].roles, [["operator", "0x" + "c".repeat(40)]]);
  assert.ok(confirmPayment(result, credential(evm, "evm")));
  assert.throws(() => confirmPayment(result, credential({ ...evm, methodDetails: { chainId: 8453, permit2Address: "0x" + "9".repeat(40) } }, "evm")), DoNotPay);
  assert.throws(() => confirmPayment(result, credential({ ...evm, methodDetails: { chainId: 8453 } }, "evm")), DoNotPay);
  const swapped = { ...session, methodDetails: { ...session.methodDetails, operator: "0x" + "9".repeat(40) } };
  assert.throws(() => confirmPayment(result, credential(swapped, "tempo", "session")), DoNotPay);

  const unset = { ...session, methodDetails: { ...session.methodDetails, operator: "0x" + "0".repeat(40) } };
  const shares = {
    amount: "1", currency: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", recipient: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
    methodDetails: { network: "mainnet", channelProgram: "Chan1111111111111111111111111111111111111111",
      distributionSplits: [{ recipient: "Fee11111111111111111111111111111111111111111", shareBps: 2500 }] },
  };
  const read = (await checkMpp(URL_A, { wwwAuthenticate: [challenge(unset, "tempo", "session", "u"), challenge(shares, "solana", "session", "d")], service: "http://127.0.0.1:9" })).offers;
  assert.deepEqual(read[0].roles, []); // the zero address means none
  assert.deepEqual([read[1].network, read[1].escrow, read[1].splits],
    ["solana:mainnet", "Chan1111111111111111111111111111111111111111", [["Fee11111111111111111111111111111111111111111", ""]]]);
});

test("reads what the service reads and nothing else", async () => {
  const read = async (wwwAuthenticate) => (await checkMpp(URL_A, { wwwAuthenticate, service: "http://127.0.0.1:9" })).offers;
  const raw = (text) => Buffer.from(text).toString("base64url");
  const stripe = { amount: "500", currency: "USD", methodDetails: { networkId: "profile_1Mq", livemode: false } };
  assert.equal((await read(challenge(stripe, "stripe")))[0].network, "stripe:test");
  const usdc = { amount: "7", currency: TOKEN, recipient: RECIPIENT, methodDetails: { type: "evm", evm: { chainId: 8453 } } };
  assert.equal((await read(challenge(usdc, "usdc")))[0].network, "eip155:8453");
  const lightning = { amount: "100", currency: "sat", recipient: "x", methodDetails: { invoice: "lnbc1", network: "mainnet" } };
  assert.deepEqual((await read(challenge(lightning, "lightning"))).map((o) => [o.pay_to, o.network]), [[null, "lightning:mainnet"]]);
  assert.equal((await read(challenge(tempoRequest({ amount: "001.50" }))))[0].amount, "1.5");
  assert.equal((await read(challenge(tempoRequest({ amount: 1000 }))))[0].amount, "1000");
  assert.equal((await read(challenge({ amount: "1", currency: TOKEN, recipient: RECIPIENT })))[0].network, "tempo"); // no chain named: none assumed
  const head = 'Payment id="a", realm="r", method="tempo", intent="charge", request="';
  const unreadable = {
    "method in capitals": challenge(tempoRequest(), "Tempo"),
    "no id": challenge().replace('id="ch1", ', ""),
    "no realm": challenge().replace('realm="api.example.com", ', ""),
    "details not an object": challenge({ ...tempoRequest(), methodDetails: [1] }),
    "amount with an exponent": challenge(tempoRequest({ amount: "1e3" })),
    "negative amount": challenge(tempoRequest({ amount: -5 })),
    "no currency": challenge({ amount: "1", recipient: RECIPIENT }),
    "empty splits": challenge(tempoRequest({}, { splits: [] })),
    "split without an amount": challenge(tempoRequest({}, { splits: [{ recipient: RECIPIENT }] })),
    "operator that is not text": challenge(tempoRequest({}, { operator: ["0x" + "9".repeat(40)] })),
    "escrow that is not text": challenge({ ...tempoRequest(), methodDetails: { escrowContract: 5 } }, "tempo", "session"),
    "a key named twice": head + raw(`{"amount":"1","currency":"${TOKEN}","recipient":"0x${"9".repeat(40)}","recipient":"${RECIPIENT}"}`) + '"',
    "a key named twice, escaped": head + raw(`{"amount":"1","currency":"${TOKEN}","recipient":"0x${"9".repeat(40)}","\\u0072ecipient":"${RECIPIENT}"}`) + '"',
    "not base64": head + 'e30$"',
    "NaN": head + raw('{"amount":"1","currency":"x","n":NaN}') + '"',
    "nested too deep": head + raw("[".repeat(9000)) + '"',
    "not UTF-8": head + Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]).toString("base64url") + '"',
  };
  for (const [name, header] of Object.entries(unreadable)) assert.deepEqual(await read(header), [], name);
  const nested = head + raw(`{"amount":"1","currency":"${TOKEN}","recipient":"${RECIPIENT}","methodDetails":{"a":{"k":1},"b":{"k":2},"list":[{"k":1},{"k":2}],"text":"\\"k\\": {"}}`) + '"';
  assert.equal((await read(nested)).length, 1); // the same key in different objects is fine
  assert.equal((await read([challenge(), challenge(tempoRequest(), "tempo", "charge", "again")])).length, 1); // the same option twice is one option
  const simple = (await checkMpp(URL_A, {
    offer: [{ method: "stripe", pay_to: "profile_1Mq", asset: "USD", network: "stripe:live" },
      { method: "Tempo", pay_to: RECIPIENT, asset: TOKEN, network: "eip155:4217" },
      { method: "tempo", pay_to: RECIPIENT, asset: TOKEN }, "x"],
    service: "http://127.0.0.1:9",
  })).offers;
  assert.deepEqual(simple.map((o) => [o.scheme, o.asset, o.amount]), [["stripe/charge", "usd", null]]);
});

test("strict confirms only what the service vouched for", async () => {
  const card = { amount: "4999", currency: "usd", methodDetails: { acceptedNetworks: ["visa"], merchantName: "Acme" } };
  const mine = { method: "tempo", intent: "charge", network: "eip155:4217", asset: TOKEN.toLowerCase(), pay_to: RECIPIENT.toLowerCase(),
    amount: "1000", escrow: null, splits: [], roles: [] };
  const theirs = { method: "card", intent: "charge", network: "card", asset: "usd", pay_to: null, amount: "4999", escrow: null, splits: [], roles: [] };
  const body = { verdict: "match", scope: "endpoint", price: "same",
    submitted: { offers: [theirs, mine], unreadable_challenges: false, not_compared: ["card/charge"] } };
  const response = () => mpp402(challenge(), challenge(card, "card", "charge", "c"));
  reply.body = body;
  const loose = await checkBeforePaying(response(), { url: URL_A, service });
  assert.deepEqual(loose.offers.map((o) => o.scheme), ["tempo/charge", "card/charge"]);
  assert.ok(confirmPayment(loose, credential(card, "card"))); // seen by the agent, not verified
  let strict = await checkBeforePaying(response(), { url: URL_A, service, strict: true });
  assert.deepEqual(strict.offers.map((o) => o.scheme), ["tempo/charge"]);
  assert.ok(confirmPayment(strict, credential()));
  assert.throws(() => confirmPayment(strict, credential(card, "card")), DoNotPay);
  // an option the service did not read at all is not confirmed either
  reply.body = { ...body, submitted: { offers: [mine], unreadable_challenges: true, not_compared: [] } };
  const extra = tempoRequest({ recipient: "0x" + "9".repeat(40) });
  strict = await checkBeforePaying(mpp402(challenge(), challenge(extra, "tempo", "charge", "x")), { url: URL_A, service, strict: true });
  assert.deepEqual(strict.offers.map((o) => o.pay_to), [RECIPIENT.toLowerCase()]);
  assert.throws(() => confirmPayment(strict, credential(extra)), DoNotPay);
  // a service answer without the list changes nothing
  reply.body = { verdict: "match", scope: "endpoint", price: "same" };
  assert.equal((await checkBeforePaying(response(), { url: URL_A, service, strict: true })).offers.length, 2);
});

test("a challenge the service cannot read stops the payment", async () => {
  reply.body = { verdict: "differs", differences: ["unreadable"], recheck: { status: "confirmed" }, submitted: { offers: [], unread: ["tempo/charge"] } };
  await assert.rejects(checkBeforePaying(mpp402(), { url: URL_A, service }), /a Payment challenge the service cannot read/);
  reply.body = { verdict: "changed", differences: ["unreadable"], recheck: { status: "matches_live", caution: true } };
  await assert.rejects(checkBeforePaying(mpp402(), { url: URL_A, service }), /began sending everyone a Payment challenge the service cannot read/);
  reply.body = { verdict: "unverifiable", note: "The Payment challenge you were given cannot be read by this service (tempo/charge), so there is nothing to compare." };
  const answer = await checkBeforePaying(mpp402(), { url: URL_A, service });
  assert.deepEqual([answer.pay, answer.verified], [true, false]);
  assert.match(answer.reason, /cannot be read by this service/);
});

