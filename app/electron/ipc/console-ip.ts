// Copyright (c) 2026 Patrick Robinson (on-par). All rights reserved.
// Licensed under the Sound Buddy Desktop Application License (app/LICENSE).

// Console IP validation, free of Electron imports so the renderer can check a
// typed address on the spot. Main still revalidates every IP it is handed.

const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const MAX_OCTET = 255;

export const INVALID_CONSOLE_IP_ERROR = 'Enter the console IP as four numbers separated by dots, for example 192.168.1.50.';

export function isValidConsoleIp(ip: unknown): ip is string {
  if (typeof ip !== 'string') return false;
  const match = IPV4_PATTERN.exec(ip);
  if (!match) return false;
  return match.slice(1).every((octet) => {
    if (octet.length > 1 && octet.startsWith('0')) return false;
    return Number(octet) <= MAX_OCTET;
  });
}
