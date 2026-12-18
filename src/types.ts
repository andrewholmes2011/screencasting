export interface Env {
  DB: D1Database;
  CLASSROOM: DurableObjectNamespace;
  ASSETS: Fetcher;
  SESSION_SECRET: string;
  SFU_APP_ID: string;
  SFU_APP_SECRET: string;
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
  EXCLUDED_IPS?: string;
}

export interface Teacher {
  id: number;
  email: string;
  password_hash: string;
  password_salt: string;
}

export interface Classroom {
  id: number;
  code: string;
  name: string;
  teacher_id: number;
  active: number;
}
