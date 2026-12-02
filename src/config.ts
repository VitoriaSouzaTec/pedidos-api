import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';
import { credentialSchema } from './http/auth';

const credentialsSchema = z.array(credentialSchema).refine(
  (credentials) => new Set(credentials.map(({ tokenHash }) => tokenHash)).size === credentials.length,
  'hashes de credenciais devem ser únicos',
);

const configSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  API_CREDENTIALS: z.string().default('[]').transform((value, context): unknown => {
    try {
      return JSON.parse(value);
    } catch {
      context.addIssue({ code: 'custom', message: 'JSON inválido' });
      return z.NEVER;
    }
  }).pipe(credentialsSchema),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Config = z.infer<typeof configSchema>;

export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => {
  loadDotenv({ quiet: true });
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`configuração inválida: ${problems}`);
  }
  return result.data;
};
