#!/usr/bin/env python3
"""
Read or set a Mac input device's hardware input volume through CoreAudio.

Usage:
  python3 scripts/input_volume.py get [device_name]
  python3 scripts/input_volume.py set <volume 0..1> [device_name]

An empty or omitted device_name means the system default input device. A name
is matched against CoreAudio's device names (exactly, then ignoring case),
which are the same names sounddevice/PortAudio report to stream.py.

Output: one JSON line on stdout.
  {"name": str, "id": int, "settable": bool, "volume": float | null}
  {"error": str, "id"?: int, "status"?: int}      on failure
Failures also print one warn line to stderr with the device id and OSStatus;
the OSStatus stays out of the error message, which is shown in the app. A set
on a device with no settable volume reports its state (settable false), not
an error: the app moves that device to its software trim.

Uses only the standard library: ctypes calls CoreAudio.framework's
AudioObject{Has,IsSettable,Get,Set}Property* with kAudioDevicePropertyVolumeScalar
on the input scope, element main, falling back to the per-channel elements when
a device has no main element. No new macOS permission is involved.
"""

from __future__ import annotations

import sys
import json
import math
import ctypes


def fourcc(code: str) -> int:
    """A CoreAudio four-character code as its big-endian UInt32."""
    return int.from_bytes(code.encode("ascii"), "big")


SYSTEM_OBJECT = 1  # kAudioObjectSystemObject
HARDWARE_DEVICES = fourcc("dev#")         # kAudioHardwarePropertyDevices
DEFAULT_INPUT_DEVICE = fourcc("dIn ")     # kAudioHardwarePropertyDefaultInputDevice
OBJECT_NAME = fourcc("lnam")              # kAudioObjectPropertyName
DEVICE_STREAMS = fourcc("stm#")           # kAudioDevicePropertyStreams
VOLUME_SCALAR = fourcc("volm")            # kAudioDevicePropertyVolumeScalar
SCOPE_GLOBAL = fourcc("glob")             # kAudioObjectPropertyScopeGlobal
SCOPE_INPUT = fourcc("inpt")              # kAudioDevicePropertyScopeInput
ELEMENT_MAIN = 0                          # kAudioObjectPropertyElementMain
UNKNOWN_DEVICE = 0                        # kAudioObjectUnknown
CF_STRING_ENCODING_UTF8 = 0x08000100      # kCFStringEncodingUTF8
# Per-channel elements are probed 1..N until the first one without a volume.
# Bounded so a misbehaving driver can't spin the probe forever.
MAX_CHANNEL_ELEMENTS = 64
NAME_BUFFER_BYTES = 1024
NO_ERR = 0


class CoreAudioError(Exception):
    def __init__(self, call: str, status: int):
        super().__init__(f"{call} failed with OSStatus {status}")
        self.call = call
        self.status = status


class NotSettable(Exception):
    pass


class _Address(ctypes.Structure):
    _fields_ = [("mSelector", ctypes.c_uint32),
                ("mScope", ctypes.c_uint32),
                ("mElement", ctypes.c_uint32)]


class CTypesCoreAudio:
    """The real CoreAudio layer. Tests substitute a stub with the same methods."""

    def __init__(self):
        self._ca = ctypes.CDLL("/System/Library/Frameworks/CoreAudio.framework/CoreAudio")
        self._cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
        addr_p = ctypes.POINTER(_Address)
        u32, u32_p, vp = ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32), ctypes.c_void_p
        ca = self._ca
        ca.AudioObjectHasProperty.argtypes = [u32, addr_p]
        ca.AudioObjectHasProperty.restype = ctypes.c_ubyte
        ca.AudioObjectIsPropertySettable.argtypes = [u32, addr_p, ctypes.POINTER(ctypes.c_ubyte)]
        ca.AudioObjectIsPropertySettable.restype = ctypes.c_int32
        ca.AudioObjectGetPropertyDataSize.argtypes = [u32, addr_p, u32, vp, u32_p]
        ca.AudioObjectGetPropertyDataSize.restype = ctypes.c_int32
        ca.AudioObjectGetPropertyData.argtypes = [u32, addr_p, u32, vp, u32_p, vp]
        ca.AudioObjectGetPropertyData.restype = ctypes.c_int32
        ca.AudioObjectSetPropertyData.argtypes = [u32, addr_p, u32, vp, u32, vp]
        ca.AudioObjectSetPropertyData.restype = ctypes.c_int32
        self._cf.CFStringGetCString.argtypes = [vp, ctypes.c_char_p, ctypes.c_long, u32]
        self._cf.CFStringGetCString.restype = ctypes.c_ubyte
        self._cf.CFRelease.argtypes = [vp]
        self._cf.CFRelease.restype = None

    @staticmethod
    def _addr(selector: int, scope: int = SCOPE_GLOBAL, element: int = ELEMENT_MAIN) -> _Address:
        return _Address(selector, scope, element)

    def _get(self, obj: int, addr: _Address, out) -> None:
        size = ctypes.c_uint32(ctypes.sizeof(out))
        status = self._ca.AudioObjectGetPropertyData(obj, ctypes.byref(addr), 0, None,
                                                     ctypes.byref(size), ctypes.byref(out))
        if status != NO_ERR:
            raise CoreAudioError("AudioObjectGetPropertyData", status)

    def _data_size(self, obj: int, addr: _Address) -> int:
        size = ctypes.c_uint32(0)
        status = self._ca.AudioObjectGetPropertyDataSize(obj, ctypes.byref(addr), 0, None, ctypes.byref(size))
        if status != NO_ERR:
            raise CoreAudioError("AudioObjectGetPropertyDataSize", status)
        return size.value

    def default_input_device(self) -> int | None:
        dev = ctypes.c_uint32(UNKNOWN_DEVICE)
        self._get(SYSTEM_OBJECT, self._addr(DEFAULT_INPUT_DEVICE), dev)
        return dev.value if dev.value != UNKNOWN_DEVICE else None

    def device_ids(self) -> list[int]:
        addr = self._addr(HARDWARE_DEVICES)
        count = self._data_size(SYSTEM_OBJECT, addr) // ctypes.sizeof(ctypes.c_uint32)
        ids = (ctypes.c_uint32 * count)()
        self._get(SYSTEM_OBJECT, addr, ids)
        return list(ids)

    def device_name(self, dev: int) -> str:
        ref = ctypes.c_void_p()
        self._get(dev, self._addr(OBJECT_NAME), ref)
        if not ref.value:
            return ""
        try:
            buf = ctypes.create_string_buffer(NAME_BUFFER_BYTES)
            ok = self._cf.CFStringGetCString(ref, buf, NAME_BUFFER_BYTES, CF_STRING_ENCODING_UTF8)
            return buf.value.decode("utf-8") if ok else ""
        finally:
            self._cf.CFRelease(ref)

    def has_input(self, dev: int) -> bool:
        return self._data_size(dev, self._addr(DEVICE_STREAMS, SCOPE_INPUT)) > 0

    def has_volume(self, dev: int, element: int) -> bool:
        addr = self._addr(VOLUME_SCALAR, SCOPE_INPUT, element)
        return bool(self._ca.AudioObjectHasProperty(dev, ctypes.byref(addr)))

    def is_volume_settable(self, dev: int, element: int) -> bool:
        addr = self._addr(VOLUME_SCALAR, SCOPE_INPUT, element)
        out = ctypes.c_ubyte(0)
        status = self._ca.AudioObjectIsPropertySettable(dev, ctypes.byref(addr), ctypes.byref(out))
        if status != NO_ERR:
            raise CoreAudioError("AudioObjectIsPropertySettable", status)
        return bool(out.value)

    def get_volume(self, dev: int, element: int) -> float:
        out = ctypes.c_float(0.0)
        self._get(dev, self._addr(VOLUME_SCALAR, SCOPE_INPUT, element), out)
        return float(out.value)

    def set_volume(self, dev: int, element: int, value: float) -> None:
        addr = self._addr(VOLUME_SCALAR, SCOPE_INPUT, element)
        data = ctypes.c_float(value)
        status = self._ca.AudioObjectSetPropertyData(dev, ctypes.byref(addr), 0, None,
                                                     ctypes.sizeof(data), ctypes.byref(data))
        if status != NO_ERR:
            raise CoreAudioError("AudioObjectSetPropertyData", status)


def resolve_device(ca, name: str) -> int | None:
    """The AudioDeviceID for `name` among input-capable devices, or the default
    input device when `name` is empty."""
    if not name:
        return ca.default_input_device()
    inputs = [d for d in ca.device_ids() if ca.has_input(d)]
    names = {d: ca.device_name(d) for d in inputs}
    for d in inputs:
        if names[d] == name:
            return d
    folded = name.casefold()
    for d in inputs:
        if names[d].casefold() == folded:
            return d
    return None


def volume_elements(ca, dev: int) -> list[int]:
    """[main] when the device exposes a main input volume, else its per-channel
    elements 1..N, else [] (no hardware input volume at all)."""
    if ca.has_volume(dev, ELEMENT_MAIN):
        return [ELEMENT_MAIN]
    elements = []
    for element in range(1, MAX_CHANNEL_ELEMENTS + 1):
        if not ca.has_volume(dev, element):
            break
        elements.append(element)
    return elements


def read_state(ca, dev: int) -> dict:
    elements = volume_elements(ca, dev)
    volume = None
    if elements:
        volume = sum(ca.get_volume(dev, e) for e in elements) / len(elements)
    settable = bool(elements) and all(ca.is_volume_settable(dev, e) for e in elements)
    return {"name": ca.device_name(dev), "id": dev, "settable": settable, "volume": volume}


def set_volume(ca, dev: int, value: float) -> dict:
    """Set every volume element of the input scope to `value` (clamped to 0..1)
    and return the read-back state. Raises NotSettable when the device has no
    settable input volume."""
    elements = volume_elements(ca, dev)
    if not elements or not all(ca.is_volume_settable(dev, e) for e in elements):
        raise NotSettable(f"device {dev} has no settable input volume")
    clamped = min(1.0, max(0.0, float(value)))
    for e in elements:
        ca.set_volume(dev, e, clamped)
    return read_state(ca, dev)


# Shown in the app, so no OSStatus (that is in "status" and the warn line).
READ_FAILED = "Couldn't read the input level. Restart Sound Buddy and try again."
CHANGE_FAILED = "Couldn't change the input level. Try again, or set it in System Settings > Sound."
USAGE = "usage: input_volume.py get [device_name] | set <volume 0..1> [device_name]"


def _warn(message: str) -> None:
    print(f"input_volume: {message}", file=sys.stderr, flush=True)


def run(argv: list[str], ca) -> dict:
    if not argv or argv[0] not in ("get", "set"):
        _warn("refused: device=none status=usage")
        return {"error": USAGE}
    command = argv[0]
    if command == "set":
        if len(argv) < 2:
            _warn("set refused: device=none status=usage")
            return {"error": USAGE}
        try:
            value = float(argv[1])
        except ValueError:
            value = math.nan
        if not math.isfinite(value):
            _warn(f"set refused: device=none status=bad-volume ({len(argv[1])} chars)")
            return {"error": USAGE}
        name = argv[2] if len(argv) > 2 else ""
    else:
        value = None
        name = argv[1] if len(argv) > 1 else ""

    dev = None
    try:
        dev = resolve_device(ca, name)
        if dev is None and not name:
            _warn(f"{command} failed: device=none status=no-default-input")
            return {"error": "No default input device was found. Connect an input or choose one in System Settings."}
        if dev is None:
            _warn(f"{command} failed: device=none status=not-found name={name!r}")
            return {"error": f"No input device named {name!r} was found. Reconnect it or pick another input."}
        if command == "get":
            return read_state(ca, dev)
        try:
            return set_volume(ca, dev, value)
        except NotSettable:
            _warn(f"set refused: device={dev} status=not-settable")
            return read_state(ca, dev)
    except CoreAudioError as e:
        _warn(f"{command} failed: device={dev} call={e.call} status={e.status}")
        return {"error": READ_FAILED if command == "get" else CHANGE_FAILED,
                "id": dev, "status": e.status}


def main(argv: list[str] | None = None, ca=None) -> None:
    args = sys.argv[1:] if argv is None else argv
    if ca is not None:
        backend = ca
    else:
        try:
            backend = CTypesCoreAudio()
        except OSError as e:
            _warn(f"load failed: device=none errno={e.errno}")
            print(json.dumps({"error": "Sound Buddy could not load CoreAudio. Restart Sound Buddy and try again."}),
                  flush=True)
            return
    print(json.dumps(run(args, backend)), flush=True)


if __name__ == "__main__":
    main()
