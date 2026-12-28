export interface Credential {
  username: string;
  password: string;
  /** The API address to check a hub against, when not the saved one. */
  apiBaseUrl?: string;
}
