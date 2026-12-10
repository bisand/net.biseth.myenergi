export interface Response {
  result: string;
  // Why a request failed, when it did.
  message?: string;
  hubs?: { hubName: string; serialNo: string; apiKey: string }[];
}
