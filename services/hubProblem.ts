/**
 * Why a hub does not answer. The API client gives an empty result for every
 * failure, so the reason is asked for with a request of its own.
 */
import { Digest } from 'myenergi-api/dist/src/Digest';
import { withTimeout } from '../tools';

/** 'none' is a hub that answers now. */
export type HubProblem = 'credentials' | 'network' | 'server' | 'none';

const STATUS_PATH = '/cgi-jstatus-*';

export async function findHubProblem(apiBaseUrl: string, serialNo: string, apiKey: string, timeoutMs: number): Promise<HubProblem> {
  try {
    const digest = new Digest(apiBaseUrl, serialNo, apiKey);
    const answer = await withTimeout(digest.get(new URL(STATUS_PATH, apiBaseUrl)), timeoutMs);
    // The app counts an empty answer as a failed try.
    return hasData(answer) ? 'none' : 'server';
  } catch (error) {
    // myenergi answers an unknown serial number without a new Digest challenge,
    // which the API client calls an unsupported method.
    if (/^(Authentication failed|Unsupported authentication method)/.test(`${error}`))
      return 'credentials';
    // Errors from the connection and the time limit are Error objects, and the
    // answers that the API client refuses are texts.
    return error instanceof Error ? 'network' : 'server';
  }
}

function hasData(answer: unknown): boolean {
  try {
    const data = JSON.parse(`${answer}`);
    return !!data && !(Array.isArray(data) && data.length === 0);
  } catch {
    return false;
  }
}
