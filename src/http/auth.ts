import { createHash } from 'node:crypto';
import { z } from 'zod';

export const credentialSchema = z.object({
  tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
  customerId: z.string().refine((id) => id.trim().length > 0 && !id.includes('\0')),
  canPay: z.boolean().default(false),
});

export type Credential = z.output<typeof credentialSchema>;
export type Principal = Pick<Credential, 'customerId' | 'canPay'>;

export function createAuthenticator(credentials: Credential[]) {
  const principals = new Map(credentials.map(({ tokenHash, customerId, canPay }) => [
    tokenHash, { customerId, canPay },
  ]));

  return (authorization: string | undefined): Principal | undefined => {
    const token = authorization?.match(/^Bearer ([A-Za-z0-9_-]{32,256})$/i)?.[1];
    if (!token) return undefined;
    return principals.get(createHash('sha256').update(token).digest('hex'));
  };
}
