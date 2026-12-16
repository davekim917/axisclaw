#!/usr/bin/python3 -I
"""Split one full-tunnel WireGuard profile without executing wg-quick hooks."""
import base64
import configparser
import ctypes
import errno
import ipaddress
import os
from pathlib import Path
import stat
import sys
import tempfile


class Refused(Exception):
    """Only fixed messages may cross the console boundary."""


def key(value):
    raw = base64.b64decode(value, validate=True)
    if len(raw) != 32 or not any(raw) or base64.b64encode(raw).decode() != value:
        raise Refused("Invalid WireGuard key.")
    return value


def ipv4(value, parse):
    addresses = [parse(part.strip()) for part in value.split(",")]
    v4 = [addr for addr in addresses if addr.version == 4]
    if len(v4) != 1:
        raise Refused("Supply one IPv4 interface address and one IPv4 DNS server.")
    return v4[0]


def split(profile):
    config = configparser.ConfigParser(interpolation=None, delimiters=("=",), inline_comment_prefixes=("#",))
    config.read_string(profile.read_text(encoding="utf-8-sig"))
    if config.defaults() or set(config.sections()) != {"Interface", "Peer"}:
        raise Refused("Expected one Interface and one Peer.")
    interface, peer = config["Interface"], config["Peer"]
    if any(field in interface for field in ("PreUp", "PostUp", "PreDown", "PostDown", "Table", "FwMark")):
        raise Refused("Profile requires custom routing or hooks. Have the operator review it.")
    if set(interface) - {"address", "dns", "privatekey", "listenport", "mtu", "saveconfig"}:
        raise Refused("Unknown Interface field.")
    if set(peer) - {"publickey", "presharedkey", "endpoint", "allowedips", "persistentkeepalive"}:
        raise Refused("Unknown Peer field.")
    if any("\n" in value for section in (interface, peer) for value in section.values()):
        raise Refused("Expected one WireGuard field per line.")
    routes = [ipaddress.ip_network(part.strip(), strict=False) for part in peer["AllowedIPs"].split(",")]
    if ipaddress.ip_network("0.0.0.0/0") not in routes:
        raise Refused("This router requires an approved full IPv4 tunnel (AllowedIPs includes 0.0.0.0/0).")
    address = ipv4(interface["Address"], ipaddress.ip_interface).ip
    dns = ipv4(interface["DNS"], ipaddress.ip_address)
    host, port = peer["Endpoint"].rsplit(":", 1)
    endpoint = ipaddress.IPv4Address(host)
    for ip in (address, dns, endpoint):
        if ip.is_loopback or ip.is_multicast or ip.is_link_local or ip.is_reserved or ip.packed[0] == 0:
            raise Refused("Unusable IPv4 address, DNS server or endpoint.")
    if len({address, dns, endpoint}) != 3:
        raise Refused("The interface, tunnel DNS and public endpoint must be distinct.")
    if not port.isascii() or not port.isdigit() or not 1 <= int(port) <= 65535:
        raise Refused("Invalid endpoint port.")
    private, public = key(interface["PrivateKey"]), key(peer["PublicKey"])
    files = {"key": private + "\n"}
    if "PresharedKey" in peer:
        files["psk"] = key(peer["PresharedKey"]) + "\n"
    if public + "\n" in files.values():
        raise Refused("Peer public key matches secret material.")
    files["router.env"] = (
        f"ROUTER_IP=192.168.240.2\nWG_ADDRESS={address}\nWG_DNS={dns}\n"
        f"WG_PEER={public}\nWG_ENDPOINT={endpoint}:{int(port)}\n"
    )
    return files


def verify(directory, files):
    def check(path, mode):
        info = path.lstat()
        if info.st_uid != os.geteuid() or info.st_mode != mode:
            raise Refused("Unexpected owner, permissions or file type. Nothing overwritten.")

    check(directory, stat.S_IFDIR | 0o700)
    if {p.name for p in directory.iterdir()} != files.keys():
        raise Refused("Unexpected or missing files in destination. Nothing overwritten.")
    for name, value in files.items():
        path = directory / name
        check(path, stat.S_IFREG | 0o600)
        if path.read_bytes() != value.encode():
            raise Refused("Installed files differ. Nothing overwritten.")


def publish(stage, dest):
    # Ordinary rename can replace an empty directory created after the initial check.
    AT_FDCWD, RENAME_NOREPLACE = -100, 1
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    if rename(AT_FDCWD, os.fsencode(stage), AT_FDCWD, os.fsencode(dest), RENAME_NOREPLACE) != 0:
        if ctypes.get_errno() != errno.EEXIST:
            raise Refused("Could not publish the profile without replacement.")


def install(profile, dest):
    os.umask(0o077)
    files = split(profile)
    dest.parent.mkdir(mode=0o700, exist_ok=True)
    parent = dest.parent.lstat()
    if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.geteuid() or parent.st_mode & 0o022:
        raise Refused("Unsafe destination parent.")
    if not os.path.lexists(dest):
        with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
            stage = Path(tmp)
            for name, value in files.items():
                with (stage / name).open("x", encoding="ascii") as out:
                    out.write(value)
            verify(stage, files)
            publish(stage, dest)
    verify(dest, files)


def main(args, dest):
    if len(args) != 1:
        sys.exit("Supply the path to one WireGuard profile.")
    try:
        install(Path(args[0]), dest)
    except Refused as error:
        sys.exit(str(error))
    except Exception:
        # Parser and filesystem exceptions can quote the profile or caller's input.
        sys.exit("Install failed. Check file access, keys, IPv4 address, DNS and numeric IPv4 endpoint.")
    print("VPN files verified. No network or service changes.")


if __name__ == "__main__":
    if os.geteuid() != 0:
        sys.exit("Run with sudo.")
    main(sys.argv[1:], Path("/etc/nanoclaw/vpn"))
