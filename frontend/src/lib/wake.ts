/**
 * The API is on Render's free plan, which can stop it at any time. Until it is
 * back, Render answers in its place with a 429 or 50x. Our own API puts
 * `success` in every reply, so one of those without it means "not awake yet".
 */
const RETRY_MS = 3000;
const MAX_RETRIES = 40; // about two minutes; waking up normally takes under one

interface Reply {
  status: number;
  data: unknown;
}

const isAsleep = ({ status, data }: Reply) =>
  [429, 502, 503, 504].includes(status) &&
  (data as { success?: boolean } | null)?.success === undefined;

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** Repeats `send` until the API itself answers. Only for reads: repeating an order or a payment could make two. */
export async function whenAwake<R extends Reply>(send: () => Promise<R>, wait = sleep): Promise<R> {
  let reply = await send();
  for (let i = 0; i < MAX_RETRIES && isAsleep(reply); i++) {
    await wait(RETRY_MS);
    reply = await send();
  }
  return reply;
}
