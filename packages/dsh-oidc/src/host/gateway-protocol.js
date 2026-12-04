import { detectGatewayProtocol as detectLiteLLM, protocolError } from './litellm-protocol.js'
import { detectOidcLlm } from './oidc-llm-protocol.js'
import { detectOAuthNative } from './oauth-native-protocol.js'
export function detectGatewayProtocol(raw, profile) {
  if (profile.auth.experimentalOidcLlm && !Object.hasOwn(raw, 'oidc_llm')) throw protocolError('gateway_protocol_unsupported', 'Configured oidc-llm authorization cannot fall back to another gateway protocol')
  // A registered client ID outside oidc-llm selects standard OAuth metadata.
  if (profile.auth.clientId && !profile.auth.experimentalOidcLlm) return detectOAuthNative(raw, profile)
  return Object.hasOwn(raw, 'oidc_llm') ? detectOidcLlm(raw, profile) : detectLiteLLM(raw, profile)
}
