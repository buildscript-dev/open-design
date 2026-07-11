// DTOs for secure remote access (OD Remote). The daemon runs CLIs/agents, so
// remote access is opt-in + token-gated. The token is returned exactly ONCE
// (on enable, over localhost) for pairing; status never echoes it.

/** GET /api/remote/status — never contains the token. */
export interface RemoteAccessStatusResponse {
  enabled: boolean;
  hasToken: boolean;
  /** LAN URL a device points at, when a LAN address is available. */
  lanUrl?: string;
  createdAt?: string;
  label?: string;
}

/** POST /api/remote/enable — returns the token ONCE for QR pairing. */
export interface RemoteEnableResponse {
  enabled: boolean;
  /** The paired bearer token — shown once (QR) and never returned again. */
  token: string;
  lanUrl?: string;
  createdAt: string;
}

/** Request body for POST /api/remote/enable. */
export interface RemoteEnableInput {
  /** Optional human label for the paired device. */
  label?: string;
}
