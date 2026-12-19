export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  CLASSROOM: DurableObjectNamespace;
  SESSION_SECRET: string;
  SFU_APP_ID: string;
  SFU_APP_SECRET: string;
  EXCLUDED_IPS?: string;
}
