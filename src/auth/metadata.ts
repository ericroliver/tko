/**
 * RFC 9728 — OAuth 2.0 Protected Resource Metadata
 *
 * Served publicly at /.well-known/oauth-protected-resource so MCP and OAuth
 * clients can discover the authorization servers that can issue tokens for
 * this resource. Metadata is descriptive, not a security control.
 */

import type { Request } from 'express';
import type { AuthConfig } from './config.js';
import { publicBaseUrl } from './middleware.js';

/**
 * Build the protected resource metadata document for this server.
 */
export function protectedResourceMetadata(auth: AuthConfig, req: Request): Record<string, unknown> {
  const base = publicBaseUrl(auth, req);
  const doc: Record<string, unknown> = {
    resource: `${base}/mcp`,
    authorization_servers: [auth.issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: ['tko:read', 'tko:write'],
  };
  if (auth.audience) {
    doc.resource_name = `TKO (${auth.audience})`;
  }
  return doc;
}
