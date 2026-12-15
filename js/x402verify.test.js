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
    assert.match(stop.message, /signed DNS declaration/);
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
