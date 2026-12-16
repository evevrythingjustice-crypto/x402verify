export declare const VERSION: string;
export declare const DEFAULT_SERVICE: string;
export declare const DEFAULT_TIMEOUT_MS: number;

export type Verdict =
  | "match"
  | "differs"
  | "changed"
  | "unverifiable"
  | "no_reference"
  | "unknown_target"
  | "not_checked"
  | (string & {});

export interface Answer {
  /** What the service said, or "not_checked" when it gave no verdict. */
  verdict: Verdict;
  /** True when this module advises paying, with the options you passed. */
  pay: boolean;
  /** True only when the observers' record backs the requirement. */
  verified: boolean;
  /** One sentence you can log. */
  reason: string;
  /**
   * What differs or changed: "pay_to", "price", "combination", "outcome", "other", and for MPP "unreadable"
   * (a Payment challenge the service cannot read, which the observers are not given).
   */
  differences: string[];
  /** True when the payment address changed for everyone within the last hour. */
  caution: boolean;
  /** The service's number for this check, if it answered. */
  checkId: number | null;
  /** The service's whole answer (empty when it did not answer). */
  raw: Record<string, unknown>;
  /**
   * The payment options that were checked, read from what you passed. confirmPayment compares against these.
   * MPP with strict: true lists only the options the service vouched for.
   */
  offers: CheckedOffer[];
  /** Which kind of payment requirement was checked. */
  protocol: "x402" | "mpp";
  /**
   * MPP only: the price against the observers' record. For x402 the price is part of the verdict and this is null.
   */
  price: "same" | "differs" | "not_compared" | null;
  /**
   * MPP only: "endpoint" when this exact endpoint is on record, "service" when the answer rests on other
   * endpoints of the same service.
   */
  scope: "endpoint" | "service" | null;
}

export interface CheckedOffer {
  /** Payment address. For MPP with Stripe: the seller's profile id. Null when the challenge names no payee. */
  pay_to: string | null;
  amount: string | null;
  asset: string | null;
  network: string | null;
  /** x402: the scheme, such as "exact". MPP: method and intent, such as "tempo/charge". */
  scheme: string | null;
  /** MPP sessions: the escrow contract the deposit goes to. */
  escrow?: string | null;
  /** MPP: other recipients that receive part of the payment, as [address, amount] pairs ("" when split by share). */
  splits?: [string, string][];
  /**
   * MPP: addresses that are not the payee but get a say over the money, as [role, address] pairs.
   * "operator": may run the payment channel for the payee. "permit2": the contract the wallet approves.
   */
  roles?: [string, string][];
}

export interface MppOffer {
  /** Payment method, such as "tempo", "evm" or "stripe". */
  method: string;
  /** "charge" when left out. */
  intent?: string;
  pay_to: string;
  asset: string;
  /** Such as "eip155:4217". */
  network: string;
  amount?: string | number;
  /** Give these too when the challenge has them, or the option will not match the record. */
  escrow?: string;
  splits?: { pay_to: string; amount?: string | number }[];
  roles?: { role: string; address: string }[];
}

export interface Offer {
  pay_to: string;
  amount: string | number;
  asset?: string;
  network?: string;
}

export interface CheckOptions {
  method?: string;
  /** The PAYMENT-REQUIRED header value, as received. */
  paymentRequiredHeader?: string | null;
  /** Or the 402 JSON body. */
  paymentRequired?: Record<string, unknown> | null;
  /** Or just the option you are about to pay. */
  offer?: Offer | Offer[] | null;
  service?: string;
  timeoutMs?: number;
  /** false: also stop when the seller changed only the price or other terms. Default true. */
  allowChangedPrice?: boolean;
  /** true: also stop when the requirement could not be verified at all. Default false. */
  strict?: boolean;
  /** The fetch used to reach the service. Defaults to the global fetch. */
  fetch?: typeof fetch;
}

export interface CheckMppOptions {
  method?: string;
  /** The WWW-Authenticate header value as received: a string, or an array when there were several header lines. */
  wwwAuthenticate?: string | string[] | null;
  /** Or just the option you are about to pay. */
  offer?: MppOffer | MppOffer[] | null;
  service?: string;
  timeoutMs?: number;
  /** false: also stop when the seller changed only the price or other terms. Default true. */
  allowChangedPrice?: boolean;
  /** false: also stop when the price differs from the observers' record. Default true. */
  allowPriceDifference?: boolean;
  /** true: also stop when the challenge could not be verified at all. Default false. */
  strict?: boolean;
  /** The fetch used to reach the service. Defaults to the global fetch. */
  fetch?: typeof fetch;
}

export interface CheckBeforePayingOptions extends Omit<CheckOptions, "offer"> {
  url?: string;
  /** MPP: the WWW-Authenticate header value(s), when you do not pass the response. */
  wwwAuthenticate?: string | string[] | null;
  offer?: Offer | Offer[] | MppOffer | MppOffer[] | null;
  /**
   * Left out, a response is read as x402 when it carries an x402 requirement, and as MPP when it only carries
   * "WWW-Authenticate: Payment" challenges. Say "mpp" when a seller sends both and your agent pays the MPP one.
   */
  protocol?: "x402" | "mpp";
  /** MPP only. false: also stop when the price differs from the observers' record. Default true. */
  allowPriceDifference?: boolean;
}

export interface WithVerifyOptions extends CheckBeforePayingOptions {
  /**
   * true (default): a request carrying a PAYMENT-SIGNATURE or X-PAYMENT header (x402) is only sent when that
   * payment pays the requirement checked for the same method and URL.
   * A request carrying an MPP credential in Authorization or Payment-Authorization ("Payment ...") is sent when
   * it pays what passed a check for the same method and URL or for another URL of the same origin; when
   * neither is on hand, the service is asked about the credential's own terms first.
   */
  confirmPayments?: boolean;
}

/**
 * Call right before sending a payment. Returns the checked option it pays, or throws DoNotPay when the
 * check advised not to pay or the payment pays something that was not checked.
 * payment: the signed x402 payment (object or header value), or the requirement you are about to sign.
 * For MPP: the credential (object, its base64url text, or the "Payment ..." Authorization header value).
 */
export declare function confirmPayment(answer: Answer, payment: unknown): CheckedOffer;

/** The payment requirement should not be paid. */
export declare class DoNotPay extends Error {
  answer: Answer;
  constructor(answer: Answer);
}

/** Ask the service about one payment requirement. Never throws DoNotPay. */
export declare function check(url: string, options: CheckOptions): Promise<Answer>;

/** Ask the service about an MPP payment challenge (WWW-Authenticate: Payment ...). Never throws DoNotPay. */
export declare function checkMpp(url: string, options: CheckMppOptions): Promise<Answer>;

/**
 * Check a 402 response before paying it. Throws DoNotPay when it should not be paid.
 * Resolves to null when the response is not a 402.
 */
export declare function checkBeforePaying(
  response: unknown,
  options?: CheckBeforePayingOptions,
): Promise<Answer | null>;

/** Wrap fetch so that every 402 response is checked before your code sees it. */
export declare function withVerify(fetchImpl?: typeof fetch, options?: WithVerifyOptions): typeof fetch;
