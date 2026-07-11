// Device list + wireless pairing over an injected exec (recorded flutter/adb
// output; no SDK or phone).

import { describe, expect, it, vi } from 'vitest';
import {
  connectWireless,
  listDevices,
  pairWireless,
  FlutterDeviceError,
  type Exec,
} from '../../src/integrations/flutter-device.js';

const fakeExec = (out: { stdout?: string; stderr?: string; code?: number }): Exec =>
  vi.fn(async () => ({ stdout: out.stdout ?? '', stderr: out.stderr ?? '', code: out.code ?? 0 }));

describe('listDevices', () => {
  it('parses flutter devices --machine, flagging physical + wireless', async () => {
    const exec = fakeExec({
      stdout: JSON.stringify([
        { name: 'Pixel 7', id: '1A2B3C', emulator: false, platformType: 'android' },
        { name: 'iPhone 15', id: '00008120-abc', emulator: false, platformType: 'ios' },
        { name: 'sdk gphone', id: 'emulator-5554', emulator: true, platformType: 'android' },
        { name: 'Pixel (wifi)', id: '192.168.1.20:5555', emulator: false, platformType: 'android' },
        { name: 'Chrome', id: 'chrome', emulator: false, platformType: 'web' },
      ]),
    });
    const devices = await listDevices(exec);
    expect(devices).toEqual([
      { id: '1A2B3C', name: 'Pixel 7', platform: 'android', physical: true },
      { id: '00008120-abc', name: 'iPhone 15', platform: 'ios', physical: true },
      { id: 'emulator-5554', name: 'sdk gphone', platform: 'android', physical: false },
      { id: '192.168.1.20:5555', name: 'Pixel (wifi)', platform: 'android', physical: true, wireless: true },
      { id: 'chrome', name: 'Chrome', platform: 'web', physical: false },
    ]);
  });

  it('returns [] on non-JSON output', async () => {
    expect(await listDevices(fakeExec({ stdout: 'No devices detected.' }))).toEqual([]);
  });
});

describe('pairWireless / connectWireless', () => {
  it('reports success on a "Successfully paired" response', async () => {
    const res = await pairWireless({ host: '192.168.1.20:37000', code: '123456' },
      fakeExec({ stdout: 'Successfully paired to 192.168.1.20:37000' }));
    expect(res.ok).toBe(true);
  });

  it('reports failure when adb does not confirm the pairing', async () => {
    const res = await pairWireless({ host: '192.168.1.20:37000', code: '000000' },
      fakeExec({ stderr: 'Failed: wrong code', code: 1 }));
    expect(res.ok).toBe(false);
  });

  it('requires host + code', async () => {
    await expect(pairWireless({ host: '', code: '' })).rejects.toBeInstanceOf(FlutterDeviceError);
  });

  it('connects to a paired phone', async () => {
    const res = await connectWireless('192.168.1.20:5555',
      fakeExec({ stdout: 'connected to 192.168.1.20:5555' }));
    expect(res.ok).toBe(true);
  });
});
