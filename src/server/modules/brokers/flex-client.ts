import { childOf, parseXml, XmlError, type XmlNode } from "./xml";

const SERVICE =
  "https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService";
/** IBKR refuses requests without a user agent; this one says nothing about the installation. */
const HEADERS = { "User-Agent": "Finfolio/1.0" };
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_REPORT_BYTES = 20 * 1024 * 1024;
/** Reports usually take a few seconds; about a minute and a half in total. */
const WAITS_MS = [3_000, 5_000, 10_000, 15_000, 25_000, 30_000];

/** `message` is safe to store and show: it never contains the token or a URL. */
export class FlexServiceError extends Error {
  constructor(
    message: string,
    /** The owner has to change something first; trying again on its own cannot help. */
    readonly needsAttention = false,
  ) {
    super(message);
  }
}

/** Codes that mean "not ready yet" or "busy", per IBKR's Flex Web Service documentation. */
const TRY_AGAIN = new Set([
  "1001",
  "1004",
  "1005",
  "1006",
  "1007",
  "1008",
  "1009",
  "1018",
  "1019",
  "1021",
]);
const FIXABLE: Record<string, string> = {
  "1010":
    "This is a legacy query. Create an Activity Flex Query and use its Query ID.",
  "1011": "The Flex Web Service is turned off for this account. Turn it on.",
  "1012": "The token has expired. Create a new one and save it here.",
  "1013":
    "The token only works from other IP addresses. Create one without the restriction or allow this server's address.",
  "1014": "Interactive Brokers does not know this Query ID. Check it.",
  "1015": "Interactive Brokers does not accept this token. Check it.",
  "1016": "The account in this query is not valid. Check the query.",
  "1020": "Interactive Brokers could not read the request. Check the Query ID.",
};

type Options = {
  request?: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
};

async function call(
  path: "SendRequest" | "GetStatement",
  token: string,
  query: string,
  request: NonNullable<Options["request"]>,
) {
  const url = `${SERVICE}/${path}?${new URLSearchParams({ t: token, q: query, v: "3" })}`;
  let body: string;
  try {
    const response = await request(url, {
      headers: HEADERS,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok)
      throw new FlexServiceError(
        `Interactive Brokers answered with an error (${response.status}).`,
      );
    if (Number(response.headers.get("content-length")) > MAX_REPORT_BYTES)
      throw new FlexServiceError(
        "The report is too large. Choose a shorter period in the query.",
        true,
      );
    body = await response.text();
  } catch (error) {
    if (error instanceof FlexServiceError) throw error;
    // Never pass on the original: a fetch error can quote the URL, which holds the token.
    throw new FlexServiceError("Interactive Brokers could not be reached.");
  }
  if (body.length > MAX_REPORT_BYTES)
    throw new FlexServiceError(
      "The report is too large. Choose a shorter period in the query.",
      true,
    );
  // Reports are parsed later; only the short status answers matter here.
  if (!body.slice(0, 500).includes("<FlexStatementResponse"))
    return { body, status: null };
  try {
    return { body, status: parseXml(body) };
  } catch (error) {
    if (!(error instanceof XmlError)) throw error;
    throw new FlexServiceError(
      "Interactive Brokers sent an answer that could not be read.",
    );
  }
}

const value = (node: XmlNode, name: string) =>
  childOf(node, name)?.text.trim() ?? "";

/** The code to wait on, or an error for anything waiting will not fix. */
function pending(status: XmlNode) {
  const code = value(status, "ErrorCode");
  if (TRY_AGAIN.has(code)) return code;
  if (FIXABLE[code]) throw new FlexServiceError(FIXABLE[code], true);
  throw new FlexServiceError(
    `Interactive Brokers could not make the report${/^\d{1,6}$/.test(code) ? ` (code ${code})` : ""}.`,
  );
}

/**
 * Asks Interactive Brokers to run a Flex Query and waits for the report. The address is fixed: the
 * one the first answer suggests is ignored, so an answer can never send the token elsewhere.
 */
export async function fetchFlexReport(
  { token, queryId }: { token: string; queryId: string },
  {
    request = fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }: Options = {},
) {
  let reference: string | null = null;
  for (const wait of [0, ...WAITS_MS]) {
    if (wait) await sleep(wait);
    if (!reference) {
      const { status } = await call("SendRequest", token, queryId, request);
      if (!status)
        throw new FlexServiceError(
          "Interactive Brokers sent an answer that could not be read.",
        );
      const code = value(status, "ReferenceCode");
      if (value(status, "Status") !== "Success" || !/^\d{1,30}$/.test(code)) {
        pending(status);
        continue;
      }
      reference = code;
      // The service allows one request a second for each token.
      await sleep(1_500);
    }
    const { body, status } = await call(
      "GetStatement",
      token,
      reference,
      request,
    );
    if (!status) return body;
    pending(status);
  }
  throw new FlexServiceError(
    "Interactive Brokers is still preparing the report. Try again in a few minutes.",
  );
}
