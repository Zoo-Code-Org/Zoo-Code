export const MCP_OAUTH_GRANT_TYPES = ["authorization_code", "refresh_token"];
export const AUTHORIZATION_CODE_GRANT_TYPE = MCP_OAUTH_GRANT_TYPES[0];
export const REFRESH_TOKEN_GRANT_TYPE = MCP_OAUTH_GRANT_TYPES[1];
/** Selects the grants Zoo Code implements from authorization-server metadata. */
export function selectMcpOAuthGrantTypes(supportedGrantTypes) {
    const supported = new Set(supportedGrantTypes ?? [AUTHORIZATION_CODE_GRANT_TYPE]);
    return MCP_OAUTH_GRANT_TYPES.filter((grantType) => supported.has(grantType));
}
/** Builds dynamic-registration metadata for Zoo Code's native authorization-code client. */
export function buildMcpOAuthClientMetadata(options) {
    if (!options.grantTypes.includes(AUTHORIZATION_CODE_GRANT_TYPE)) {
        throw new Error("MCP OAuth registration requires authorization_code support");
    }
    return {
        application_type: "native",
        client_name: options.clientName,
        redirect_uris: [options.redirectUrl],
        grant_types: [...options.grantTypes],
        response_types: ["code"],
        token_endpoint_auth_method: options.tokenEndpointAuthMethod,
    };
}
//# sourceMappingURL=oauthMetadata.js.map