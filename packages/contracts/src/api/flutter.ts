// Shared DTOs for the Flutter project kind — live preview, physical devices,
// and install. The daemon owns a managed `flutter run` web-server per project
// and proxies its port; these shapes cross the web/daemon boundary.

export type FlutterPreviewStatus = 'starting' | 'ready' | 'stopped' | 'error';

/** GET/POST/DELETE /api/projects/:id/flutter/preview */
export interface FlutterPreviewResponse {
  projectId: string;
  /** Dev-server port the daemon proxies. 0 when no preview is running. */
  port: number;
  status: FlutterPreviewStatus | 'none';
  /** Proxied preview URL served through the daemon (with COOP/COEP headers). */
  url: string;
  error?: string;
}

/** One connected device from GET /api/projects/:id/flutter/devices. */
export interface FlutterDevice {
  id: string;
  name: string;
  /** e.g. 'android', 'ios', 'web', 'linux'. */
  platform: string;
  /** true for a physical phone (vs emulator/simulator/desktop/web). */
  physical: boolean;
  /** true when reached over wireless adb rather than USB. */
  wireless?: boolean;
}

/** POST /api/projects/:id/flutter/install → build an APK + a scan-to-install QR. */
export interface FlutterInstallResponse {
  ok: boolean;
  /** LAN URL the phone downloads the APK from. */
  apkUrl?: string;
  /** Data-URI (or SVG) QR code encoding apkUrl for the phone camera. */
  qr?: string;
  error?: string;
}
