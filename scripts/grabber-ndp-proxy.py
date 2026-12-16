#!/usr/bin/env python3
"""Kernel-BPF-filtered ICMPv6 Neighbor Solicitation responder + stateful Docker /65 route keeper for Contabo /64 AnyIP (CRIT-02 hardened)."""
import socket
import struct
import ipaddress
import subprocess
import threading
import time

IFACE = "eth0"
PREFIX = ipaddress.IPv6Network("2a02:c207:2384:8571::/64")
HOST_MAIN = ipaddress.IPv6Address("2a02:c207:2384:8571::1")
DOCKER_BRIDGE = "br-grabber"
DOCKER_SUBPREFIX = "2a02:c207:2384:8571:8000::/65"
DOCKER_WEB_GW = "2a02:c207:2384:8571:4000::10"


def attach_icmpv6_ns_bpf(sock: socket.socket) -> None:
    # BPF filter: ether proto 0x86dd && ip6.nxt == 58 && icmp6.type == 135
    insns = [
        (0x28, 0, 0, 12),          # ldh [12]
        (0x15, 0, 5, 0x86DD),      # jeq #0x86dd, +0, drop
        (0x30, 0, 0, 20),          # ldb [20] (ip6 next header)
        (0x15, 0, 3, 58),          # jeq #58 (ICMPv6), +0, drop
        (0x30, 0, 0, 54),          # ldb [54] (ICMPv6 type)
        (0x15, 0, 1, 135),         # jeq #135 (Neighbor Solicitation), +0, drop
        (0x06, 0, 0, 256),         # ret #256
        (0x06, 0, 0, 0),           # drop: ret #0
    ]
    bpf_buf = b"".join(struct.pack("HBBI", code, jt, jf, k) for code, jt, jf, k in insns)
    buf = ctypes_buffer(bpf_buf)
    fprog = struct.pack("HP", len(insns), buf[1])
    sock.setsockopt(socket.SOL_SOCKET, 26, fprog)  # SO_ATTACH_FILTER = 26


def ctypes_buffer(raw: bytes):
    import ctypes
    arr = (ctypes.c_char * len(raw)).from_buffer_copy(raw)
    return arr, ctypes.addressof(arr)


def checksum_icmpv6(src_ip: bytes, dst_ip: bytes, icmp_payload: bytes) -> int:
    pseudo = src_ip + dst_ip + struct.pack("!I3xB", len(icmp_payload), 58)
    data = pseudo + icmp_payload
    if len(data) % 2:
        data += b"\x00"
    s = sum(struct.unpack(f"!{len(data)//2}H", data))
    while s >> 16:
        s = (s & 0xFFFF) + (s >> 16)
    return (~s) & 0xFFFF


def route_keeper():
    # Ensure host local /67 and Docker bridge /65 + STATEFUL FORWARD rules stay intact
    # without ever re-inserting an unconditional eth0 -> br-grabber ACCEPT ahead of DOCKER-USER.
    while True:
        try:
            subprocess.run(
                ["ip", "-6", "route", "replace", "local", "2a02:c207:2384:8571:2000::/67", "dev", "lo"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            res = subprocess.run(
                ["ip", "link", "show", "dev", DOCKER_BRIDGE],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            if res.returncode == 0:
                subprocess.run(
                    ["ip", "-6", "route", "replace", DOCKER_SUBPREFIX, "via", DOCKER_WEB_GW, "dev", DOCKER_BRIDGE],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                )
                # Remove legacy unconditional inbound rule if present
                while subprocess.run(
                    ["ip6tables", "-D", "FORWARD", "-i", IFACE, "-o", DOCKER_BRIDGE, "-j", "ACCEPT"],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                ).returncode == 0:
                    pass
                for args in (
                    ["-i", DOCKER_BRIDGE, "-o", IFACE, "-j", "ACCEPT"],
                    ["-i", IFACE, "-o", DOCKER_BRIDGE, "-m", "conntrack", "--ctstate", "RELATED,ESTABLISHED", "-j", "ACCEPT"],
                    ["-i", IFACE, "-o", DOCKER_BRIDGE, "-p", "ipv6-icmp", "-j", "ACCEPT"],
                ):
                    chk = subprocess.run(["ip6tables", "-C", "FORWARD", *args], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    if chk.returncode != 0:
                        subprocess.run(["ip6tables", "-I", "FORWARD", "1", *args], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except Exception:
            pass
        time.sleep(10)


def main():
    t = threading.Thread(target=route_keeper, daemon=True)
    t.start()

    sock = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(0x86DD))
    attach_icmpv6_ns_bpf(sock)
    sock.bind((IFACE, 0x86DD))
    my_mac = sock.getsockname()[4][:6]

    while True:
        pkt = sock.recv(256)
        if len(pkt) < 78:
            continue
        if pkt[12:14] != b"\x86\xdd" or pkt[20] != 58 or pkt[54] != 135 or pkt[55] != 0:
            continue
        tgt_bytes = pkt[62:78]
        tgt_ip = ipaddress.IPv6Address(tgt_bytes)
        if tgt_ip not in PREFIX or tgt_ip == HOST_MAIN:
            continue

        src_mac = pkt[6:12]
        sol_src_ip = pkt[22:38]
        if ipaddress.IPv6Address(sol_src_ip).is_unspecified:
            dst_ip = ipaddress.IPv6Address("ff02::1").packed
            dst_mac = b"\x33\x33\x00\x00\x00\x01"
            flags = 0xA0000000
        else:
            dst_ip = sol_src_ip
            dst_mac = src_mac
            flags = 0xE0000000

        opt = struct.pack("!BB6s", 2, 1, my_mac)
        na_wo_csum = struct.pack("!BBHI16s", 136, 0, 0, flags, tgt_bytes) + opt
        csum = checksum_icmpv6(tgt_bytes, dst_ip, na_wo_csum)
        na = struct.pack("!BBHI16s", 136, 0, csum, flags, tgt_bytes) + opt
        ip6_hdr = struct.pack("!IHBB16s16s", 0x60000000, len(na), 58, 255, tgt_bytes, dst_ip)
        sock.send(dst_mac + my_mac + b"\x86\xdd" + ip6_hdr + na)


if __name__ == "__main__":
    main()
