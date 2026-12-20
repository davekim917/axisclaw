"""Own one Linux OpenCode process tree, including detached shell jobs."""

import ctypes
import os
from pathlib import Path
import select
import signal
import sys
import time


PR_SET_CHILD_SUBREAPER = 36
CHILDREN = Path("/proc/thread-self/children")


def supervise(server, notifications, grace, stopping):
    deadline = None
    while True:
        # Adopted jobs can exit before the server. Reap them throughout the lease.
        while True:
            child, _ = os.waitpid(-1, os.WNOHANG)
            if child == server:
                return
            if not child:
                break
        if stopping and deadline is None:
            deadline = time.monotonic() + grace
            try:
                os.kill(server, signal.SIGTERM)
            except ProcessLookupError:
                pass
        timeout = None if deadline is None else deadline - time.monotonic()
        if timeout is not None and timeout <= 0:
            return
        inputs = [notifications, 0] if deadline is None else [notifications]
        ready, _, _ = select.select(inputs, [], [], timeout)
        if not ready:
            return
        if notifications in ready:
            os.read(notifications, 4096)
        if 0 in ready:
            # Both processes observe the same EOF, even if the runner itself died.
            deadline = time.monotonic() + grace


def reap_tree():
    # Each killed parent leaves its children here. Only ECHILD proves the tree
    # empty; a single /proc snapshot can miss a newly adopted process.
    while True:
        try:
            child, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if child:
            continue
        for pid in CHILDREN.read_text().split():
            try:
                os.kill(int(pid), signal.SIGKILL)
            except ProcessLookupError:
                continue
        time.sleep(0.01)


def main():
    grace = int(sys.argv[1]) / 1000
    status = Path("/proc/self/status").read_text()
    nspid = [line.split()[1:] for line in status.splitlines() if line.startswith("NSpid:")]
    if nspid != [[str(os.getpid())]]:
        raise RuntimeError("OpenCode supervisor: procfs PID namespace mismatch")
    CHILDREN.read_text()
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))

    notifications, sender = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
    signal.set_wakeup_fd(sender)
    signal.signal(signal.SIGCHLD, lambda *_: None)
    # A signal sent to the caller's whole process group reaches this process too. Stop the server and reap the tree,
    # as on EOF, instead of dying first and leaving its detached jobs behind.
    stopping = []
    for name in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(name, lambda *_: stopping.append(True))
    server = os.fork()
    if not server:
        try:
            os.execv(sys.argv[2], sys.argv[2:])
        except OSError as error:
            print(f"Cannot start OpenCode: {error}", file=sys.stderr, flush=True)
            os._exit(127)
    try:
        supervise(server, notifications, grace, stopping)
    finally:
        reap_tree()


if __name__ == "__main__":
    main()
