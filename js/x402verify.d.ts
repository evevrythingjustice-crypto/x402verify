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
  /** What differs or changed: "pay_to", "price", "combination", "outcome", "other". */
  differences: string[];
  /** True when the payment address changed for everyone within the last hour. */
  caution: boolean;
  /** The service's number for this check, if it answered. */
  checkId: number | null;
  /** The service's whole answer (empty when it did not answer). */
  raw: Record<string, unknown>;
  /** The payment options that were checked, read from what you passed. confirmPayment compares against these. */
  offers: CheckedOffer[];
}

export interface CheckedOffer {
  pay_to: string;
  amount: string;
  asset: string | null;
  network: string | null;
  scheme: string | null;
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

export interface CheckBeforePayingOptions extends CheckOptions {
  url?: string;
}

export interface WithVerifyOptions extends CheckBeforePayingOptions {
  /**
   * true (default): a request carrying a PAYMENT-SIGNATURE or X-PAYMENT header is only sent when that
   * payment pays the requirement checked for the same method and URL.
   */
  confirmPayments?: boolean;
}

/**
 * Call right before sending a payment. Returns the checked option it pays, or throws DoNotPay when the
 * check advised not to pay or the payment pays something that was not checked.
 * payment: the signed x402 payment (object or header value), or the requirement you are about to sign.
 */
export declare function confirmPayment(answer: Answer, payment: unknown): CheckedOffer;

/** The payment requirement should not be paid. */
export declare class DoNotPay extends Error {
  answer: Answer;
  constructor(answer: Answer);
}

/** Ask the service about one payment requirement. Never throws DoNotPay. */
export declare function check(url: string, options: CheckOptions): Promise<Answer>;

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
