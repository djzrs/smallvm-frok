#!/usr/bin/env python3
"""Prepare the PlatformIO project/frameworks before a CI firmware build.

The upstream project documents a few local framework patches that are normally
applied by hand (see the header comments in platformio.ini).  This script
applies the same patches in CI so the built firmware matches a local build.

Usage:
    python3 .github/scripts/prepare_build.py project <env>
    python3 .github/scripts/prepare_build.py frameworks <env>
"""

import os
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def log(message: str) -> None:
    print(f"[prepare_build] {message}", flush=True)


def env_bounds(lines, env):
    """Return (start, end) line indices of the [env:<env>] section."""
    start = end = None
    for i, line in enumerate(lines):
        m = re.match(r"^\[env:([^\]]+)\]", line)
        if not m:
            continue
        if start is not None:
            end = i
            break
        if m.group(1).strip() == env:
            start = i
    if start is not None and end is None:
        end = len(lines)
    return start, end


def add_build_flags(env: str, flags) -> None:
    """Append build flags to the given env's build_flags in platformio.ini."""
    ini = ROOT / "platformio.ini"
    text = ini.read_text(encoding="utf-8", errors="replace")
    lines = text.splitlines(keepends=True)
    start, end = env_bounds(lines, env)
    if start is None:
        log(f"Environment {env} not found in platformio.ini")
        return
    missing = [f for f in flags if f not in "".join(lines[start:end])]
    if not missing:
        log(f"Build flags already present for {env}")
        return
    for i in range(start + 1, end):
        m = re.match(r"^(\s*)build_flags\s*=\s*(.*?)(\r?\n)?$", lines[i])
        if not m:
            continue
        if m.group(2).strip():
            eol = m.group(3) or "\n"
            body = lines[i].rstrip("\r\n")
            lines[i] = body + " " + " ".join(missing) + eol
        else:
            insertion = [f"\t{f}\n" for f in missing]
            lines[i + 1:i + 1] = insertion
        ini.write_text("".join(lines), encoding="utf-8", newline="")
        log(f"Added build flags {' '.join(missing)} for {env}")
        return
    lines[start + 1:start + 1] = ["build_flags = " + " ".join(missing) + "\n"]
    ini.write_text("".join(lines), encoding="utf-8", newline="")
    log(f"Added build flags {' '.join(missing)} for {env}")


PLATFORM_PINS = {
    "espressif32": "espressif32@7.1.3",
    "atmelsam": "atmelsam@9.0.0",
    "espressif8266": "espressif8266@4.2.1",
    "nordicnrf51": "nordicnrf51@10.0.0",
    "nordicnrf52": "nordicnrf52@11.0.0",
    "teensy": "teensy@6.0.0",
    "https://github.com/h2zero/platform-n-able.git": "https://github.com/h2zero/platform-n-able.git@1.2.0",
    "https://github.com/maxgerhardt/platform-raspberrypi.git": "https://github.com/maxgerhardt/platform-raspberrypi.git@1.20.0",
}


def pin_unpinned_platforms() -> None:
    """Pin floating platform dependencies to versions known to build."""
    ini = ROOT / "platformio.ini"
    lines = ini.read_text(encoding="utf-8", errors="replace").splitlines(keepends=True)
    changed = 0
    out = []
    for line in lines:
        m = re.match(r"^(\s*platform\s*=\s*)([^\r\n]*?)([ \t]*)(\r?\n)?$", line)
        if m and m.group(2) in PLATFORM_PINS:
            eol = m.group(4) or "\n"
            line = m.group(1) + PLATFORM_PINS[m.group(2)] + m.group(3) + eol
            changed += 1
        out.append(line)
    if changed:
        ini.write_text("".join(out), encoding="utf-8", newline="")
        log(f"Pinned {changed} unpinned platform entries in platformio.ini")


def fix_adafruit_bootloader_name() -> None:
    """Use the bootloader id spelled out in newer n-able/nRF52 platforms."""
    ini = ROOT / "platformio.ini"
    lines = ini.read_text(encoding="utf-8", errors="replace").splitlines(keepends=True)
    changed = 0
    out = []
    for line in lines:
        m = re.match(r"^(\s*board_bootloader\s*=\s*)adafruit([ \t]*)(\r?\n)?$", line)
        if m:
            line = m.group(1) + "adafruit_s140_v7" + m.group(2) + (m.group(3) or "\n")
            changed += 1
        out.append(line)
    if changed:
        ini.write_text("".join(out), encoding="utf-8", newline="")
        log(f"Updated {changed} board_bootloader entries to adafruit_s140_v7")


def ensure_lib_ignore(env: str, libs) -> None:
    """Make sure the given library names are listed in env's lib_ignore."""
    ini = ROOT / "platformio.ini"
    lines = ini.read_text(encoding="utf-8", errors="replace").splitlines(keepends=True)
    start, end = env_bounds(lines, env)
    if start is None:
        log(f"Environment {env} not found in platformio.ini")
        return
    section_text = "".join(lines[start:end])
    missing = []
    for lib in libs:
        listed = re.search(r"(?m)^\s*" + re.escape(lib) + r"\s*$", section_text) or re.search(
            r"(?m)^\s*lib_ignore\s*=\s*[^\r\n]*\b" + re.escape(lib) + r"\b", section_text
        )
        if not listed:
            missing.append(lib)
    if not missing:
        log(f"lib_ignore already has {', '.join(libs)} for {env}")
        return
    for i in range(start + 1, end):
        m = re.match(r"^(\s*)lib_ignore\s*=\s*(.*?)(\r?\n)?$", lines[i])
        if not m:
            continue
        if m.group(2).strip():
            body = lines[i].rstrip("\r\n")
            lines[i] = body + " " + " ".join(missing) + (m.group(3) or "\n")
        else:
            lines[i + 1:i + 1] = [f"\t{lib}\n" for lib in missing]
        ini.write_text("".join(lines), encoding="utf-8", newline="")
        log(f"Added {', '.join(missing)} to lib_ignore for {env}")
        return
    lines[start + 1:start + 1] = ["lib_ignore = " + " ".join(missing) + "\n"]
    ini.write_text("".join(lines), encoding="utf-8", newline="")
    log(f"Added lib_ignore {', '.join(missing)} for {env}")


def guard_rp2040_wifi_hid() -> None:
    """Disable Keyboard/Mouse HID on RP2040 WiFi boards (no TinyUSB HID)."""
    path = ROOT / "vm" / "hidPrims.cpp"
    if not path.is_file():
        return
    text = path.read_text(encoding="utf-8", errors="replace")
    old = "(defined(ARDUINO_ARCH_RP2040) && !defined(ARDUINO_ARCH_MBED))"
    new = "(defined(ARDUINO_ARCH_RP2040) && !(defined(ARDUINO_ARCH_MBED) || defined(PICO_WIFI)))"
    if old in text:
        path.write_text(text.replace(old, new, 1), encoding="utf-8", newline="")
        log("Guarded RP2040 Keyboard/Mouse HID code with !defined(PICO_WIFI)")
    elif new in text:
        log("RP2040 PICO_WIFI HID guard already present")


def patch_project(env: str) -> None:
    """Adjust platformio.ini before PlatformIO resolves dependencies."""
    pin_unpinned_platforms()
    fix_adafruit_bootloader_name()
    # The H7 STM32 core (ststm32@19.7.0) has no GPIO BRR register, which
    # recent Adafruit GFX Library releases use directly on STM32.  The last
    # version that compiles with this core is 1.11.11.  Only patch the
    # in-memory copy of platformio.ini used by this CI job.
    if env == "weact_h743vitx":
        ini = ROOT / "platformio.ini"
        text = ini.read_text(encoding="utf-8", errors="replace")
        lines = text.splitlines(keepends=True)
        section = None
        changed = False
        out = []
        for line in lines:
            m = re.match(r"^\[env:([^\]]+)\]", line)
            if m:
                section = m.group(1).strip()
            if section == env and re.match(r"^\s*Adafruit GFX Library\s*$", line):
                newline = re.sub(
                    r"(^\s*)Adafruit GFX Library(\s*)$",
                    r"\1Adafruit GFX Library@1.11.11\2",
                    line,
                )
                if newline != line:
                    changed = True
                    line = newline
            out.append(line)
        if changed:
            ini.write_text("".join(out), encoding="utf-8", newline="")
            log(f"Pinned Adafruit GFX Library@1.11.11 for {env} in platformio.ini")
        else:
            log(f"No project config patch needed for {env}")
    elif env in ("pico-w", "pico-xrp", "xrp-2350", "pibody", "rp2350-w", "wukong2040-w"):
        # The Pico W/BLE builds cannot use the framework Keyboard library
        # (it needs TinyUSB HID); dev already ignores it for these envs.
        ensure_lib_ignore(env, ["Keyboard"])
        guard_rp2040_wifi_hid()
    elif env in ("teensy40", "teensy41"):
        # Add the pointer cast that newer Teensy GCC requires (already present
        # on dev; stable still passes a uint32_t address directly).
        path = ROOT / "vm" / "persist.c"
        if not path.is_file():
            log(f"persist.c not found; skipping Teensy cast patch for {env}")
            return
        text = path.read_text(encoding="utf-8", errors="replace")
        old = "teensy4_flash_write(addr,"
        if old in text:
            path.write_text(
                text.replace(old, "teensy4_flash_write((void *) addr,"),
                encoding="utf-8",
                newline="",
            )
            log(f"Added pointer casts in persist.c for {env}")
        else:
            log(f"persist.c casts already present for {env}")
    elif env == "xiao-samd21":
        # Seeed's XIAO_m0 variant only defines PIN_LED_RXL/PIN_LED_TXL when
        # TXRXLED_ENABLE is set; vm/ioPrims.cpp uses them for ARDUINO_SEEED_XIAO_M0.
        add_build_flags(env, ["-D TXRXLED_ENABLE"])
    elif env in ("m5core2", "freenoveCamera", "m5stick-plus2", "m5stack-fire", "xesgame"):
        # Place the experimental Jacdac interrupt code in flash for these
        # IRAM-tight PSRAM boards; the code otherwise overflows iram0_0_seg.
        path = ROOT / "vm" / "jacdacPrims.cpp"
        if not path.is_file():
            log(f"No Jacdac source in this branch; skipping IRAM patch for {env}")
            return
        text = path.read_text(encoding="utf-8", errors="replace")
        count = text.count("IRAM_ATTR")
        if count:
            path.write_text(text.replace("IRAM_ATTR", ""), encoding="utf-8", newline="")
            log(f"Removed {count} IRAM_ATTR markers from jacdacPrims.cpp for {env}")
    else:
        log(f"No project config patch needed for {env}")


def core_packages() -> Path:
    core_dir = os.environ.get("PLATFORMIO_CORE_DIR")
    base = Path(core_dir) if core_dir else Path.home() / ".platformio"
    return base / "packages"


def patch_ring_buffers(pkgs: Path) -> None:
    """Raise the nRF5 framework serial ring buffer size to 256 bytes."""
    for rb in pkgs.glob("framework-*/cores/nRF5/RingBuffer.h"):
        text = rb.read_text(encoding="utf-8", errors="replace")

        def repl(match: re.Match) -> str:
            size = int(match.group(2))
            return match.group(1) + ("256" if size < 256 else str(size))

        new_text = re.sub(
            r"(#define\s+SERIAL_BUFFER_SIZE\s+)(\d+)", repl, text
        )
        if new_text != text:
            rb.write_text(new_text, encoding="utf-8", newline="")
            log(f"Patched SERIAL_BUFFER_SIZE in {rb}")


def patch_adafruit_uart(pkgs: Path) -> None:
    """Apply the Clue Uart.h patch documented in platformio.ini."""
    uart = pkgs / "framework-arduinoadafruitnrf52" / "cores" / "nRF5" / "Uart.h"
    if not uart.is_file():
        return
    text = uart.read_text(encoding="utf-8", errors="replace")
    old = "#ifdef NRF52832_XXAA"
    # dev spells the define MICROBLOCKS_FIX_TINY_BLE_CONFLICT, stable
    # spells it MICROBLOCK_FIX_TINY_BLE_CONFLICT -- accept either one.
    new = (
        "#if defined(NRF52832_XXAA) && "
        "!defined(MICROBLOCKS_FIX_TINY_BLE_CONFLICT) && "
        "!defined(MICROBLOCK_FIX_TINY_BLE_CONFLICT)"
    )
    if old in text:
        uart.write_text(text.replace(old, new, 1), encoding="utf-8", newline="")
        log(f"Patched Uart.h for MICROBLO(O)KS_FIX_TINY_BLE_CONFLICT in {uart}")
    elif new in text:
        log(f"Uart.h already patched: {uart}")


def install_calliopemini_variant(pkgs: Path, env: str) -> None:
    """Provide the CalliopeminiV3 variant required by calliopeV3-ble."""
    if env != "calliopeV3-ble":
        return
    src = ROOT / ".github" / "variants" / "CalliopeminiV3"
    if not src.is_dir():
        log(f"Variant source not found: {src}")
        return
    targets = [ROOT / "boards" / "CalliopeminiV3"]
    for pkg_name in ("framework-n-able-arduino", "framework-arduinonordicnrf5"):
        variants_dir = pkgs / pkg_name / "variants"
        if variants_dir.is_dir():
            targets.append(variants_dir / "CalliopeminiV3")
    for dst in targets:
        if dst.exists():
            log(f"Variant already present: {dst}")
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(src, dst)
        log(f"Installed CalliopeminiV3 variant into {dst}")


def patch_frameworks(env: str) -> None:
    pkgs = core_packages()
    if not pkgs.is_dir():
        log(f"Packages directory not found: {pkgs}")
        return
    patch_ring_buffers(pkgs)
    patch_adafruit_uart(pkgs)
    install_calliopemini_variant(pkgs, env)


def main() -> int:
    if len(sys.argv) != 3 or sys.argv[1] not in ("project", "frameworks"):
        print(__doc__, file=sys.stderr)
        return 2
    stage, env = sys.argv[1], sys.argv[2].strip()
    if stage == "project":
        patch_project(env)
    else:
        patch_frameworks(env)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())