// APK build + LAN address + install URL, over an injected exec/interfaces.

import { describe, expect, it, vi } from 'vitest';
import type { NetworkInterfaceInfo } from 'node:os';
import { apkUrl, buildApk, lanAddress, RELEASE_APK_REL } from '../../src/integrations/flutter-install.js';
import type { Exec } from '../../src/integrations/flutter-device.js';

const exec = (out: { code?: number; stderr?: string }): Exec =>
  vi.fn(async () => ({ stdout: '', stderr: out.stderr ?? '', code: out.code ?? 0 }));

describe('buildApk', () => {
  it('returns the release apk path on success', async () => {
    const res = await buildApk('/proj/app', exec({ code: 0 }));
    expect(res.ok).toBe(true);
    expect(res.apkPath).toBe(`/proj/app/${RELEASE_APK_REL}`);
  });

  it('reports the build error on failure', async () => {
    const res = await buildApk('/proj/app', exec({ code: 1, stderr: 'Gradle task failed' }));
    expect(res).toMatchObject({ ok: false, error: 'Gradle task failed' });
  });
});

describe('lanAddress', () => {
  it('picks the first non-internal IPv4', () => {
    const ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true } as NetworkInterfaceInfo],
      wlan0: [
        { address: '::1', family: 'IPv6', internal: false } as NetworkInterfaceInfo,
        { address: '192.168.1.42', family: 'IPv4', internal: false } as NetworkInterfaceInfo,
      ],
    };
    expect(lanAddress(ifaces)).toBe('192.168.1.42');
  });

  it('returns null when only loopback is present', () => {
    expect(lanAddress({ lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true } as NetworkInterfaceInfo] })).toBeNull();
  });
});

describe('apkUrl', () => {
  it('composes the LAN download URL', () => {
    expect(apkUrl('192.168.1.42', 17456, 'proj-1')).toBe(
      'http://192.168.1.42:17456/api/projects/proj-1/flutter/apk',
    );
  });
});
