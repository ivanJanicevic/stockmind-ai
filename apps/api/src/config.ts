// API configuration from the environment. Secrets (the Google client secret,
// BETTER_AUTH_SECRET, the SMTP password) come only from the process
// environment, never from the repo (ADR 006). Every variable is listed in
// .env.example.

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean; // TLS from the start (port 465); false = STARTTLS if offered
  user: string | undefined;
  password: string | undefined;
  from: string;
}

export interface Config {
  port: number;
  authSecret: string;
  authUrl: string; // BETTER_AUTH_URL: where /api/auth/* is reached from the browser
  appUrl: string; // the web app's origin: the only trusted origin for CSRF and CORS
  databaseUrl: string; // stockmind_app: withTenant and audit
  databaseAuthUrl: string; // stockmind_auth: better-auth's own pool
  google: { clientId: string; clientSecret: string };
  smtp: SmtpConfig;
}

export const DEFAULT_PORT = 3001; // the web dev server proxies /api here
export const DEFAULT_APP_URL = 'http://localhost:5173'; // the Vite dev server

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const missing: string[] = [];
  const need = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) missing.push(name);
    return value ?? '';
  };
  const optional = (name: string): string | undefined => env[name]?.trim() || undefined;

  const config: Config = {
    port: Number(optional('PORT') ?? DEFAULT_PORT),
    authSecret: need('BETTER_AUTH_SECRET'),
    authUrl: need('BETTER_AUTH_URL'),
    appUrl: optional('APP_URL') ?? DEFAULT_APP_URL,
    databaseUrl: need('DATABASE_URL'),
    databaseAuthUrl: need('DATABASE_AUTH_URL'),
    google: { clientId: need('GOOGLE_CLIENT_ID'), clientSecret: need('GOOGLE_CLIENT_SECRET') },
    smtp: {
      host: need('SMTP_HOST'),
      port: Number(need('SMTP_PORT')),
      secure: optional('SMTP_SECURE') === 'true',
      user: optional('SMTP_USER'),
      password: optional('SMTP_PASSWORD'),
      from: need('MAIL_FROM'),
    },
  };
  if (missing.length) throw new Error(`missing environment variables: ${missing.join(', ')}`);
  if (config.authSecret.length < 32) throw new Error('BETTER_AUTH_SECRET must be at least 32 characters');
  if (!Number.isInteger(config.port) || !Number.isInteger(config.smtp.port)) throw new Error('PORT and SMTP_PORT must be integers');
  for (const [name, url] of [['BETTER_AUTH_URL', config.authUrl], ['APP_URL', config.appUrl]] as const) {
    const { protocol, hostname } = new URL(url);
    if (protocol !== 'https:' && hostname !== 'localhost') throw new Error(`${name} must be https outside localhost`);
  }
  return config;
}
